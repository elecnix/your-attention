// An answer the inbox cannot take gets a 4xx with a sentence, and a request that fails inside the inbox leaves a log
// line that names the cause. The card is an ask card with no body and no options, whose text holds file: links.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { createHandler } from '../../src/core/http.ts';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage, type Collection } from '../../src/core/storage.ts';

const text = 'Report: file:///home/u/report.html and [the log](file:///home/u/a%20b.log). What next?';
const png = 'data:image/png;base64,aGk=';
const odd = { toString: 1 };

/** A storage whose answer rows fail to write with `failure`, once a test sets it. */
class FailingStorage extends MemoryStorage {
  failure: Error | undefined;
  override put<T>(collection: Collection, id: string, value: T): void {
    if (collection === 'answers' && this.failure) throw this.failure;
    super.put(collection, id, value);
  }
}

async function setup() {
  const store = new FailingStorage();
  const inbox = new Inbox(store, Date.now, new MemoryBlobs());
  const logged: string[] = [];
  const handle = createHandler(inbox, { heartbeatMs: 50, log: (line) => logged.push(line) });
  const owner = (await inbox.createToken('page', 'owner')).secret;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await handle(new Request(`http://inbox.test${path}`, { method, headers: { authorization: `Bearer ${owner}` }, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as { error?: string; answer?: unknown } };
  };
  assert.equal((await call('POST', '/v1/cards', { id: 'c1', agent: 's1', title: 'Which next?', text })).status, 201);
  return { store, call, logged };
}

describe('an answer to an ask card with no body and file: links in its text', () => {
  it('is stored for each shape the page sends', async () => {
    const { call } = await setup();
    for (const body of [
      {},
      { values: {}, comment: '', version: 1 },
      { values: {}, comment: 'go on', version: 1 },
      { values: {}, comment: '', comments: [{ quote: 'file:///home/u', text: 'this one' }], version: 1 },
      { values: {}, comment: 'see this', images: [{ name: 'a.png', src: png }], version: 1 },
      { comment: 'no values and no version' },
      { values: { choice: 'x' }, comment: '', version: 1 },
      { comment: 'x'.repeat(200_000), version: 1 },
      { comment: 'half a pair \ud800', version: 1 },
    ]) assert.equal((await call('POST', '/v1/cards/c1/answer', body)).status, 200, JSON.stringify(body));
  });

  it('gets a 400 with a sentence for a body the inbox cannot read', async () => {
    const { call } = await setup();
    for (const body of [
      null, 7, 'x', [],
      { comment: odd },
      { comment: [odd] },
      { version: odd },
      { revokeSecrets: [odd] },
      { comments: [{ quote: odd, text: 't' }] },
      { comments: [{ quote: 'q', text: odd }] },
      { images: [{ name: 'a.png', src: odd }] },
      { images: [{ name: odd, src: png }] },
      { images: [{ name: 'a.png', src: png, field: odd }] },
    ]) {
      const res = await call('POST', '/v1/cards/c1/answer', body);
      assert.equal(res.status, 400, `${JSON.stringify(body)} answered ${res.status}`);
      assert.match(res.body.error ?? '', /\w+ \w+/);
    }
  });

  it('logs why the inbox failed, under the reference the person reads, and stores nothing', async () => {
    const { store, call, logged } = await setup();
    store.failure = new Error('Exceeded allowed rows written');
    const res = await call('POST', '/v1/cards/c1/answer', { comment: 'private words' });
    assert.equal(res.status, 500);
    const ref = /logged it as ([\w-]+)/.exec(res.body.error ?? '')?.[1];
    assert.ok(ref, `no reference in: ${res.body.error}`);
    assert.doesNotMatch(res.body.error ?? '', /rows written/);
    assert.equal(logged.length, 1);
    const line = JSON.parse(logged[0]!) as Record<string, unknown>;
    assert.deepEqual([line['event'], line['ref'], line['method'], line['route'], line['name'], line['message']], ['request-failed', ref, 'POST', '/v1/cards/:id/answer', 'Error', undefined]);
    assert.match(String(line['at']), /answer-failure\.test/);
    // The reference is random and can spell the card id, so only the route is searched for the id.
    assert.doesNotMatch(String(line['route']), /c1/);
    assert.doesNotMatch(logged[0]!, /private words/);
    store.failure = undefined;
    assert.equal((await call('GET', '/v1/cards/c1')).body.answer, undefined);
  });

  it('logs neither the folder ticket in an address nor its query', async () => {
    const logged: string[] = [];
    const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs());
    // The file answers while the ticket is made, and fails once the ticket opens it.
    let broken = false;
    const file = async () => {
      if (broken) throw new Error('the disk failed');
      return { size: 2, read: async () => new Uint8Array(2) };
    };
    const handle = createHandler(inbox, { log: (line) => logged.push(line), localFiles: { host: 'h', file } });
    const authorization = `Bearer ${(await inbox.createToken('page', 'owner')).secret}`;
    const post = (path: string, body: unknown) => handle(new Request(`http://inbox.test${path}`, { method: 'POST', headers: { authorization }, body: JSON.stringify(body) }));
    await post('/v1/cards', { id: 'c1', agent: 's1', title: 'Which next?', text, origin: { host: 'h' } });
    const made = await post('/v1/cards/c1/file-ticket', { path: '/home/u/report.html' });
    const answer = await made.text();
    assert.equal(made.status, 201, answer);
    const { ticket } = JSON.parse(answer) as { ticket: string };
    broken = true;
    assert.equal((await handle(new Request(`http://inbox.test/v1/files/${ticket}/report.html?unlock=planted-unlock`))).status, 500);
    assert.equal(logged.length, 1);
    assert.equal((JSON.parse(logged[0]!) as { route: string }).route, '/v1/files/:id');
    assert.doesNotMatch(logged[0]!, new RegExp(`planted-unlock|${ticket}`));
  });

  // The handler as the Worker builds it: whoever runs a hosted inbox reads its logs, and must not read its cards.
  it('logs the length and the hash of the message, never its text', async () => {
    const { store, call, logged } = await setup();
    const marker = 'planted-marker';
    const changed = new Error(`${marker}\n    at ${marker} (card.ts:1:1)`);
    void changed.stack;
    changed.message = 'shorter';
    for (const failure of [
      new Error(`no card reads "${marker}"`),
      new SyntaxError(`Unexpected token in "${marker}"`),
      new Error(`first\n    at ${marker} (card.ts:1:1)`),
      changed,
    ]) {
      store.failure = failure;
      assert.equal((await call('POST', '/v1/cards/c1/answer', {})).status, 500);
      const written = logged.at(-1)!;
      assert.doesNotMatch(written, new RegExp(marker));
      const line = JSON.parse(written) as Record<string, unknown>;
      assert.equal('message' in line, false);
      assert.deepEqual([line['name'], line['messageLength'], line['messageHash']], [failure.name, failure.message.length, createHash('sha256').update(failure.message).digest('hex').slice(0, 8)]);
    }
  });
});
