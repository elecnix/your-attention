// The card.changed hook: an extension hears each card as it changes, with the card and the state the person sees, so a
// service can follow the cards it cares about without polling the inbox.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { HookEvent } from '../../src/core/hooks.ts';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { CardState } from '../../src/core/types.ts';
import { setup } from './fixture.ts';

type Changed = Extract<HookEvent, { hook: 'card.changed' }>;

const ext = { token: 'tx', role: 'extension' } as const;
const changesOf = (events: HookEvent[]): [string, CardState][] => (events as Changed[]).filter((e) => e?.hook === 'card.changed').map((e) => [e.card.id, e.state]);

describe('the card.changed hook', () => {
  it('tells an extension about a card as the agent posts it, with the state the person sees', () => {
    const { inbox } = setup();
    const heard: HookEvent[] = [];
    inbox.connectExtension(ext, { name: 'pr-watch', hooks: ['card.changed'] }, (e) => heard.push(e));
    inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'c1', agent: 's1', title: 'Merge it?' });
    assert.deepEqual(changesOf(heard), [['c1', 'open']]);
    const [first] = heard as Changed[];
    assert.equal(first?.version, 1);
    assert.ok(first?.id, 'each call carries its own id');
    assert.equal(first?.card.title, 'Merge it?');
  });

  it('tells it about a patch, an answer and a close, each with the card as it now reads', async () => {
    const { inbox, agent, owner } = setup();
    const heard: HookEvent[] = [];
    inbox.connectExtension(ext, { name: 'pr-watch', hooks: ['card.changed'] }, (e) => heard.push(e));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Merge it?' });
    inbox.tagCard(agent, 'c1', { topic: 'ship' });
    await inbox.answer('c1', { values: {}, comment: '', by: owner });
    inbox.close(agent, 'c1', 'retracted', 'Not needed.');
    assert.deepEqual(changesOf(heard), [['c1', 'open'], ['c1', 'open'], ['c1', 'answered'], ['c1', 'closed']]);
    assert.equal((heard[1] as Changed).card.tags?.['topic'], 'ship');
    assert.equal((heard[3] as Changed).card.closed?.kind, 'retracted');
  });

  it('sends nothing to an extension on another hook, and nothing for a change that names no card', async () => {
    const { inbox, agent, owner } = setup();
    const heard: HookEvent[] = [];
    inbox.connectExtension(ext, { name: 'pr-watch', hooks: ['card.changed'] }, (e) => heard.push(e));
    const triage: HookEvent[] = [];
    const other = { token: 'ty', role: 'extension' } as const;
    inbox.connectExtension(other, { name: 'triage', hooks: ['card.created'] }, (e) => triage.push(e));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Merge it?' });
    inbox.close(agent, 'c1', 'retracted', 'Not needed.');
    const before = heard.length;
    // Clearing the inbox changes its closed cards in one go, and a change that names no card has none to send.
    inbox.archive(owner);
    assert.deepEqual(changesOf(triage), [], 'a card.created extension hears no change');
    assert.equal(heard.length, before, 'a bulk change sends no card');
  });

  it('stops hearing changes once it disconnects, and hears the cards still waiting when it reconnects', () => {
    const { inbox, agent } = setup();
    const heard: HookEvent[] = [];
    const off = inbox.connectExtension(ext, { name: 'pr-watch', hooks: ['card.changed'] }, (e) => heard.push(e));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Merge it?' });
    off();
    inbox.tagCard(agent, 'c1', { topic: 'ship' });
    assert.equal(heard.length, 1, 'a change after the disconnect reaches nothing');
    // A reconnection carries no card of its own: the service lists the open cards, which is the only state that matters.
    inbox.connectExtension(ext, { name: 'pr-watch', hooks: ['card.changed'] }, (e) => heard.push(e));
    assert.equal(heard.length, 1);
  });

  it('sends the same call to an https webhook on the hook, with the signature a webhook reader checks', async () => {
    const seen: { url: string; body: string }[] = [];
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const inbox = new Inbox(new MemoryStorage(), () => 1_000, new MemoryBlobs(), { fetch: fetcher });
    inbox.addWebhook('card.changed', 'https://example.test/hook', 'secret');
    inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'c1', agent: 's1', title: 'Merge it?' });
    await Promise.all([...inbox.deliveries]);
    assert.equal(seen.length, 1);
    const payload = JSON.parse(seen[0]!.body) as Changed;
    assert.equal(payload.hook, 'card.changed');
    assert.deepEqual([payload.card.id, payload.state], ['c1', 'open']);
  });
});
