// The live index in a hosted inbox (#327): a waiting answer is still found, a deadline still fires, and neither costs a
// read of the cards the inbox kept. The harness counts the rows its SELECT statements return, which is the measurement:
// one `list` of four thousand cards is one call and four thousand rows of work.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { call, init, openSocket, runtime } from './object-harness.ts';

/** A card and its answer as the inbox stores them, from one card answered through the routes. */
async function template(owner: string, rt: ReturnType<typeof runtime>) {
  const obj = rt.make();
  await call(obj, 'POST', '/v1/cards', owner, { id: 'template', agent: 'gone', title: 'History', text: 'x'.repeat(2_000) });
  await call(obj, 'POST', '/v1/cards/template/answer', owner, { values: { pick: 'a' } });
  await call(obj, 'POST', '/v1/cards/template/ack', owner, {});
  const rows = rt.db.prepare("SELECT collection, value FROM docs WHERE id = 'template'").all() as { collection: string; value: string }[];
  return { card: JSON.parse(rows.find((r) => r.collection === 'cards')!.value) as Record<string, unknown>, answer: JSON.parse(rows.find((r) => r.collection === 'answers')!.value) as Record<string, unknown> };
}

/** Write `n` cleared cards, and the answer and cleared row each one leaves, straight into the object's storage. This is
 * what an inbox looks like after the person worked through four thousand cards: the cards and their answers stay, and
 * the queue is empty. */
async function history(rt: ReturnType<typeof runtime>, owner: string, n: number): Promise<void> {
  const { card, answer } = await template(owner, rt);
  rt.db.prepare("DELETE FROM docs WHERE id = 'template'").run();
  const put = rt.db.prepare('INSERT INTO docs (collection, id, value) VALUES (?, ?, ?)');
  const at = Date.now() - 60_000;
  for (let i = 0; i < n; i++) {
    put.run('cards', `h${i}`, JSON.stringify({ ...card, id: `h${i}`, agent: 'gone', archivedAt: at }));
    put.run('answers', `h${i}`, JSON.stringify({ ...answer, card: `h${i}` }));
    put.run('cleared', `h${i}`, JSON.stringify({ id: `h${i}`, archivedAt: at }));
  }
}

/** An inbox with `n` cleared cards and a queue of three: an answer that no session listened for, a card that expires, and
 * a card the person answers later. */
async function seeded(n: number) {
  const rt = runtime();
  const init0 = rt.make();
  const owner = await init(init0);
  await history(rt, owner, n);
  // A new object on the same storage, as the platform wakes it: it migrates the store and builds the index.
  const obj = rt.make();
  await call(obj, 'GET', '/v1/info');
  await call(obj, 'POST', '/v1/cards', owner, { id: 'waiting', agent: 's1', title: 'Which one?' });
  await call(obj, 'POST', '/v1/cards/waiting/answer', owner, { values: { pick: 'a' } });
  await call(obj, 'POST', '/v1/cards', owner, { id: 'expiring', agent: 's2', title: 'Soon', expiresAt: Date.now() + 5_000 });
  await call(obj, 'POST', '/v1/cards', owner, { id: 'live', agent: 's3', title: 'Answer me' });
  return { rt, owner, obj };
}

/** The rows each request read. */
async function reads(rt: ReturnType<typeof runtime>, run: () => Promise<unknown>): Promise<number> {
  const before = rt.rowsRead();
  await run();
  return rt.rowsRead() - before;
}

describe('the live index of a hosted inbox', () => {
  it('delivers the answer that waited, after a hibernation, without reading the cleared cards', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const { rt, owner, obj } = await seeded(4_000);
    // The person answered while no session listened, so the answer is a dead letter until one connects.
    const letters = (await (await call(obj, 'GET', '/v1/dead-letters', owner)).json()) as { card: { id: string } }[];
    assert.deepEqual(letters.map((l) => l.card.id), ['waiting']);
    // Hibernation: a new object on the same storage and the same sockets, as the platform wakes one.
    const woken = rt.make();
    const before = rt.sockets.length;
    const rows = await reads(rt, () => openSocket(woken, 'agent=s1&instance=i1', owner));
    assert.ok(rows < 500, `a connection read ${rows} rows at 4,000 cleared cards`);
    assert.equal(rt.sockets.length, before + 1);
    const answer = (rt.sockets.at(-1)! as { events(): { type: string; card?: { id: string } }[] }).events().find((e) => e.type === 'answer');
    assert.equal(answer?.card?.id, 'waiting', 'the answer the person gave before the wake reached the session');
  });

  it('arms the alarm for the earliest expiry and closes that card, after a hibernation', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const { rt, owner, obj } = await seeded(4_000);
    const due = Date.now() + 5_000;
    const woken = rt.make();
    const rows = await reads(rt, () => call(woken, 'GET', '/v1/state', owner));
    assert.ok(rows < 200, `a state read cost ${rows} rows at 4,000 cleared cards`);
    assert.equal(rt.alarm(), due, 'the alarm is armed for the card that expires first');
    // The alarm fires at that moment, as the platform runs it.
    (t.mock.timers as unknown as { tick: (ms: number) => void }).tick(5_000);
    await woken.alarm();
    const detail = (await (await call(obj, 'GET', '/v1/cards/expiring', owner)).json()) as { card: { closed?: { kind: string } }; state: string };
    assert.equal(detail.card.closed?.kind, 'expired', 'the card whose deadline came closed');
    assert.equal(detail.state, 'closed');
  });

  it('reads the same number of rows at a hundred cleared cards as at four thousand', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const work = async (n: number) => {
      const { rt, owner, obj } = await seeded(n);
      const rows: Record<string, number> = {};
      rows['state'] = await reads(rt, () => call(obj, 'GET', '/v1/state', owner));
      rows['connect'] = await reads(rt, () => openSocket(obj, 'agent=s3&instance=i3', owner));
      rows['post'] = await reads(rt, () => call(obj, 'POST', '/v1/cards', owner, { id: 'next', agent: 's3', title: 'Another' }));
      rows['answer'] = await reads(rt, () => call(obj, 'POST', '/v1/cards/live/answer', owner, { values: { pick: 'a' } }));
      rows['ack'] = await reads(rt, () => call(obj, 'POST', '/v1/cards/live/ack', owner, {}));
      rows['alarm'] = await reads(rt, () => obj.alarm());
      return rows;
    };
    const small = await work(100);
    const big = await work(4_000);
    for (const [name, rows] of Object.entries(big)) {
      assert.ok(rows <= (small[name] ?? 0) + 20, `${name} read ${rows} rows at 4,000 cleared cards, and ${small[name]} at 100`);
    }
    console.log(`rows read at 100 cleared cards: ${JSON.stringify(small)}`);
    console.log(`rows read at 4,000 cleared cards: ${JSON.stringify(big)}`);
  });
});
