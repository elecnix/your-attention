// A file the store fails to delete waits for a later purge, on a list that a sweep and a purge both change.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, SENT_KEEP_MS } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { owner } from './fixture.ts';

/** An inbox with the keys its file store holds and the ones it tried to delete. `store.fails` makes each delete fail,
 * and `store.wait` holds one back. */
function setup() {
  let t = 1_000_000_000;
  const files = new Set<string>();
  const tried = new Set<string>();
  const blobs = new MemoryBlobs();
  const store = { fails: false, wait: undefined as Promise<void> | undefined };
  const put = blobs.put.bind(blobs);
  blobs.put = async (key, bytes, type) => { files.add(key); return put(key, bytes, type); };
  blobs.delete = async (key) => {
    const { fails, wait } = store;
    tried.add(key);
    await wait;
    if (fails) throw new Error('EACCES');
    files.delete(key);
  };
  const records = new MemoryStorage();
  const inbox = new Inbox(records, () => t, blobs);
  /** Send `cards` cards with `images` images each to an agent that is gone, and let their 30 days pass. */
  const sendOld = async (cards = 1, images = 1) => {
    const image = { src: 'data:image/png;base64,AA==' };
    for (let i = 0; i < cards; i++) await inbox.sendCard(owner, { agent: 'gone', text: 'look', images: Array(images).fill(image) });
    t += SENT_KEEP_MS;
  };
  /** Start a purge whose deletes wait, and return how to let them end. */
  const purgeWaits = () => {
    let go!: () => void;
    store.wait = new Promise((r) => { go = r; });
    const purging = inbox.purge();
    store.wait = undefined;
    return async () => { go(); await purging; };
  };
  return { inbox, files, tried, store, records, sendOld, purgeWaits };
}

describe('a sweep of a sent card whose image the store fails to delete', () => {
  it('leaves the image to a later purge, with no error that nothing catches', async () => {
    const { inbox, files, store, sendOld } = setup();
    await sendOld();
    store.fails = true;
    inbox.sweep();
    await inbox.purge();
    await new Promise((r) => setImmediate(r));
    assert.equal(files.size, 1);
    store.fails = false;
    await inbox.purge();
    assert.equal(files.size, 0);
  });

  it('keeps the files that already wait, and lists each file once', async () => {
    const { inbox, files, store, records, sendOld } = setup();
    await sendOld();
    store.fails = true;
    inbox.sweep();
    await inbox.purge();
    await sendOld();
    const remove = records.delete.bind(records);
    records.delete = (collection, id) => { if (collection === 'sent') throw new Error('the storage is down'); remove(collection, id); };
    assert.throws(() => inbox.sweep(), /the storage is down/);
    records.delete = remove;
    inbox.sweep();
    assert.equal(records.get<string[]>('meta', 'pending-file-deletes')?.length, 2);
    store.fails = false;
    await inbox.purge();
    assert.equal(files.size, 0);
  });

  it('lists every image in one write, before it deletes the record of a card', async () => {
    const { inbox, records, sendOld } = setup();
    await sendOld(2, 2);
    const writes: string[] = [];
    const put = records.put.bind(records);
    const remove = records.delete.bind(records);
    records.put = (collection, id, value) => { if (id === 'pending-file-deletes') writes.push(`list ${(value as string[]).length}`); put(collection, id, value); };
    records.delete = (collection, id) => { if (collection === 'sent') writes.push('delete a record'); remove(collection, id); };
    inbox.sweep();
    assert.deepEqual(writes, ['list 4', 'delete a record', 'delete a record']);
  });
});

describe('an image a sweep leaves while a purge waits for its deletes', () => {
  for (const [name, fails] of [['succeed', false], ['fail', true]] as const) {
    it(`is deleted by the next purge, when the deletes of the first ${name}`, async () => {
      const { inbox, files, store, sendOld, purgeWaits } = setup();
      await sendOld();
      inbox.sweep();
      store.fails = fails;
      const end = purgeWaits();
      await sendOld();
      inbox.sweep();
      await end();
      assert.equal(files.size, fails ? 2 : 1);
      store.fails = false;
      await inbox.purge();
      assert.equal(files.size, 0);
    });
  }
});

describe('the cap on the files that wait for a purge', () => {
  it('drops only a file whose delete failed, however many a sweep leaves', async () => {
    const { inbox, files, tried, store, records, sendOld, purgeWaits } = setup();
    store.fails = true;
    await sendOld(100, 10);
    inbox.sweep();
    const end = purgeWaits();
    await sendOld(150, 10);
    inbox.sweep();
    await end();
    assert.equal(records.get<string[]>('meta', 'pending-file-deletes')?.length, 1500, 'the ones the sweep left fill the list');
    await inbox.purge();
    assert.deepEqual([files.size, tried.size], [2500, 2500], 'each file had one try at least');
    tried.clear();
    await inbox.purge();
    assert.equal(tried.size, 1000);
  });
});
