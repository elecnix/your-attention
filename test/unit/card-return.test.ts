// The return route: an extension on card.changed sends an open card back to its agent, as triage returns a card, with
// the change that broke it. The card and its agent follow the close rules of any return.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AgentEvent } from '../../src/core/types.ts';
import { setup, httpInbox } from './fixture.ts';

const watcher = { token: 'tw', role: 'extension' } as const;
const triage = { token: 'tx', role: 'extension' } as const;

/** An inbox with a card from s1, a stream for its agent, and the pr-watch extension connected on card.changed. */
function watchSetup() {
  const { inbox, agent, owner } = setup();
  const heard: AgentEvent[] = [];
  inbox.connect(agent, 's1', (e) => heard.push(e));
  inbox.connectExtension(watcher, { name: 'pr-watch', hooks: ['card.changed'] }, () => {});
  const card = inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Merge it?', pullRequests: { owner: 'acme', repo: 'api', number: 42 } });
  return { inbox, agent, owner, heard, card };
}

describe('an extension sends a card back', () => {
  it('closes it as returned with the reason, and tells its agent which extension did it', () => {
    const { inbox, heard } = watchSetup();
    const back = inbox.returnCard(watcher, 'c1', 'pr-watch', 'acme/api#42 now conflicts with its base branch.');
    assert.equal(back.closed?.kind, 'returned');
    assert.equal(back.closed?.outcome, 'acme/api#42 now conflicts with its base branch.');
    const told = heard.filter((e) => e.type === 'returned');
    assert.equal(told.length, 1);
    assert.equal(told[0]?.reason, 'acme/api#42 now conflicts with its base branch.');
    assert.equal(told[0]?.by, 'pr-watch');
    assert.equal(told[0]?.extension, undefined, 'a watcher is no triage extension, so the agent hears no tuning sentence');
  });

  it('keeps no pushback entry, since no triage extension judged the card', () => {
    const { inbox, card } = watchSetup();
    const back = inbox.returnCard(watcher, 'c1', 'pr-watch', 'acme/api#42 now fails a required check.');
    assert.deepEqual(back.pushback ?? [], []);
    assert.equal(card.pushback, undefined);
  });

  it('takes the name the connection registered, and refuses one that is not connected', () => {
    const { inbox } = watchSetup();
    assert.throws(() => inbox.returnCard(watcher, 'c1', 'other', 'why'), /other is not connected on card.changed/);
    assert.equal(inbox.returnCard(watcher, 'c1', '', 'why').closed?.kind, 'returned', 'one connection needs no name');
  });

  it('refuses a caller that is not an extension on card.changed', () => {
    const { inbox, agent } = watchSetup();
    assert.throws(() => inbox.returnCard(agent, 'c1', 'pr-watch', 'why'), /only an extension on card.changed/);
    inbox.connectExtension(triage, { name: 'triage', hooks: ['card.created'] }, () => {});
    assert.throws(() => inbox.returnCard(triage, 'c1', 'triage', 'why'), /only an extension on card.changed/);
  });

  it('refuses a card that already left the person: answered, closed, or held by triage', async () => {
    const { inbox, agent, owner } = watchSetup();
    await inbox.answer('c1', { values: {}, comment: '', by: owner });
    assert.throws(() => inbox.returnCard(watcher, 'c1', 'pr-watch', 'why'), /answered/);

    inbox.postCard(agent, { id: 'c2', agent: 's1', title: 'Merge it?' });
    inbox.close(agent, 'c2', 'retracted', 'Not needed.');
    assert.throws(() => inbox.returnCard(watcher, 'c2', 'pr-watch', 'why'), /closed/);

    inbox.connectExtension(triage, { name: 'triage', hooks: ['card.created'] }, () => {});
    inbox.postCard(agent, { id: 'c3', agent: 's1', title: 'Merge it?' });
    assert.throws(() => inbox.returnCard(watcher, 'c3', 'pr-watch', 'why'), /triage is checking/);
  });

  it('refuses a card the owner holds, since it has not reached the person', async () => {
    const { inbox, agent } = watchSetup();
    inbox.connectExtension(triage, { name: 'triage', hooks: ['card.created'] }, (e) => { if (e.type === 'hook' && e.hook === 'card.created') inbox.hookVerdict(triage, e.id, 'hold', 'Not yet.'); });
    inbox.postCard(agent, { id: 'held', agent: 's1', title: 'Merge it?' });
    assert.equal(inbox.getCard('held').triage?.state, 'held');
    assert.throws(() => inbox.returnCard(watcher, 'held', 'pr-watch', 'why'), /triage is checking the card/);
  });

  it('refuses a return with no reason, and an unknown card', () => {
    const { inbox } = watchSetup();
    assert.throws(() => inbox.returnCard(watcher, 'c1', 'pr-watch', '  '), /says why/);
    assert.throws(() => inbox.returnCard(watcher, 'nope', 'pr-watch', 'why'), /unknown card/);
  });

  it('answers the route with the closed card, and 403 for an agent token', async () => {
    const { inbox, call, agentA } = await httpInbox();
    const { token, secret } = await inbox.createToken('pr-watch', 'extension');
    inbox.connectExtension({ token: token.id, role: 'extension' }, { name: 'pr-watch', hooks: ['card.changed'] }, () => {});
    const card = (await (await call('POST', '/v1/cards', { token: agentA, body: { agent: 's1', title: 'Merge it?' } })).json()) as { id: string };
    const res = await call('POST', `/v1/cards/${card.id}/return`, { token: secret, body: { name: 'pr-watch', reason: 'acme/api#42 conflicts now.' } });
    assert.equal(res.status, 200);
    const back = (await res.json()) as { closed?: { kind: string; outcome: string } };
    assert.equal(back.closed?.kind, 'returned');
    assert.equal(back.closed?.outcome, 'acme/api#42 conflicts now.');

    const refused = await call('POST', `/v1/cards/${card.id}/return`, { token: agentA, body: { name: 'pr-watch', reason: 'again' } });
    assert.equal(refused.status, 403);
    assert.match(((await refused.json()) as { error: string }).error, /only an extension on card.changed/);
  });

  it('answers 400 for a null JSON body, rather than failing on a property read', async () => {
    const { inbox, call, agentA } = await httpInbox();
    const { token, secret } = await inbox.createToken('pr-watch', 'extension');
    inbox.connectExtension({ token: token.id, role: 'extension' }, { name: 'pr-watch', hooks: ['card.changed'] }, () => {});
    const card = (await (await call('POST', '/v1/cards', { token: agentA, body: { agent: 's1', title: 'Merge it?' } })).json()) as { id: string };
    const res = await call('POST', `/v1/cards/${card.id}/return`, { token: secret, body: null });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /says why/);
  });

  it('answers 409 when the person answered the card first, so a watch that raced an answer changes nothing', async () => {
    const { inbox, call, agentA, owner } = await httpInbox();
    const { token, secret } = await inbox.createToken('pr-watch', 'extension');
    inbox.connectExtension({ token: token.id, role: 'extension' }, { name: 'pr-watch', hooks: ['card.changed'] }, () => {});
    const card = (await (await call('POST', '/v1/cards', { token: agentA, body: { agent: 's1', title: 'Merge it?' } })).json()) as { id: string };
    await call('POST', `/v1/cards/${card.id}/answer`, { token: owner, body: { values: {}, comment: '' } });
    const res = await call('POST', `/v1/cards/${card.id}/return`, { token: secret, body: { name: 'pr-watch', reason: 'acme/api#42 conflicts now.' } });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /answered/);
  });
});

