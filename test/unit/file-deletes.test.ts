// The files that a post, a refusal, a reset or a purge deletes: what the caller hears when a delete fails, and what is
// left after a crash. A file is on a record, or it waits for a purge, and a purge deletes no file a record lists.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, PURGE_AFTER_MS, SENT_KEEP_MS } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { Answer, Card, NewAttachment, SentCard } from '../../src/core/types.ts';
import { MIN_FILE_CHARGE } from '../../src/core/uploads.ts';
import { agent, owner } from './fixture.ts';

const K = MIN_FILE_CHARGE;
const LIST = 'pending-file-deletes';
const image = (name: string): NewAttachment => ({ src: `data:image/png;base64,${Buffer.from(name).toString('base64')}`, name });

/** An inbox with the keys its file store holds. `store.fails` makes each delete fail, `store.wait` holds one back, and
 * `store.puts` says which puts fail. `writes` is each write to the records, and the one numbered `crashAt` throws. */
function setup(limits: { storageLimitBytes?: number } = {}) {
  let t = 1_000_000_000;
  const files = new Set<string>();
  const blobs = new MemoryBlobs();
  const store = { fails: false, wait: undefined as Promise<void> | undefined, puts: (_: number): boolean => true };
  const put = blobs.put.bind(blobs);
  let n = 0;
  blobs.put = async (key, bytes, type) => {
    if (!store.puts(++n)) throw new Error('the store is down');
    files.add(key);
    return put(key, bytes, type);
  };
  blobs.delete = async (key) => {
    const { fails, wait } = store;
    await wait;
    if (fails) throw new Error('EACCES');
    files.delete(key);
  };
  const records = new MemoryStorage();
  const log = { writes: [] as string[], crashAt: Infinity };
  const write = (what: string) => {
    if (log.writes.length + 1 >= log.crashAt) throw new Error('crash');
    log.writes.push(what);
  };
  const put1 = records.put.bind(records);
  const delete1 = records.delete.bind(records);
  records.put = (collection, id, value) => { write(`put ${collection} ${id}`); put1(collection, id, value); };
  records.delete = (collection, id) => { write(`delete ${collection} ${id}`); delete1(collection, id); };
  const start = () => new Inbox(records, () => t, blobs, limits);
  const inbox = start();
  const post = (id: string, attachments: NewAttachment[], title = 'q', by = inbox) => by.postCardWithFiles(agent, { id, agent: 's1', title, attachments });
  const listed = () => [
    ...records.list<Card>('cards').flatMap((c) => c.attachments ?? []),
    ...records.list<Answer>('answers').flatMap((a) => [a, ...a.previous].flatMap((v) => v.images ?? [])),
    ...records.list<SentCard>('sent').flatMap((s) => s.images ?? []),
  ].map((f) => f.id!);
  const waiting = () => records.get<string[]>('meta', LIST) ?? [];
  /** Let deletes work again, and run the purge that follows. */
  const purgeAgain = async (by = inbox) => { store.fails = false; store.wait = undefined; await by.purge(); };
  /** Hold the deletes that start now, and return how to let them end. */
  const hold = () => { let go!: () => void; store.wait = new Promise((r) => { go = r; }); return () => { store.wait = undefined; go(); }; };
  return { inbox, files, store, records, log, start, post, listed, waiting, purgeAgain, hold, advance: (ms: number) => { t += ms; } };
}
type Setup = ReturnType<typeof setup>;

describe('a post that replaces a file the store fails to delete', () => {
  for (const [name, next, charged] of [['a new file', [image('two')], 2 * K], ['an empty list', [], K]] as const) {
    it(`returns the card it saved, with ${name}, and a later purge deletes the old file`, async () => {
      const { inbox, files, store, post, purgeAgain } = setup();
      const old = (await post('c1', [image('one')])).attachments![0]!.id!;
      store.fails = true;
      const card = await post('c1', [...next], 'revised');
      assert.deepEqual([card.title, inbox.getCard('c1').title, inbox.uploads().used], ['revised', 'revised', charged]);
      assert.equal(files.has(old), true);
      await purgeAgain();
      assert.deepEqual([...files], (card.attachments ?? []).map((f) => f.id));
    });
  }

  it('writes the list of deletes only when it replaces a file', async () => {
    const { log, post, waiting } = setup();
    const lists = () => log.writes.filter((w) => w.endsWith(LIST)).length;
    await post('c1', [image('one')]);
    assert.equal(lists(), 0);
    await post('c1', [image('two')]);
    assert.deepEqual([lists(), waiting()], [2, []]);
  });
});

describe('a refused write whose files the store fails to delete', () => {
  const cases: [string, (s: Setup) => Promise<unknown>, RegExp, number][] = [
    ['why the card was refused', (s) => s.post('c1', [image('one'), image('two')], ' '), /title/, 2],
    ['of the file that failed to store', (s) => { s.store.puts = (n) => n !== 2; return s.post('c1', [image('one'), image('two')]); }, /the store is down/, 1],
    ['of the image of an answer that failed to store', (s) => {
      s.inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
      s.store.puts = (n) => n !== 2;
      return s.inbox.answer('c1', { images: [image('one'), image('two')] });
    }, /the store is down/, 1],
  ];
  for (const [name, write, error, left] of cases) {
    it(`hears ${name}, and pays nothing`, async () => {
      const s = setup();
      s.store.fails = true;
      await assert.rejects(write(s), error);
      assert.deepEqual([s.files.size, s.inbox.uploads().used], [left, 0]);
      await s.purgeAgain();
      assert.equal(s.files.size, 0);
    });
  }
});

describe('a reset', () => {
  it('removes every card at once and gives the owner the count when the deletes fail, and a later purge deletes the files', async () => {
    const { inbox, files, store, post, purgeAgain } = setup();
    await inbox.sendCard(owner, { agent: 'gone', text: 'look', images: [image('sent')] });
    await post('c1', [image('one')]);
    await post('c2', [image('two')]);
    store.fails = true;
    assert.deepEqual(await inbox.reset(owner), { removed: 2 });
    assert.deepEqual([inbox.state().cards, files.size], [[], 3]);
    await purgeAgain();
    assert.equal(files.size, 0);
  });

  it('keeps the cards posted while it deletes files, with their files, and forgets none', async () => {
    const { inbox, files, post, hold, listed, waiting } = setup();
    await post('c1', [image('one')]);
    await post('c2', [image('two')]);
    const go = hold();
    const resetting = inbox.reset(owner);
    const during = [post('c2', [image('new two')]), post('c3', [image('three')])];
    await new Promise((r) => setImmediate(r));
    go();
    assert.deepEqual(await resetting, { removed: 2 });
    await Promise.all(during);
    assert.deepEqual(inbox.state().cards.map((c) => c.id).sort(), ['c2', 'c3']);
    assert.deepEqual([[...files].sort(), waiting()], [listed().sort(), []]);
  });
});

/** The changes that delete records with files, each on two old cards, an answer that was revised, and an old sent card. */
const CHANGES: [string, (by: Inbox) => unknown][] = [
  ['a sweep', (by) => by.sweep()],
  ['a purge', (by) => by.purge()],
  ['a reset', (by) => by.reset(owner)],
];

async function old(): Promise<Setup> {
  const s = setup();
  await s.post('a.b.0', [image('one'), image('two')]);
  await s.post('c2', [image('three')]);
  await s.inbox.answer('c2', { images: [image('first')] });
  await s.inbox.answer('c2', { images: [image('second')] });
  await s.inbox.sendCard(owner, { agent: 'gone', text: 'look', images: [image('sent')] });
  s.inbox.archive(owner);
  s.advance(Math.max(PURGE_AFTER_MS, SENT_KEEP_MS));
  s.log.writes.length = 0;
  return s;
}

/** Run a change that stops at its write number `at`, as a crash does. False when it ends before that write. */
async function crash(s: Setup, change: (by: Inbox) => unknown, at: number): Promise<boolean> {
  s.log.crashAt = at;
  let crashed = false;
  try { await change(s.inbox); } catch (e) { crashed = /crash/.test(String(e)); if (!crashed) throw e; }
  s.log.crashAt = Infinity;
  return crashed;
}

describe('a crash at any write', () => {
  for (const [name, change] of CHANGES) {
    it(`of ${name} leaves no file that is on no record and on no list, and lists none twice`, async () => {
      let steps = 0;
      for (let at = 1; ; at++) {
        const s = await old();
        const crashed = await crash(s, change, at);
        assert.deepEqual([...s.files].filter((f) => !s.listed().includes(f) && !s.waiting().includes(f)), [], `at write ${at}`);
        const again = s.start();
        again.sweep();
        assert.equal(new Set(s.waiting()).size, s.waiting().length, `at write ${at}`);
        await again.purge();
        assert.deepEqual([[...s.files].sort(), s.waiting()], [s.listed().sort(), []], `at write ${at}`);
        if (!crashed) break;
        steps++;
      }
      assert.ok(steps > 1, `it stopped at ${steps} writes`);
    });

    it(`of ${name} leaves a card its files when its agent revises it before the next purge`, async () => {
      for (let at = 1; ; at++) {
        const s = await old();
        const crashed = await crash(s, change, at);
        const again = s.start();
        const kept = s.records.get<Card>('cards', 'a.b.0');
        if (kept) again.postCard(agent, { id: 'a.b.0', agent: 's1', title: 'revised' });
        await again.purge();
        if (kept) assert.deepEqual(again.getCard('a.b.0').attachments?.map((f) => s.files.has(f.id!)), [true, true], `at write ${at}`);
        assert.deepEqual([[...s.files].sort(), s.waiting()], [s.listed().sort(), []], `at write ${at}`);
        if (!crashed) break;
      }
    });
  }

  for (const [name, next] of [['a new file', [image('new')]], ['no file', []]] as const) {
    it(`of a post that replaces a file with ${name} forgets none, and the card keeps the files it lists`, async () => {
      let steps = 0;
      for (let at = 1; ; at++) {
        const s = setup();
        const old = (await s.post('c1', [image('old')])).attachments![0]!.id!;
        s.log.writes.length = 0;
        const crashed = await crash(s, () => s.post('c1', [...next], 'revised'), at);
        assert.ok(!s.files.has(old) || s.listed().includes(old) || s.waiting().includes(old), `at write ${at}`);
        await s.start().purge();
        assert.deepEqual([s.listed().filter((f) => !s.files.has(f)), s.waiting()], [[], []], `at write ${at}`);
        assert.equal(s.files.has(old), s.listed().includes(old), `at write ${at}`);
        if (!crashed) break;
        steps++;
      }
      assert.ok(steps > 2, `it stopped at ${steps} writes`);
    });
  }

  it('while the deletes of a purge wait leaves the files to the purge after the restart', async () => {
    for (const change of [CHANGES[1]![1], CHANGES[2]![1]]) {
      const s = await old();
      s.hold();
      void change(s.inbox);
      assert.ok(s.files.size > 0);
      const again = s.start();
      again.sweep();
      await s.purgeAgain(again);
      assert.deepEqual([[...s.files], s.waiting()], [[], []]);
    }
  });
});

describe('a purge of many cards', () => {
  it('writes the list once before its first record goes, and once after its deletes', async () => {
    const s = setup();
    for (let i = 0; i < 100; i++) await s.post(`c${i}`, [image('x')]);
    s.advance(PURGE_AFTER_MS);
    s.log.writes.length = 0;
    assert.deepEqual(await s.inbox.purge(), { removed: 100 });
    const lists = s.log.writes.flatMap((w, i) => (w.endsWith(LIST) ? [i] : []));
    assert.deepEqual([lists.length, lists[0]], [2, 0]);
    assert.equal(s.files.size, 0);
  });

  it('keeps the file of a card it listed and then kept, once there is room', async () => {
    const s = setup({ storageLimitBytes: 60_000 });
    for (let i = 0; i < 6; i++) { await s.inbox.postCardWithFiles(agent, { id: `c${i}`, agent: 's1', title: 'q', text: 'x'.repeat(5_000), attachments: [image('x')] }); s.advance(1_000); }
    const { removed } = await s.inbox.purge();
    assert.ok(removed > 0 && removed < 6, `removed ${removed}`);
    assert.deepEqual([[...s.files].sort(), s.waiting()], [s.listed().sort(), []]);
  });
});
