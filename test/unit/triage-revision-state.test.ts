// A revision of a card goes through the card.created hook again. While the hook checks it, a card the person already
// had stays theirs: `in-triage` says a card has not reached the person yet, and the queue lists no card in that state.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HookEvent } from '../../src/core/hooks.ts';
import type { Caller } from '../../src/core/inbox.ts';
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
