// Forwarding a waiting card to an agent the person picks (issue #338): the card changes hands through the same write a
// retirement uses, its answer goes to the agent that took it, the agent that lost it hears that it moved, and nothing
// but the person picks the one that takes it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeReassigned } from '../../src/client.ts';
import { FORWARDED_WHY, InboxError, MAX_FORWARD_NOTE, type Caller } from '../../src/core/inbox.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { planFromAncestry, type AncestryAnswer, type AncestryLevel } from '../../src/integrations/bellwether/ancestry.ts';
import { reassignments } from '../../web/queue.js';
import { httpInbox, setup } from './fixture.ts';

const forwardedEvents = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'forwarded' }> => e.type === 'forwarded');
const reassignedEvents = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'reassigned' }> => e.type === 'reassigned');

const rejects = (fn: () => unknown, status: number, said: RegExp): void => {
  assert.throws(fn, (e: unknown) => e instanceof InboxError && e.status === status && said.test(e.message));
};

describe('forwarding a card to an agent the person picks', () => {
  it('gives the card to the agent the person chose, keeps its id, and records the move as theirs', () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    connect('claude:parent');
    const card = inbox.forward(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.id, 'c1');
    assert.equal(card.agent, 'claude:parent');
    assert.equal(card.reassignedFrom?.length, 1);
    assert.equal(card.reassignedFrom?.[0]?.from, 'claude:child');
    assert.equal(card.reassignedFrom?.[0]?.to, 'claude:parent');
    assert.equal(card.reassignedFrom?.[0]?.by, 'person');
    assert.equal(card.reassignedFrom?.[0]?.why, FORWARDED_WHY);
    // The agent that took the card hears where it came from, so it does not read the card as its own.
    const told = reassignedEvents(events);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.by, 'person');
    assert.equal(told[0]?.card.id, 'c1');
    assert.equal(told[0]?.at, card.reassignedFrom?.[0]?.at);
    assert.equal(inbox.state().states['c1'], 'open', 'a forwarded card still waits for the person to answer it');
  });

  it('does not move a card the person forwarded after the watcher planned a retirement move, and says so', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.forward(owner, 'c1', { to: 'claude:machine' });
    // The watcher read the card as claude:child's, and the plan would hand it to that agent's ancestor.
    rejects(() => inbox.reassign(owner, 'c1', { to: 'claude:parent', why: 'child retired', from: 'claude:child' }), 409, /planned for claude:child/);
    assert.equal(inbox.getCard('c1').agent, 'claude:machine');
    assert.equal(inbox.getCard('c1').reassignedFrom?.length, 1, 'the refused plan records no move');
  });

  it('keeps a held card held, because the hold is about the card rather than the agent that has it', () => {
    const { inbox, agent, owner, events, connect } = setup();
    const ext: Caller = { token: 'tx', role: 'extension' };
    const calls: { id: string }[] = [];
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as { id: string }));
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    assert.equal(inbox.state().states['c1'], 'in-triage');
    inbox.hookVerdict(ext, calls[0]!.id, 'hold', 'The card states no goal.');
    assert.equal(inbox.state().states['c1'], 'held');
    connect('claude:parent');
    const card = inbox.forward(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.agent, 'claude:parent');
    assert.equal(inbox.state().states['c1'], 'held');
    assert.equal(reassignedEvents(events).length, 1, 'the holder that took the card hears the move');
  });

  it('tells the agent that lost the card, on its own stream, and keeps telling it until that agent acknowledges the notice', () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    const stop = inbox.connect(agent, 'claude:child', (ev) => events.push(ev));
    connect('claude:parent');
    inbox.forward(owner, 'c1', { to: 'claude:parent' });
    const told = forwardedEvents(events);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.from, 'claude:child');
    assert.equal(told[0]?.to, 'claude:parent');
    const at = told[0]!.at;
    const move = inbox.getCard('c1').reassignedFrom?.[0];
    assert.equal(typeof move?.leftSentAt, 'number', 'the inbox records that it sent the notice');
    assert.equal(move?.leftReadAt, undefined, 'and that no session acknowledged it');
    // The socket the platform closed without saying so took the notice: the next connection hears it again.
    stop();
    connect('claude:child');
    assert.equal(forwardedEvents(events).length, 2);
    inbox.ackDeparture(agent, 'c1', at);
    assert.equal(typeof inbox.getCard('c1').reassignedFrom?.[0]?.leftReadAt, 'number');
    connect('claude:child');
    assert.equal(forwardedEvents(events).length, 2, 'an acknowledged notice does not go again');
  });

  it('marks the notice of one forward read only by the acknowledgment that names it, so a late retry leaves the later one waiting', () => {
    const { inbox, agent, owner, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.forward(owner, 'c1', { to: 'claude:parent' });
    const first = inbox.getCard('c1').reassignedFrom?.[0]?.at as number;
    clock.advance(1000);
    inbox.forward(owner, 'c1', { to: 'claude:grandparent' });
    inbox.ackDeparture(agent, 'c1', first);
    const moves = inbox.getCard('c1').reassignedFrom ?? [];
    assert.equal(typeof moves[0]?.leftReadAt, 'number', 'the acknowledgment names the forward it read');
    assert.equal(moves[1]?.leftReadAt, undefined, 'and the later one still waits');
  });

  it('keeps a departure notice for each forward, so a card that moves twice leaves no agent waiting for its answer', () => {
    const { inbox, agent, owner, clock, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    connect('claude:child');
    connect('claude:middle');
    inbox.forward(owner, 'c1', { to: 'claude:middle' });
    clock.advance(1000);
    inbox.forward(owner, 'c1', { to: 'claude:grandparent' });
    // The middle agent acknowledged neither notice, and the child acknowledged none either: each hears its own.
    const told = forwardedEvents(events);
    assert.deepEqual(told.map((e) => [e.from, e.to]).sort(), [['claude:child', 'claude:middle'], ['claude:middle', 'claude:grandparent']].sort());
    const pending = (inbox.getCard('c1').reassignedFrom ?? []).filter((r) => r.leftReadAt === undefined);
    assert.equal(pending.length, 2);
  });

  it('sends the answer saved after the forward to the agent that took the card, and not to the one that lost it', async () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    connect('claude:child');
    connect('claude:parent');
    inbox.forward(owner, 'c1', { to: 'claude:parent' });
    await inbox.answer('c1', { values: { choice: 'a' } });
    const answers = events.filter((e) => e.type === 'answer' && e.card.id === 'c1');
    assert.equal(answers.length, 1);
    assert.equal((answers[0] as Extract<AgentEvent, { type: 'answer' }>).card.agent, 'claude:parent');
  });

  it('takes a card in any state, and hands its answer to the agent the person picked', async () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    await inbox.answer('c1', { comment: 'go with b' });
    assert.equal(inbox.state().states['c1'], 'answered');
    connect('claude:parent');
    const card = inbox.forward(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.agent, 'claude:parent');
    // The answer waits for the new holder as a new answer does: stored, then delivered, then read there.
    assert.equal(inbox.state().states['c1'], 'delivered');
    const answers = events.filter((e) => e.type === 'answer' && e.card.id === 'c1');
    assert.equal(answers.length, 1);
    assert.equal((answers[0] as Extract<AgentEvent, { type: 'answer' }>).card.agent, 'claude:parent');
    const held = inbox.getCard('c1');
    assert.equal(held.reassignedFrom?.[0]?.by, 'person');
  });

  it('refuses the callers and the cards no answer can be handed to', async () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    rejects(() => inbox.forward({ token: 'ta', role: 'agent' }, 'c1', { to: 'claude:parent' }), 403, /only the person/);
    rejects(() => inbox.forward(owner, 'c1', {}), 400, /must name the agent/);
    rejects(() => inbox.forward(owner, 'c1', { to: '   ' }), 400, /must name the agent/);
    rejects(() => inbox.forward(owner, 'c1', { to: 'system' }), 400, /own agent/);
    rejects(() => inbox.forward(owner, 'c1', { to: 'claude:child' }), 409, /already with/);
    // A blocked card, and one whose dialog waits in its terminal, take their answer into that session's prompt.
    inbox.postCard(agent, { id: 'b1', agent: 'claude:child', kind: 'blocked', title: 'Allow?' });
    rejects(() => inbox.forward(owner, 'b1', { to: 'claude:parent' }), 409, /own prompt/);
    inbox.postCard(agent, { id: 'd1', agent: 'claude:child', title: 'Which?', dialog: true, questions: [{ question: 'Which?', options: [{ label: 'a' }, { label: 'b' }] }] });
    rejects(() => inbox.forward(owner, 'd1', { to: 'claude:parent' }), 409, /own prompt/);
    // A system card asks the inbox for something, and the inbox is not an agent that takes an answer.
    const system = inbox.postCard({ token: '', role: 'owner' }, { kind: 'system', agent: 'system', title: 'Pair?', system: { type: 'pair', name: 'x', role: 'agent', code: '123456' } } as never);
    rejects(() => inbox.forward(owner, system.id, { to: 'claude:parent' }), 409, /waits for the person/);
  });

  it('reopens a card the person dismissed, so it waits for them again with the agent they picked', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.dismiss(owner, 'c1');
    assert.equal(inbox.state().states['c1'], 'closed');
    const card = inbox.forward(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.closed, undefined);
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('leaves the close of a card whose answer the person already sent, and hands that answer to the new holder', async () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    await inbox.answer('c1', { comment: 'go' });
    inbox.close(agent, 'c1', 'self-answered', 'Answered it myself.');
    assert.equal(inbox.state().states['c1'], 'closed');
    const card = inbox.forward(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.closed, undefined);
    assert.equal(inbox.state().states['c1'], 'answered', 'the answer is the card state now, and it waits for the new holder');
  });

  it('gives an orphaned card an agent again, so it no longer reads as one nobody will take', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.reassign(owner, 'c1', { to: null, why: 'fix-login retired' });
    assert.equal(inbox.state().states['c1'], 'orphaned');
    const card = inbox.forward(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.agent, 'claude:parent');
    assert.equal(inbox.state().states['c1'], 'open', 'the last change of hands names an agent, so no session is missing');
  });

  it('refuses a repost from the agent that lost the card, and lets the agent that holds it revise it', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.forward(owner, 'c1', { to: 'claude:parent' });
    // The two sessions share this machine's agent token, and only the agent id tells them apart.
    rejects(() => inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' }), 409, /belongs to claude:parent/);
    const revised = inbox.postCard(agent, { id: 'c1', agent: 'claude:parent', title: 'Which schema, then?' });
    assert.equal(revised.agent, 'claude:parent');
    assert.equal(revised.version, 2);
    assert.equal(revised.reassignedFrom?.length, 1, 'a revision keeps the record of the move');
    assert.equal(revised.reassignedFrom?.[0]?.by, 'person');
  });

  it('refuses a close from the session that lost the card, and takes one from the session that holds it', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.forward(owner, 'c1', { to: 'claude:parent' });
    rejects(() => inbox.close(agent, 'c1', 'retracted', 'no longer needed', false, 'claude:child'), 403, /belongs to claude:parent/);
    const closed = inbox.close(agent, 'c1', 'retracted', 'no longer needed', false, 'claude:parent');
    assert.equal(closed.closed?.kind, 'retracted');
  });

  it('never sends the credential the card left under, on a card, on its summary, or in the state', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.forward(owner, 'c1', { to: 'claude:parent' });
    const whole = inbox.getCard('c1');
    assert.equal(whole.reassignedFrom?.[0]?.fromToken, 'ta', 'the inbox keeps the credential its next departure notice needs');
    const state = inbox.state();
    assert.equal((state.cards[0] as { reassignedFrom?: { fromToken?: string }[] }).reassignedFrom?.[0]?.fromToken, undefined);
    assert.equal((inbox.summaryState().cards[0] as { lastReassignment?: { fromToken?: string } }).lastReassignment?.fromToken, undefined);
  });

  it('takes the acknowledgment of a departure notice on POST /v1/cards/<id>/ack with {notice: "forwarded"}, from the token that held the card', async () => {
    const { inbox, call, post, owner, agentA, agentB } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 'claude:child', title: 'q' });
    const forwarded = await call('POST', '/v1/cards/c1/forward', { token: owner, body: { to: 'claude:parent' } });
    assert.equal(forwarded.status, 200);
    const at = (((await forwarded.json()) as { reassignedFrom: { at: number }[] }).reassignedFrom)[0]!.at;
    assert.equal((await call('POST', '/v1/cards/c1/ack', { token: agentB, body: { notice: 'forwarded', at } })).status, 403);
    assert.equal((await call('POST', '/v1/cards/c1/ack', { token: agentA, body: { notice: 'forwarded' } })).status, 400, 'the acknowledgment names the forward');
    assert.equal((await call('POST', '/v1/cards/c1/ack', { token: agentA, body: { notice: 'forwarded', at } })).status, 200);
    assert.equal(inbox.state().states['c1'], 'open', 'acknowledging the notice leaves the card waiting on the person');
  });

  it('offers the route to the owner alone', async () => {
    const { call, post, owner, agentA } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 'claude:child', title: 'q' });
    assert.equal((await call('POST', '/v1/cards/c1/forward', { token: agentA, body: { to: 'claude:parent' } })).status, 403);
    assert.equal((await call('POST', '/v1/cards/c2/forward', { token: owner, body: { to: 'claude:parent' } })).status, 404);
  });

  it('words each move for the page: a forward names the person, a retirement names the reason', () => {
    const { inbox, agent, owner, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.forward(owner, 'c1', { to: 'claude:parent' });
    clock.advance(1000);
    inbox.reassign(owner, 'c1', { to: 'claude:grandparent', why: 'parent retired' });
    const card = inbox.getCard('c1');
    assert.deepEqual(reassignments(card, inbox.summaryState().cards, {}).map((r) => r.text), [
      'Forwarded from claude:child to claude:parent by you',
      'Reassigned from claude:parent to claude:grandparent, because parent retired',
    ]);
  });

  it('runs the ownership chain from the agent that took the forwarded card when that agent retires', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.forward(owner, 'c1', { to: 'claude:middle' });
    const card = inbox.getCard('c1');
    const level = (agent: string, alive: boolean, retiredAt: string | null): AncestryLevel => ({
      agent, harness: agent.split(':')[0] ?? '', session: agent.slice(agent.indexOf(':') + 1), childId: null, childName: null,
      host: 'local', depth: 0, alive, evidence: alive ? 'watched' : 'exited', since: '2026-11-30T10:00:00.000Z', retiredAt,
    });
    const answers: Record<string, AncestryAnswer> = {
      'claude:middle': { schema: 1, query: 'claude:middle', stale: false, source: 'daemon', status: 'known', agent: level('claude:middle', false, '2026-11-30T10:00:01.000Z'), chain: [level('claude:child', true, null)], nearestAlive: 0, top: 'root' },
    };
    const moves = planFromAncestry({
      cards: inbox.summaryState().cards, states: { c1: 'open' }, presence: {}, now: Date.parse('2026-11-30T12:00:00.000Z'),
      ancestry: (id) => answers[id] ?? { schema: 1, query: id, stale: false, source: 'daemon', status: 'unknown', agent: null, chain: [], nearestAlive: null, top: 'root' },
    });
    assert.deepEqual(moves, [{ card: 'c1', from: 'claude:middle', to: 'claude:child', why: 'claude:middle retired' }]);
  });

  it('lets the owner claim a forwarded card that waits without a session, and keeps the record of the forward', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.forward(owner, 'c1', { to: 'claude:gone' });
    inbox.claim(owner, 'c1', 'claude:other');
    assert.equal(inbox.getCard('c1').agent, 'claude:other');
    assert.equal(inbox.getCard('c1').reassignedFrom?.[0]?.by, 'person');
  });
});

describe('the note the person writes when they forward a card', () => {
  /** A card from claude:child that waits for the person, and the calls a test forwards it with. */
  const forwardable = () => {
    const ctx = setup();
    ctx.inbox.postCard(ctx.agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    return ctx;
  };

  const NOTE = 'Take the additive migration first: the other one drops the rows the nightly job still reads.';

  it('records the note on the move the person made, and hands it to the agent that took the card', () => {
    const { inbox, owner, events, connect } = forwardable();
    connect('claude:parent');
    const card = inbox.forward(owner, 'c1', { to: 'claude:parent', note: `  ${NOTE}\n` });
    assert.equal(card.reassignedFrom?.[0]?.note, NOTE, 'the note is the words the person typed, trimmed');
    assert.equal(card.reassignedFrom?.[0]?.by, 'person');
    assert.equal(inbox.state().states['c1'], 'open', 'a note is not an answer: the card still waits for the person');
    // The agent that took the card reads the note on the move its stream hears, and in the one line its session receives.
    const told = reassignedEvents(events);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.card.reassignedFrom?.[0]?.note, NOTE);
    assert.ok(describeReassigned(told[0]!).includes(NOTE), 'the notice line carries the note, so the agent need not ask for it');
  });

  it('waits with a card for an agent that is offline, and reaches it with the notice when it connects', () => {
    const { inbox, owner, events, connect } = forwardable();
    // The destination has no connection: the card waits for its session, and the note waits on the card beside it.
    inbox.forward(owner, 'c1', { to: 'claude:away', note: NOTE });
    assert.equal(inbox.state().states['c1'], 'open');
    assert.equal(reassignedEvents(events).length, 0, 'an offline agent hears nothing until its session connects');
    connect('claude:away');
    const told = reassignedEvents(events);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.card.reassignedFrom?.[0]?.note, NOTE);
    assert.ok(describeReassigned(told[0]!).includes(NOTE), 'the notice that waited carries the note');
  });

  it('records no note when the person writes none, so a forward without one reads exactly as it did', () => {
    const { inbox, owner, events, connect } = forwardable();
    connect('claude:parent');
    const card = inbox.forward(owner, 'c1', { to: 'claude:parent' });
    assert.equal('note' in (card.reassignedFrom?.[0] ?? {}), false, 'the move carries no empty note');
    const told = reassignedEvents(events);
    assert.equal(describeReassigned(told[0]!), 'The person forwarded card c1 ("Which schema?") from claude:child to this session, so its answer comes here now. Read the card as theirs, answer it if it asks you something, and act on the answer as you would on the answer to your own card.');
  });

  it('moves the card and keeps no note when the note is nothing but whitespace', () => {
    const { inbox, owner } = forwardable();
    const card = inbox.forward(owner, 'c1', { to: 'claude:parent', note: '  \n\t ' });
    assert.equal(card.agent, 'claude:parent');
    assert.equal('note' in (card.reassignedFrom?.[0] ?? {}), false, 'the inbox stores no empty comment');
  });

  it('refuses a note past the limit, names the limit, and moves nothing', () => {
    const { inbox, owner } = forwardable();
    rejects(() => inbox.forward(owner, 'c1', { to: 'claude:parent', note: 'x'.repeat(MAX_FORWARD_NOTE + 1) }), 400, new RegExp(`note must be at most ${MAX_FORWARD_NOTE} characters`));
    assert.equal(inbox.getCard('c1').agent, 'claude:child', 'a refused note moves nothing');
    assert.equal(inbox.getCard('c1').reassignedFrom, undefined);
    // The longest note the limit allows goes, so the refusal is the limit and not the length of a note.
    const card = inbox.forward(owner, 'c1', { to: 'claude:parent', note: 'x'.repeat(MAX_FORWARD_NOTE) });
    assert.equal(card.reassignedFrom?.[0]?.note?.length, MAX_FORWARD_NOTE);
  });

  it('refuses a note that is not text', () => {
    const { inbox, owner } = forwardable();
    rejects(() => inbox.forward(owner, 'c1', { to: 'claude:parent', note: 42 }), 400, /note must be text/);
    assert.equal(inbox.getCard('c1').agent, 'claude:child');
  });

  it('carries the note through a later revision, as it carries the move', () => {
    const { inbox, agent, owner } = forwardable();
    inbox.forward(owner, 'c1', { to: 'claude:parent', note: NOTE });
    const revised = inbox.postCard(agent, { id: 'c1', agent: 'claude:parent', title: 'Which schema, then?' });
    assert.equal(revised.reassignedFrom?.[0]?.note, NOTE);
  });

  it('words the note beside the move for the page and the terminal, and words no note on a move that had none', () => {
    const { inbox, agent, owner } = forwardable();
    inbox.postCard(agent, { id: 'c2', agent: 'claude:child', title: 'Which port?' });
    inbox.forward(owner, 'c1', { to: 'claude:parent', note: NOTE });
    inbox.forward(owner, 'c2', { to: 'claude:parent' });
    assert.deepEqual(reassignments(inbox.getCard('c1'), inbox.summaryState().cards, {}), [{ at: inbox.getCard('c1').reassignedFrom?.[0]?.at, text: 'Forwarded from claude:child to claude:parent by you', note: NOTE }]);
    assert.deepEqual(reassignments(inbox.getCard('c2'), inbox.summaryState().cards, {}), [{ at: inbox.getCard('c2').reassignedFrom?.[0]?.at, text: 'Forwarded from claude:child to claude:parent by you' }], 'a move with no note adds no key, so an older card reads as it did');
  });

  it('takes the note on POST /v1/cards/<id>/forward, and answers with the card as it did before', async () => {
    const { call, post, owner, agentA } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 'claude:child', title: 'q' });
    await post(agentA, { id: 'c2', agent: 'claude:child', title: 'q2' });
    await post(agentA, { id: 'c3', agent: 'claude:child', title: 'q3' });
    const noted = await call('POST', '/v1/cards/c1/forward', { token: owner, body: { to: 'claude:parent', note: NOTE } });
    assert.equal(noted.status, 200);
    const card = (await noted.json()) as Record<string, unknown> & { agent: string; reassignedFrom: { note?: string; by?: string }[] };
    assert.equal(card.agent, 'claude:parent');
    assert.equal(card.reassignedFrom[0]?.note, NOTE);
    const plain = (await (await call('POST', '/v1/cards/c2/forward', { token: owner, body: { to: 'claude:parent' } })).json()) as Record<string, unknown> & { reassignedFrom: Record<string, unknown>[] };
    assert.deepEqual(Object.keys(card).sort(), Object.keys(plain).sort(), 'a note adds no field to the card the route answers with');
    assert.equal('note' in (plain.reassignedFrom[0] ?? {}), false);
    const blank = await call('POST', '/v1/cards/c3/forward', { token: owner, body: { to: 'claude:parent', note: '   ' } });
    assert.equal(blank.status, 200, 'a whitespace note neither refuses the forward nor reaches the card');
    assert.equal('note' in ((((await blank.json()) as { reassignedFrom: Record<string, unknown>[] }).reassignedFrom[0]) ?? {}), false);
  });
});
