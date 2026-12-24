// A revision names the session it revises for. Every agent on one machine shares a credential, so the credential
// stays the boundary, and the session check only catches a wrong id: a call that names another session than the
// card's gets 409, with both names, so the caller sees which card it hit. SPEC.md#a-card-the-person-hands-over holds the rule.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHandler } from '../../src/core/http.ts';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { Answer } from '../../src/core/types.ts';
import { runTool } from '../../src/integrations/run-tool.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import { Client } from '../../src/client.ts';
import { sending } from './typing-fixture.ts';

const agent: Caller = { token: 'ta', role: 'agent' };
const owner: Caller = { token: 'to', role: 'owner' };
const NOW = 1_800_000_000_000;
const refusal = (id: string, holder: string, named: string) => (e: unknown): boolean =>
  e instanceof InboxError && e.status === 409 && e.message === `card ${id} belongs to session ${holder}, and this call names ${named}`;

describe('a revision names the session that holds the card', () => {
  it('refuses a post of the card id that names another session, and keeps the card as it was', () => {
    const inbox = new Inbox(new MemoryStorage(), () => NOW);
    inbox.postCard(agent, { id: 'c1', agent: 'session-a', title: 'Deploy?', text: 'First.' });
    assert.throws(() => inbox.postCard(agent, { id: 'c1', agent: 'session-b', title: 'Deploy?', text: 'Taken.' }), refusal('c1', 'session-a', 'session-b'));
    const card = inbox.getCard('c1');
    assert.deepEqual([card.agent, card.version, card.text], ['session-a', 1, 'First.']);
  });

  it('takes a revision that names the card\'s own session, and one the owner sends for any session', () => {
    const inbox = new Inbox(new MemoryStorage(), () => NOW);
    inbox.postCard(agent, { id: 'c1', agent: 'session-a', title: 'Deploy?', text: 'First.' });
    assert.equal(inbox.postCard(agent, { id: 'c1', agent: 'session-a', title: 'Deploy?', text: 'Second.' }).version, 2);
    // The owner may name a session other than the card's, by a post or by a patch.
    assert.equal(inbox.postCard(owner, { id: 'c1', agent: 'session-b', title: 'Deploy?', text: 'Third.' }).version, 3);
    const holder = inbox.getCard('c1').agent;
    assert.equal(inbox.patchCard(owner, 'c1', [{ old: 'Third', new: 'Fourth' }], undefined, undefined, undefined, holder === 'session-a' ? 'session-b' : 'session-a').version, 4);
  });

  it('refuses a patch that names another session, and takes one that names the card\'s, or names none as older clients do', async () => {
    const inbox = new Inbox(new MemoryStorage(), () => NOW);
    const { token, secret } = await inbox.createToken('agent', 'agent');
    const me: Caller = { token: token.id, role: 'agent' };
    inbox.postCard(me, { id: 'c1', agent: 'session-a', title: 'Deploy?', text: 'First words.' });
    const patch = (body: unknown) => createHandler(inbox)(new Request('http://inbox.test/v1/cards/c1/patch', { method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    const refused = await patch({ edits: [{ old: 'First', new: 'Wrong' }], agent: 'session-b' });
    assert.equal(refused.status, 409);
    assert.equal(((await refused.json()) as { error: string }).error, 'card c1 belongs to session session-a, and this call names session-b');
    assert.equal((await patch({ edits: [{ old: 'First', new: 'Second' }], agent: 'session-a' })).status, 200);
    assert.equal((await patch({ edits: [{ old: 'Second', new: 'Third' }] })).status, 200);
    assert.equal(inbox.getCard('c1').text, 'Third words.');
  });

  it('card_patch names the session that calls it', async () => {
    const sent: unknown[] = [];
    const client = { patch: async (...args: unknown[]) => { sent.push(args); return { id: 'c1', version: 2, kind: 'ask', fields: [] }; } } as unknown as Client;
    await runTool({ inbox: client, secrets: new SecretRequests(), agent: 'session-a', origin: async () => undefined, arrival: 'later' }, 'card_patch', { card_id: 'c1', edits: [{ old: 'a', new: 'b' }] });
    assert.equal((sent[0] as unknown[])[4], 'session-a');
  });

  it('a patch sends an empty session name as it is, as a close does, so the inbox refuses it', async () => {
    const bodies: unknown[] = [];
    const client = new Client({ url: 'http://inbox.test', token: 't' });
    const stub = client as unknown as { call: (m: string, r: string, b: unknown) => Promise<unknown>; checkFirst: () => Promise<void> };
    stub.checkFirst = async () => {};
    stub.call = async (_m, _r, body) => { bodies.push(body); return { id: 'c1', version: 2, kind: 'ask' }; };
    await client.patch('c1', [{ old: 'a', new: 'b' }], undefined, undefined, '');
    await client.patch('c1', [{ old: 'a', new: 'b' }]);
    assert.deepEqual(bodies.map((b) => (b as { agent?: string }).agent), ['', undefined]);
    assert.equal('agent' in (bodies[1] as object), false);
  });
});

describe('a patch of the pull requests alone, after the person approved', () => {
  it('keeps what was typed as sent, so a later answer types nothing again', async () => {
    const typed: string[] = [];
    const inbox = new Inbox(new MemoryStorage(), () => NOW, new MemoryBlobs(), { typing: sending(async (_pane, text) => { typed.push(text); }) });
    inbox.postCard(agent, { id: 'a1', agent: 'session-a', title: 'Push?', approvals: [{ pane: 'w6P:p2', text: 'Yes, push the tag v1.2.0.' }] });
    await inbox.answer('a1', { values: { approval_0: true }, version: 1, by: owner });
    while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]);
    assert.deepEqual(typed, ['Yes, push the tag v1.2.0.']);
    const patched = inbox.patchCard(agent, 'a1', [], undefined, undefined, { owner: 'elecnix', repo: 'your-attention', number: 1 });
    assert.equal(patched.version, 2);
    // The person changes the comment, on the version the page now shows.
    const again: Answer = await inbox.answer('a1', { values: { approval_0: true }, comment: 'And tell me when it is out.', version: 2, by: owner });
    while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]);
    assert.deepEqual(typed, ['Yes, push the tag v1.2.0.'], 'the sentence was typed once');
    assert.ok(again.approvalResults?.[0] && 'sentAt' in again.approvalResults[0], 'the answer still says it was sent');
  });
});
