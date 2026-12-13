// An answer the inbox cannot take gets a 4xx with a sentence, and a request that fails inside the inbox leaves a log
// line that names the cause. The card is an ask card with no body and no options, whose text holds file: links.
import assert from 'node:assert/strict';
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
    assert.deepEqual([line['event'], line['ref'], line['method'], line['route'], line['name'], line['message']], ['request-failed', ref, 'POST', '/v1/cards/:id/answer', 'Error', 'Exceeded allowed rows written']);
    assert.match(String(line['at']), /answer-failure\.test/);
    // The reference is random and can spell the card id, so only the route is searched for the id.
    assert.doesNotMatch(String(line['route']), /c1/);
    assert.doesNotMatch(logged[0]!, /private words/);
    store.failure = undefined;
    assert.equal((await call('GET', '/v1/cards/c1')).body.answer, undefined);
  });

  it('leaves the message of a parse error out of the log, since it quotes the text it could not read', async () => {
    const { store, call, logged } = await setup();
    store.failure = new SyntaxError('Unexpected token in "private words"');
    assert.equal((await call('POST', '/v1/cards/c1/answer', {})).status, 500);
    assert.doesNotMatch(logged[0]!, /private words/);
    assert.equal((JSON.parse(logged[0]!) as { name: string }).name, 'SyntaxError');
  });
});
