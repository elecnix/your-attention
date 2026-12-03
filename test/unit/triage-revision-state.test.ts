// A revision of a card goes through the card.created hook again. While the hook checks it, a card the person already
// had stays theirs: `in-triage` says a card has not reached the person yet, and the queue lists no card in that state.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HookEvent } from '../../src/core/hooks.ts';
import type { Caller } from '../../src/core/inbox.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { buildQueue } from '../../web/queue.js';
import { setup } from './fixture.ts';

const ext: Caller = { token: 'tx', role: 'extension' };
type CardCall = Extract<HookEvent, { hook: 'card.created' }>;

function connected(inbox: ReturnType<typeof setup>['inbox']): CardCall[] {
  const calls: CardCall[] = [];
  inbox.connectExtension(ext, { name: 'triage-example', hooks: ['card.created'] }, (e) => calls.push(e as CardCall));
  return calls;
}

describe('a card the person already had, revised', () => {
  it('stays open while the hook checks the revision, and the queue still lists it', () => {
    const { inbox, agent, clock } = setup();
    const calls = connected(inbox);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' });
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', 'Every check that ran passed the card.');
    assert.equal(inbox.summaryState().states['c1'], 'open');
    clock.advance(1_000);
    // The agent revises the card, as one does to add a tag or bring its pull request status up to date.
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one, exactly?' });
    assert.equal(inbox.getCard('c1').triage?.state, 'pending', 'the hook checks every revision');
    assert.equal(inbox.summaryState().states['c1'], 'open', 'in-triage says the card has not reached the person, and this one had');
    assert.deepEqual(buildQueue(inbox.summaryState(), 'none', []).pending.map((c) => c.id), ['c1'], 'the page lists no card in in-triage, so the card must not derive one');
  });

  it('keeps the person\'s answer when the hook returns the card it was checking', async () => {
    const { inbox, agent, clock } = setup();
    const calls = connected(inbox);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' });
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', 'Every check that ran passed the card.');
    clock.advance(1_000);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one, exactly?' });
    // The person answers while the hook checks the revision.
    assert.equal((await inbox.answer('c1', { comment: 'The first one.' })).comment, 'The first one.');
    assert.equal(inbox.summaryState().states['c1'], 'answered');
    // The hook then returns the card it has been checking, which returnCard refuses to do once the person answered.
    inbox.hookVerdict(ext, inbox.getCard('c1').triage!.request!, 'return', 'the options are missing');
    assert.equal(inbox.getCard('c1').closed, undefined, 'the person answered the card, so it stays with them');
    assert.equal(inbox.summaryState().states['c1'], 'answered');
    assert.equal(inbox.state().answers['c1']?.comment, 'The first one.');
  });

  it('keeps a dismissal when the hook returns the card it was checking', () => {
    const { inbox, agent, owner, clock } = setup();
    const calls = connected(inbox);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' });
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', 'Every check that ran passed the card.');
    clock.advance(1_000);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one, exactly?' });
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 's1', (ev) => heard.push(ev));
    // The person dismisses the card while the hook checks the revision, and a dismissal tells the agent nothing.
    const dismissed = inbox.dismiss(owner, 'c1', {});
    // The hook then returns the card it has been checking, which the close already decided.
    const answered = inbox.hookVerdict(ext, inbox.getCard('c1').triage!.request!, 'return', 'the options are missing');
    assert.equal(answered.id, 'c1', 'an extension that answers late gets the card, not an error');
    assert.deepEqual(inbox.getCard('c1').closed, dismissed.closed, 'the dismissal stays');
    assert.equal(heard.some((e) => e.type === 'returned'), false, 'the agent hears nothing of a dismissed card');
  });

  it('keeps the answer, and its delivery, when the hook holds the card it was checking', async () => {
    const { inbox, agent, clock } = setup();
    const calls = connected(inbox);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' });
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', 'Every check that ran passed the card.');
    clock.advance(1_000);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one, exactly?' });
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 's1', (ev) => heard.push(ev));
    await inbox.answer('c1', { comment: 'The first one.' });
    inbox.hookVerdict(ext, inbox.getCard('c1').triage!.request!, 'hold', 'waiting for the owner');
    assert.equal(inbox.getCard('c1').triage?.state, 'held');
    assert.equal(inbox.summaryState().states['c1'], 'delivered', 'a hold does not hide the answer, and the open stream took it');
    assert.equal(heard.some((e) => e.type === 'answer'), true, 'the agent still receives the answer');
  });

  it('keeps the answer when a fail-closed deadline holds the card it was checking', async () => {
    const { inbox, agent, clock } = setup();
    const calls: CardCall[] = [];
    inbox.connectExtension(ext, { name: 'strict', hooks: ['card.created'], policy: 'fail-closed', timeoutMs: 1_000 }, (e) => calls.push(e as CardCall));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' });
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', 'Every check that ran passed the card.');
    clock.advance(1_000);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one, exactly?' });
    await inbox.answer('c1', { comment: 'The first one.' });
    clock.advance(1_001);
    inbox.sweep();
    assert.equal(inbox.getCard('c1').triage?.state, 'held');
    assert.equal(inbox.summaryState().states['c1'], 'answered');
  });

  it('names a real advice record when a return reaches an agent as advice', async () => {
    const { inbox, agent, clock } = setup();
    const calls = connected(inbox);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' });
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', 'Every check that ran passed the card.');
    clock.advance(1_000);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one, exactly?' });
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 's1', (ev) => heard.push(ev));
    await inbox.answer('c1', { comment: 'The first one.' });
    inbox.hookVerdict(ext, inbox.getCard('c1').triage!.request!, 'return', 'the options are missing');
    const advice = heard.find((e) => e.type === 'advice');
    assert.equal(advice?.type, 'advice');
    const id = (advice as Extract<AgentEvent, { type: 'advice' }>).pushback;
    const record = inbox.getCard('c1').pushback?.find((p) => p.id === id);
    assert.equal(record?.kind, 'advice', 'the advice event names an advice record the agent can answer');
    assert.equal(record?.by, 'triage-example');
  });

  it('waits in triage when an agent revises a card a hook held before the person had it', () => {
    const { inbox, agent, clock } = setup();
    const calls = connected(inbox);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' });
    inbox.hookVerdict(ext, calls[0]!.id, 'hold', 'the options are missing');
    assert.equal(inbox.getCard('c1').triage?.state, 'held');
    clock.advance(1_000);
    // The revision opens its own check, and the card has never reached the person, so it waits in triage.
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one, with options?', options: [{ label: 'One' }, { label: 'Two' }] });
    assert.equal(inbox.getCard('c1').triage?.state, 'pending');
    assert.equal(inbox.getCard('c1').triage?.again, undefined);
    assert.equal(inbox.summaryState().states['c1'], 'in-triage');
  });

  it('keeps a card that had an earlier version while a held revision is checked again', () => {
    const { inbox, agent, clock } = setup();
    const calls = connected(inbox);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' });
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', 'Every check that ran passed the card.');
    clock.advance(1_000);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one, exactly?' });
    inbox.hookVerdict(ext, inbox.getCard('c1').triage!.request!, 'hold', 'waiting for the owner');
    assert.equal(inbox.summaryState().states['c1'], 'held');
    clock.advance(1_000);
    // Another revision starts its own check. The card is the person's, and the new verdict holds or passes that version.
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one, exactly, now?' });
    assert.equal(inbox.getCard('c1').triage?.again, true);
    assert.equal(inbox.summaryState().states['c1'], 'open');
  });

  it('stays in triage until the hook passes a card the person never had', () => {
    const { inbox, agent } = setup();
    const calls = connected(inbox);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' });
    inbox.hookVerdict(ext, calls[0]!.id, 'return', 'the options are missing');
    assert.equal(inbox.getCard('c1').closed?.kind, 'returned');
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?', options: [{ label: 'One' }, { label: 'Two' }] });
    assert.equal(inbox.getCard('c1').triage?.state, 'pending');
    assert.equal(inbox.summaryState().states['c1'], 'in-triage');
  });
});
