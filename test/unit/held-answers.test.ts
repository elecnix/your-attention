// An answer no session will read keeps its place in the outbox, marked as such, and the owner clears it: the broom, or
// `POST /v1/archive` with `held`. A coordinating agent cannot close a card that changed hands, and the refusal says
// who can (issue #625).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HELD_CLEARED_REASON, InboxError, ORPHAN_MS, PRESENCE_GRACE_MS } from '../../src/core/inbox.ts';
import { BROOM_STATES, broomTip, buildQueue, outboxMark } from '../../web/queue.js';
import { httpInbox, setup } from './fixture.ts';

/** Card c1 from run-1, answered after its session has been gone an hour, so the inbox holds the answer. */
async function heldAnswer(series?: string) {
  const s = setup();
  s.inbox.postCard(s.agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?', ...(series ? { series } : {}) });
  s.inbox.connect(s.agent, 'run-1', () => {})();
  s.clock.advance(ORPHAN_MS + PRESENCE_GRACE_MS + 1);
  s.inbox.sweep();
  await s.inbox.answer('c1', { comment: 'The slow CI one.' });
  return s;
}

describe('an answer nobody will read', () => {
  it('stays in the outbox with the not-connected icon, and a tip that names who can still take it', async () => {
    const { inbox } = await heldAnswer('friction-report');
    const state = inbox.summaryState();
    assert.equal(state.states['c1'], 'answered');
    const card = state.cards.find((c) => c.id === 'c1');
    assert.deepEqual(outboxMark(card, state), ['not-connected', 'No session is waiting for this answer. A later run of its series or a claim can still take it.']);
  });

  it('drops the sentence about a series for a card posted without one', async () => {
    const { inbox } = await heldAnswer();
    const state = inbox.summaryState();
    assert.deepEqual(outboxMark(state.cards.find((c) => c.id === 'c1'), state), ['not-connected', 'No session is waiting for this answer.']);
  });

  it('keeps the saved icon for an answer that still waits for its session', async () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?' });
    inbox.connect(agent, 'run-1', () => {})();
    clock.advance(1000);
    await inbox.answer('c1', { comment: 'The slow CI one.' });
    const state = inbox.summaryState();
    assert.equal(outboxMark(state.cards.find((c) => c.id === 'c1'), state), undefined);
    // A row the state no longer has reads no mark rather than throwing.
    assert.equal(outboxMark(undefined, state), undefined);
  });
});

describe('the broom', () => {
  it('sends held with the states it clears, and its tip counts both', () => {
    assert.deepEqual(BROOM_STATES, ['read', 'closed', 'held']);
    assert.equal(broomTip(12, 59), 'Clear 12 read or closed cards and 59 answers nobody will read');
    assert.equal(broomTip(1, 1), 'Clear 1 read or closed card and 1 answer nobody will read');
    assert.equal(broomTip(3, 0), 'Clear 3 read or closed cards');
    assert.equal(broomTip(0, 2), 'Clear 2 answers nobody will read');
    // Messages count apart from cards: the ones nobody will read, and the ones the owner forwarded or handled.
    assert.equal(broomTip(0, 0, 0, 2), 'Clear 2 forwarded or handled messages');
    assert.equal(broomTip(0, 0), 'Nothing to clear');
    assert.equal(broomTip(0, 0, 1, 0), 'Clear 1 message nobody will read');
    assert.equal(broomTip(1, 1, 1, 2), 'Clear 1 read or closed card, 2 forwarded or handled messages, 1 answer nobody will read and 1 message nobody will read');
  });

  it('counts no card that triage holds, which waits for the person and which the archive leaves', async () => {
    const { inbox, owner, agent } = await heldAnswer();
    const store = (inbox as unknown as { store: { put: (t: string, k: string, v: unknown) => void } }).store;
    const triaged = inbox.postCard(agent, { id: 'c4', agent: 'run-4', title: 'Held by triage' });
    store.put('cards', 'c4', { ...triaged, triage: { state: 'held', by: 'triage', reason: 'Wait for the goal.', at: 1 } });
    const state = inbox.summaryState();
    assert.equal(state.states['c4'], 'held');
    const queue = buildQueue(state, 'none');
    assert.deepEqual(queue.clearable.map((c: { id: string }) => c.id), []);
    assert.deepEqual(queue.held.map((c: { id: string }) => c.id), ['c1']);
    assert.deepEqual(inbox.archive(owner, ['read', 'closed', 'held']), { archived: 1 });
    assert.equal(inbox.getCard('c4').closed, undefined);
    assert.equal(inbox.getCard('c4').archivedAt, undefined);
  });

  it('closes a held answer as cleared, takes it off the dead-letter list, and the clearing is final', async () => {
    const { inbox, agent, owner } = await heldAnswer('friction-report');
    assert.deepEqual(inbox.deadLetters().map((d) => d.card.id), ['c1']);
    assert.deepEqual(inbox.archive(owner, ['read', 'closed', 'held']), { archived: 1 });
    const card = inbox.getCard('c1');
    assert.equal(card.closed?.kind, 'cleared');
    assert.equal(card.closed?.outcome, HELD_CLEARED_REASON);
    assert.equal(HELD_CLEARED_REASON, 'no session read the answer');
    assert.equal(typeof card.archivedAt, 'number');
    assert.deepEqual(inbox.deadLetters(), []);
    // The next run of the series takes nothing: the person cleared it.
    inbox.connect(agent, 'run-2', () => {}, 'i2', { series: 'friction-report' });
    assert.equal(inbox.getCard('c1').agent, 'run-1');
  });

  it('leaves an orphaned card with no answer, an answer that still waits, and a card triage holds', async () => {
    const { inbox, agent, owner, clock } = await heldAnswer();
    inbox.postCard(agent, { id: 'c2', agent: 'run-1', title: 'Nobody answered this one' });
    clock.advance(ORPHAN_MS + 1);
    inbox.postCard(agent, { id: 'c3', agent: 'run-3', title: 'Answered just now' });
    inbox.connect(agent, 'run-3', () => {})();
    await inbox.answer('c3', { comment: 'Soon.' });
    assert.equal(inbox.state().states['c2'], 'orphaned');
    assert.deepEqual(inbox.archive(owner, ['held']), { archived: 1 });
    assert.equal(inbox.getCard('c2').closed, undefined);
    assert.equal(inbox.getCard('c3').closed, undefined);
  });
});

describe('POST /v1/archive with held', () => {
  it('clears held answers for the owner token and refuses an agent token', async () => {
    const { inbox, call, post, owner, agentA } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 'run-1', title: 'Which finding first?' });
    // The fixture's clock stands still, so the session that never connected reads gone once the card is old enough.
    const card = inbox.getCard('c1');
    (inbox as unknown as { store: { put: (t: string, k: string, v: unknown) => void } }).store.put('cards', 'c1', { ...card, createdAt: -ORPHAN_MS * 2, updatedAt: -ORPHAN_MS * 2 });
    await inbox.answer('c1', { comment: 'The slow CI one.' });
    assert.ok(inbox.cardDetail('c1', true).answer?.held);
    const refused = await call('POST', '/v1/archive', { token: agentA, body: { states: ['held'] } });
    assert.equal(refused.status, 403);
    const res = await call('POST', '/v1/archive', { token: owner, body: { states: ['held'] } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { archived: 1 });
  });
});

describe('card_close on a card that changed hands', () => {
  it('still refuses the session that lost it, and names who can clear it', () => {
    const { inbox, agent, owner, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?' });
    connect('first-mate');
    inbox.reassign(owner, 'c1', { to: 'first-mate', why: 'run-1 retired' });
    assert.throws(() => inbox.close(agent, 'c1', 'resolved', 'done', false, 'run-1'), (e: unknown) =>
      e instanceof InboxError && e.status === 403
      && e.message === 'card c1 belongs to first-mate now: it changed hands, and a session that no longer holds it cannot close it. The person clears it from the outbox, or the owner runs `your-attention archive --states held`');
  });
});
