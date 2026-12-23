// An answer acts only on the card version the person read. Each field whose value acts for the posting session gets
// one test here: the person read version 1, the agent revised the card to version 2, and the answer that states
// version 1 does nothing, with the reason in what the person or the agent reads. An answer that states no version
// is refused for each of these fields, because without it the inbox cannot know which version the person read.
// SPEC.md#an-answer-states-the-version-it-read holds the rule.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeAnswer } from '../../src/client.ts';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { base32Encode, totp } from '../../src/core/otp.ts';
import type { PrivilegedRunner } from '../../src/core/privileged.ts';
import type { Candidate, SecretSources, SourceInfo } from '../../src/core/secret-sources.ts';
import { newSealKeys, sealValue } from '../../src/core/sealed.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { FileOtpKeys } from '../../src/core/otp.ts';
import type { Answer } from '../../src/core/types.ts';
import { sending } from './typing-fixture.ts';

const agent: Caller = { token: 'ta', role: 'agent' };
const owner: Caller = { token: 'to', role: 'owner' };
const NOW = 1_800_000_000_000 + 10_000;
const SESSION = 'release-session';

const rejects = (status: number, message: RegExp) => (e: unknown): boolean => e instanceof InboxError && e.status === status && message.test(e.message);
const stored = (inbox: Inbox, id: string): Answer | undefined => (inbox as unknown as { store: MemoryStorage }).store.get<Answer>('answers', id);

/** Post a card, then revise it once with new words around the same field, so the field the person read is still there. */
function postAndRevise(inbox: Inbox, id: string, body: string): void {
  inbox.postCard(agent, { id, agent: SESSION, title: 'Go ahead?', text: 'First reading.', body });
  const revised = inbox.postCard(agent, { id, agent: SESSION, title: 'Go ahead?', text: 'The agent changed what this card asks.', body });
  assert.equal(revised.version, 2);
}

describe('an answer to an earlier version acts on nothing', () => {
  it('approval: the sentence is not typed, and the line says the card changed', async () => {
    const sent: string[] = [];
    const inbox = new Inbox(new MemoryStorage(), () => NOW, new MemoryBlobs(), { typing: sending(async (_pane, text) => { sent.push(text); }) });
    inbox.postCard(agent, { id: 'a1', agent: SESSION, title: 'Push?', approvals: [{ pane: 'w6P:p2', text: 'Yes, push the tag v1.2.0.' }] });
    inbox.postCard(agent, { id: 'a1', agent: SESSION, title: 'Push?', approvals: [{ pane: 'w6P:p2', text: 'Yes, push the tag v9.9.9.' }] });
    const answer = await inbox.answer('a1', { values: { approval_0: true }, version: 1, by: owner });
    assert.deepEqual(sent, []);
    assert.match(describeAnswer(inbox.getCard('a1'), answer), /approved, but not sent: the card changed after you answered it: answer it again to send this/);
    await assert.rejects(inbox.answer('a1', { values: { approval_0: true }, by: owner }), rejects(400, /^version is required with approval_0: send the version of the card the person read$/));
    // A decline types nothing, so it needs no version.
    const declined = await inbox.answer('a1', { values: { approval_0: false }, comment: 'Not this tag.', by: owner });
    assert.deepEqual([declined.version, declined.values['approval_0'], sent], [2, false, []]);
  });

  it('one-time code: no ticket is minted, and an answer without a version is refused', async () => {
    const key = new TextEncoder().encode('12345678901234567890');
    const keys = new Map<string, Uint8Array>();
    const store: FileOtpKeys = { mode: 'file', holder: 'the test inbox', save: async (l, k) => { keys.set(l, new Uint8Array(k)); }, load: async (l) => keys.get(l), remove: async (l) => { keys.delete(l); } };
    const inbox = new Inbox(new MemoryStorage(), () => NOW, undefined, { otpKeys: store });
    await inbox.otpEnroll(owner, 'npm', { key: base32Encode(key), code: await totp(key, NOW), allow: [SESSION] });
    const session = await newSealKeys();
    postAndRevise(inbox, 'c1', `root = Card([npm])\nnpm = widget otp ${JSON.stringify({ name: 'NPM_OTP', key: 'npm', purpose: 'npm stage publish your-attention@1.4.0', publicKey: JSON.stringify(session.publicKey) })}`);
    await assert.rejects(inbox.answer('c1', { values: { NPM_OTP: 'approve' }, version: 1, by: owner }), rejects(409, /NPM_OTP: the card changed to version 2 after you read version 1/));
    await assert.rejects(inbox.answer('c1', { values: { NPM_OTP: 'approve' }, by: owner }), rejects(400, /^version is required with NPM_OTP: send the version of the card the person read$/));
    assert.equal(stored(inbox, 'c1'), undefined);
    assert.equal((inbox as unknown as { store: MemoryStorage }).store.list('otptickets').length, 0);
  });

  it('privileged action: the command does not run, even though the card still shows the same command', async () => {
    const calls: string[] = [];
    const runner: PrivilegedRunner = { machine: 'test-machine', run: async (command) => { calls.push(command); return { exitCode: 0, output: 'ran\n' }; } };
    const inbox = new Inbox(new MemoryStorage(), () => NOW, undefined, { privileged: runner });
    const { token } = await inbox.createToken('page', 'owner');
    const me: Caller = { token: token.id, role: 'owner' };
    const command = 'touch /tmp/ya-fixture-marker';
    postAndRevise(inbox, 'p1', `root = Card([run])\nrun = widget privileged_action ${JSON.stringify({ name: 'run_it', command, machine: 'test-machine', changes: 'Creates a marker file' })}`);
    const seal = async () => sealValue((await inbox.privilegedKey(me)).publicKey, JSON.stringify({ command, machine: 'test-machine', password: 'FIXTURE-PASSWORD-DO-NOT-USE' }));
    await assert.rejects(inbox.answer('p1', { values: { run_it: await seal() }, version: 1, by: me }), rejects(409, /run_it: nothing ran, because the card changed to version 2 after you read version 1/));
    await assert.rejects(inbox.answer('p1', { values: { run_it: await seal() }, by: me }), rejects(400, /^version is required with run_it: send the version of the card the person read$/));
    assert.deepEqual(calls, []);
    assert.equal(stored(inbox, 'p1'), undefined);
  });

  it('secret: the typed value is not stored or sent, and an answer without a version is refused', async () => {
    const inbox = new Inbox(new MemoryStorage(), () => NOW);
    const keys = await newSealKeys();
    postAndRevise(inbox, 'k1', `root = Card([key])\nkey = widget secret ${JSON.stringify({ name: 'API_KEY', publicKey: JSON.stringify(keys.publicKey) })}`);
    const value = await sealValue(keys.publicKey, 'sk-example-not-real');
    await assert.rejects(inbox.answer('k1', { values: { API_KEY: value }, version: 1, by: owner }), rejects(409, /API_KEY: nothing was sent, because the card changed to version 2 after you read version 1/));
    await assert.rejects(inbox.answer('k1', { values: { API_KEY: value }, by: owner }), rejects(400, /^version is required with API_KEY: send the version of the card the person read$/));
    assert.equal(stored(inbox, 'k1'), undefined);
    // A decline acts on nothing, so it needs no version and goes at any version.
    const declined = await inbox.answer('k1', { values: { API_KEY: '' }, comment: 'Not this one.', by: owner });
    assert.equal(declined.comment, 'Not this one.');
  });

  it('secret access: the source releases nothing, and an answer without a version is refused', async () => {
    const released: string[] = [];
    const info: SourceInfo[] = [{ instance: 'laptop', name: 'age', builtin: true, status: 'ready' }];
    const db: Candidate = { id: 'db-staging', label: 'Staging database', source: 'age', instance: 'laptop', type: 'file' };
    const sources: SecretSources = {
      list: async () => info,
      lookup: async () => ({ candidates: [db], sources: info }),
      release: async (_s, candidate, publicKey) => { released.push(candidate); return sealValue(publicKey, 'postgres://demo:not-real@localhost/demo'); },
    };
    const inbox = new Inbox(new MemoryStorage(), () => NOW, undefined, { secretSources: sources });
    await inbox.secretLookup(agent, { name: 'DATABASE_URL' });
    const keys = await newSealKeys();
    postAndRevise(inbox, 's1', `root = Card([db])\ndb = widget secret_access ${JSON.stringify({ name: 'DATABASE_URL', publicKey: JSON.stringify(keys.publicKey), candidates: JSON.stringify([db]) })}`);
    const grant = { grant: 'db-staging', source: 'age', instance: 'laptop', until: NOW + 3_600_000 };
    await assert.rejects(inbox.answer('s1', { values: { DATABASE_URL: grant }, version: 1, by: owner }), rejects(409, /DATABASE_URL: nothing was sent, because the card changed to version 2 after you read version 1/));
    await assert.rejects(inbox.answer('s1', { values: { DATABASE_URL: grant }, by: owner }), rejects(400, /^version is required with DATABASE_URL: send the version of the card the person read$/));
    // The person may type a value into the field instead of granting one, and that value acts the same way.
    const typed = await sealValue(keys.publicKey, 'postgres://typed:not-real@localhost/demo');
    await assert.rejects(inbox.answer('s1', { values: { DATABASE_URL: typed }, version: 1, by: owner }), rejects(409, /DATABASE_URL: nothing was sent, because the card changed to version 2 after you read version 1/));
    await assert.rejects(inbox.answer('s1', { values: { DATABASE_URL: typed }, by: owner }), rejects(400, /^version is required with DATABASE_URL: send the version of the card the person read$/));
    assert.deepEqual(released, []);
    assert.equal(stored(inbox, 's1'), undefined);
  });
});
