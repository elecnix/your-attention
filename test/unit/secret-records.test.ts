// The records of the secrets an agent holds: what the person sees, what a revoke or an expiry takes back, what a source
// can seal again, and the value that must appear nowhere. SPEC.md#secrets-the-person-holds holds the contract.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { MAX_RETENTION_MS, TOMBSTONE_MS, TYPED_RETENTION_MS } from '../../src/core/secret-records.ts';
import { newSealKeys, openSealed, sealValue, withoutSealed } from '../../src/core/sealed.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { AccessGrant, Candidate, SecretSources } from '../../src/core/secret-sources.ts';
import type { AgentEvent, Answer, Card, SecretInfo } from '../../src/core/types.ts';

const owner: Caller = { token: 'to', role: 'owner' };
const agent: Caller = { token: 'ta', role: 'agent' };
const other: Caller = { token: 'tb', role: 'agent' };
const extension: Caller = { token: 'te', role: 'extension' };
const NOW = 1_800_000_000_000;
const MARKER = 'sk-live-marker-8f3c2a';
const DB_VALUE = 'postgres://demo:not-real@localhost/demo';
const DB: Candidate = { id: 'db-staging', label: 'Staging database', source: 'age', instance: 'laptop', type: 'file' };

/** A stand-in source whose release of DB_VALUE can be held open, so a test can revoke while it works. */
function standIn() {
  let gate: Promise<void> | undefined;
  let opened: (() => void) | undefined;
  const sources: SecretSources = {
    list: async () => [],
    lookup: async () => ({ candidates: [DB], sources: [] }),
    release: async (_source, candidate, publicKey) => {
      if (gate) await gate;
      if (candidate !== 'db-staging') throw new Error('the item is gone');
      return sealValue(publicKey, DB_VALUE);
    },
  };
  return {
    sources,
    hold: () => { gate = new Promise<void>((r) => { opened = r; }); },
    open: async () => { for (let i = 0; i < 100 && !opened; i++) await new Promise(setImmediate); opened?.(); },
  };
}

function setup(opts: { sources?: SecretSources } = {}) {
  let now = NOW;
  const store = new MemoryStorage();
  const inbox = new Inbox(store, () => now, undefined, opts.sources ? { secretSources: opts.sources } : {});
  const events: AgentEvent[] = [];
  return { inbox, store, events, clock: { advance: (ms: number) => { now += ms; } } };
}

/** A card whose body asks for a typed secret, with a public key card_post would have filled in. */
async function typedCard(inbox: Inbox, keys: { publicKey: JsonWebKey }, name = 'API_KEY'): Promise<Card> {
  const body = `root = Card([intro, key])\nintro = TextContent("A key.")\nkey = widget secret ${JSON.stringify({ name, publicKey: JSON.stringify(keys.publicKey) })}`;
  return inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'A key?', body });
}

/** A card whose body asks for access, with the candidates the lookup gave. */
async function accessCard(inbox: Inbox, keys: { publicKey: JsonWebKey }): Promise<Card> {
  const body = `root = Card([intro, db])\nintro = TextContent("To run the migration.")\ndb = widget secret_access ${JSON.stringify({ name: 'DATABASE_URL', publicKey: JSON.stringify(keys.publicKey), candidates: JSON.stringify([DB]) })}`;
  return inbox.postCard(agent, { id: 'c2', agent: 's1', title: 'Access to the database?', body });
}

const grantChoice = (until = NOW + 3_600_000) => ({ grant: 'db-staging', source: 'age', instance: 'laptop', until });

describe('a secret the person grants is a record', () => {
  it('keeps metadata and the sealed value, and gives the ciphertext only to the session that received it', async () => {
    const { inbox } = setup();
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    await inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, by: owner });

    const listed = inbox.listSecrets(owner);
    assert.equal(listed.length, 1);
    const record = listed[0]!;
    assert.equal(record.name, 'API_KEY');
    assert.equal(record.agent, 's1');
    assert.equal(record.card, 'c1');
    assert.equal(record.state, 'live');
    assert.equal(record.scope, 'session');
    assert.equal(record.expiresAt, NOW + TYPED_RETENTION_MS);
    assert.equal(record.ceiling, NOW + TYPED_RETENTION_MS);
    assert.equal(record.opens, 0);
    // Every client sees metadata: no token, no ciphertext.
    assert.doesNotMatch(JSON.stringify(listed), /"token"|"sealed"|"openedBy"|"told"/);

    const mine = inbox.getSecret(agent, record.id, 's1');
    assert.equal(mine.session, true);
    assert.ok(mine.sealed, 'the posting session opens it');
    assert.equal(await openSealed(keys.privateKey, mine.sealed!), MARKER);

    // Another session of the same agent gets the metadata, not the value.
    const theirs = inbox.getSecret(other, record.id, 's1');
    assert.equal(theirs.session, false);
    assert.equal(theirs.sealed, undefined);

    // The owner gets metadata only, and an extension is refused.
    assert.equal(inbox.getSecret(owner, record.id).sealed, undefined);
    assert.throws(() => inbox.getSecret(extension, record.id, 's1'), (e: unknown) => e instanceof InboxError && e.status === 403);
  });

  it('shows the agent’s live secrets on every one of its cards, and on no other agent’s', async () => {
    const { inbox } = setup();
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    await inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, by: owner });
    inbox.postCard({ token: 'tb', role: 'agent' }, { id: 'c9', agent: 's2', title: 'Something else' });

    const shown = inbox.cardDetail('c1', true);
    assert.equal(shown.secrets.length, 1);
    assert.equal(shown.secrets[0]!.name, 'API_KEY');
    assert.equal(inbox.cardDetail('c9', true).secrets.length, 0);
  });

  it('replaces the record when a later answer grants the same name, and takes the old ciphertext out of the answer', async () => {
    const { inbox } = setup();
    const first = await newSealKeys();
    await typedCard(inbox, first);
    const oldSealed = await sealValue(first.publicKey, 'first-value');
    await inbox.answer('c1', { version: 1, values: { API_KEY: oldSealed }, by: owner });
    const old = inbox.listSecrets(owner)[0]!;

    const second = await newSealKeys();
    await inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(second.publicKey, 'second-value') }, by: owner });
    const records = inbox.listSecrets(owner);
    assert.equal(records.length, 1, 'one record per agent and name');
    assert.notEqual(records[0]!.id, old.id);
    assert.throws(() => inbox.getSecret(owner, old.id), (e: unknown) => e instanceof InboxError && e.status === 404);
    const stored = JSON.stringify(inbox.cardDetail('c1', true).answer?.previous);
    assert.equal(stored.includes(oldSealed.data), false, 'the replaced ciphertext left every earlier version');
  });

  it('keeps the clock and the case when the person re-answers with the same sealed value', async () => {
    const { inbox, clock } = setup();
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    const sealed = await sealValue(keys.publicKey, MARKER);
    await inbox.answer('c1', { version: 1, values: { API_KEY: sealed }, by: owner });
    const before = inbox.listSecrets(owner)[0]!;
    clock.advance(60_000);
    await inbox.answer('c1', { version: 1, values: { API_KEY: sealed }, comment: 'fixed a typo', by: owner });
    const after = inbox.listSecrets(owner)[0]!;
    assert.equal(after.id, before.id);
    assert.equal(after.receivedAt, before.receivedAt);
    assert.equal(after.case, before.case);
  });
});

describe('taking a secret back', () => {
  it('ends it when the person unchecks it on the card’s answer, and tells the session', async () => {
    const { inbox, events } = setup();
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    await inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, by: owner });
    const record = inbox.listSecrets(owner)[0]!;
    inbox.connect(agent, 's1', (ev) => events.push(ev));

    await inbox.answer('c1', { version: 1, values: {}, comment: 'no longer needed', revokeSecrets: [record.id], by: owner });
    const ended = inbox.listSecrets(owner)[0]!;
    assert.equal(ended.state, 'revoked');
    assert.equal(ended.endedBy, 'person');
    assert.equal(ended.endedAt, NOW);
    assert.equal(inbox.getSecret(agent, record.id, 's1').sealed, undefined);
    const ev = events.find((e) => e.type === 'secret');
    assert.ok(ev && ev.type === 'secret');
    assert.equal(ev.reason, 'revoked');
    assert.equal(ev.secret.name, 'API_KEY');
    // The ciphertext left every stored version of the answer.
    assert.doesNotMatch(JSON.stringify(inbox.cardDetail('c1', true)), /"sealed"/);
  });

  it('sends a pending end first when the session reconnects', async () => {
    const { inbox, events } = setup();
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    await inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, by: owner });
    const record = inbox.listSecrets(owner)[0]!;
    inbox.forgetSecret(owner, record.id);
    assert.equal(events.length, 0, 'no stream was open');
    inbox.connect(agent, 's1', (ev) => events.push(ev));
    const ev = events.find((e) => e.type === 'secret');
    assert.ok(ev && ev.type === 'secret');
    assert.equal(ev.reason === 'forgotten', true);
  });

  it('forgets one when the agent asks, and reports it already ended a second time', async () => {
    const { inbox } = setup();
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    await inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, by: owner });
    const record = inbox.listSecrets(owner)[0]!;
    assert.equal(inbox.forgetSecret(agent, record.id, 's1').state, 'forgotten');
    assert.equal(inbox.forgetSecret(agent, record.id, 's1').state, 'forgotten');
    assert.equal(inbox.getSecret(agent, record.id, 's1').sealed, undefined);
  });

  it('ends at its deadline on the next read, without waiting for the alarm', async () => {
    const { inbox, clock } = setup();
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    await inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, by: owner });
    const record = inbox.listSecrets(owner)[0]!;
    clock.advance(TYPED_RETENTION_MS);
    const read = inbox.getSecret(agent, record.id, 's1');
    assert.equal(read.secret.state, 'expired');
    assert.equal(read.sealed, undefined);
    assert.equal(inbox.getSecret(owner, record.id).secret.endedBy, 'clock');
  });

  it('sweeps the record a week after it ended, and no sooner', async () => {
    const { inbox, clock } = setup();
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    await inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, by: owner });
    const record = inbox.listSecrets(owner)[0]!;
    inbox.forgetSecret(owner, record.id);
    clock.advance(TOMBSTONE_MS - 1);
    inbox.sweep();
    assert.equal(inbox.listSecrets(owner).length, 1);
    clock.advance(1);
    inbox.sweep();
    assert.equal(inbox.listSecrets(owner).length, 0);
  });

  it('lets the person extend a live record, and an agent only shorten it', async () => {
    const { inbox, clock } = setup();
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    await inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, by: owner });
    const record = inbox.listSecrets(owner)[0]!;
    clock.advance(60_000);

    const later = NOW + 86_400_000;
    assert.equal(inbox.expireSecret(owner, record.id, { expiresAt: later }).expiresAt, later);
    assert.throws(() => inbox.expireSecret(agent, record.id, { agent: 's1', expiresAt: later + 1 }), (e: unknown) => e instanceof InboxError && e.status === 403);
    assert.equal(inbox.expireSecret(agent, record.id, { agent: 's1', expiresAt: NOW + 120_000 }).expiresAt, NOW + 120_000);
    assert.throws(() => inbox.expireSecret(owner, record.id, { expiresAt: NOW }), (e: unknown) => e instanceof InboxError && e.status === 400);
    assert.throws(() => inbox.expireSecret(owner, record.id, { expiresAt: NOW + MAX_RETENTION_MS + 1 }), (e: unknown) => e instanceof InboxError && e.status === 400);

    inbox.forgetSecret(owner, record.id);
    assert.throws(() => inbox.expireSecret(owner, record.id, { expiresAt: later }), (e: unknown) => e instanceof InboxError && e.status === 409);
  });
});

describe('a secret a source released', () => {
  async function sourceGranted() {
    const s = standIn();
    const { inbox, clock } = setup({ sources: s.sources });
    const keys = await newSealKeys();
    await inbox.secretLookup(agent, { name: 'DATABASE_URL' });
    await accessCard(inbox, keys);
    await inbox.answer('c2', { version: 1, values: { DATABASE_URL: grantChoice() }, by: owner });
    return { inbox, clock, s, keys, record: inbox.listSecrets(owner)[0]! as SecretInfo };
  }

  it('is listed for the agent, with where it came from, for the ceiling the person chose', async () => {
    const { record } = await sourceGranted();
    assert.equal(record.scope, 'agent');
    assert.deepEqual(record.source, { name: 'age', instance: 'laptop', candidate: 'db-staging' });
    assert.equal(record.expiresAt, NOW + 3_600_000);
    assert.equal(record.ceiling, NOW + 3_600_000);
  });

  it('is sealed again for the session that posted the card, and for no other', async () => {
    const { inbox, record } = await sourceGranted();
    const fresh = await newSealKeys();
    const opened = await inbox.openSecret(agent, record.id, { agent: 's1', publicKey: fresh.publicKey });
    assert.equal(await openSealed(fresh.privateKey, opened.sealed), DB_VALUE);
    const after = inbox.listSecrets(owner)[0]!;
    assert.equal(after.opens, 1);
    assert.equal(after.lastOpenedAt, NOW);
    await assert.rejects(inbox.openSecret(other, record.id, { agent: 's1', publicKey: fresh.publicKey }), (e: unknown) => e instanceof InboxError && e.status === 403);
  });

  it('refuses an agent that is not the record’s, and a typed secret', async () => {
    const { inbox, record } = await sourceGranted();
    const fresh = await newSealKeys();
    await assert.rejects(inbox.openSecret(other, record.id, { agent: 's2', publicKey: fresh.publicKey }), (e: unknown) => e instanceof InboxError && e.status === 404);
    await assert.rejects(inbox.openSecret(other, record.id, { agent: 's1', publicKey: fresh.publicKey }), (e: unknown) => e instanceof InboxError && e.status === 403);
    const typed = setup();
    const keys = await newSealKeys();
    await typedCard(typed.inbox, keys);
    await typed.inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, by: owner });
    const own = typed.inbox.listSecrets(owner)[0]!;
    await assert.rejects(typed.inbox.openSecret(agent, own.id, { agent: 's1', publicKey: fresh.publicKey }), (e: unknown) => e instanceof InboxError && e.status === 409);
  });

  it('ends the record when a later answer declines the same access field', async () => {
    const { inbox } = setup({ sources: standIn().sources });
    const keys = await newSealKeys();
    await inbox.secretLookup(agent, { name: 'DATABASE_URL' });
    await accessCard(inbox, keys);
    await inbox.answer('c2', { version: 1, values: { DATABASE_URL: grantChoice() }, by: owner });
    assert.equal(inbox.listSecrets(owner)[0]!.state, 'live');
    await inbox.answer('c2', { version: 1, values: { DATABASE_URL: { decline: true } }, by: owner });
    const ended = inbox.listSecrets(owner)[0]!;
    assert.equal(ended.state, 'revoked');
    assert.equal(ended.endedBy, 'person');
  });

  it('hands on nothing when the person revokes while the source is releasing it', async () => {
    const { inbox, record, s } = await sourceGranted();
    const fresh = await newSealKeys();
    s.hold();
    const opening = inbox.openSecret(agent, record.id, { agent: 's1', publicKey: fresh.publicKey });
    await s.open();
    assert.equal(inbox.forgetSecret(owner, record.id).state, 'forgotten');
    await assert.rejects(opening, (e: unknown) => e instanceof InboxError && e.status === 409);
    assert.equal(inbox.listSecrets(owner)[0]!.state, 'forgotten');
  });
});

describe('the value appears nowhere the person or another agent can read', () => {
  it('leaks no plaintext into the record, the card, the answer, the events or the store', async () => {
    const { inbox, store, events } = setup();
    inbox.connect(agent, 's1', (ev) => events.push(ev));
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    const sealed = await sealValue(keys.publicKey, MARKER);
    await inbox.answer('c1', { version: 1, values: { API_KEY: sealed }, by: owner });

    const card = inbox.getCard('c1');
    const storedAnswer = store.get<Answer>('answers', 'c1')!;
    const surfaces: unknown[] = [
      inbox.listSecrets(owner),
      inbox.listSecrets(agent, 's1'),
      inbox.cardDetail('c1', true),
      inbox.getSecret(owner, inbox.listSecrets(owner)[0]!.id),
      store.list('secrets'),
      store.list('answers'),
      store.list('cards'),
      events,
      // Hooks, triage and answer webhooks read the answer through this, which drops every sealed field.
      withoutSealed(card, storedAnswer),
    ];
    for (const surface of surfaces) assert.doesNotMatch(JSON.stringify(surface), new RegExp(MARKER));
    // The ciphertext is what the store holds, and the answer's field is that ciphertext, not the value.
    const answer = store.get<Answer>('answers', 'c1')!;
    assert.deepEqual((answer.values['API_KEY'] as { data: string }).data.length > 0, true);
    assert.doesNotMatch(JSON.stringify(answer), new RegExp(MARKER));
  });

  it('leaks no plaintext through the card the agent reads, after the person revokes it', async () => {
    const { inbox, events } = setup();
    inbox.connect(agent, 's1', (ev) => events.push(ev));
    const keys = await newSealKeys();
    await typedCard(inbox, keys);
    await inbox.answer('c1', { version: 1, values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, by: owner });
    const record = inbox.listSecrets(owner)[0]!;
    await inbox.answer('c1', { version: 1, revokeSecrets: [record.id], by: owner });
    for (const surface of [inbox.cardDetail('c1', true), inbox.listSecrets(agent, 's1'), events]) {
      assert.doesNotMatch(JSON.stringify(surface), new RegExp(MARKER));
    }
  });
});
