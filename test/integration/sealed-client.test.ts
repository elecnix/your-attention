// The shared client against a sealed inbox: a real inbox behind the stand-in for the hosted lock, which answers 428 and
// closes its streams while it is locked. A client with the key opens it and goes on; one without says how to get it.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client } from '../../src/client.ts';
import { KEY_MISSING, KeyMissing } from '../../src/inbox-key.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { sealedStub, type SealedStub } from '../sealed-stub.ts';
import { start, until, type Harness } from './harness.ts';

const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
let h: Harness;
let stub: SealedStub;

before(async () => {
  h = await start();
  stub = await sealedStub({ key: KEY, upstream: h.server.url });
});
after(async () => {
  await stub.close();
  await h.stop();
});

test('a client with the key posts to a locked inbox, which it opens first', async () => {
  stub.lock();
  const c = new Client({ url: stub.url, token: h.agentToken, key: KEY });
  const card = await c.post({ agent: 'sealed-a', title: 'Ship it?' });
  assert.ok(card.id);
  assert.equal(stub.locked, false);
  assert.equal(stub.calls.filter((x) => x.route === '/v1/key/open').length >= 1, true);
});

test('a client without the key hears how to get it, in one sentence', async () => {
  stub.lock();
  const c = new Client({ url: stub.url, token: h.agentToken });
  const err = await c.list().catch((e: unknown) => e);
  assert.ok(err instanceof KeyMissing);
  assert.equal(err.message, KEY_MISSING);
  assert.equal(stub.locked, true);
});

test('a session that waits through a lock gets the answer the person gave meanwhile', async () => {
  const c = new Client({ url: stub.url, token: h.agentToken, key: KEY });
  const card = await c.post({ agent: 'sealed-wait', title: 'Which one?' });
  const events: AgentEvent[] = [];
  const ctl = new AbortController();
  h.track(ctl);
  void c.stream('sealed-wait', (e) => { events.push(e); }, ctl.signal);
  await until(() => events.find((e) => e.type === 'hello'), 10_000, 'the first connection');
  // The inbox sleeps, which locks it and closes its streams. The person answers from the page, which opens it again
  // with its own copy of the key; here the answer goes straight to the inbox behind the lock.
  const opens = (): number => stub.calls.filter((x) => x.route === '/v1/key/open').length;
  stub.lock();
  const answered = await h.owner('POST', `/v1/cards/${card.id}/answer`, { values: {}, comment: 'the second one' });
  assert.equal(answered.status, 200, await answered.text());
  stub.lock();
  const before = opens();
  const answer = await until(() => events.find((e) => e.type === 'answer' && e.card.id === card.id), 15_000, 'the answer after the lock');
  assert.equal(answer.type === 'answer' && answer.answer.comment, 'the second one');
  assert.ok(opens() > before, 'the next connection opened the inbox');
  ctl.abort();
  h.track(ctl, false);
});

test('an inbox that is not sealed works with no key, and gets none', async () => {
  const plain = await sealedStub({ key: KEY, sealed: false, upstream: h.server.url });
  try {
    const c = new Client({ url: plain.url, token: h.agentToken, key: KEY });
    await c.post({ agent: 'plain', title: 'Plain?' });
    assert.ok(plain.calls.every((x) => !(x.body ?? '').includes(KEY)));
  } finally {
    await plain.close();
  }
});
