// A saved widget version may carry its own code: render(context) produces the answer text, and preview(context) the
// page draws. The inbox runs render in QuickJS, with limits, and stores exactly what it returned or a line naming why
// nothing rendered. The tests use a neutral widget, bracket-notes, which knows nothing about any product.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sha256 } from '../../src/core/crypto.ts';
import { extensionValues, runExtension } from '../../src/core/extensions.ts';
import { createHandler } from '../../src/core/http.ts';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';

const agent: Caller = { token: 't', role: 'agent' };

const SOURCE = [
  'root = FormControl("Note", field)',
  'field = TextArea("message", "", 4, {}, {{message}})',
].join('\n');

/** A renderer that brackets the message, and a previewer that draws it as preformatted text. */
const BRACKETS = `
function render(context) {
  const values = JSON.parse(context);
  const text = values.answer.message || values.placed.message || '';
  return "[* " + text + " *]";
}
function preview(context) {
  const values = JSON.parse(context);
  return "<pre>[* " + (values.answer.message || "") + " *]</pre>";
}
`;

/** Save bracket-notes with an extension, and post a card that places it. */
function saved(extensionSource: string, extra: { version?: boolean } = {}): Inbox {
  const inbox = new Inbox(new MemoryStorage(), () => 1000);
  inbox.saveWidget('bracket-notes', SOURCE, undefined, { when: 'A short note.', response: 'Post:\n{{message}}', extension: { source: extensionSource } });
  if (extra.version) inbox.saveWidget('bracket-notes', SOURCE, undefined, { when: 'A short note.', response: 'Post:\n{{message}}', extension: { source: `${extensionSource}\nfunction version() { return 2; }` } });
  return inbox;
}

function post(inbox: Inbox, id: string, version?: number): void {
  const pin = version === undefined ? '' : `@${version}`;
  inbox.postCard(agent, { id, agent: 's1', title: 'A note?', body: `root = Card([note])\nnote = widget bracket-notes${pin} ${JSON.stringify({ message: 'Placed.' })}` });
}

describe('a widget extension', () => {
  it('renders the answer text with the answered and placed values, and the stored response and when', async () => {
    const inbox = new Inbox(new MemoryStorage(), () => 1000);
    inbox.saveWidget('bracket-notes', SOURCE, undefined, {
      when: 'A short note.',
      response: 'Post:\n{{message}}',
      extension: { source: `
function render(context) {
  const v = JSON.parse(context);
  return JSON.stringify({ answer: v.answer, placed: v.placed, response: v.response, when: v.when, widget: v.widget });
}` },
    });
    post(inbox, 'n1');
    const answer = await inbox.answer('n1', { values: { message: 'Hi.' } });
    assert.equal(answer.responses?.length, 1);
    const got = JSON.parse(answer.responses![0]!) as { answer: Record<string, unknown>; placed: Record<string, unknown>; response: string; when: string; widget: { name: string; version: number } };
    assert.deepEqual(got.answer, { message: 'Hi.' });
    assert.deepEqual(got.placed, { message: 'Placed.' });
    assert.equal(got.response, 'Post:\n{{message}}');
    assert.equal(got.when, 'A short note.');
    assert.deepEqual(got.widget, { name: 'bracket-notes', version: 1 });
  });

  it('fills the response template as before when the version carries no extension', async () => {
    const inbox = new Inbox(new MemoryStorage(), () => 1000);
    inbox.saveWidget('bracket-notes', SOURCE, undefined, { when: 'A short note.', response: 'Post:\n{{message}}' });
    post(inbox, 'n2');
    const answer = await inbox.answer('n2', { values: { message: 'Hi.' } });
    assert.deepEqual(answer.responses, ['Post:\nHi.']);
  });

  it('stores a line naming the failure when the renderer throws, and never a half render', async () => {
    const inbox = saved('function render() { throw new Error("boom") }');
    post(inbox, 'n3');
    const answer = await inbox.answer('n3', { values: { message: 'Hi.' } });
    assert.match(answer.responses![0]!, /^The widget bracket-notes could not render its response: boom\. The person's answer is in the fields\.$/);
  });

  it('stops a renderer that runs past its timeout, and the answer still lands', async () => {
    const inbox = saved('function render() { while (true) {} }');
    post(inbox, 'n4');
    const started = Date.now();
    const answer = await inbox.answer('n4', { values: { message: 'Hi.' } });
    assert.ok(Date.now() - started < 5_000, 'the timeout bounds the call');
    assert.match(answer.responses![0]!, /could not render its response: it ran longer than \d+ ms/);
  });

  it('refuses a return that is not text, and one larger than the output limit', async () => {
    const notText = saved('function render() { return 42 }');
    post(notText, 'n5');
    assert.match((await notText.answer('n5', { values: {} })).responses![0]!, /returned no text/);
    const tooBig = saved('function render() { return "x".repeat(300000) }');
    post(tooBig, 'n6');
    assert.match((await tooBig.answer('n6', { values: {} })).responses![0]!, /larger than 256 KiB/);
  });

  it('keeps a version immutable: a card placed at version 1 renders with version 1 after version 2 is saved', async () => {
    const inbox = saved(BRACKETS, { version: true });
    post(inbox, 'n7', 1);
    const first = await inbox.answer('n7', { values: { message: 'One.' } });
    assert.deepEqual(first.responses, ['[* One. *]']);
    post(inbox, 'n8', 2);
    const second = await inbox.answer('n8', { values: { message: 'Two.' } });
    assert.deepEqual(second.responses, ['[* Two. *]']);
    // The version's stored code did not move when the newer one was saved.
    assert.equal(inbox.getWidget('bracket-notes').versions[0]?.extension?.source, BRACKETS);
  });

  it('never shows an extension a field the inbox seals or hands out of band, or a sealed value', () => {
    const sealed = { alg: 'RSA-OAEP-256+A256GCM', key: 'k', iv: 'i', data: 'd' };
    const visible = extensionValues(new Set(['TOKEN']), { TOKEN: 'typed', message: 'Hi.', wrapped: sealed });
    assert.deepEqual(visible, { message: 'Hi.' });
    // The same helper filters a widget placement.
    assert.deepEqual(extensionValues(new Set(['OTP']), { OTP: 'typed', message: 'Placed.' }), { message: 'Placed.' });
  });

  it('runs the preview entry point the page will call, with the same context', async () => {
    const result = await runExtension({ source: BRACKETS }, 'preview', { widget: { name: 'bracket-notes', version: 1 }, answer: { message: 'Hi.' }, placed: {} });
    assert.deepEqual(result, { ok: true, value: '<pre>[* Hi. *]</pre>' });
  });

  it('lets only the owner save an extension, and hashes the source it stores', async () => {
    const inbox = new Inbox(new MemoryStorage());
    const handle = createHandler(inbox, { heartbeatMs: 50 });
    const owner = (await inbox.createToken('page', 'owner')).secret;
    const agentToken = (await inbox.createToken('agents', 'agent')).secret;
    const call = (token: string, body: unknown) => handle(new Request('http://inbox.test/v1/widgets', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    const widget = { name: 'bracket-notes', source: SOURCE, when: 'A note.', response: '{{message}}', extension: { source: BRACKETS } };
    assert.equal((await call(agentToken, widget)).status, 403);
    const saved = await call(owner, widget);
    assert.equal(saved.status, 201);
    const body = (await saved.json()) as { versions: { extension?: { hash?: string; source?: string } }[] };
    assert.equal(body.versions.at(-1)?.extension?.source, BRACKETS);
    assert.equal(body.versions.at(-1)?.extension?.hash, await sha256(BRACKETS));
    // A plain widget stays saveable by an agent.
    assert.equal((await call(agentToken, { name: 'plain', source: SOURCE, response: '{{message}}' })).status, 201);
  });
});
