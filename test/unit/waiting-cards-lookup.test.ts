// A parent asks which cards one child still waits on before it retires that child (issue 476): the `waiting` filter of
// card_search and `GET /v1/search`, with the same rule `openCards` applies, scoped to the credential that posted.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import { runTool } from '../../src/integrations/run-tool.ts';
import { httpInbox } from './fixture.ts';

async function setup() {
  let now = 1_800_000_000_000;
  const h = await httpInbox(new Inbox(new MemoryStorage(), () => now));
  const post = (token: string, id: string, agent: string) => h.call('POST', '/v1/cards', { token, body: { id, agent, title: `Card ${id}`, text: 'x' } });
  const waiting = async (token: string, agent: string, extra = '') => {
    const res = await h.call('GET', `/v1/search?q=*&format=page&waiting=1&agent=${agent}${extra}`, { token });
    assert.equal(res.status, 200);
    return ((await res.json()) as { results: { card: { id: string }; state: string }[] }).results;
  };
  return { ...h, post, waiting, advance: (ms: number) => { now += ms; } };
}

describe('the waiting filter', () => {
  it('lists the waiting cards of one agent id, in every waiting state', async () => {
    const t = await setup();
    await t.post(t.agentA, 'open', 'child');
    await t.post(t.agentA, 'answered', 'child');
    await t.call('POST', '/v1/cards/answered/answer', { token: t.owner, body: { values: { choice: 'yes' } } });
    const rows = await t.waiting(t.agentA, 'child');
    assert.deepEqual(rows.map((r) => [r.card.id, r.state]).sort(), [['answered', 'answered'], ['open', 'open']]);
  });

  it('leaves out a closed card, a card whose answer was read, and another agent', async () => {
    const t = await setup();
    await t.post(t.agentA, 'closed', 'child');
    await t.call('POST', '/v1/cards/closed/close', { token: t.agentA, body: { kind: 'retracted', outcome: 'no longer needed' } });
    await t.post(t.agentA, 'read', 'child');
    await t.call('POST', '/v1/cards/read/answer', { token: t.owner, body: { values: { choice: 'yes' } } });
    await t.call('POST', '/v1/cards/read/ack', { token: t.agentA });
    await t.post(t.agentA, 'sibling', 'child-2');
    await t.post(t.agentA, 'kept', 'child');
    assert.deepEqual((await t.waiting(t.agentA, 'child')).map((r) => r.card.id), ['kept']);
  });

  it('keeps a closed card the person answered late until the agent reads that answer', async () => {
    const t = await setup();
    await t.post(t.agentA, 'late', 'child');
    await t.call('POST', '/v1/cards/late/close', { token: t.agentA, body: { kind: 'retracted', outcome: 'no longer needed' } });
    assert.deepEqual(await t.waiting(t.agentA, 'child'), []);
    t.advance(1000);
    await t.call('POST', '/v1/cards/late/answer', { token: t.owner, body: { values: { choice: 'yes' } } });
    assert.deepEqual((await t.waiting(t.agentA, 'child')).map((r) => r.card.id), ['late']);
    await t.call('POST', '/v1/cards/late/ack', { token: t.agentA });
    assert.deepEqual(await t.waiting(t.agentA, 'child'), []);
  });

  it('matches the agent id exactly, never part of a session name', async () => {
    const t = await setup();
    const posted = await t.call('POST', '/v1/cards', { token: t.agentA, body: { id: 'named', agent: 'other', title: 'x', text: 'x', origin: { name: 'child-session' } } });
    assert.equal(posted.status, 201);
    assert.deepEqual(await t.waiting(t.agentA, 'child'), []);
  });

  it('shows an agent token only the cards posted under its own credential', async () => {
    const t = await setup();
    await t.post(t.agentA, 'mine', 'child');
    await t.post(t.agentB, 'foreign', 'child');
    assert.deepEqual((await t.waiting(t.agentA, 'child')).map((r) => r.card.id), ['mine']);
    assert.deepEqual((await t.waiting(t.agentB, 'child')).map((r) => r.card.id), ['foreign']);
  });

  it('is a card_search argument', async () => {
    const t = await setup();
    await t.post(t.agentA, 'c1', 'child');
    await t.post(t.agentA, 'gone', 'child');
    await t.call('POST', '/v1/cards/gone/close', { token: t.agentA, body: { kind: 'retracted', outcome: 'no longer needed' } });
    const seen: unknown[] = [];
    const client = { search: async (q: string, o: { agent: string; waiting?: boolean; answered?: boolean }) => { seen.push(o.waiting); return (await t.call('GET', `/v1/search?q=${q}&format=page${o.waiting ? '&waiting=1' : ''}${o.answered ? '&answered=1' : ''}&agent=${o.agent}`, { token: t.agentA })).json(); } };
    const ctx = { inbox: client as never, secrets: new SecretRequests(), agent: 'parent', origin: async () => undefined, arrival: 'as a channel event' };
    const out = JSON.parse(await runTool(ctx, 'card_search', { waiting: true, agent: 'child' })) as { results: { id: string }[] };
    assert.deepEqual(seen, [true]);
    assert.deepEqual(out.results.map((r) => r.id), ['c1']);
    // A call that leaves waiting out keeps the filter off, so the closed card shows too.
    const plain = JSON.parse(await runTool(ctx, 'card_search', { agent: 'child' })) as { results: { id: string }[] };
    assert.deepEqual(plain.results.map((r) => r.id).sort(), ['c1', 'gone']);
  });

  it('does not count waiting: false as a filter, so the answered-only default stays', async () => {
    const seen: { answered?: boolean; waiting?: boolean }[] = [];
    const client = { search: async (_q: string, o: { answered?: boolean; waiting?: boolean }) => { seen.push(o); return { results: [] }; } };
    const ctx = { inbox: client as never, secrets: new SecretRequests(), agent: 'parent', origin: async () => undefined, arrival: 'as a channel event' };
    await runTool(ctx, 'card_search', { query: 'billing', waiting: false });
    assert.equal(seen[0]?.answered, true);
    assert.equal(seen[0]?.waiting, undefined);
  });

  it('lets an extension token read the waiting cards of any token, and the owner too', async () => {
    const t = await setup();
    await t.post(t.agentA, 'a', 'child');
    await t.post(t.agentB, 'b', 'child');
    for (const role of ['extension', 'owner'] as const) {
      const ids = t.inbox.search('*', { waiting: true, agent: 'child' }, { token: 'someone', role }).results.map((r) => r.card.id).sort();
      assert.deepEqual(ids, ['a', 'b'], role);
    }
  });

  it('answers 400 when a state comes with it', async () => {
    const t = await setup();
    const res = await t.call('GET', '/v1/search?q=*&format=page&waiting=1&state=open&agent=child', { token: t.agentA });
    assert.equal(res.status, 400);
  });

  it('lists the same cards as the open-card list of that agent, on one fixture', async () => {
    const t = await setup();
    const caller = { token: (await t.inbox.authenticate(t.agentA))!.id, role: 'agent' as const };
    await t.post(t.agentA, 'a', 'child');
    await t.post(t.agentA, 'b', 'child');
    await t.post(t.agentA, 'c', 'child');
    await t.post(t.agentA, 'd', 'child');
    await t.post(t.agentA, 'e', 'child');
    await t.call('POST', '/v1/cards/b/answer', { token: t.owner, body: { values: { choice: 'yes' } } });
    await t.call('POST', '/v1/cards/c/answer', { token: t.owner, body: { values: { choice: 'yes' } } });
    await t.call('POST', '/v1/cards/c/ack', { token: t.agentA });
    await t.call('POST', '/v1/cards/d/close', { token: t.agentA, body: { kind: 'retracted', outcome: 'no longer needed' } });
    const listed = t.inbox.openCards(caller.token, 'child').cards.map((c) => c.id).sort();
    const searched = t.inbox.search('*', { waiting: true, agent: 'child' }, caller).results.map((r) => r.card.id).sort();
    assert.deepEqual(listed, ['a', 'b', 'e']);
    assert.deepEqual(searched, listed);
  });
});
