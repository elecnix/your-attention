// Posts and patches end as they did at commit 40615dcf, before one prepared value replaced the arguments of a commit.
//
// Each seed starts a few calls on one card at the same time, lets their waits end in an order of its own, and may refuse
// one write. The fixture holds the version or the error of each call, and a summary of the card and its files. Never make the fixture again from the
// code of today to turn this test green: a seed that differs is a call that ends in another way.
//
// Nine seeds end otherwise than at that commit, on purpose: 27, 36, 151, 166, 210, 426, 496, 518 and 598. Each refuses a
// write of the cleanup that follows a post, which no longer replaces the post's own result.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { Capability } from '../../src/core/capabilities/capability.ts';
import { Inbox, MAX_CARD_BYTES, type Caller } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { Card, NewAttachment, NewCard } from '../../src/core/types.ts';
import { MIN_FILE_CHARGE } from '../../src/core/uploads.ts';
import { agent, NOW, owner } from './fixture.ts';

const ENDED = JSON.parse(readFileSync(new URL('post-commits.json', import.meta.url), 'utf8')) as Record<string, string>;
const other: Caller = { token: 'tb', role: 'agent' };
const DIAGRAM = (name: string) => `See:\n\n\`\`\`mermaid\n${name}\n\`\`\``;

/** Random numbers from 0 to 1, the same ones for the same seed (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What one seed ends with. `ended` is each call's result, then the card, the files, the charge and what each commit got
 * of its lookup. `rows` is every row and every write in its order, for a person who compares two commits with a script. No test reads it. */
async function run(seed: number): Promise<{ ended: string; rows: string }> {
  const next = random(seed);
  const chance = (x: number) => next() < x;
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;

  // Each wait outside the inbox stands in this queue until the seed picks it.
  const waits: (() => void)[] = [];
  let started = false;
  const turn = (): Promise<void> => (started ? new Promise((go) => { waits.push(go); }) : Promise.resolve());

  const files = new Set<string>();
  const blobs = new MemoryBlobs();
  const put = blobs.put.bind(blobs);
  blobs.put = async (key, bytes, type) => { await turn(); if (started && next() < 0.05) throw new Error('the store is down'); files.add(key); return put(key, bytes, type); };
  blobs.delete = async (key) => { files.delete(key); };
  const store = new MemoryStorage();
  let refuseAt = 0;
  let writes = 0;
  let inside = false;
  // One call to the storage counts once, also where it calls another of its own methods.
  const order: string[] = [];
  const guard = <A extends unknown[]>(what: string, write: (...args: A) => void) => (...args: A): void => {
    if (inside) return write(...args);
    if (started) order.push(`${what} ${String(args[0])} ${what === 'index' ? '' : String(args[1])}`);
    if (started && ++writes === refuseAt) throw new Error('the storage is full');
    inside = true;
    try { write(...args); } finally { inside = false; }
  };
  store.put = guard('put', store.put.bind(store)) as typeof store.put;
  store.delete = guard('delete', store.delete.bind(store));
  store.index = guard('index', store.index.bind(store));

  // A capability that looks something up before the commit, and records what each commit got of it.
  const got: string[] = [];
  const looks = {
    needs: () => 'none', check: () => {}, decide: () => ({ values: {} }), redact: (_: string, v: unknown) => v, describe: () => undefined, revoke: () => {},
    prepare: async (input: NewCard) => { await turn(); return `looked up ${input.title}`; },
    fields: (card: Card, post?: { prepared: unknown }) => { if (post && started) got.push(`${card.title}: ${String(post.prepared ?? 'nothing')}`); return []; },
  } as unknown as Capability;
  let now = NOW;
  const inbox = new Inbox(store, () => now++, blobs, {
    capabilities: [looks], uploadLimitBytes: 9 * MIN_FILE_CHARGE, ...(chance(0.1) ? { storageLimitBytes: 3 * MAX_CARD_BYTES } : {}),
    checkDiagram: Object.assign(async (source: string) => { await turn(); return source === 'bad' ? 'no such diagram' : undefined; }, { version: '1' }),
    fetch: (async () => { await turn(); return new Response(null, { headers: { 'content-type': 'image/png' } }); }) as typeof fetch,
  });

  const given = (): NewAttachment => pick<() => NewAttachment>([
    () => ({ src: `data:image/png;base64,${Buffer.from(String(next())).toString('base64')}`, name: 'new.png' }),
    () => ({ src: `data:image/png;base64,${Buffer.from(String(next())).toString('base64')}`, name: 'new.png' }),
    () => { const kept = pick(store.get<Card>('cards', 'c1')?.attachments ?? [undefined]); return kept?.id ? { src: '', ref: kept } : { src: 'https://example.com/a.png' }; },
    () => ({ src: 'https://example.com/unnamed' }),
    () => (chance(0.3) ? { src: 'nowhere' } : { src: 'https://example.com/b.pdf', name: 'b.pdf' }),
    () => (chance(0.3) ? { src: 'data:image/png;base64,AAAA', type: 'image/png' } : { src: 'https://example.com/a.png' }),
  ])();
  const card = (n: number): NewCard => ({
    id: 'c1', agent: chance(0.07) ? 's2' : 's1', title: chance(0.07) ? ' ' : `Title ${n}`,
    ...(chance(0.4) ? { text: DIAGRAM(chance(0.2) ? 'bad' : `d${n}`) } : { text: 'old words' }),
    ...(chance(0.7) ? { attachments: Array.from({ length: Math.floor(next() * 3) }, given) } : {}),
    ...(chance(0.08) ? { priority: 'never' } : {}), ...(chance(0.08) ? { rating: 9 } : {}), ...(chance(0.08) ? { tags: 'red' as never } : {}),
    ...(chance(0.08) ? { template: { name: 'none' } } : {}), ...(chance(0.05) ? { attachments: [null] as never } : {}), ...(chance(0.05) ? { id: 'no good' } : {}),
  });
  const by = () => (chance(0.08) ? other : agent);
  const post: [string, (n: number) => Promise<unknown>] = ['post', (n) => inbox.postCardWithFiles(by(), card(n))];
  const calls: typeof post[] = [
    ...Array.from({ length: 12 }, () => post),
    ['patch', (n) => inbox.patchCardChecked(by(), 'c1', [{ old: 'old words', new: DIAGRAM(`p${n}`) }], 'text', undefined, chance(0.1) ? 's2' : 's1')],
    ['patch', (n) => inbox.patchCardChecked(agent, 'c1', [{ old: 'First', new: `Patched ${n}` }], 'title')],
    ['sync', async (n) => inbox.postCard(by(), { id: 'c1', agent: 's1', title: `Sync ${n}`, ...(chance(0.3) ? { text: DIAGRAM('sync') } : {}) })],
    ['move', async () => inbox.handOver(owner, 'c1', { to: 's2' })],
    ['answer', async () => inbox.answer('c1', { comment: 'yes', by: owner })],
    ['clear', async () => { await inbox.reset(owner); }],
  ];
  if (chance(0.8)) await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'First', text: 'old words', ...(chance(0.7) ? { attachments: [{ src: 'data:image/png;base64,AAAA', name: 'old.png' }, { src: 'https://example.com/unnamed' }] } : {}) });

  started = true;
  if (chance(0.5)) refuseAt = 1 + Math.floor(next() * 14);
  const results = Array.from({ length: 1 + Math.floor(next() * 4) }, (_, n) => {
    const [name, call] = pick(calls);
    return Promise.resolve().then(() => call(n)).then((v) => `${name} ok${(v as Card | undefined)?.version ?? ''}`, (e: Error) => `${name} ${e.message}`);
  });
  let open = true;
  const all = Promise.all(results).finally(() => { open = false; });
  while (open) {
    await new Promise(setImmediate);
    if (waits.length) waits.splice(Math.floor(next() * waits.length), 1)[0]!();
  }
  const said = await all;

  // A file's key ends in random letters, so each file gets a number in the order the inbox kept it.
  const names = new Map([...files].map((id, i) => [id, `file${i}`]));
  const plain = (text: string) => [...names].reduce((t, [id, name]) => t.replaceAll(id, name), text).replace(/(c1\.a?\d+)\.[\w-]{8,}/g, '$1.gone').replace(/"(rev|request|id)":"[0-9a-f]{12,}"/g, '"$1":"any"').replace(/"installId":"[^"]+"/, '"installId":"any"');
  const c = store.get<Card>('cards', 'c1');
  const kept = c ? `${c.agent} v${c.version} ${c.title} [${(c.attachments ?? []).map((f) => (f.id ? names.get(f.id) ?? 'gone' : f.type)).join(',')}]` : 'no card';
  const listed = (store.get<string[]>('meta', 'pending-file-deletes') ?? []).length;
  const rows = (['cards', 'answers', 'live', 'summaries', 'cleared', 'meta', 'outbox'] as const).map((of) => `${of}: ${JSON.stringify(store.list(of))}`);
  return {
    ended: plain([...said, kept, `${files.size} files, ${inbox.uploads().used / MIN_FILE_CHARGE} charged, ${listed} to delete`, ...got].join(' | ')),
    rows: plain([...rows, ...order].join('\n')),
  };
}

describe('posts and patches that start together, with and without a refused write', () => {
  it('end as they did before a commit took one prepared value', async () => {
    const now: Record<string, string> = {};
    for (const seed of Object.keys(ENDED)) now[seed] = (await run(Number(seed))).ended;
    assert.deepEqual(now, ENDED);
  });
});

describe('a post with more than one fault', () => {
  /** An inbox with a capability that refuses a card titled "needs a machine", and that says when it looks a card up. */
  const setup = () => {
    const looked: string[] = [];
    const cap = {
      needs: (input: NewCard) => (input.title === 'needs a machine' ? { machine: 'carrier', refusal: 'no such machine' } : 'none'),
      check: () => {}, decide: () => ({ values: {} }), redact: (_: string, v: unknown) => v, describe: () => undefined, revoke: () => {}, fields: () => [],
      prepare: async (input: NewCard) => { looked.push(String(input.title)); },
    } as unknown as Capability;
    const inbox = new Inbox(new MemoryStorage(), () => NOW, new MemoryBlobs(), {
      capabilities: [cap], checkDiagram: Object.assign(async () => 'no such diagram', { version: '1' }),
    });
    return { looked, post: (title: string, more: Partial<NewCard>) => inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title, ...more }) };
  };
  const tooMany = Array.from({ length: 11 }, () => ({ src: 'https://example.com/a.png' }));

  it('hears that its machine is missing before the inbox looks anything up', async () => {
    const { looked, post } = setup();
    await assert.rejects(post('needs a machine', { text: DIAGRAM('bad'), attachments: tooMany }), /no such machine/);
    assert.deepEqual(looked, []);
  });

  it('hears of a diagram that does not parse before it hears of too many attachments', async () => {
    const { looked, post } = setup();
    await assert.rejects(post('q', { text: DIAGRAM('bad'), attachments: tooMany }), /no such diagram/);
    assert.deepEqual(looked, ['q']);
    await assert.rejects(post('q', { attachments: tooMany }), /at most \d+ attachments/);
  });
});
