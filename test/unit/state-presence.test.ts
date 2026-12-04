// GET /v1/state sends the presence rows a client reads, never every row the inbox keeps for 30 days. A busy inbox keeps
// thousands of rows of sessions that left long ago, and the page refetches the state on every answer, so those rows
// made the state ten times its size. GET /v1/agents?q= finds any of them for the Agents section's search.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHandler } from '../../src/core/http.ts';
import { AGENT_SEARCH_LIMIT, Inbox, ORPHAN_MS } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { Presence } from '../../src/core/types.ts';
import { presentRoot } from '../../src/integrations/bellwether/ancestry.ts';
import { agentName, presenceOf } from '../../web/queue.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = 100 * DAY;
const DEAD = 3000;

/** A row as a connection leaves it, with the origin each harness reports. */
function row(agent: string, lastSeen: number, extra: Partial<Presence> = {}): Presence {
  return {
    agent, online: false, lastSeen, leftAt: lastSeen, token: 'tok-1234567890',
    origin: { harness: 'claude-code', session: `${agent.slice(7)}-0000-4000-8000-000000000000`, name: `Fix the retry flag of service ${agent.slice(-4)}`, host: 'laptop', herdrPane: 'w12:p3' },
    ...extra,
  };
}

/** An inbox that kept the rows of 3,000 sessions gone for days, beside the four rows a client reads. */
function busy() {
  const store = new MemoryStorage();
  const inbox = new Inbox(store, () => NOW);
  for (let i = 0; i < DEAD; i++) store.put<Presence>('presence', `claude:dead-${String(i).padStart(4, '0')}`, row(`claude:dead-${String(i).padStart(4, '0')}`, NOW - 2 * DAY - i * 60_000));
  store.put<Presence>('presence', 'claude:live', { ...row('claude:live', NOW), online: true, leftAt: undefined });
  // A session that left 20 minutes ago, with no card: Bellwether still counts it alive as an ancestor for an hour.
  store.put<Presence>('presence', 'claude:left', row('claude:left', NOW - 20 * 60_000));
  // A session gone for days whose card is still on show, and one the person pinned.
  store.put<Presence>('presence', 'claude:asks', row('claude:asks', NOW - 3 * DAY));
  store.put<Presence>('presence', 'claude:pinned', row('claude:pinned', NOW - 4 * DAY));
  store.put<Presence>('presence', 'claude:proposer', row('claude:proposer', NOW - 5 * DAY));
  return { store, inbox };
}

async function withCards() {
  const { store, inbox } = busy();
  const caller = { token: (await inbox.createToken('agents', 'agent')).token.id, role: 'agent' as const };
  inbox.postCard(caller, { id: 'c1', agent: 'claude:asks', title: 'Which region goes first?' });
  // A system card an agent asked for names that agent in `proposedBy`: its own row leaves the state, the proposal's stays.
  inbox.proposeGuidance('Write the title as a question.', 'It reads better.', { caller, agent: 'claude:proposer' });
  inbox.setSettings({ pinAdd: [{ agent: 'claude:pinned' }] });
  return { store, inbox };
}

describe('the presence GET /v1/state sends', () => {
  it('stays small when the inbox keeps the rows of 3,000 sessions that left days ago', async () => {
    const { inbox } = await withCards();
    const bytes = new TextEncoder().encode(JSON.stringify(inbox.summaryState())).byteLength;
    assert.ok(bytes < 16 * 1024, `the state is ${bytes} bytes`);
    assert.ok(new TextEncoder().encode(JSON.stringify(inbox.state())).byteLength < 16 * 1024, 'the whole state leaves them out too');
  });

  it('keeps the rows a client reads: online, left within the hour, a shown card\'s agent, a proposer and a pin', async () => {
    const { inbox } = await withCards();
    const presence = inbox.summaryState().presence;
    assert.deepEqual(Object.keys(presence).sort(), ['claude:asks', 'claude:left', 'claude:live', 'claude:pinned', 'claude:proposer']);
    // The count is what tells the Agents section its search has rows to find, in an inbox where the state sends no agent.
    assert.equal(inbox.summaryState().presenceHidden, DEAD);
    assert.equal(inbox.state().presenceHidden, DEAD);
    assert.deepEqual(Object.keys(inbox.state().presence).sort(), Object.keys(presence).sort());
    for (const p of Object.values(presence)) assert.equal(p.token, undefined, 'a row never sends its token');
  });

  it('still gives each client what it reads from a row', async () => {
    const { inbox } = await withCards();
    const s = inbox.summaryState();
    // Bellwether counts an ancestor alive for an hour after its stream closed, card or none.
    assert.equal(presentRoot(s.presence['claude:left'], NOW), true);
    // The card's pill reads its agent's row, and the queue names the agent from it.
    const card = s.cards.find((c) => c.id === 'c1')!;
    assert.match(presenceOf(card, s)?.[1] ?? '', /^Not connected/);
    assert.equal(agentName('claude:asks', s.cards, s.presence), 'Fix the retry flag of service asks');
    // A pin names its agent even when the agent has no card on show.
    assert.equal(agentName('claude:pinned', s.cards, s.presence), 'Fix the retry flag of service nned');
    assert.equal(agentName('claude:proposer', s.cards, s.presence), 'Fix the retry flag of service oser');
  });
});

describe('GET /v1/agents?q=', () => {
  it('finds an agent that left days ago by its name, its id or its pane, whatever the case', () => {
    const { inbox } = busy();
    assert.deepEqual(inbox.findAgents('SERVICE 0042').agents.map((p) => p.agent), ['claude:dead-0042']);
    assert.deepEqual(inbox.findAgents('dead-1999').agents.map((p) => p.agent), ['claude:dead-1999']);
    assert.deepEqual(inbox.findAgents('devex').agents.map((p) => p.agent), [], 'a row that reported no workspace is found by nothing else');
    const pane = inbox.findAgents('w12:p3');
    assert.equal(pane.agents.length, AGENT_SEARCH_LIMIT);
    assert.equal(pane.more, true, 'the answer says when more rows match than it sends');
    // The newest sessions come first, so the cut keeps the ones a person most likely means.
    assert.deepEqual(pane.agents.slice(0, 2).map((p) => p.agent), ['claude:live', 'claude:left']);
    for (const p of pane.agents) assert.equal(p.token, undefined, 'a row never sends its token');
  });

  it('counts no hidden row when the state sends every one', () => {
    const store = new MemoryStorage();
    const inbox = new Inbox(store, () => NOW);
    store.put<Presence>('presence', 'claude:live', { agent: 'claude:live', online: true, lastSeen: NOW });
    assert.equal(inbox.summaryState().presenceHidden, 0);
  });

  it('finds a session that left days ago by the workspace it ran in, and whose row the state leaves out', () => {
    const { store, inbox } = busy();
    // A row of the hidden ones: the state sends the five a client reads, and this session is among the 3,000 it leaves out.
    store.put<Presence>('presence', 'claude:dead-1999', { ...row('claude:dead-1999', NOW - 2 * DAY), origin: { ...row('claude:dead-1999', NOW).origin, herdrWorkspace: 'Devex' } });
    assert.deepEqual(inbox.findAgents('devex').agents.map((p) => p.agent), ['claude:dead-1999']);
    const shown = inbox.summaryState();
    assert.equal(shown.presence['claude:dead-1999'], undefined, 'the row the search found is one the state hides');
  });

  it('answers nothing for an empty search, and never lists the inbox itself', () => {
    const { store, inbox } = busy();
    store.put<Presence>('presence', 'system', { agent: 'system', online: true, lastSeen: NOW });
    assert.deepEqual(inbox.findAgents('   '), { agents: [], more: false });
    assert.equal(inbox.findAgents('system').agents.length, 0);
  });

  it('answers the owner, and refuses an agent token', async () => {
    const { inbox } = busy();
    const handle = createHandler(inbox, { heartbeatMs: 50 });
    const owner = (await inbox.createToken('page', 'owner')).secret;
    const agent = (await inbox.createToken('agents', 'agent')).secret;
    const get = (token: string) => handle(new Request('http://inbox.test/v1/agents?q=dead-0007', { headers: { authorization: `Bearer ${token}` } }));
    const res = await get(owner);
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { agents: Presence[] }).agents.map((p) => p.agent), ['claude:dead-0007']);
    assert.equal((await get(agent)).status, 403);
  });

  it('keeps the rows the state leaves out, so the search still reads them', () => {
    const { store, inbox } = busy();
    inbox.sweep();
    assert.ok(store.get<Presence>('presence', 'claude:dead-2999'), 'a row younger than 30 days stays in storage');
    assert.ok(ORPHAN_MS < 2 * DAY);
  });
});
