// The purge deletes the same cards as it did at commit 8826e734, before it listed the files of the cards it deletes.
//
// Each seed makes one store, and the fixture holds the cards that commit deleted from it, pass by pass. Never make the
// fixture again from the code of today to turn this test green: a store that differs is a purge that deletes other cards.
//
// Which cards go to make room depends on the bytes stored. So the test writes each row itself, in the shape that commit
// stored, and a field that a card gets later changes no result here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryStorage, type Collection } from '../../src/core/storage.ts';

const DAY = 24 * 60 * 60 * 1000;
const START = 1_800_000_000_000;
/** The bytes of the rows an inbox keeps about itself, beside its cards and its count of the bytes uploaded. */
const OWN_ROWS = 175;
/** What the inbox counts for each small file. */
const FILE_BYTES = 64 * 1024;
const HELD = 'No session will take this answer: its session has not been connected for an hour, so the inbox keeps the answer for whichever session takes the card.';

/** For each seed, the numbers of the cards that went, with a bar after each pass: `0-3|5|` is four, then one, then none. */
const DELETED = JSON.parse(readFileSync(new URL('purge-same-cards.json', import.meta.url), 'utf8')) as Record<string, string>;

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

type Made = { at: number; text: number; files: number; answer?: { image: boolean; heldAt?: number }; clearedAt?: number };
const picture = (id: string) => ({ id: `${id}.0123456789ab`, name: 'a.png', type: 'image/png', size: 3 });

/** The rows of one card as 8826e734 stored them, and the text its search kept. */
function rowsOf(id: string, { at, text, files, answer, clearedAt }: Made): { rows: [Collection, object][]; search: string } {
  const words = 'x'.repeat(text);
  const held = answer?.heldAt === undefined ? {} : { held: { at: answer.heldAt, why: HELD } };
  const receipt = { savedAt: at, deliveredAt: null, readAt: null, forcedAt: null };
  const rows: [Collection, object][] = [
    ['cards', {
      id, agent: 's1', token: 'ta', kind: 'ask', title: 'q', text: words,
      ...(files ? { attachments: Array.from({ length: files }, (_, i) => picture(`${id}.${i}`)) } : {}),
      priority: 'soon', triage: { state: 'skipped', reason: 'No triage extension was connected.', at }, pushed: true, deliver: 'stream',
      version: 1, createdAt: at, updatedAt: at, replies: [], ...(clearedAt === undefined ? {} : { archivedAt: clearedAt }),
    }],
    ['live', { id, agent: 's1', token: 'ta', ...(answer ? { to: 's1', pending: true, unread: true } : {}), waiting: true }],
  ];
  if (answer) {
    rows.push(['answers', {
      card: id, version: 1, values: {}, comment: 'c', ...(answer.image ? { images: [picture(`${id}.a0`)] } : {}),
      delivery: 'default', ...receipt, previous: [], ...held,
    }]);
  }
  if (clearedAt !== undefined) rows.push(['cleared', { id, archivedAt: clearedAt }]);
  else {
    rows.push(['summaries', {
      id, agent: 's1', kind: 'ask', title: 'q', priority: 'soon', deliver: 'stream', version: 1, createdAt: at, updatedAt: at,
      triage: { state: 'skipped' }, ...(text ? { preview: words.slice(0, 300) } : {}),
      ...(answer ? { answer: { version: 1, ...receipt, ...held } } : {}), rev: '0123456789ab',
    }]);
  }
  return { rows, search: ['q', ...(text ? [words] : []), ...Array.from({ length: files }, () => 'a.png'), ...(answer ? ['c'] : [])].join('\n') };
}

/** The cards of one seed: some with files, some answered, some cleared, and posted over a few seconds or many days. */
function cardsOf(chance: (x: number) => boolean, below: (x: number) => number): { cards: Made[]; end: number } {
  const cards: Made[] = [];
  let now = START;
  const count = chance(0.15) ? 95 + below(20) : 2 + below(12);
  const gap = chance(0.5) ? 3 * DAY : 1_000;
  for (let i = 0; i < count; i++) {
    const card: Made = { at: now, text: below(3_000), files: chance(0.6) ? 1 + below(3) : 0 };
    cards.push(card);
    if (chance(0.4)) {
      card.answer = { image: chance(0.5) };
      // An answer looks at the ones before it, and holds each that has waited for more than an hour.
      for (const c of cards) if (c.answer && c.answer.heldAt === undefined && now - c.at > 3_600_000) c.answer.heldAt = now;
    }
    if (chance(0.15)) for (const c of cards) if (c.answer && c.clearedAt === undefined) c.clearedAt = now;
    now += below(gap);
  }
  return { cards, end: now };
}

/** Three passes over the store of one seed, as the fixture writes them. */
async function deleted(seed: number): Promise<string> {
  const r = random(seed * 31 + 7);
  const chance = (x: number) => r() < x;
  const below = (x: number) => Math.floor(r() * x);
  const { cards, end } = cardsOf(chance, below);
  const all = cards.map((card, i) => rowsOf(`c${i}`, card));
  const files = cards.reduce((n, c) => n + c.files + (c.answer?.image ? 1 : 0), 0);
  const ownRows = OWN_ROWS + (files ? `${files * FILE_BYTES}`.length : 0);
  const size = ownRows + all.reduce((n, { rows, search }) => n + search.length + rows.reduce((m, [, row]) => m + JSON.stringify(row).length, 0), 0);
  const limit = chance(0.6) ? Math.floor((size * (0.5 + r())) / 0.8) : undefined;
  let now = chance(0.5) ? end + below(40) * DAY : end;
  const store = new MemoryStorage();
  const inbox = new Inbox(store, () => now, { put: async () => {}, get: async () => undefined, delete: async () => {} }, { storageLimitBytes: limit });
  // The rows an inbox writes about itself as it starts may change, so they count here as they did then.
  const bytes = store.bytes.bind(store);
  const own = bytes();
  store.bytes = () => bytes() - own + ownRows;
  for (const [i, { rows, search }] of all.entries()) {
    for (const [collection, row] of rows) store.put(collection, `c${i}`, row);
    store.index(`c${i}`, search);
  }
  const here = () => new Set(store.list<{ id: string }>('cards').map((c) => Number(c.id.slice(1))));
  let passes = '';
  for (let pass = 0; pass < 3; pass++) {
    const before = here();
    await inbox.purge();
    const after = here();
    passes += `${ranges([...before].filter((n) => !after.has(n)))}|`;
    now += below(3) * 60_000;
  }
  return passes;
}

/** Numbers in order, with each run of neighbors as its two ends: `0-3,7`. */
function ranges(numbers: number[]): string {
  const runs: [number, number][] = [];
  for (const n of numbers) {
    const last = runs.at(-1);
    if (last && n === last[1] + 1) last[1] = n;
    else runs.push([n, n]);
  }
  return runs.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join();
}

describe('the purge of random stores', () => {
  it('deletes the cards it deleted before it listed their files, in the same passes', async () => {
    const differ: string[] = [];
    for (const [seed, before] of Object.entries(DELETED)) {
      const now = await deleted(Number(seed));
      if (now !== before) differ.push(`seed ${seed}: deleted ${now} and used to delete ${before}`);
    }
    assert.deepEqual(differ, []);
  });
});
