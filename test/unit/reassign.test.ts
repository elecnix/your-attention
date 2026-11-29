// A card whose agent retired changes hands: the inbox's reassign route, the notice the new holder hears, the orphaned
// card that waits on the person, and what the page says about each.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InboxError, type Caller } from '../../src/core/inbox.ts';
import type { AgentEvent, Card } from '../../src/core/types.ts';
import { presenceOf, reassignments } from '../../web/queue.js';
import { httpInbox, setup } from './fixture.ts';

const reassignedEvents = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'reassigned' }> => e.type === 'reassigned');

describe('reassigning a card whose agent retired', () => {
  it('hands the card to the new agent, keeps who had it and why, and tells the new agent once', () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    connect('claude:parent');
    const card = inbox.reassign(owner, 'c1', { to: 'claude:parent', why: 'fix-login retired' });
    assert.equal(card.agent, 'claude:parent');
    assert.equal(card.reassignedFrom?.length, 1);
    assert.equal(card.reassignedFrom?.[0]?.from, 'claude:child');
    assert.equal(card.reassignedFrom?.[0]?.to, 'claude:parent');
    assert.equal(card.reassignedFrom?.[0]?.why, 'fix-login retired');
    assert.equal(typeof card.reassignedFrom?.[0]?.at, 'number');
    const told = reassignedEvents(events);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.card.id, 'c1');
    assert.equal(told[0]?.from, 'claude:child');
    assert.equal(told[0]?.why, 'fix-login retired');
    assert.equal(told[0]?.at, card.reassignedFrom?.[0]?.at, 'the event names the move, for the acknowledgment to echo');
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('keeps the notice for an agent with no stream, and sends it when that agent connects, until the agent acknowledges it', () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.reassign(owner, 'c1', { to: 'claude:parent', why: 'fix-login retired' });
    assert.equal(reassignedEvents(events).length, 0);
    connect('claude:parent');
    assert.equal(reassignedEvents(events).length, 1);
    inbox.ackNotice(agent, 'c1', inbox.getCard('c1').reassignedFrom?.[0]?.at);
    assert.equal(typeof inbox.getCard('c1').reassignedFrom?.[0]?.noticeReadAt, 'number');
    connect('claude:parent');
    assert.equal(reassignedEvents(events).length, 1, 'a connection after the acknowledgment hears nothing new');
  });

  it('sends a notice again to the next connection when the stream it went to dropped it', () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    // A socket the platform closed but has not reported closed: the send returns, and nothing reaches the session.
    const stop = inbox.connect(agent, 'claude:parent', () => {});
    inbox.reassign(owner, 'c1', { to: 'claude:parent', why: 'fix-login retired' });
    assert.equal(typeof inbox.getCard('c1').reassignedFrom?.[0]?.noticeSentAt, 'number', 'the inbox records that it sent the notice');
    assert.equal(inbox.getCard('c1').reassignedFrom?.[0]?.noticeReadAt, undefined, 'and that no session acknowledged it');
    stop();
    // The session reconnects, and hears the notice it never received.
    connect('claude:parent');
    const told = reassignedEvents(events);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.card.id, 'c1');
  });

  it('sends a waiting notice only to the stream that connects, not again to the streams already open', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    const first: AgentEvent[] = [];
    const second: AgentEvent[] = [];
    inbox.connect(agent, 'claude:parent', (ev) => first.push(ev));
    inbox.reassign(owner, 'c1', { to: 'claude:parent', why: 'fix-login retired' });
    inbox.connect(agent, 'claude:parent', (ev) => second.push(ev));
    assert.equal(reassignedEvents(first).length, 1);
    assert.equal(reassignedEvents(second).length, 1);
  });

  it('ignores a late acknowledgment of an earlier move, so the notice of the later move still goes out', () => {
    const { inbox, agent, owner, clock, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.reassign(owner, 'c1', { to: 'claude:parent', why: 'fix-login retired' });
    const first = inbox.getCard('c1').reassignedFrom?.[0]?.at;
    clock.advance(1000);
    inbox.reassign(owner, 'c1', { to: 'claude:grandparent', why: 'parent retired' });
    // The parent's acknowledgment, retried after the second move, names the first move.
    inbox.ackNotice(agent, 'c1', first);
    assert.equal(inbox.getCard('c1').reassignedFrom?.[1]?.noticeReadAt, undefined);
    connect('claude:grandparent');
    assert.equal(reassignedEvents(events).filter((e) => e.card.agent === 'claude:grandparent').length, 1);
  });

  it('takes the acknowledgment of a notice on POST /v1/cards/<id>/ack with {notice: "reassigned"}, from the token that posted the card', async () => {
    const { inbox, call, post, owner, agentA, agentB } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 'claude:child', title: 'q' });
    await call('POST', '/v1/cards/c1/reassign', { token: owner, body: { to: 'claude:parent', why: 'x retired' } });
    const at = inbox.getCard('c1').reassignedFrom?.[0]?.at;
    assert.equal((await call('POST', '/v1/cards/c1/ack', { token: agentB, body: { notice: 'reassigned', at } })).status, 403);
    assert.equal((await call('POST', '/v1/cards/c1/ack', { token: agentA, body: { notice: 'reassigned' } })).status, 400, 'the acknowledgment names the move');
    assert.equal((await call('POST', '/v1/cards/c1/ack', { token: agentA, body: { notice: 'reassigned', at } })).status, 200);
    assert.equal(typeof inbox.getCard('c1').reassignedFrom?.[0]?.noticeReadAt, 'number');
    assert.equal(inbox.state().states['c1'], 'open', 'acknowledging the notice leaves the card waiting on the person');
  });

  it('sends the new agent an answer the retired one never received', async () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    await inbox.answer('c1', { values: { choice: 'a' } });
    inbox.reassign(owner, 'c1', { to: 'claude:parent', why: 'fix-login retired' });
    connect('claude:parent');
    assert.ok(events.some((e) => e.type === 'answer' && e.card.id === 'c1'));
  });

  it('gives the card the credential its new agent last connected with, so an ancestor paired from another machine receives it', async () => {
    const { inbox, agent, owner } = setup();
    // The ancestor runs on another machine, whose pairing gave it another agent token.
    const far: Caller = { token: 'tb', role: 'agent' };
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    await inbox.answer('c1', { values: { choice: 'a' } });
    const heard: AgentEvent[] = [];
    inbox.connect(far, 'claude:parent', (ev) => heard.push(ev));
    inbox.reassign(owner, 'c1', { to: 'claude:parent', why: 'fix-login retired' });
    assert.deepEqual(reassignedEvents(heard).map((e) => e.card.id), ['c1'], 'the notice reaches the connection of the other token');
    assert.ok(heard.some((e) => e.type === 'answer' && e.card.id === 'c1'), 'and so does the answer the retired agent never received');
    // The card now belongs to that client: its acknowledgment counts, and the client that posted the card no longer owns it.
    assert.equal(inbox.ackNotice(far, 'c1', inbox.getCard('c1').reassignedFrom?.[0]?.at).id, 'c1');
  });

  it('gives a claimed card the credential its new agent last connected with', async () => {
    const { inbox, agent, owner } = setup();
    const far: Caller = { token: 'tb', role: 'agent' };
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    await inbox.answer('c1', { values: { choice: 'a' } });
    const heard: AgentEvent[] = [];
    inbox.connect(far, 'claude:other', (ev) => heard.push(ev));
    inbox.claim(owner, 'c1', 'claude:other');
    assert.ok(heard.some((e) => e.type === 'answer' && e.card.id === 'c1'));
  });

  it('keeps the posting client on a move to an agent that never connected, and never sends a connection credential to a page', () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.connect({ token: 'tb', role: 'agent' }, 'claude:far', () => {});
    inbox.reassign(owner, 'c1', { to: 'claude:parent', why: 'fix-login retired' });
    connect('claude:parent');
    assert.equal(reassignedEvents(events).length, 1, 'with no connection on record, the card keeps the token that posted it');
    for (const p of [...Object.values(inbox.summaryState().presence), ...Object.values(inbox.state().presence)]) {
      assert.equal((p as { token?: string }).token, undefined, `the presence of ${p.agent} leaves out its token`);
    }
  });

  it('with no living ancestor, leaves the card where it is, orphaned, and says why', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.connect(agent, 'claude:child', () => {});
    const card = inbox.reassign(owner, 'c1', { to: null, why: 'fix-login retired' });
    assert.equal(card.agent, 'claude:child');
    assert.equal(card.reassignedFrom?.[0]?.to, undefined);
    const state = inbox.state();
    assert.equal(state.states['c1'], 'orphaned', 'no session reconnects for a retired agent, so the hour does not apply');
    assert.equal(inbox.summaryState().states['c1'], 'orphaned', 'the list reads it from the summary');
    // The same retirement read again changes nothing.
    assert.equal(inbox.reassign(owner, 'c1', { to: null, why: 'fix-login retired' }).reassignedFrom?.length, 1);
    // Another session takes the card, which no longer waits on the person.
    inbox.claim(owner, 'c1', 'claude:other');
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('refuses anyone but the owner, a closed card, and a card that only shows state', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'q' });
    inbox.postCard(agent, { id: 'c2', agent: 'claude:child', title: 'blocked', deliver: 'none' });
    assert.throws(() => inbox.reassign(agent, 'c1', { to: 'claude:parent', why: 'x retired' }), (e: unknown) => e instanceof InboxError && e.status === 403);
    assert.throws(() => inbox.reassign(owner, 'c1', { to: 'claude:parent', why: '' }), /why must be/);
    assert.throws(() => inbox.reassign(owner, 'c1', { to: 'claude:child', why: 'x retired' }), /already with/);
    assert.throws(() => inbox.reassign(owner, 'c2', { to: 'claude:parent', why: 'x retired' }), /changes hands/);
    inbox.close(agent, 'c1', 'retracted', 'done');
    assert.throws(() => inbox.reassign(owner, 'c1', { to: 'claude:parent', why: 'x retired' }), /closed/);
  });

  it('takes the owner on POST /v1/cards/<id>/reassign, and refuses an agent token', async () => {
    const { call, post, owner, agentA } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 'claude:child', title: 'q' });
    assert.equal((await call('POST', '/v1/cards/c1/reassign', { token: agentA, body: { to: 'claude:parent', why: 'x retired' } })).status, 403);
    const res = await call('POST', '/v1/cards/c1/reassign', { token: owner, body: { to: 'claude:parent', why: 'x retired' } });
    assert.equal(res.status, 200);
    const card = (await res.json()) as Card;
    assert.equal(card.agent, 'claude:parent');
    assert.equal(card.token, undefined, 'the route never sends the token id');
  });
});

describe('what the page says about a card that changed hands', () => {
  const base = { id: 'c1', deliver: 'stream' as const, origin: undefined };
  const named = [
    { ...base, id: 'a', agent: 'claude:child', origin: { name: 'fix-login' } },
    { ...base, id: 'b', agent: 'claude:parent', origin: { name: 'release lead' } },
  ] as never[];

  it('shows each change of hands that found an agent, with both names and why', () => {
    const card = { ...base, agent: 'claude:parent', reassignedFrom: [{ from: 'claude:child', to: 'claude:parent', at: 5, why: 'fix-login retired' }] };
    assert.deepEqual(reassignments(card, named), [{ at: 5, text: 'Reassigned from fix-login to release lead, because fix-login retired' }]);
    // Once the card moved, the agent that posted it may have no card left to name it, and the card's origin names it.
    const alone = { ...card, origin: { name: 'fix-login' } };
    assert.deepEqual(reassignments(alone, named.slice(1)), [{ at: 5, text: 'Reassigned from fix-login to release lead, because fix-login retired' }]);
  });

  it('says on the pill that no agent is left, and why, instead of waiting for a reconnect', () => {
    const card = { ...base, agent: 'claude:child', reassignedFrom: [{ from: 'claude:child', at: 5, why: 'fix-login retired' }] };
    const state = { cards: [], answers: {}, presence: {}, states: { c1: 'orphaned' as const } };
    const pill = presenceOf(card, state);
    assert.equal(pill?.[0], 'off');
    assert.match(pill?.[1] ?? '', /^No agent left: fix-login retired, and no agent above it is alive/);
    assert.doesNotMatch(pill?.[1] ?? '', /reconnects/);
    // The summary the list reads carries the last change only, and says the same.
    assert.deepEqual(presenceOf({ ...base, agent: 'claude:child', lastReassignment: { from: 'claude:child', at: 5, why: 'fix-login retired' } }, state), pill);
    assert.deepEqual(reassignments(card, []), [], 'the pill says it once, and the trace does not repeat it');
  });
});
