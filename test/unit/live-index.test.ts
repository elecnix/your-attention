// The live index (#327): an answer still found, a deadline still fired, and neither reading the inbox's history. The
// counting storage is why this file exists: a test that only checks the answer arrives would pass while the server did
// work for every card it ever kept.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage, type Collection, type SearchHit, type Storage } from '../../src/core/storage.ts';
import type { Answer, Card } from '../../src/core/types.ts';

/** Storage that counts what it hands over: the rows each read returned, and the writes it took. The row count is the
 * measurement, because a `list` of four thousand cards costs the same one call as a `get` and four thousand times the
 * work. */
class CountingStorage implements Storage {
  readonly inner: MemoryStorage;
  reads = 0;
  calls = 0;
  writes = 0;

  constructor(inner = new MemoryStorage()) { this.inner = inner; }

  /** Forget the counts, so one operation can be measured. */
  reset(): void { this.reads = 0; this.calls = 0; this.writes = 0; }

  get<T>(c: Collection, id: string): T | undefined { this.calls++; const v = this.inner.get<T>(c, id); if (v !== undefined) this.reads++; return v; }
  put<T>(c: Collection, id: string, value: T): void { this.writes++; this.inner.put(c, id, value); }
  delete(c: Collection, id: string): void { this.writes++; this.inner.delete(c, id); }
  list<T>(c: Collection): T[] { this.calls++; const rows = this.inner.list<T>(c); this.reads += rows.length; return rows; }
  first<T>(c: Collection, n: number): T[] { this.calls++; const rows = this.inner.first<T>(c, n); this.reads += rows.length; return rows; }
  count(c: Collection): number { return this.inner.count(c); }
  index(id: string, text: string): void { this.inner.index(id, text); }
  search(query: string, limit: number): SearchHit[] { return this.inner.search(query, limit); }
  bytes(): number { return this.inner.bytes(); }
  listOf<T>(collection: string): T[] { return this.inner.list<T>(collection as Collection); }
  close(): void {}
}

const owner = { token: 'to', role: 'owner' as const };

/** The card and answer rows an answered and acknowledged card leaves, which the history below copies. */
async function template(): Promise<{ card: Card; answer: Answer }> {
  const inbox = new Inbox(new MemoryStorage(), () => 1_000_000);
  const card = inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'h0', agent: 'gone', title: 'A card the person cleared', text: 'x'.repeat(2_000) });
  await inbox.answer(card.id, { values: { pick: 'a' }, by: owner });
  inbox.ack({ token: 'ta', role: 'agent' }, card.id);
  const stored = inbox['store'];
  return { card: stored.get<Card>('cards', card.id)!, answer: stored.get<Answer>('answers', card.id)! };
}

/** A store an inbox kept for a while: `n` cards the person answered, acknowledged and cleared. `history` writes them
 * without a summary or a live row, which is what clearing a card leaves, and no `live-index` marker, so the first Inbox
 * that opens this store migrates it. */
async function history(n: number): Promise<{ store: CountingStorage; card: Card; answer: Answer }> {
  const { card, answer } = await template();
  const store = new CountingStorage();
  for (let i = 0; i < n; i++) {
    store.inner.put('cards', `h${i}`, { ...card, id: `h${i}`, agent: 'gone', archivedAt: 900_000 } satisfies Card);
    store.inner.put('answers', `h${i}`, { ...answer, card: `h${i}` } satisfies Answer);
    store.inner.put('cleared', `h${i}`, { id: `h${i}`, archivedAt: 900_000 });
  }
  return { store, card, answer };
}

describe('the live index', () => {
  it('finds the one answer that still waits, at four thousand stored cards', async () => {
    const { store } = await history(4_000);
    const inbox = new Inbox(store, () => 2_000_000, new MemoryBlobs());
    inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'waiting', agent: 's1', title: 'Which one?' });
    await inbox.answer('waiting', { values: { pick: 'a' }, by: owner });
    // The person answered while no session listened, so the answer is a dead letter until one connects.
    assert.equal(inbox.deadLetters().length, 1, 'the answer waits for a session');
    const events: { type: string; card?: { id: string } }[] = [];
    store.reset();
    inbox.connect({ token: 'ta', role: 'agent' }, 's1', (ev) => events.push(ev as { type: string; card?: { id: string } }));
    assert.ok(events.some((e) => e.type === 'answer' && e.card?.id === 'waiting'), `the answer reached no stream: ${events.map((e) => e.type).join(', ')}`);
    // Four thousand cards, and a connection costs the rows of the answers that wait, not of the history.
    assert.ok(store.reads < 100, `a connection read ${store.reads} rows at 4,000 stored cards`);
    assert.equal(inbox.deadLetters().length, 0, 'the answer waits for nobody now');
  });

  it('fires the earliest deadline whether the earliest card came first or last', async () => {
    for (const earliest of ['first', 'last'] as const) {
      const { store } = await history(4_000);
      let clock = 2_000_000;
      const inbox = new Inbox(store, () => clock, new MemoryBlobs());
      const end = clock + 60_000;
      const ids = Array.from({ length: 4_000 }, (_, i) => `e${i}`);
      ids.forEach((id, i) => {
        const at = earliest === 'first' ? (i === 0 ? end : end + i * 60_000) : (i === ids.length - 1 ? end : end + (i + 1) * 60_000);
        inbox.postCard({ token: 'ta', role: 'agent' }, { id, agent: 's1', title: `card ${i}`, expiresAt: at });
      });
      store.reset();
      const armed = inbox.nextDeadline();
      assert.equal(armed, end, `the earliest card came ${earliest}, and the alarm was armed for ${armed}`);
      // Four thousand expiries are four thousand live rows, which is the work the alarm has; the four thousand cleared
      // cards beside them cost nothing. The row per deadline also replaces the read of each card's answer.
      assert.ok(store.reads <= 8_200, `arming the alarm read ${store.reads} rows for 4,000 live deadlines and 4,000 cards of history`);
      // The alarm's own sweep, at that moment: the earliest card closes and the others wait.
      clock = end;
      inbox.sweep();
      assert.deepEqual(inbox.getCard(ids[earliest === 'first' ? 0 : ids.length - 1]!).closed?.kind, 'expired');
    }
  });

  it('reads the same number of rows at a hundred cards as at four thousand', async () => {
    const work = async (n: number) => {
      const { store } = await history(n);
      const inbox = new Inbox(store, () => 2_000_000, new MemoryBlobs());
      const rows: Record<string, number> = {};
      const measure = async (name: string, run: () => unknown) => { store.reset(); await run(); rows[name] = store.reads; };
      inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'live', agent: 's1', title: 'Which one?' });
      inbox.postCard({ token: 'tb', role: 'agent' }, { id: 'late', agent: 's2', title: 'Later', expiresAt: 3_000_000 });
      await measure('state', () => inbox.summaryState());
      await measure('connect', () => inbox.connect({ token: 'ta', role: 'agent' }, 's1', () => {}));
      await measure('answer', () => inbox.answer('live', { values: { pick: 'a' }, by: owner }));
      await measure('ack', () => inbox.ack({ token: 'ta', role: 'agent' }, 'live'));
      await measure('post', () => inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'next', agent: 's1', title: 'Another' }));
      await measure('deadline', () => inbox.nextDeadline());
      await measure('purge', () => inbox.purge());
      return rows;
    };
    const small = await work(100);
    const big = await work(4_000);
    for (const [name, rows] of Object.entries(big)) {
      assert.ok(rows <= (small[name] ?? 0) + 10, `${name} read ${rows} rows at 4,000 cards, and ${small[name]} at 100`);
    }
    console.log(`rows read at 100 cards: ${JSON.stringify(small)}`);
    console.log(`rows read at 4,000 cards: ${JSON.stringify(big)}`);
  });

  it('builds the index for a store that predates it, and keeps it across a restart', async () => {
    const { store } = await history(500);
    // An answer that was waiting when the inbox stopped, written before any Inbox built the index.
    const { card, answer } = await template();
    store.inner.put('cards', 'old', { ...card, id: 'old', agent: 's1' } satisfies Card);
    store.inner.put('answers', 'old', { ...answer, card: 'old', deliveredAt: null, readAt: null } satisfies Answer);
    store.inner.put('cards', 'soon', { ...card, id: 'soon', agent: 's2', expiresAt: 2_100_000 } satisfies Card);
    assert.equal(store.inner.list('live').length, 0, 'the store holds no index yet');
    const first = new Inbox(store, () => 2_000_000, new MemoryBlobs());
    assert.equal(store.inner.list('live').length, 2, 'the migration built a row for the waiting answer and the deadline');
    assert.equal(first.nextDeadline(), 2_100_000);
    const events: { type: string }[] = [];
    first.connect({ token: 'ta', role: 'agent' }, 's1', (ev) => events.push(ev));
    assert.ok(events.some((e) => e.type === 'answer'), 'the migrated index found the answer that waited');
    // A restart reads the rows it left, and writes none of them again.
    store.reset();
    const second = new Inbox(store, () => 2_000_000, new MemoryBlobs());
    assert.equal(store.inner.list('live').length, 2, 'the index survived the restart');
    assert.equal(second.nextDeadline(), 2_100_000);
    assert.ok(store.writes < 20, `a restart wrote ${store.writes} documents`);
  });

  it('drops a card from the index when its answer is acknowledged', async () => {
    const store = new CountingStorage();
    const inbox = new Inbox(store, () => 2_000_000, new MemoryBlobs());
    inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'c1', agent: 's1', title: 'Which one?' });
    await inbox.answer('c1', { values: { pick: 'a' }, by: owner });
    assert.equal(store.inner.get<{ pending?: true }>('live', 'c1')?.pending, true, 'the unanswered card waits in the index');
    inbox.connect({ token: 'ta', role: 'agent' }, 's1', () => {});
    assert.equal(store.inner.get<{ unread?: true }>('live', 'c1')?.unread, true, 'a delivered answer waits for its acknowledgment');
    inbox.ack({ token: 'ta', role: 'agent' }, 'c1');
    assert.equal(store.inner.get('live', 'c1'), undefined, 'the acknowledged answer left the index');
  });
});
