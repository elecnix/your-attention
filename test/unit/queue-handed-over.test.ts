// A card the person hands to another agent moves to that agent, which receives the answer. The person is done with it, so
// the queue draws it with the cards they are done with rather than with the ones that wait, and the page never moves to it
// on its own. A card that changed hands because its agent retired still waits for the person, so the rule reads the move.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { summarize } from '../../src/core/summary.ts';
import type { Card, CardState, Reassignment } from '../../src/core/types.ts';
import { buildQueue, drawnCards, handedOver, waitingIds, withMoves, type InboxState } from '../../web/queue.js';

const card = (id: string, ...moves: Reassignment[]): Card => ({ id, agent: 'a', kind: 'ask', title: `Card ${id}`, text: 'Pick one.', priority: 'now', deliver: 'stream', version: 1, createdAt: id.charCodeAt(0), updatedAt: 1, replies: [], ...(moves.length ? { reassignedFrom: moves } : {}) });
const byPerson: Reassignment = { from: 'a', to: 'b', at: 5, why: 'the person handed it over', by: 'person' };
const byRetirement: Reassignment = { from: 'a', to: 'b', at: 5, why: 'a retired', noticeSentAt: 6 };

function state(cards: Card[], states: Record<string, CardState>): InboxState {
  return { cards: cards.map((c) => summarize(c, undefined)), answers: {}, presence: {}, states };
}

describe('a card the person handed to another agent', () => {
  it('leaves the cards that wait and joins the cards the person is done with', () => {
    const live = state([card('a', byPerson), card('b')], { a: 'open', b: 'open' });
    const q = buildQueue(live, 'none', []);
    assert.deepEqual(q.order.map((c) => c.id), ['b']);
    assert.deepEqual(q.pending.map((c) => c.id), ['b']);
    assert.deepEqual(q.sent.map((c) => c.id), ['a']);
    // It is still drawn, so a search counts it: the person can open it from the list and read the move.
    assert.equal(drawnCards(q), 2);
    assert.deepEqual([...waitingIds(live)], ['b']);
  });

  it('waits for the person again as soon as the answer, the close or a retirement changes its state', () => {
    const live = state([card('a', byPerson), card('c', byPerson), card('d', byPerson)], { a: 'orphaned', c: 'closed', d: 'answered' });
    const q = buildQueue(live, 'none', []);
    // No living agent holds it, so it waits on the person; the other two keep the places their states give them, and the
    // answer the person gave the card they handed over waits in the outbox for the agent that took it.
    assert.deepEqual(q.order.map((c) => c.id), ['a']);
    assert.deepEqual(q.sent.map((c) => c.id), ['c']);
    assert.deepEqual(q.outbox.map((c) => c.id), ['d']);
    assert.equal(handedOver(live.cards.find((c) => c.id === 'a')!, live), false);
  });

  it('stays out of the waiting cards when a retirement hands it to a running ancestor', () => {
    // The retirement appends a move of its own with no `by`, and the card still reads open, so only the person's earlier move
    // says the card is theirs no longer. An agent holds it either way, and that agent answers the person.
    const live = state([card('a', byPerson, byRetirement), card('b')], { a: 'open', b: 'open' });
    const q = buildQueue(live, 'none', []);
    assert.deepEqual(q.order.map((c) => c.id), ['b']);
    assert.deepEqual(q.pending.map((c) => c.id), ['b']);
    assert.deepEqual(q.sent.map((c) => c.id), ['a']);
    assert.deepEqual([...waitingIds(live)], ['b']);
  });

  it('waits for the person again once a retirement leaves no agent alive to answer', () => {
    // Nothing above the agent that took the card runs, so the card is `orphaned` and its answer waits in the dead-letter queue.
    const live = state([card('a', byPerson, byRetirement), card('b')], { a: 'orphaned', b: 'open' });
    assert.deepEqual(buildQueue(live, 'none', []).order.map((c) => c.id), ['a', 'b']);
    assert.equal(handedOver(live.cards[0]!, live), false);
  });

  it('keeps the card a retirement moved in the queue, because it still waits for the person', () => {
    const live = state([card('a', byRetirement), card('b')], { a: 'open', b: 'open' });
    const q = buildQueue(live, 'none', []);
    assert.deepEqual(q.order.map((c) => c.id), ['a', 'b']);
    assert.deepEqual(q.sent, []);
    assert.equal(handedOver(live.cards[0]!, live), false);
  });

  it('keeps its move when a state read answers from before the hand-over', () => {
    // A read that started before the move answers without `lastPersonMove`, and the page's own copy holds the card out until
    // a state carries the move: the field never goes away once written, so a card without it came from before the move.
    const before = state([card('a'), card('b')], { a: 'open', b: 'open' });
    const read = withMoves(before, { a: { agent: 'claude:lead', move: byPerson } });
    assert.deepEqual(buildQueue(read, 'none', []).sent.map((c) => c.id), ['a']);
    assert.equal(read.cards[0]!.agent, 'claude:lead');
    // A state carrying that same move needs no copy, and the page keeps the inbox's own words for the card.
    const after = state([card('a', byPerson), card('b')], { a: 'open', b: 'open' });
    assert.deepEqual(withMoves(after, { a: { agent: 'someone else', move: byPerson } }).cards[0], after.cards[0]);
    // A state carrying an older move is behind, which a read from between two hand-overs does: the page's newer move wins.
    const between = state([card('a', { ...byPerson, at: 2, to: 'first' })], { a: 'open' });
    const newer = { from: 'first', to: 'second', at: 9, why: 'the person handed it over', by: 'person' as const };
    const drawn = withMoves(between, { a: { agent: 'second', move: newer } }).cards[0]!;
    assert.equal(drawn.agent, 'second');
    assert.equal(drawn.lastPersonMove?.at, 9);
  });

  it('reopens a card the inbox had orphaned when the page folds a hand-over in', () => {
    // The read that reaches the page can say `orphaned`, which waits for the person. A hand-over puts an agent back on the
    // card, so the fold carries the state the move implies and the card takes its place in Sent.
    const stale = state([card('a'), card('b')], { a: 'orphaned', b: 'open' });
    const read = withMoves(stale, { a: { agent: 'claude:lead', move: byPerson } });
    assert.deepEqual(buildQueue(read, 'none', []).sent.map((c) => c.id), ['a']);
    assert.deepEqual(buildQueue(read, 'none', []).order.map((c) => c.id), ['b']);
    // A card an extension checks, or holds, stays in that check: the hand-over does not decide those.
    for (const reads of ['in-triage', 'held'] as const) {
      const checking = withMoves(state([card('a')], { a: reads }), { a: { agent: 'claude:lead', move: byPerson } });
      assert.equal(checking.states['a'], reads);
    }
  });

  it('takes the place its move gives it among the cards the person is done with, newest first', () => {
    const older: Reassignment = { ...byPerson, at: 2 };
    const newer: Reassignment = { ...byPerson, at: 9 };
    const q = buildQueue(state([card('a', older), card('b', newer)], { a: 'open', b: 'open' }), 'none', []);
    assert.deepEqual(q.sent.map((c) => c.id), ['b', 'a']);
  });
});
