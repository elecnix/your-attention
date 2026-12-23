// One predicate decides which connection or webhook carries a card: the agent id the card names, and a credential that
// carries the card. The answer stream already used it, and the answer webhook, the revoke notice, the reassignment
// notice and the dead-letter list used the card's token instead, so a card the person posted went unheard. See issues
// #232 and #233.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { newSealKeys, sealValue } from '../../src/core/sealed.ts';
import type { SecretSources } from '../../src/core/secret-sources.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { AccessGrant } from '../../src/core/secret-sources.ts';
import type { AgentEvent, AnswerEvent, NewCard } from '../../src/core/types.ts';
import { recordingFetch, type RecordedCall } from '../fetch-calls.ts';

/** An inbox whose tokens have rows, so a card's token has the role the inbox looks up, and whose webhook calls a test reads. */
async function setup() {
  let t = 1_000_000;
  const sent: RecordedCall[] = [];
  const fetcher = recordingFetch(sent, { status: 200 });
  // The source a secret_access card releases from, so an answer can hold a grant the person later revokes.
  const candidate = { id: 'db-staging', label: 'Staging database', source: 'age', instance: 'laptop', type: 'file' };
  const secretSources: SecretSources = {
    list: async () => [],
    lookup: async () => ({ candidates: [candidate], sources: [] }),
    release: async (_source, _candidate, publicKey) => sealValue(publicKey, 'postgres://demo:not-real@localhost/demo'),
  };
  const inbox = new Inbox(new MemoryStorage(), () => ++t, undefined, { fetch: fetcher, secretSources });
  const token = async (name: string, role: 'owner' | 'agent'): Promise<Caller> => ({ token: (await inbox.createToken(name, role)).token.id, role });
  const settle = async (): Promise<void> => { while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]); };
  return { inbox, sent, settle, owner: await token('page', 'owner'), agentA: await token('laptop', 'agent'), agentB: await token('another laptop', 'agent') };
}

const subscribe = (url = 'https://example.com/hooks/abc'): NewCard => ({
  agent: 'cli:deploy', kind: 'system', title: 'Subscribe',
  system: { type: 'subscribe', webhook: { url }, events: ['answer'] },
});

/** A body that places secret_access as card_post fills it, with one candidate the answer can grant. */
const accessBody = (publicKey: JsonWebKey): string => `root = Card([db])\ndb = widget secret_access ${JSON.stringify({
  name: 'DATABASE_URL',
  publicKey: JSON.stringify(publicKey),
  candidates: JSON.stringify([{ id: 'db-staging', label: 'Staging database', source: 'age', instance: 'laptop', type: 'file' }]),
})}`;

const grant = (until = 1_000_000 + 3_600_000): { grant: string; source: string; instance: string; until: number } => ({ grant: 'db-staging', source: 'age', instance: 'laptop', until });

describe('a card travels by the agent id and a credential that carries it', () => {
  it('calls the webhook of the agent on a card the person posted, whose token is the owner\'s', async () => {
    const { inbox, owner, agentA, sent, settle } = await setup();
    const r = inbox.subscribe(agentA, subscribe());
    await inbox.answer(r.card.id, { version: 1, values: { choice: 'approve' } });
    inbox.postCard(owner, { id: 'c1', agent: 'cli:deploy', title: 'Ship it?' });
    await inbox.answer('c1', { version: 1, comment: 'go' });
    await settle();
    assert.equal(sent.length, 1, 'the webhook heard of the answer');
    assert.equal((JSON.parse(sent[0]!.body) as AnswerEvent).card.id, 'c1');
  });

  it('calls the webhook that asked first when two credentials of one agent could carry a card the person posted', async () => {
    const { inbox, owner, agentA, agentB, sent, settle } = await setup();
    const first = inbox.subscribe(agentA, subscribe('https://example.com/hooks/first'));
    await inbox.answer(first.card.id, { version: 1, values: { choice: 'approve' } });
    const second = inbox.subscribe(agentB, subscribe('https://example.com/hooks/second'));
    await inbox.answer(second.card.id, { version: 1, values: { choice: 'approve' } });
    inbox.postCard(owner, { id: 'c2', agent: 'cli:deploy', title: 'Ship it?' });
    await inbox.answer('c2', { version: 1, comment: 'go' });
    await settle();
    assert.deepEqual(sent.map((call) => call.url), ['https://example.com/hooks/first'], 'one address, the one that asked first');
  });

  it('keeps another client\'s webhook quiet, as the answer stream does', async () => {
    const { inbox, agentA, agentB, sent, settle } = await setup();
    const r = inbox.subscribe(agentB, subscribe());
    await inbox.answer(r.card.id, { version: 1, values: { choice: 'approve' } });
    inbox.postCard(agentA, { id: 'c3', agent: 'cli:deploy', title: 'Ship it?' });
    await inbox.answer('c3', { version: 1, comment: 'go' });
    await settle();
    assert.equal(sent.length, 0, 'the credential that posted the card has no webhook');
  });

  it('sends a revoke for a grant on a card the person posted over the agent credential', async () => {
    const { inbox, owner, agentA } = await setup();
    const keys = await newSealKeys();
    await inbox.secretLookup(agentA, { name: 'DATABASE_URL' });
    inbox.postCard(owner, { id: 'c4', agent: 's1', title: 'Database?', body: accessBody(keys.publicKey) });
    const answer = await inbox.answer('c4', { version: 1, values: { DATABASE_URL: grant() } });
    const caseId = (answer.values['DATABASE_URL'] as AccessGrant).case;
    const heard: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => heard.push(ev));
    inbox.revokeGrant(owner, 'c4', 'DATABASE_URL');
    const ev = heard.find((e) => e.type === 'revoke');
    assert.ok(ev?.type === 'revoke', 'the agent stream heard the revoke');
    assert.equal(ev.card.id, 'c4');
    assert.equal(ev.case, caseId);
  });

  it('tells an agent on another credential that a card the person posted moved to it', async () => {
    const { inbox, owner, agentB } = await setup();
    inbox.postCard(owner, { id: 'c5', agent: 'claude:child', title: 'Which schema?' });
    const heard: AgentEvent[] = [];
    inbox.connect(agentB, 'claude:parent', (ev) => heard.push(ev));
    inbox.reassign(owner, 'c5', { to: 'claude:parent', why: 'fix-login retired' });
    const ev = heard.find((e) => e.type === 'reassigned');
    assert.ok(ev?.type === 'reassigned', 'the new holder heard of the move');
    assert.equal(ev.card.id, 'c5');
    assert.equal(inbox.getCard('c5').token, owner.token, 'the card still keeps the credential that posted it');
  });

  it('lets the connection that took a card the person posted acknowledge its answer and its notice', async () => {
    const { inbox, owner, agentB } = await setup();
    inbox.postCard(owner, { id: 'c6', agent: 'claude:child', title: 'Which schema?' });
    const heard: AgentEvent[] = [];
    inbox.connect(agentB, 'claude:parent', (ev) => heard.push(ev));
    inbox.reassign(owner, 'c6', { to: 'claude:parent', why: 'fix-login retired' });
    const at = inbox.getCard('c6').reassignedFrom?.at(-1)?.at;
    assert.equal(typeof inbox.ackNotice(agentB, 'c6', at).reassignedFrom?.at(-1)?.noticeReadAt, 'number');
    await inbox.answer('c6', { version: 1, comment: 'The new one.' });
    assert.ok(heard.some((e) => e.type === 'answer' && e.card.id === 'c6'), 'the new holder took the answer');
    assert.ok(inbox.ack(agentB, 'c6').readAt, 'the session that received the answer marked it read');
  });
});

describe('the dead-letter list holds every answer no connection can take', () => {
  it('lists the answer of an agent connected under another credential, with the sentence the card shows', async () => {
    const { inbox, agentA, agentB } = await setup();
    inbox.postCard(agentA, { id: 'c7', agent: 's1', title: 'Use SQLite?' });
    inbox.connect(agentB, 's1', () => {});
    const answer = await inbox.answer('c7', { version: 1, comment: 'Yes.' });
    const waiting = inbox.deadLetters();
    assert.deepEqual(waiting.map((d) => d.card.id), ['c7'], 'the person finds the answer where the waiting ones are listed');
    assert.equal(waiting[0]?.answer.undelivered, answer.undelivered, 'the reason the card shows travels with the list');
    assert.match(waiting[0]?.answer.undelivered ?? '', /another credential of this inbox/);
  });

  it('lists it once the other credential is the only one, and stops once the posting credential connects', async () => {
    const { inbox, agentA, agentB } = await setup();
    inbox.postCard(agentA, { id: 'c8', agent: 's1', title: 'Use SQLite?' });
    inbox.connect(agentB, 's1', () => {});
    await inbox.answer('c8', { version: 1, comment: 'Yes.' });
    assert.deepEqual(inbox.deadLetters().map((d) => d.card.id), ['c8']);
    const heard: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => heard.push(ev));
    assert.deepEqual(inbox.deadLetters(), [], 'the connection that can take it empties the list');
    assert.equal(heard.filter((e) => e.type === 'answer').length, 1);
  });
});
