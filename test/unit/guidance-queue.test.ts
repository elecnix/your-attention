// An update to the guidance wakes no session unless the person asks. It waits in a queue for each agent it reaches,
// and rides in the same event as the next message that agent gets: an answer, a card the person sent, a return, advice
// or a notice about a card that changed hands. The agent's acknowledgment of that message ends the queue, so a socket
// that died with the event loses nothing.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentEvent } from '../../src/core/types.ts';
import { agent, httpInbox, owner, setup } from './fixture.ts';

type Fixture = ReturnType<typeof setup>;

/** Approve a proposal of one new rule, with the checkbox as the page sends it. */
async function approve(s: Fixture, values: Record<string, unknown>, rule = 'Name the repository.'): Promise<void> {
  const base = s.inbox.guidance().text;
  const card = s.inbox.proposeGuidance([{ old: base.split('\n')[0]!, new: `${base.split('\n')[0]}\n${rule}` }], 'Adds a rule.', { caller: agent, agent: 'proposer' });
  await s.inbox.answer(card.id, { values: { choice: 'approve', ...values }, by: owner });
}

const ofType = <T extends AgentEvent['type']>(events: AgentEvent[], type: T): Extract<AgentEvent, { type: T }>[] => events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

/** Post a card as `who`, answer it as the person, and return the answer events `who` received. */
async function answerOne(s: Fixture, who: string, id: string): Promise<Extract<AgentEvent, { type: 'answer' }>> {
  s.inbox.postCard(agent, { id, agent: who, title: 'Which one?' });
  await s.inbox.answer(id, { values: {}, comment: 'go' });
  const got = ofType(s.events, 'answer').find((e) => e.card.id === id);
  assert.ok(got, 'the answer reached the stream');
  return got;
}

describe('guidance that does not wake a session', () => {
  it('sends no event to a connected agent when the approval asks no wake', async () => {
    const s = setup();
    s.connect('claude:s1');
    await approve(s, { agents: ['claude:s1'] });
    assert.equal(ofType(s.events, 'guidance').length, 0, 'a low update wakes nobody');
  });

  it('says in its outcome how many agents it queued for, and that each gets it with its next message', async () => {
    const s = setup();
    s.connect('claude:s1');
    s.connect('claude:s2');
    const base = s.inbox.guidance().text;
    const card = s.inbox.proposeGuidance([{ old: base.split('\n')[0]!, new: `${base.split('\n')[0]}\nOne more.` }], 'Adds a rule.', { caller: agent, agent: 'proposer' });
    await s.inbox.answer(card.id, { values: { choice: 'approve' }, by: owner });
    const version = s.inbox.guidance().version;
    assert.equal(s.inbox.getCard(card.id).closed?.outcome, `Queued guidance version ${version} for 2 agents: each gets it with its next message.`);
  });

  it('says it sent the update now when the person asked to wake sessions', async () => {
    const s = setup();
    s.connect('claude:s1');
    const base = s.inbox.guidance().text;
    const card = s.inbox.proposeGuidance([{ old: base.split('\n')[0]!, new: `${base.split('\n')[0]}\nOne more.` }], 'Adds a rule.', { caller: agent, agent: 'proposer' });
    await s.inbox.answer(card.id, { values: { choice: 'approve', wake: true }, by: owner });
    assert.equal(s.inbox.getCard(card.id).closed?.outcome, `Sent guidance version ${s.inbox.guidance().version} to 1 agent now.`);
    assert.equal(ofType(s.events, 'guidance').length, 1);
  });

  it('wakes only when wake is true: no value, false, and the string "true" all queue', async () => {
    for (const values of [{}, { wake: false }, { wake: 'true' }, { wake: ['true'] }]) {
      const s = setup();
      s.connect('claude:s1');
      await approve(s, values);
      assert.equal(ofType(s.events, 'guidance').length, 0, JSON.stringify(values));
      assert.notEqual(s.inbox.guidance().wake, true, JSON.stringify(values));
    }
  });

  it('keeps the version of the waking approval in the hello, and names a newer one that does not wake in guidanceNewest only', async () => {
    const s = setup();
    await approve(s, { wake: true });
    assert.equal(s.inbox.guidance().wake, true);
    const heard: AgentEvent[] = [];
    s.inbox.connect(agent, 'late', (e) => heard.push(e));
    const hello = heard.find((e) => e.type === 'hello');
    assert.deepEqual(hello?.type === 'hello' ? [hello.guidance, hello.guidanceWake, hello.guidanceNewest] : undefined, [s.inbox.guidance().version, true, s.inbox.guidance().version]);
    const woken = s.inbox.guidance().version;
    await approve(s, {}, 'Another.');
    const again: AgentEvent[] = [];
    s.inbox.connect(agent, 'later', (e) => again.push(e));
    const next = again.find((e) => e.type === 'hello');
    assert.deepEqual(next?.type === 'hello' ? [next.guidance, next.guidanceWake, next.guidanceNewest] : undefined, [woken, true, woken + 1]);
  });

  it('puts no version in the hello guidance of an agent no approval asked to wake', async () => {
    const s = setup();
    const said = (who: string): unknown[] => {
      const heard: AgentEvent[] = [];
      s.inbox.connect(agent, who, (e) => heard.push(e))();
      const hello = ofType(heard, 'hello')[0]!;
      return [hello.guidance, hello.guidanceWake, hello.guidanceNewest];
    };
    await approve(s, {});
    assert.deepEqual(said('claude:s1'), [0, false, s.inbox.guidance().version], 'an approval that did not wake');
    await approve(s, { agents: ['claude:s2'], wake: true }, 'Another.');
    assert.deepEqual(said('claude:s1'), [0, false, s.inbox.guidance().version], 'a waking approval that left the agent out');
    assert.deepEqual(said('claude:s2'), [s.inbox.guidance().version, true, s.inbox.guidance().version]);
  });
});

describe('the next message carries the queued guidance', () => {
  it('rides in the same answer event, with the newest text', async () => {
    const s = setup();
    s.connect('claude:s1');
    await approve(s, { agents: ['claude:s1'] });
    const got = await answerOne(s, 'claude:s1', 'c-bundle');
    assert.equal(got.guidance?.version, s.inbox.guidance().version);
    assert.match(got.guidance?.text ?? '', /Name the repository\./);
    assert.equal(ofType(s.events, 'guidance').length, 0, 'never as a second event');
  });

  it('carries only the newest version when two updates queued', async () => {
    const s = setup();
    s.connect('claude:s1');
    await approve(s, { agents: ['claude:s1'] }, 'First rule.');
    await approve(s, { agents: ['claude:s1'] }, 'Second rule.');
    const got = await answerOne(s, 'claude:s1', 'c-two');
    assert.ok(/First rule\./.test(got.guidance?.text ?? '') && /Second rule\./.test(got.guidance?.text ?? ''));
    assert.equal(got.guidance?.version, s.inbox.guidance().version);
  });

  it('carries it again until the agent acknowledges the message, then never again', async () => {
    const s = setup();
    s.connect('claude:s1');
    await approve(s, { agents: ['claude:s1'] });
    const first = await answerOne(s, 'claude:s1', 'c-one');
    assert.ok(first.guidance);
    // A second message before any acknowledgment still carries it: the socket may have died with the first.
    const second = await answerOne(s, 'claude:s1', 'c-two');
    assert.equal(second.guidance?.version, first.guidance.version);
    // An acknowledgment of a message that carried nothing clears nothing, and one of a carrier clears the queue.
    s.inbox.ack(agent, 'c-one');
    const third = await answerOne(s, 'claude:s1', 'c-three');
    assert.equal(third.guidance, undefined);
  });

  it('keeps the queue when only an older message that carried nothing is acknowledged', async () => {
    const s = setup();
    s.connect('claude:s1');
    s.inbox.postCard(agent, { id: 'c-early', agent: 'claude:s1', title: 'Early' });
    await s.inbox.answer('c-early', { values: {}, comment: 'go' });
    await approve(s, { agents: ['claude:s1'] });
    s.inbox.ack(agent, 'c-early');
    const got = await answerOne(s, 'claude:s1', 'c-after');
    assert.ok(got.guidance, 'the early message carried no guidance, so its acknowledgment ends nothing');
  });

  it('queues for a picked agent that is offline, and delivers it with that agent\'s first message', async () => {
    const s = setup();
    await approve(s, { agents: ['claude:away'] });
    s.connect('claude:away');
    assert.equal(ofType(s.events, 'guidance').length, 0, 'connecting wakes nothing');
    const got = await answerOne(s, 'claude:away', 'c-away');
    assert.ok(got.guidance);
  });

  for (const wake of [false, true]) {
    it(`gives an agent the person unticked the update with its next message, and no event of its own, when wake is ${wake}`, async () => {
      const s = setup();
      s.connect('claude:other');
      await approve(s, { agents: ['claude:picked'], wake });
      s.connect('claude:other');
      assert.equal(ofType(s.events, 'guidance').length, 0, 'neither the approval nor a reconnect wakes it');
      const got = await answerOne(s, 'claude:other', 'c-other');
      assert.equal(got.guidance?.version, s.inbox.guidance().version);
    });
  }

  it('gives an agent the inbox has never seen nothing, since a new session reads the newest guidance with card_guidance', async () => {
    const s = setup();
    await approve(s, { agents: ['claude:picked'] });
    s.connect('claude:unpicked');
    const got = await answerOne(s, 'claude:unpicked', 'c-unpicked');
    assert.equal(got.guidance, undefined);
    assert.equal(ofType(s.events, 'guidance').length, 0);
  });

  it('carries it on a card the person sent', async () => {
    const s = setup();
    s.connect('claude:s1');
    await approve(s, { agents: ['claude:s1'] });
    await s.inbox.sendCard(owner, { agent: 'claude:s1', text: 'Rebase before you deploy.' });
    const card = ofType(s.events, 'card')[0];
    assert.equal(card?.guidance?.version, s.inbox.guidance().version);
    s.inbox.ackSent(agent, card!.card.id, { agent: 'claude:s1' });
    await s.inbox.sendCard(owner, { agent: 'claude:s1', text: 'And push it.' });
    assert.equal(ofType(s.events, 'card')[1]?.guidance, undefined, 'the acknowledgment ended the queue');
  });

  it('never rides on a hello, whose guidance stays the version number', async () => {
    const s = setup();
    await approve(s, { agents: ['claude:s1'] });
    s.connect('claude:s1');
    const hello = s.events.find((e) => e.type === 'hello');
    assert.equal(typeof (hello?.type === 'hello' ? hello.guidance : undefined), 'number');
  });
});

describe('agents the inbox knows but that are offline', () => {
  /** An agent that connected and left, so the inbox keeps its presence row. */
  const seenOnce = (s: Fixture, id: string): void => { s.inbox.connect(agent, id, () => {})(); };

  it('queues for an offline agent with a presence row when the answer names no agents, and delivers with its next message', async () => {
    const s = setup();
    seenOnce(s, 'claude:gone');
    await approve(s, {});
    assert.equal(ofType(s.events, 'guidance').length, 0);
    s.connect('claude:gone');
    assert.equal(ofType(s.events, 'guidance').length, 0, 'connecting wakes nothing');
    const got = await answerOne(s, 'claude:gone', 'c-gone');
    assert.ok(got.guidance, 'the first message after it connects carries the update');
  });

  it('queues for an offline agent left unticked in a partial pick, and delivers with its next message', async () => {
    const s = setup();
    seenOnce(s, 'claude:gone');
    await approve(s, { agents: ['claude:other'] });
    s.connect('claude:gone');
    assert.equal(ofType(s.events, 'guidance').length, 0, 'connecting wakes nothing');
    const got = await answerOne(s, 'claude:gone', 'c-unticked');
    assert.equal(got.guidance?.version, s.inbox.guidance().version);
  });

  it('queues a waking update for a named agent that was offline, so a session that restarted reads it too', async () => {
    const s = setup();
    seenOnce(s, 'claude:gone');
    await approve(s, { agents: ['claude:gone'], wake: true });
    s.connect('claude:gone');
    const got = await answerOne(s, 'claude:gone', 'c-woken');
    assert.equal(got.guidance?.version, s.inbox.guidance().version);
  });

  it('drops a record with the presence row it belongs to', async () => {
    const s = setup();
    seenOnce(s, 'claude:gone');
    await approve(s, {});
    assert.ok((s.inbox as unknown as { store: { get(c: string, id: string): unknown } }).store.get('guidanceq', 'claude:gone'));
    // The first sweep ends the presence after its grace, the second deletes the row of an agent gone this long.
    s.clock.advance(40 * 24 * 3600 * 1000);
    s.inbox.sweep();
    s.clock.advance(40 * 24 * 3600 * 1000);
    s.inbox.sweep();
    assert.equal((s.inbox as unknown as { store: { get(c: string, id: string): unknown } }).store.get('guidanceq', 'claude:gone'), undefined);
  });
});

describe('a high update', () => {
  it('goes to the connected agents at once, and clears what was queued for them', async () => {
    const s = setup();
    s.connect('claude:s1');
    await approve(s, { agents: ['claude:s1'] }, 'Queued rule.');
    await approve(s, { agents: ['claude:s1'], wake: true }, 'Urgent rule.');
    assert.equal(ofType(s.events, 'guidance').length, 1);
    const got = await answerOne(s, 'claude:s1', 'c-high');
    assert.equal(got.guidance, undefined, 'the agent already heard the newest version');
  });

  it('says in its outcome when each agent it did not reach gets it', async () => {
    const outcome = async (agents: string[]): Promise<string | undefined> => {
      const s = setup();
      s.connect('claude:s1');
      s.connect('claude:s2');
      const base = s.inbox.guidance().text;
      const card = s.inbox.proposeGuidance([{ old: base.split('\n')[0]!, new: `${base.split('\n')[0]}\nOne more.` }], 'Adds a rule.', { caller: agent, agent: 'proposer' });
      await s.inbox.answer(card.id, { values: { choice: 'approve', agents, wake: true }, by: owner });
      return s.inbox.getCard(card.id).closed?.outcome?.replace(/^Sent guidance version \d+ to /, '');
    };
    const offline = 'The agents that were offline get it when they reconnect, or with their next message.';
    const left = 'The agents you left out get it with their next message.';
    assert.equal(await outcome(['claude:s1', 'claude:s2']), '2 agents now.');
    assert.equal(await outcome(['claude:s1']), `1 agent now. ${left}`);
    assert.equal(await outcome(['claude:s1', 'claude:s2', 'claude:away']), `2 agents now. ${offline}`);
    assert.equal(await outcome(['claude:s1', 'claude:away']), `1 agent now. ${offline} ${left}`);
  });
});

describe('a high update the proposer is among the targets of', () => {
  /** The turns an agent's stream receives: each event the channel turns into a message to the session. */
  const turns = (events: AgentEvent[]): AgentEvent[] => events.filter((e) => e.type === 'guidance' || e.type === 'answer' || e.type === 'returned' || e.type === 'advice' || e.type === 'forwarded');

  it('delivers one message to the proposer, and the guidance rides in it', async () => {
    const s = setup();
    const mine: AgentEvent[] = [];
    const other: AgentEvent[] = [];
    s.inbox.connect(agent, 'proposer', (ev) => mine.push(ev));
    s.inbox.connect(agent, 'other', (ev) => other.push(ev));
    await approve(s, { agents: ['proposer', 'other'], wake: true });
    const version = s.inbox.guidance().version;
    assert.equal(turns(mine).length, 1, `the proposer got ${turns(mine).map((e) => e.type).join(', ')}`);
    const only = turns(mine)[0]!;
    assert.equal(only.type, 'answer', 'the answer to its card is that one message');
    assert.equal(only.type === 'answer' ? only.guidance?.version : undefined, version, 'and it holds the new version');
    assert.equal(turns(other).length, 1, 'a target that did not propose still gets one message');
    assert.equal(turns(other)[0]!.type, 'guidance');
  });

  it('still sends the guidance event to a connection of another credential, which never gets the answer', async () => {
    const s = setup();
    const mine: AgentEvent[] = [];
    s.inbox.connect({ token: 'tb', role: 'agent' }, 'proposer', (ev) => mine.push(ev));
    await approve(s, { agents: ['proposer'], wake: true });
    assert.equal(ofType(mine, 'guidance').length, 1, 'no answer reaches it, so the guidance event is its one message');
    assert.equal(ofType(mine, 'answer').length, 0);
  });

  it('splits one agent across two connections: the one of the card\'s credential gets the answer alone, the other gets the guidance event', async () => {
    const s = setup();
    const holder: AgentEvent[] = [];
    const other: AgentEvent[] = [];
    s.inbox.connect(agent, 'proposer', (ev) => holder.push(ev));
    s.inbox.connect({ token: 'tb', role: 'agent' }, 'proposer', (ev) => other.push(ev));
    await approve(s, { agents: ['proposer'], wake: true });
    const version = s.inbox.guidance().version;
    const heard = (evs: AgentEvent[]) => evs.filter((e) => e.type === 'guidance' || e.type === 'answer');
    assert.deepEqual(heard(holder).map((e) => e.type), ['answer'], 'the connection that took the proposal card gets its answer and no second wake');
    assert.equal(ofType(holder, 'answer')[0]?.guidance?.version, version, 'and the guidance rides in it');
    assert.deepEqual(heard(other).map((e) => e.type), ['guidance'], 'the other connection never gets the answer, so it still hears the guidance');
  });

  it('counts one agent connected under two credentials as one agent in the outcome', async () => {
    const s = setup();
    s.inbox.connect(agent, 'proposer', () => {});
    s.inbox.connect({ token: 'tb', role: 'agent' }, 'proposer', () => {});
    const base = s.inbox.guidance().text;
    const card = s.inbox.proposeGuidance([{ old: base.split('\n')[0]!, new: `${base.split('\n')[0]}\nOne more.` }], 'Adds a rule.', { caller: agent, agent: 'proposer' });
    await s.inbox.answer(card.id, { values: { choice: 'approve', wake: true }, by: owner });
    assert.equal(s.inbox.getCard(card.id).closed?.outcome, `Sent guidance version ${s.inbox.guidance().version} to 1 agent now.`);
  });

  it('tells a proposer that was offline at the approval to wait for its answer, which carries the guidance', async () => {
    const s = setup();
    await approve(s, { agents: ['proposer'], wake: true });
    const back: AgentEvent[] = [];
    s.inbox.connect(agent, 'proposer', (ev) => back.push(ev));
    const hello = ofType(back, 'hello')[0];
    assert.equal(hello?.guidanceWake, false, 'no fetch at the hello, so no second turn');
    const got = ofType(back, 'answer')[0];
    assert.equal(got?.guidance?.version, s.inbox.guidance().version);
    // A session of another credential has no answer waiting, so its hello still asks it to fetch.
    const other: AgentEvent[] = [];
    s.inbox.connect({ token: 'tb', role: 'agent' }, 'proposer', (ev) => other.push(ev));
    assert.equal(ofType(other, 'hello')[0]?.guidanceWake, true);
  });

  it('keeps an offline proposer waiting for its answer when a later update that does not wake follows', async () => {
    const s = setup();
    await approve(s, { agents: ['proposer'], wake: true });
    const base = s.inbox.guidance().text;
    const later = s.inbox.proposeGuidance([{ old: base.split('\n')[0]!, new: `${base.split('\n')[0]}\nLater rule.` }], 'Adds a rule.', { caller: agent, agent: 'another' });
    await s.inbox.answer(later.id, { values: { choice: 'approve' }, by: owner });
    const back: AgentEvent[] = [];
    s.inbox.connect(agent, 'proposer', (ev) => back.push(ev));
    assert.equal(ofType(back, 'hello')[0]?.guidanceWake, false, 'the waiting answer carries the update, so no fetch adds a second turn');
    assert.equal(ofType(back, 'answer')[0]?.guidance?.version, s.inbox.guidance().version);
  });

  it('leaves a proposer that is not a target with the answer alone', async () => {
    const s = setup();
    const mine: AgentEvent[] = [];
    const other: AgentEvent[] = [];
    s.inbox.connect(agent, 'proposer', (ev) => mine.push(ev));
    s.inbox.connect(agent, 'other', (ev) => other.push(ev));
    await approve(s, { agents: ['other'], wake: true });
    assert.equal(ofType(mine, 'guidance').length, 0);
    assert.equal(turns(other).length, 1);
    assert.equal(ofType(other, 'guidance').length, 1);
  });
});

describe('reading the guidance', () => {
  it('always answers the newest, and an agent that reads it holds it', async () => {
    const s = setup();
    s.connect('claude:s1');
    await approve(s, { agents: ['claude:s1'] });
    const read = s.inbox.cardGuidance('claude:s1');
    assert.match(read.text, /Name the repository\./);
    const got = await answerOne(s, 'claude:s1', 'c-read');
    assert.equal(got.guidance, undefined, 'no copy follows a read');
  });

  it('answers the newest to a caller that names no agent, and leaves the queue', async () => {
    const s = setup();
    s.connect('claude:s1');
    await approve(s, { agents: ['claude:s1'] });
    assert.match(s.inbox.cardGuidance().text, /Name the repository\./);
    const got = await answerOne(s, 'claude:s1', 'c-anon');
    assert.ok(got.guidance);
  });
});

describe('the invariant', () => {
  it('never moves a picked agent past what it was sent: an acknowledgment of a message the queue never rode on changes nothing', async () => {
    const s = setup();
    s.connect('claude:s1');
    await approve(s, { agents: ['claude:s1'] });
    // The queue has not been sent yet, so an acknowledgment of any card cannot end it.
    s.inbox.postCard(agent, { id: 'c-x', agent: 'claude:s9', title: 'Elsewhere' });
    await s.inbox.answer('c-x', { values: {} });
    s.inbox.ack(agent, 'c-x');
    const got = await answerOne(s, 'claude:s1', 'c-y');
    assert.ok(got.guidance);
  });

  it('a newer approval resets the carriers, so the acknowledgment of an older one clears nothing', async () => {
    const s = setup();
    s.connect('claude:s1');
    await approve(s, { agents: ['claude:s1'] }, 'First rule.');
    const old = await answerOne(s, 'claude:s1', 'c-old');
    assert.ok(old.guidance);
    await approve(s, { agents: ['claude:s1'] }, 'Second rule.');
    s.inbox.ack(agent, 'c-old');
    const next = await answerOne(s, 'claude:s1', 'c-new');
    assert.match(next.guidance?.text ?? '', /Second rule\./);
  });
});

describe('GET /v1/guidance?agent=', () => {
  it('ends the record of an agent that names itself, and of no other', async () => {
    const h = await httpInbox();
    const events: AgentEvent[] = [];
    // Alice is connected under another token than the two the HTTP handler knows.
    h.inbox.connect(agent, 'alice', (e) => events.push(e));
    const base = h.inbox.guidance().text;
    const card = h.inbox.proposeGuidance([{ old: base.split('\n')[0]!, new: `${base.split('\n')[0]}\nOne more.` }], 'Adds a rule.', { caller: agent, agent: 'proposer' });
    await h.inbox.answer(card.id, { values: { choice: 'approve', agents: ['alice'] }, by: owner });
    // Another agent's token names alice: the read answers, and her record stays.
    assert.equal((await h.call('GET', '/v1/guidance?agent=alice', { token: h.agentB })).status, 200);
    h.inbox.postCard(agent, { id: 'c-a', agent: 'alice', title: 'Which?' });
    await h.inbox.answer('c-a', { values: {} });
    assert.ok((events.find((e) => e.type === 'answer') as Extract<AgentEvent, { type: 'answer' }> | undefined)?.guidance, 'her next message still carries the update');
  });
});
