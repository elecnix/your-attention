// Handing a waiting card over to an agent the person picks (issue #338): the card changes hands through the same write a
// retirement uses, its answer goes to the agent that took it, the agent that lost it hears that it moved, and nothing
// but the person picks the one that takes it. A forward (issue #408) sends a copy with the person's note instead, and
// leaves the card, its answer and its agent as they were.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Client, describeHandedOver, describeReassigned, describeSentCard } from '../../src/client.ts';
import { HANDED_OVER_WHY, Inbox, InboxError, MAX_NOTE, forwardedTitle, type Caller } from '../../src/core/inbox.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { planFromAncestry, type AncestryAnswer, type AncestryLevel } from '../../src/integrations/bellwether/ancestry.ts';
import { reassignments } from '../../web/queue.js';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { NOW, agent, cardEvents, httpInbox, owner, setup } from './fixture.ts';

const handedOverEvents = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'handed-over' }> => e.type === 'handed-over');
const reassignedEvents = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'reassigned' }> => e.type === 'reassigned');

/** The refusal a test expects: an inbox error of that status whose message matches. One predicate serves the call that
 * answers at once and the one that answers a promise, so the two helpers differ only in which assertion reads it. */
const refusal = (status: number, said: RegExp) => (e: unknown): boolean => e instanceof InboxError && e.status === status && said.test(e.message);
const rejects = (fn: () => unknown, status: number, said: RegExp): void => { assert.throws(fn, refusal(status, said)); };
/** The same for a call that answers a promise, which a refusal from a route or a forward reaches as a rejection. */
const rejectsAsync = async (fn: () => Promise<unknown>, status: number, said: RegExp): Promise<void> => {
  await assert.rejects(fn, refusal(status, said));
};

describe('handing a card over to an agent the person picks', () => {
  it('gives the card to the agent the person chose, keeps its id, and records the move as theirs', () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    connect('claude:parent');
    const card = inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.id, 'c1');
    assert.equal(card.agent, 'claude:parent');
    assert.equal(card.reassignedFrom?.length, 1);
    assert.equal(card.reassignedFrom?.[0]?.from, 'claude:child');
    assert.equal(card.reassignedFrom?.[0]?.to, 'claude:parent');
    assert.equal(card.reassignedFrom?.[0]?.by, 'person');
    assert.equal(card.reassignedFrom?.[0]?.why, HANDED_OVER_WHY);
    // The agent that took the card hears where it came from, so it does not read the card as its own.
    const told = reassignedEvents(events);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.by, 'person');
    assert.equal(told[0]?.card.id, 'c1');
    assert.equal(told[0]?.at, card.reassignedFrom?.[0]?.at);
    assert.equal(inbox.state().states['c1'], 'open', 'a card handed over still waits for the person to answer it');
  });

  it('does not move a card the person handed over after the watcher planned a retirement move, and says so', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.handOver(owner, 'c1', { to: 'claude:machine' });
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
    const card = inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.agent, 'claude:parent');
    assert.equal(inbox.state().states['c1'], 'held');
    assert.equal(reassignedEvents(events).length, 1, 'the holder that took the card hears the move');
  });

  it('tells the agent that lost the card, on its own stream, and keeps telling it until that agent acknowledges the notice', () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    const stop = inbox.connect(agent, 'claude:child', (ev) => events.push(ev));
    connect('claude:parent');
    inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    const told = handedOverEvents(events);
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
    assert.equal(handedOverEvents(events).length, 2);
    inbox.ackDeparture(agent, 'c1', at);
    assert.equal(typeof inbox.getCard('c1').reassignedFrom?.[0]?.leftReadAt, 'number');
    connect('claude:child');
    assert.equal(handedOverEvents(events).length, 2, 'an acknowledged notice does not go again');
  });

  it('marks the notice of one hand-over read only by the acknowledgment that names it, so a late retry leaves the later one waiting', () => {
    const { inbox, agent, owner, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    const first = inbox.getCard('c1').reassignedFrom?.[0]?.at as number;
    clock.advance(1000);
    inbox.handOver(owner, 'c1', { to: 'claude:grandparent' });
    inbox.ackDeparture(agent, 'c1', first);
    const moves = inbox.getCard('c1').reassignedFrom ?? [];
    assert.equal(moves.length, 2, 'the card moved twice, so the test reads two moves rather than one');
    assert.equal(typeof moves[0]?.leftReadAt, 'number', 'the acknowledgment names the hand-over it read');
    assert.equal(moves[1]?.leftReadAt, undefined, 'and the later one still waits');
  });

  it('keeps a departure notice for each hand-over, so a card that moves twice leaves no agent waiting for its answer', () => {
    const { inbox, agent, owner, clock, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    connect('claude:child');
    connect('claude:middle');
    inbox.handOver(owner, 'c1', { to: 'claude:middle' });
    clock.advance(1000);
    inbox.handOver(owner, 'c1', { to: 'claude:grandparent' });
    // The middle agent acknowledged neither notice, and the child acknowledged none either: each hears its own.
    const told = handedOverEvents(events);
    assert.deepEqual(told.map((e) => [e.from, e.to]).sort(), [['claude:child', 'claude:middle'], ['claude:middle', 'claude:grandparent']].sort());
    const pending = (inbox.getCard('c1').reassignedFrom ?? []).filter((r) => r.leftReadAt === undefined);
    assert.equal(pending.length, 2);
  });

  it('sends the answer saved after the hand-over to the agent that took the card, and not to the one that lost it', async () => {
    const { inbox, agent, owner, events, connect } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    connect('claude:child');
    connect('claude:parent');
    inbox.handOver(owner, 'c1', { to: 'claude:parent' });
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
    const card = inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.agent, 'claude:parent');
    // The answer waits for the new holder as a new answer does: stored, then delivered, then read there.
    assert.equal(inbox.state().states['c1'], 'delivered');
    const answers = events.filter((e) => e.type === 'answer' && e.card.id === 'c1');
    assert.equal(answers.length, 1);
    assert.equal((answers[0] as Extract<AgentEvent, { type: 'answer' }>).card.agent, 'claude:parent');
    const held = inbox.getCard('c1');
    assert.equal(held.reassignedFrom?.[0]?.by, 'person');
  });

  it('lets the agent that lost a card the person posted acknowledge the notice, under the owner token it left with', async () => {
    // A real inbox, with a row for each token, since a card names its credential by the token's id and the inbox reads
    // that row's role: an owner card leaves under the owner's id, which any credential carries.
    const { inbox } = await httpInbox();
    const person = { token: (await inbox.createToken('page', 'owner')).token.id, role: 'owner' as const };
    const session = { token: (await inbox.createToken('laptop', 'agent')).token.id, role: 'agent' as const };
    const events: AgentEvent[] = [];
    inbox.postCard(person, { id: 'c-owner', agent: 'claude:child', title: 'Which schema?' });
    const stops = [inbox.connect(session, 'claude:child', (ev) => events.push(ev)), inbox.connect(session, 'claude:parent', () => {})];
    try {
      inbox.handOver(person, 'c-owner', { to: 'claude:parent' });
      const notice = handedOverEvents(events)[0]!;
      assert.equal(notice.from, 'claude:child');
      // The departing session holds another token, and the card left under the owner's, which any credential carries.
      inbox.ackDeparture(session, 'c-owner', notice.at);
      assert.equal(typeof inbox.getCard('c-owner').reassignedFrom?.at(-1)?.leftReadAt, 'number', 'the notice clears for the session that lost the card');
    } finally {
      for (const stop of stops) stop();
    }
  });

  it('refuses the callers and the cards no answer can be handed to', async () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    rejects(() => inbox.handOver({ token: 'ta', role: 'agent' }, 'c1', { to: 'claude:parent' }), 403, /only the person/);
    rejects(() => inbox.handOver(owner, 'c1', {}), 400, /must name the agent/);
    rejects(() => inbox.handOver(owner, 'c1', { to: '   ' }), 400, /must name the agent/);
    rejects(() => inbox.handOver(owner, 'c1', { to: 'system' }), 400, /own agent/);
    rejects(() => inbox.handOver(owner, 'c1', { to: 'claude:child' }), 409, /already with/);
    // A blocked card, and one whose dialog waits in its terminal, take their answer into that session's prompt.
    inbox.postCard(agent, { id: 'b1', agent: 'claude:child', kind: 'blocked', title: 'Allow?' });
    rejects(() => inbox.handOver(owner, 'b1', { to: 'claude:parent' }), 409, /own prompt/);
    inbox.postCard(agent, { id: 'd1', agent: 'claude:child', title: 'Which?', dialog: true, questions: [{ question: 'Which?', options: [{ label: 'a' }, { label: 'b' }] }] });
    rejects(() => inbox.handOver(owner, 'd1', { to: 'claude:parent' }), 409, /own prompt/);
    // A system card asks the inbox for something, and the inbox is not an agent that takes an answer.
    const system = inbox.postCard({ token: '', role: 'owner' }, { kind: 'system', agent: 'system', title: 'Pair?', system: { type: 'pair', name: 'x', role: 'agent', code: '123456' } } as never);
    rejects(() => inbox.handOver(owner, system.id, { to: 'claude:parent' }), 409, /waits for the person/);
  });

  it('reopens a card the person dismissed, so it waits for them again with the agent they picked', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.dismiss(owner, 'c1');
    assert.equal(inbox.state().states['c1'], 'closed');
    const card = inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.closed, undefined);
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('leaves the close of a card whose answer the person already sent, and hands that answer to the new holder', async () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    await inbox.answer('c1', { comment: 'go' });
    inbox.close(agent, 'c1', 'self-answered', 'Answered it myself.');
    assert.equal(inbox.state().states['c1'], 'closed');
    const card = inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.closed, undefined);
    assert.equal(inbox.state().states['c1'], 'answered', 'the answer is the card state now, and it waits for the new holder');
  });

  it('gives an orphaned card an agent again, so it no longer reads as one nobody will take', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.reassign(owner, 'c1', { to: null, why: 'fix-login retired' });
    assert.equal(inbox.state().states['c1'], 'orphaned');
    const card = inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    assert.equal(card.agent, 'claude:parent');
    assert.equal(inbox.state().states['c1'], 'open', 'the last change of hands names an agent, so no session is missing');
  });

  it('refuses a repost from the agent that lost the card, and lets the agent that holds it revise it', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.handOver(owner, 'c1', { to: 'claude:parent' });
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
    inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    rejects(() => inbox.close(agent, 'c1', 'retracted', 'no longer needed', false, 'claude:child'), 403, /belongs to claude:parent/);
    const closed = inbox.close(agent, 'c1', 'retracted', 'no longer needed', false, 'claude:parent');
    assert.equal(closed.closed?.kind, 'retracted');
  });

  it('never sends the credential the card left under, on a card, on its summary, or in the state', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    const whole = inbox.getCard('c1');
    assert.equal(whole.reassignedFrom?.[0]?.fromToken, 'ta', 'the inbox keeps the credential its next departure notice needs');
    const state = inbox.state();
    assert.equal((state.cards[0] as { reassignedFrom?: { fromToken?: string }[] }).reassignedFrom?.[0]?.fromToken, undefined);
    assert.equal((inbox.summaryState().cards[0] as { lastReassignment?: { fromToken?: string } }).lastReassignment?.fromToken, undefined);
  });

  it('takes the acknowledgment of a departure notice on POST /v1/cards/<id>/ack with {notice: "handed-over"}, from the token that held the card', async () => {
    const { inbox, call, post, owner, agentA, agentB } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 'claude:child', title: 'q' });
    const moved = await call('POST', '/v1/cards/c1/hand-over', { token: owner, body: { to: 'claude:parent' } });
    assert.equal(moved.status, 200);
    const at = (((await moved.json()) as { reassignedFrom: { at: number }[] }).reassignedFrom)[0]!.at;
    assert.equal((await call('POST', '/v1/cards/c1/ack', { token: agentB, body: { notice: 'handed-over', at } })).status, 403);
    assert.equal((await call('POST', '/v1/cards/c1/ack', { token: agentA, body: { notice: 'handed-over' } })).status, 400, 'the acknowledgment names the hand-over');
    assert.equal((await call('POST', '/v1/cards/c1/ack', { token: agentA, body: { notice: 'handed-over', at } })).status, 200);
    assert.equal(inbox.state().states['c1'], 'open', 'acknowledging the notice leaves the card waiting on the person');
  });

  it('offers the route to the owner alone', async () => {
    const { call, post, owner, agentA } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 'claude:child', title: 'q' });
    assert.equal((await call('POST', '/v1/cards/c1/hand-over', { token: agentA, body: { to: 'claude:parent' } })).status, 403);
    assert.equal((await call('POST', '/v1/cards/c2/hand-over', { token: owner, body: { to: 'claude:parent' } })).status, 404);
  });

  it('words each move for the page: a hand-over names the person, a retirement names the reason', () => {
    const { inbox, agent, owner, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    clock.advance(1000);
    inbox.reassign(owner, 'c1', { to: 'claude:grandparent', why: 'parent retired' });
    const card = inbox.getCard('c1');
    assert.deepEqual(reassignments(card, inbox.summaryState().cards, {}).map((r) => r.text), [
      'Handed over from claude:child to claude:parent by you',
      'Reassigned from claude:parent to claude:grandparent, because parent retired',
    ]);
  });

  it('runs the ownership chain from the agent that took the card when that agent retires', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.handOver(owner, 'c1', { to: 'claude:middle' });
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

  it('lets the owner claim a card handed over that waits without a session, and keeps the record of the move', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    inbox.handOver(owner, 'c1', { to: 'claude:gone' });
    inbox.claim(owner, 'c1', 'claude:other');
    assert.equal(inbox.getCard('c1').agent, 'claude:other');
    assert.equal(inbox.getCard('c1').reassignedFrom?.[0]?.by, 'person');
  });
});

describe('the note the person writes when they hand a card over', () => {
  /** A card from claude:child that waits for the person, and the calls a test hands it over with. */
  const handOverable = () => {
    const ctx = setup();
    ctx.inbox.postCard(ctx.agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    return ctx;
  };

  const NOTE = 'Take the additive migration first: the other one drops the rows the nightly job still reads.';

  it('records the note on the move the person made, and hands it to the agent that took the card', () => {
    const { inbox, owner, events, connect } = handOverable();
    connect('claude:parent');
    const card = inbox.handOver(owner, 'c1', { to: 'claude:parent', note: `  ${NOTE}\n` });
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
    const { inbox, owner, events, connect } = handOverable();
    // The destination has no connection: the card waits for its session, and the note waits on the card beside it.
    inbox.handOver(owner, 'c1', { to: 'claude:away', note: NOTE });
    assert.equal(inbox.state().states['c1'], 'open');
    assert.equal(reassignedEvents(events).length, 0, 'an offline agent hears nothing until its session connects');
    connect('claude:away');
    const told = reassignedEvents(events);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.card.reassignedFrom?.[0]?.note, NOTE);
    assert.ok(describeReassigned(told[0]!).includes(NOTE), 'the notice that waited carries the note');
  });

  it('records no note when the person writes none, so a hand-over without one reads exactly as it did', () => {
    const { inbox, owner, events, connect } = handOverable();
    connect('claude:parent');
    const card = inbox.handOver(owner, 'c1', { to: 'claude:parent' });
    assert.equal('note' in (card.reassignedFrom?.[0] ?? {}), false, 'the move carries no empty note');
    const told = reassignedEvents(events);
    assert.equal(describeReassigned(told[0]!), 'The person handed card c1 ("Which schema?") from claude:child over to this session, so its answer comes here now. Read the card as theirs, answer it if it asks you something, and act on the answer as you would on the answer to your own card.');
  });

  it('moves the card and keeps no note when the note is nothing but whitespace', () => {
    const { inbox, owner } = handOverable();
    const card = inbox.handOver(owner, 'c1', { to: 'claude:parent', note: '  \n\t ' });
    assert.equal(card.agent, 'claude:parent');
    assert.equal('note' in (card.reassignedFrom?.[0] ?? {}), false, 'the inbox stores no empty comment');
  });

  it('refuses a note past the limit, names the limit, and moves nothing', () => {
    const { inbox, owner } = handOverable();
    rejects(() => inbox.handOver(owner, 'c1', { to: 'claude:parent', note: 'x'.repeat(MAX_NOTE + 1) }), 400, new RegExp(`note must be at most ${MAX_NOTE} characters`));
    assert.equal(inbox.getCard('c1').agent, 'claude:child', 'a refused note moves nothing');
    assert.equal(inbox.getCard('c1').reassignedFrom, undefined);
    // The longest note the limit allows goes, so the refusal is the limit and not the length of a note.
    const card = inbox.handOver(owner, 'c1', { to: 'claude:parent', note: 'x'.repeat(MAX_NOTE) });
    assert.equal(card.reassignedFrom?.[0]?.note?.length, MAX_NOTE);
  });

  it('refuses a note that is not text', () => {
    const { inbox, owner } = handOverable();
    rejects(() => inbox.handOver(owner, 'c1', { to: 'claude:parent', note: 42 }), 400, /note must be text/);
    assert.equal(inbox.getCard('c1').agent, 'claude:child');
  });

  it('carries the note through a later revision, as it carries the move', () => {
    const { inbox, agent, owner } = handOverable();
    inbox.handOver(owner, 'c1', { to: 'claude:parent', note: NOTE });
    const revised = inbox.postCard(agent, { id: 'c1', agent: 'claude:parent', title: 'Which schema, then?' });
    assert.equal(revised.reassignedFrom?.[0]?.note, NOTE);
  });

  it('words the note beside the move for the page and the terminal, and words no note on a move that had none', () => {
    const { inbox, agent, owner } = handOverable();
    inbox.postCard(agent, { id: 'c2', agent: 'claude:child', title: 'Which port?' });
    inbox.handOver(owner, 'c1', { to: 'claude:parent', note: NOTE });
    inbox.handOver(owner, 'c2', { to: 'claude:parent' });
    assert.deepEqual(reassignments(inbox.getCard('c1'), inbox.summaryState().cards, {}), [{ at: inbox.getCard('c1').reassignedFrom?.[0]?.at, text: 'Handed over from claude:child to claude:parent by you', note: NOTE }]);
    assert.deepEqual(reassignments(inbox.getCard('c2'), inbox.summaryState().cards, {}), [{ at: inbox.getCard('c2').reassignedFrom?.[0]?.at, text: 'Handed over from claude:child to claude:parent by you' }], 'a move with no note adds no key, so an older card reads as it did');
  });

  it('takes the note on POST /v1/cards/<id>/hand-over, and answers with the card as it did before', async () => {
    const { call, post, owner, agentA } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 'claude:child', title: 'q' });
    await post(agentA, { id: 'c2', agent: 'claude:child', title: 'q2' });
    await post(agentA, { id: 'c3', agent: 'claude:child', title: 'q3' });
    const noted = await call('POST', '/v1/cards/c1/hand-over', { token: owner, body: { to: 'claude:parent', note: NOTE } });
    assert.equal(noted.status, 200);
    const card = (await noted.json()) as Record<string, unknown> & { agent: string; reassignedFrom: { note?: string; by?: string }[] };
    assert.equal(card.agent, 'claude:parent');
    assert.equal(card.reassignedFrom[0]?.note, NOTE);
    const plain = (await (await call('POST', '/v1/cards/c2/hand-over', { token: owner, body: { to: 'claude:parent' } })).json()) as Record<string, unknown> & { reassignedFrom: Record<string, unknown>[] };
    assert.deepEqual(Object.keys(card).sort(), Object.keys(plain).sort(), 'a note adds no field to the card the route answers with');
    assert.equal('note' in (plain.reassignedFrom[0] ?? {}), false);
    const blank = await call('POST', '/v1/cards/c3/hand-over', { token: owner, body: { to: 'claude:parent', note: '   ' } });
    assert.equal(blank.status, 200, 'a whitespace note neither refuses the hand-over nor reaches the card');
    assert.equal('note' in ((((await blank.json()) as { reassignedFrom: Record<string, unknown>[] }).reassignedFrom[0]) ?? {}), false);
  });
});

describe('forwarding a copy of a card to another agent', () => {
  /** A card from claude:child with everything a person reads on it, and an answer the person already sent. */
  const withEverything = async () => {
    const ctx = setup();
    const { inbox, agent, owner } = ctx;
    inbox.postCard(agent, {
      id: 'c1',
      agent: 'claude:child',
      title: 'Which schema for the sessions table?',
      text: 'Two migrations are ready, and one drops the table the other fills.',
      recommendation: 'Take the additive one first.',
      options: [{ id: 'add', label: 'Add the column', description: 'Keep the old rows.' }, { id: 'drop', label: 'Drop and rebuild' }],
    });
    // The person answers, so the copy is of a card that has its answer, and the answer's path is what must not move.
    await inbox.answer('c1', { comment: 'The additive one.', values: { pick: 'add' }, by: owner });
    // The agent that posted the card has a stream, so it would hear about a move at once.
    ctx.connect('claude:child');
    return ctx;
  };

  const NOTE = 'The release lead asked the same thing, and needs your reasoning, not just the answer.';

  it('sends the recipient the title, the question, the reference that opens the card, and the note', async () => {
    const { inbox, owner, events, connect } = await withEverything();
    connect('claude:lead');
    const copy = await inbox.forward(owner, 'c1', { to: 'claude:lead', note: `  ${NOTE}\n` });
    const told = cardEvents(events);
    assert.equal(told.length, 1, 'the recipient receives the copy once, as a card the person sent');
    // The copy keeps the card's own title, so the recipient sees the question it asks rather than a pointer to one.
    assert.equal(copy.card.title, 'Forwarded: Which schema for the sessions table?');
    assert.equal(told[0]?.card.title, copy.card.title);
    // Its text carries the question as the person reads it, the recommendation, the options, the note, and the reference.
    const text = copy.card.text ?? '';
    assert.ok(text.includes('Which schema for the sessions table?'), 'the card title is in the copy');
    assert.ok(text.includes('Two migrations are ready, and one drops the table the other fills.'), 'the card text is in the copy');
    assert.ok(text.includes('Take the additive one first.'), 'the recommendation is in the copy');
    assert.ok(text.includes('Add the column') && text.includes('Keep the old rows.'), 'each option is in the copy');
    assert.ok(text.includes(NOTE), 'the note is in the copy, trimmed');
    assert.ok(text.includes('[[c1]]'), 'the copy carries a reference that opens the original');
    assert.ok(text.includes('claude:child'), 'the copy names the agent that keeps the card');
    // And the event names the card it carries, so an integration can say which card the person meant.
    assert.deepEqual(told[0]?.forwardOf, { id: 'c1', agent: 'claude:child', title: 'Which schema for the sessions table?' });
    assert.equal(copy.forwardOf?.id, 'c1');
    // A copy is a card of the person's, so the recipient acknowledges it as it acknowledges a message.
    assert.equal(inbox.sent(copy.id)?.agent, 'claude:lead');
  });

  it('leaves the card, its agent, its answer and its state exactly as they were, and tells its agent nothing', async () => {
    const { inbox, agent, owner, events, connect } = await withEverything();
    // The card is closed before the copy goes, so a forward that cleared a close would show it here.
    inbox.dismiss(owner, 'c1', {});
    const before = inbox.getCard('c1');
    assert.ok(before.closed, 'the test starts from a card the person closed');
    const answerBefore = inbox.state().answers['c1'];
    const stateBefore = inbox.state().states['c1'];
    const revisionBefore = before.version;
    connect('claude:lead');
    await inbox.forward(owner, 'c1', { to: 'claude:lead', note: NOTE });
    const after = inbox.getCard('c1');
    assert.equal(after.agent, 'claude:child', 'the card stays with its own agent');
    assert.equal(after.reassignedFrom, undefined, 'a copy records no change of hands on the card');
    assert.deepEqual(after.closed, before.closed, 'a copy reopens nothing, and keeps the close the card had');
    assert.equal(after.version, revisionBefore, 'a copy is no revision of the card');
    assert.deepEqual(inbox.state().answers['c1'], answerBefore, 'the answer the person sent stays where it was, with its delivery');
    assert.equal(inbox.state().states['c1'], stateBefore, 'the card reads as it did');
    // Nothing tells the agent that holds the card that it moved: nothing moved.
    assert.equal(handedOverEvents(events).length, 0, 'the agent that holds the card hears no notice');
    assert.equal(reassignedEvents(events).length, 0, 'and no arrival notice names it');
    // A revision of the card from its own agent still lands, so the copy took nothing from it.
    const revised = inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema, then?' });
    assert.equal(revised.title, 'Which schema, then?');
  });

  it('keeps the whole of a copy’s title, its prefix included, within the 300 characters a card has', async () => {
    const { inbox, agent, owner } = setup();
    // A card whose own title fills the limit, which is the longest title the inbox takes.
    const title = 'W'.repeat(300);
    inbox.postCard(agent, { id: 'c-long', agent: 'claude:child', title });
    const copy = await inbox.forward(owner, 'c-long', { to: 'claude:lead' });
    assert.equal(copy.card.title.length, 300, 'the prefix counts against the same limit as the title');
    assert.ok(copy.card.title.startsWith('Forwarded: W'), 'the copy still says it is a copy');
    assert.equal(copy.card.title, `Forwarded: ${title}`.slice(0, 300));
    // The helper that builds it holds the limit itself, so a caller that stores the title elsewhere keeps it too.
    assert.equal(forwardedTitle({ title } as never).length, 300);
  });

  it('waits with a card for an agent that is offline, and reaches that agent when its session connects', async () => {
    const { inbox, owner, events, connect } = await withEverything();
    const copy = await inbox.forward(owner, 'c1', { to: 'claude:away', note: NOTE });
    assert.equal(cardEvents(events).length, 0, 'no stream of the recipient is open, so nothing is sent yet');
    // The record exists first, since a missing record would read as no delivery too.
    assert.equal(inbox.sent(copy.id)?.agent, 'claude:away');
    assert.equal(inbox.sent(copy.id)?.deliveredAt, undefined, 'the inbox records no delivery until a stream carries it');
    connect('claude:away');
    const told = cardEvents(events);
    assert.equal(told.length, 1);
    assert.equal(told[0]?.card.title, 'Forwarded: Which schema for the sessions table?');
    assert.equal(told[0]?.forwardOf?.id, 'c1');
  });

  it('refuses a forward to the agent that already has the card, and leaves nothing behind', async () => {
    // A store of this test's own, so the refusal is checked against every record the inbox keeps, not one id.
    const store = new MemoryStorage();
    const inbox = new Inbox(store, () => NOW, new MemoryBlobs());
    inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?' });
    await rejectsAsync(() => inbox.forward(owner, 'c1', { to: 'claude:child' }), 409, /already with claude:child/);
    assert.deepEqual(store.list('sent'), [], 'a refused forward writes no copy');
  });

  it('refuses a copy of a system card, which carries the inbox’s own business', async () => {
    const { inbox, owner } = setup();
    inbox.postCard({ token: '', role: 'owner' }, { id: 'sys1', kind: 'system', agent: 'system', title: 'Pair a new machine?', system: { type: 'pair', name: 'x', role: 'agent', code: '123456' } } as never);
    await rejectsAsync(() => inbox.forward(owner, 'sys1', { to: 'claude:lead' }), 409, /system card belongs to the inbox/);
  });

  it('refuses the callers and the notes a copy cannot take, and names why', async () => {
    const { inbox, agent, owner } = await withEverything();
    await rejectsAsync(() => inbox.forward(agent, 'c1', { to: 'claude:lead' }), 403, /only the person forwards a card/);
    await rejectsAsync(() => inbox.forward(owner, 'c1', { to: '' }), 400, /to must name the agent/);
    await rejectsAsync(() => inbox.forward(owner, 'c1', { to: 'claude:lead', note: 42 }), 400, /note must be text/);
    await rejectsAsync(() => inbox.forward(owner, 'c1', { to: 'claude:lead', note: 'x'.repeat(MAX_NOTE + 1) }), 400, new RegExp(`note must be at most ${MAX_NOTE} characters`));
    // The longest note the limit allows goes, so the refusal is the limit and not the length of a note.
    const copy = await inbox.forward(owner, 'c1', { to: 'claude:lead', note: 'x'.repeat(MAX_NOTE) });
    assert.ok((copy.card.text ?? '').includes('x'.repeat(MAX_NOTE)));
  });

  it('tells the session which card the copy carries, and the address that opens it', async () => {
    const { inbox, owner, events, connect } = await withEverything();
    connect('claude:lead');
    await inbox.forward(owner, 'c1', { to: 'claude:lead', note: NOTE });
    const ev = cardEvents(events)[0]!;
    const line = describeSentCard(ev, 'http://inbox.test:7373/');
    assert.ok(line.startsWith('The person forwarded this session a card, '), 'the line says what the person did');
    assert.ok(line.includes('"Forwarded: Which schema for the sessions table?"'));
    // The card's own text says whose it is and that it stays there; the line adds the address that opens it.
    assert.ok(line.includes('It is a copy of card c1.'), 'it names the card the copy is about');
    assert.ok(line.includes('http://inbox.test:7373/#card=c1'), 'it gives the address that opens the card');
    assert.ok(line.includes(NOTE), 'the note travels in the card it carries');
    // A card the person typed is the line it always was.
    const sent = inbox.sendCard(owner, { agent: 'claude:lead', text: 'Hello there' });
    await sent;
    const plain = describeSentCard(cardEvents(events).at(-1)!, 'http://inbox.test:7373/');
    assert.ok(plain.startsWith('The person sent this session a card, '));
  });

  it('takes the older name of the departure notice, so a session on an earlier inbox still hears the move', async () => {
    // An inbox of an earlier release sends `forwarded`, and it knows only that name when the session acknowledges.
    const calls: { route: string; body: unknown }[] = [];
    const client = new Client({ url: 'http://inbox.test', token: 't' });
    (client as unknown as { call: (method: string, route: string, body: unknown) => Promise<unknown> }).call = (method, route, body) => {
      calls.push({ route, body });
      return Promise.resolve({});
    };
    const ev = { type: 'forwarded' as const, id: 'n1', card: { id: 'c1' } as never, from: 'claude:child', to: 'claude:parent', at: 7 };
    await client.ackDeparture(ev);
    assert.deepEqual(calls, [{ route: '/v1/cards/c1/ack', body: { notice: 'forwarded', at: 7 } }], 'the older inbox knows only its own name');
    assert.ok(describeHandedOver(ev).startsWith('The person handed card c1'), 'the notice reads as the move it reports');
  });

  it('answers POST /v1/cards/<id>/forward with the copy, and leaves the card where it was', async () => {
    const { call, post, owner, agentA } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 's1', title: 'Which schema?', text: 'Two are ready.' });
    const res = await call('POST', '/v1/cards/c1/forward', { token: owner, body: { to: 'claude:lead', note: NOTE } });
    assert.equal(res.status, 201);
    const copy = (await res.json()) as { id: string; agent: string; card: { id: string; title: string; text: string }; forwardOf?: { id: string } };
    assert.equal(copy.agent, 'claude:lead');
    assert.equal(copy.forwardOf?.id, 'c1');
    assert.equal(copy.card.title, 'Forwarded: Which schema?');
    assert.ok(copy.card.text.includes('Two are ready.') && copy.card.text.includes(NOTE));
    const card = (await (await call('GET', '/v1/cards/c1', { token: owner })).json()) as { card: { agent: string } };
    assert.equal(card.card.agent, 's1', 'the route leaves the card with its own agent');
    // A body of `null` is no body at all: the route names the field it needs, as the hand-over route does.
    const empty = await call('POST', '/v1/cards/c1/forward', { token: owner, body: null });
    assert.equal(empty.status, 400);
    assert.match(((await empty.json()) as { error: string }).error, /to must name the agent/);
  });
});
