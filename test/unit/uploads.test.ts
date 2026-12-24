// The files a card carries and the images pasted into an answer go through the same steps to the file store: what each
// file counts for, what two uploads at once may take, and what is left when one of them fails.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, InboxError } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { MIN_FILE_CHARGE, Uploads } from '../../src/core/uploads.ts';
import type { Attachment, NewAttachment } from '../../src/core/types.ts';
import { agent } from './fixture.ts';

const K = MIN_FILE_CHARGE;
const image = (bytes: number, more: Partial<NewAttachment> & { field?: string } = {}): NewAttachment & { field?: string } => ({ src: `data:image/png;base64,${Buffer.alloc(bytes, 1).toString('base64')}`, ...more });

/** An inbox with card c1 on it, whose file store runs `onPut` before it keeps a file, and what it charged by then. */
function setup(limit?: number, onPut: (n: number) => void | Promise<void> = () => {}) {
  const blobs = new MemoryBlobs();
  const keys = new Set<string>();
  const put = blobs.put.bind(blobs);
  const remove = blobs.delete.bind(blobs);
  const puts: { key: string; type: string; used: number }[] = [];
  const deleted: string[] = [];
  const inbox = new Inbox(new MemoryStorage(), () => 1_000, blobs, { uploadLimitBytes: limit });
  blobs.put = async (key, bytes, type) => {
    puts.push({ key, type, used: inbox.uploads().used });
    await onPut(puts.length);
    keys.add(key);
    return put(key, bytes, type);
  };
  blobs.delete = async (key) => { deleted.push(key); keys.delete(key); return remove(key); };
  inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
  return { inbox, keys, puts, deleted };
}
type Setup = ReturnType<typeof setup>;

/** The two ways a file reaches the store, each with the references the inbox records and the words of its refusal. */
const WAYS: { way: string; what: string; save: (s: Setup, files: NewAttachment[]) => Promise<Attachment[]>; key: (i: number) => RegExp }[] = [
  { way: 'the files of a card', what: 'files', save: async ({ inbox }, attachments) => (await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments })).attachments!, key: (i) => new RegExp(`^c1\\.${i}\\.`) },
  { way: 'the images of an answer', what: 'images', save: async ({ inbox }, images) => (await inbox.answer('c1', { images })).images!, key: (i) => new RegExp(`^c1\\.a${i}\\.`) },
];

for (const { way, what, save, key } of WAYS) {
  describe(way, () => {
    it('are charged in full before the first of them is stored, each for 64 KB at least', async () => {
      const s = setup();
      await save(s, [image(1), image(K + 1), image(K)]);
      assert.deepEqual(s.puts.map((p) => p.used), Array(3).fill(3 * K + 1));
      assert.equal(s.inbox.uploads().used, 3 * K + 1);
    });

    it('are recorded in the order they came, each under the key it is stored with', async () => {
      const s = setup();
      const refs = await save(s, [image(1), image(2), image(3)]);
      assert.deepEqual(refs.map((r) => r.id), s.puts.map((p) => p.key));
      refs.forEach((r, i) => assert.match(r.id!, key(i)));
      assert.deepEqual(refs.map((r) => r.size), [1, 2, 3]);
    });

    it('fit up to the lifetime limit, and are refused one byte past it with nothing charged or stored', async () => {
      const s = setup(2 * K);
      await assert.rejects(save(s, [image(K), image(K + 1)]), (e: unknown) => {
        assert.ok(e instanceof InboxError);
        assert.deepEqual([e.status, e.message], [413, `these ${what} are ${2 * K + 1} bytes, and this inbox has stored 0 of its lifetime limit of ${2 * K} bytes`]);
        return true;
      });
      assert.deepEqual([s.puts.length, s.inbox.uploads().used], [0, 0]);
      await save(s, [image(K), image(K)]);
      assert.equal(s.inbox.uploads().used, 2 * K);
    });

    it('cannot pass the limit together when two uploads arrive at once', async () => {
      const s = setup(3 * K);
      const both = await Promise.allSettled([save(s, [image(1), image(1)]), save(s, [image(1), image(1)])]);
      assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected']);
      assert.match(String((both[1] as PromiseRejectedResult).reason), /lifetime limit/);
      assert.equal(s.inbox.uploads().used, 2 * K);
    });

    it('leave no file and no charge when one fails, however late the others finish, and the first failure is the error', async () => {
      const s = setup(undefined, async (n) => {
        if (n === 1) await new Promise((r) => setTimeout(r, 20));
        if (n === 2) throw new Error('the store is down');
        if (n === 3) throw new Error('a later fault');
      });
      await assert.rejects(save(s, [image(1), image(1), image(1)]), /the store is down/);
      assert.deepEqual([[...s.keys], s.inbox.uploads().used], [[], 0]);
      assert.deepEqual(s.deleted, s.puts.map((p) => p.key));
    });
  });
}

describe('the reference a stored file gets', () => {
  it('names a card\'s file and its type as the card shows it, with its alt text cut', async () => {
    const s = setup();
    const refs = await WAYS[0]!.save(s, [image(1, { name: 'a/b.txt', alt: 'x'.repeat(301) }), image(1)]);
    assert.deepEqual(refs.map(({ id: _, ...r }) => r), [{ name: 'a_b.txt', type: 'image/png', size: 1, alt: 'x'.repeat(300) }, { name: 'attachment-2', type: 'image/png', size: 1, alt: undefined }]);
    assert.deepEqual(Object.keys(refs[1]!), ['id', 'name', 'type', 'size', 'alt']);
    assert.deepEqual(s.puts.map((p) => p.type), ['image/png', 'image/png']);
  });

  it('names an answer\'s image and the field it was pasted into', async () => {
    const s = setup();
    const refs = await WAYS[1]!.save(s, [image(1, { name: 'shot.png', field: 'f'.repeat(81) }), { src: image(1).src.replace('png', 'jpeg') }]);
    assert.deepEqual(refs.map(({ id: _, ...r }) => r), [{ name: 'shot.png', type: 'image/png', size: 1, field: 'f'.repeat(80) }, { name: 'pasted-2.jpg', type: 'image/jpeg', size: 1 }]);
    assert.deepEqual(Object.keys(refs[1]!), ['id', 'name', 'type', 'size']);
  });

  it('is missing when the name of a card\'s file cannot be read, and then no file is left and nothing is charged', async () => {
    const s = setup();
    const name = { toString: 1, valueOf: 1 } as unknown as string;
    await assert.rejects(WAYS[0]!.save(s, [image(1), image(1, { name })]), TypeError);
    assert.deepEqual([[...s.keys], s.inbox.uploads().used], [[], 0]);
  });
});

describe('the images of an answer past the size one answer takes', () => {
  it('hear of that limit before the lifetime one, and count as the charge does', async () => {
    const big = image(6 * 1024 * 1024);
    await assert.rejects(WAYS[1]!.save(setup(K), [big, big]), /an answer takes at most/);
  });
});

describe('files handed to a purge because the storage refused to list them', () => {
  it('are deleted, except one that a record still lists', async () => {
    const blobs = new MemoryBlobs();
    const gone: string[] = [];
    blobs.delete = async (id) => { gone.push(id); };
    await new Uploads(new MemoryStorage(), blobs, undefined, (id) => id === 'kept').purge(['kept', 'free']);
    assert.deepEqual(gone, ['free']);
  });
});
