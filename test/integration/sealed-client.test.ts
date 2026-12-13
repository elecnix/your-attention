// The shared client against a sealed inbox: a real inbox behind the stand-in for the hosted lock, which answers 428
// while it is locked, keeps its sockets, and answers a message on one with a locked frame. A client with the key opens
// it and goes on; one without says how to get it.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client } from '../../src/client.ts';
import { KEY_MISSING, KeyMissing, KeyRefused, InboxOpener } from '../../src/inbox-key.ts';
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
  // The inbox sleeps, which locks it and keeps its socket. The answer reaches the inbox behind the lock, which cannot
  // send it while locked: it sends the locked frame instead, and the client opens the inbox, which sends the answer.
  const count = (method: string, route: string): number => stub.calls.filter((x) => x.method === method && x.route === route).length;
  const upgrades = count('UPGRADE', '/v1/ws');
  stub.lock();
  const before = count('POST', '/v1/key/open');
  const answered = await h.owner('POST', `/v1/cards/${card.id}/answer`, { values: {}, comment: 'the second one' });
  assert.equal(answered.status, 200, await answered.text());
  const answer = await until(() => events.find((e) => e.type === 'answer' && e.card.id === card.id), 15_000, 'the answer after the lock');
  assert.equal(answer.type === 'answer' && answer.answer.comment, 'the second one');
  assert.ok(count('LOCKED', '/v1/ws') >= 1, 'the inbox said it was locked');
  assert.ok(count('POST', '/v1/key/open') > before, 'the frame opened the inbox');
  assert.equal(count('UPGRADE', '/v1/ws'), upgrades, 'the same socket carried the answer');
  assert.equal(events.some((e) => (e as { type: string }).type === 'locked'), false, 'the frame is not an agent event');
  ctl.abort();
  h.track(ctl, false);
});

test('a message the lock refused goes again once the client opens the inbox', async () => {
  const c = new Client({ url: stub.url, token: h.agentToken, key: KEY });
  let cwd = '/repo/one';
  const ctl = new AbortController();
  h.track(ctl);
  const events: AgentEvent[] = [];
  void c.stream('sealed-origin', (e) => { events.push(e); }, ctl.signal, 'auto', { origin: () => ({ cwd }), originEveryMs: 50 });
  await until(() => events.find((e) => e.type === 'hello'), 10_000, 'the first connection');
  const mark = stub.calls.length;
  stub.lock();
  cwd = '/repo/two';
  const after = (): { method: string; route: string }[] => stub.calls.slice(mark);
  await until(() => {
    const seen = after().map((x) => `${x.method} ${x.route}`);
    const refused = seen.indexOf('WS origin');
    const opened = seen.indexOf('POST /v1/key/open', refused);
    return refused >= 0 && seen[refused + 1] === 'LOCKED /v1/ws' && opened > refused && seen.indexOf('WS origin', opened) > opened || undefined;
  }, 10_000, () => `origin, locked, open, origin again; saw ${after().map((x) => `${x.method} ${x.route}`).join(', ')}`);
  ctl.abort();
  h.track(ctl, false);
});

test('a message survives a frame between it and the locked frame, and goes again after the open', async () => {
  // The stand-in sends one frame of its own between the client's message and the locked frame that answers it.
  const noisy = await sealedStub({ key: KEY, upstream: h.server.url, unrelatedBeforeLock: true });
  const ctl = new AbortController();
  try {
    await new Client({ url: noisy.url, token: h.agentToken, key: KEY }).list();
    const c = new Client({ url: noisy.url, token: h.agentToken, key: KEY });
    let cwd = '/repo/one';
    const events: AgentEvent[] = [];
    void c.stream('sealed-kept', (e) => { events.push(e); }, ctl.signal, 'auto', { origin: () => ({ cwd }), originEveryMs: 50 });
    await until(() => events.find((e) => e.type === 'hello'), 10_000, 'the first connection');
    const mark = noisy.calls.length;
    noisy.lock();
    cwd = '/repo/two';
    const after = (): string[] => noisy.calls.slice(mark).map((x) => `${x.method} ${x.route}`);
    await until(() => {
      const seen = after();
      const sent = seen.indexOf('WS origin');
      const unrelated = seen.indexOf('UNRELATED /v1/ws', sent);
      const lockedFrame = seen.indexOf('LOCKED /v1/ws', unrelated);
      const opened = seen.indexOf('POST /v1/key/open', lockedFrame);
      return sent >= 0 && unrelated > sent && lockedFrame > unrelated && opened > lockedFrame && seen.indexOf('WS origin', opened) > opened || undefined;
    }, 10_000, () => `origin, an unrelated frame, locked, open, origin again; saw ${after().join(', ')}`);
  } finally {
    ctl.abort();
    await noisy.close();
  }
});

test('a token the inbox refuses on the open ends the stream with the sentence that says so, never a retry', async () => {
  // The inbox takes another token on the open, as after the person revoked this session's.
  const revoked = await sealedStub({ key: KEY, upstream: h.server.url, openToken: h.server.ownerToken });
  try {
    const c = new Client({ url: revoked.url, token: h.agentToken, key: KEY });
    const ctl = new AbortController();
    revoked.lock();
    const ended = c.stream('sealed-revoked', () => {}, ctl.signal).then(() => 'ended', (e: unknown) => e);
    const outcome = await Promise.race([ended, new Promise((r) => setTimeout(() => r('still retrying'), 8_000))]);
    assert.notEqual(outcome, 'still retrying', 'the stream ended instead of retrying');
    assert.equal((outcome as { status?: number }).status, 401);
    assert.match(String((outcome as Error).message), /refused this token/);
  } finally {
    await revoked.close();
  }
});

test('a client that followed before the pairing wrote the key takes the key when it appears', async () => {
  const c = new Client({ url: stub.url, token: h.agentToken });
  // The session began before the pairing saved the key, and follows its own source as the file gains it.
  stub.lock();
  await assert.rejects(c.list(), KeyMissing);
  assert.equal(c.follow({ url: stub.url, token: h.agentToken, key: KEY }), true, 'a config that gained only the key is a move');
  await c.list();
  assert.equal(stub.locked, false, 'the followed key opened the locked inbox');
});

test('an info read that never answers ends at its own deadline, even when the caller passes a signal', async () => {
  const hung = await sealedStub({ key: KEY, upstream: h.server.url, infoHang: true });
  try {
    const ctl = new AbortController();
    const started = Date.now();
    const opener = new InboxOpener(h.agentToken, KEY);
    // The caller's signal may never fire, so the 5-second deadline alone must end the read.
    const state = await Promise.race([opener.openIfLocked(hung.url, ctl.signal), new Promise((r) => setTimeout(() => r('still waiting'), 9_000))]);
    assert.equal(state, 'open');
    assert.ok(Date.now() - started < 8_000, 'the deadline ended the read');
  } finally {
    await hung.close();
  }
});

test('a client that follows an address change opens with the token it moved to', async () => {
  // The inbox at the new address takes only the token the client followed it with.
  const moved = await sealedStub({ key: KEY, upstream: h.server.url, openToken: h.agentToken });
  try {
    const c = new Client({ url: stub.url, token: 'an-older-token', key: KEY });
    assert.equal(c.follow({ url: moved.url, token: h.agentToken, key: KEY }), true);
    moved.lock();
    // The old token gets 401 on the open, so a request that ends is the proof the opener uses the new one.
    await c.list();
    assert.equal(moved.locked, false, 'the request opened the inbox with the token it moved to');
  } finally {
    await moved.close();
  }
});

test('a locked frame that meets a key the inbox refuses ends the stream with the sentence that says so', async () => {
  const wrong = 'B'.repeat(42) + 'A';
  // Another client opens the inbox, so this one connects without opening it, and meets the lock on its socket.
  await new Client({ url: stub.url, token: h.agentToken, key: KEY }).list();
  const c = new Client({ url: stub.url, token: h.agentToken, key: wrong });
  const card = await new Client({ url: stub.url, token: h.agentToken, key: KEY }).post({ agent: 'sealed-wrong', title: 'Wrong key?' });
  const events: AgentEvent[] = [];
  const ctl = new AbortController();
  h.track(ctl);
  const ended = c.stream('sealed-wrong', (e) => { events.push(e); }, ctl.signal).then(() => undefined, (e: unknown) => e);
  await until(() => events.find((e) => e.type === 'hello'), 10_000, 'the first connection');
  stub.lock();
  await h.owner('POST', `/v1/cards/${card.id}/answer`, { values: {}, comment: 'held' });
  const err = await ended;
  assert.ok(err instanceof KeyRefused, String(err));
  assert.equal(String((err as Error).message).includes(wrong), false);
  h.track(ctl, false);
});

test('a stream aborted while it reads whether the inbox is locked opens no socket, and ends', async () => {
  const slow = await sealedStub({ key: KEY, upstream: h.server.url, infoDelayMs: 500 });
  try {
    const c = new Client({ url: slow.url, token: h.agentToken, key: KEY });
    const ctl = new AbortController();
    const ended = c.stream('sealed-abort', () => {}, ctl.signal);
    // The info answer waits 500 ms, so the abort lands while this stream's GET /v1/info is in flight.
    await until(() => slow.calls.some((x) => x.route === '/v1/info') || undefined, 5_000, 'the info read');
    ctl.abort();
    const result = await Promise.race([ended.then(() => 'ended'), new Promise((r) => setTimeout(() => r('still running'), 5_000))]);
    assert.equal(result, 'ended');
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(slow.calls.filter((x) => x.method === 'UPGRADE').length, 0, 'no socket after the abort');
  } finally {
    await slow.close();
  }
});

test('an inbox that is not sealed works with no key, and gets none', async () => {
  const plain = await sealedStub({ key: KEY, sealed: false, upstream: h.server.url });
  try {
    // No key at all: an inbox that is not sealed never asks for one.
    const c = new Client({ url: plain.url, token: h.agentToken });
    await c.post({ agent: 'plain', title: 'Plain?' });
    assert.deepEqual(await c.list(), await c.list(), 'a read works too');
    assert.ok(plain.calls.every((x) => !(x.body ?? '').includes(KEY)));
    assert.equal(plain.calls.some((x) => x.route === '/v1/key/open'), false, 'nothing tried to open it');
  } finally {
    await plain.close();
  }
});
