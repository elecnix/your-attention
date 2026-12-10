// The one place every client opens a sealed inbox: a 428 opens it with the key and repeats the request once, a stream
// that finds the inbox locked opens it before it connects, and the key never shows in what a caller can print.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { InboxOpener, KeyMissing, KeyRefused, StillLocked, isInboxKey, keyAddress, keyForUrl, parseKeyAddress, KEY_MISSING } from '../../src/inbox-key.ts';
import { sealedStub } from '../sealed-stub.ts';

const KEY = 'A'.repeat(42) + 'Q';

test('a key is 43 characters of base64url, and nothing else is', () => {
  assert.equal(isInboxKey(KEY), true);
  assert.equal(isInboxKey(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')), true);
  for (const bad of ['', 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}+`, `${'A'.repeat(42)}=`, 42, undefined]) assert.equal(isInboxKey(bad), false, String(bad));
});

test('an address carries the key after the #, and the address before it is the inbox', () => {
  assert.deepEqual(parseKeyAddress(`https://h.example/i/abc#k=${KEY}`), { url: 'https://h.example/i/abc', key: KEY });
  assert.deepEqual(parseKeyAddress(`https://h.example/i/abc/#k=${KEY}`), { url: 'https://h.example/i/abc', key: KEY });
  assert.deepEqual(parseKeyAddress(`https://h.example/i/abc/#signin=xyz&k=${KEY}`), { url: 'https://h.example/i/abc', key: KEY });
  assert.equal(parseKeyAddress('https://h.example/i/abc'), undefined);
  assert.equal(parseKeyAddress('https://h.example/i/abc#k=short'), undefined);
  assert.equal(parseKeyAddress('not an address'), undefined);
  assert.equal(keyAddress('https://h.example/i/abc', KEY), `https://h.example/i/abc#k=${KEY}`);
});

test('the key for an inbox comes from the pairing file whose address is that inbox', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-key-'));
  try {
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: 'https://a.example/i/1/', token: 't', key: KEY }));
    fs.writeFileSync(path.join(home, 'owner.json'), JSON.stringify({ url: 'https://b.example/i/2', token: 'o', key: 'B'.repeat(43) }));
    assert.equal(keyForUrl('https://a.example/i/1', home), KEY);
    assert.equal(keyForUrl('https://b.example/i/2/', home), 'B'.repeat(43));
    assert.equal(keyForUrl('https://c.example/i/3', home), undefined);
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: 'https://a.example/i/1', token: 't', key: 'not a key' }));
    assert.equal(keyForUrl('https://a.example/i/1', home), undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a 428 opens the inbox with the key and repeats the request once', async () => {
  const stub = await sealedStub({ key: KEY });
  try {
    const opener = new InboxOpener('agent-token', KEY);
    const res = await opener.fetch(stub.url, '/v1/cards', { method: 'GET', headers: { authorization: 'Bearer agent-token' } });
    assert.equal(res.status, 200);
    assert.deepEqual(stub.calls.map((c) => c.route), ['/v1/cards', '/v1/key/open', '/v1/cards']);
    assert.equal(stub.locked, false);
  } finally {
    await stub.close();
  }
});

test('a body goes again with the repeat, so a post that met a lock still posts', async () => {
  const stub = await sealedStub({ key: KEY });
  try {
    const opener = new InboxOpener('agent-token', KEY);
    const res = await opener.fetch(stub.url, '/v1/cards', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"t"}' });
    assert.equal(res.status, 200);
    assert.deepEqual(stub.calls.filter((c) => c.route === '/v1/cards').map((c) => c.body), ['{"title":"t"}', '{"title":"t"}']);
  } finally {
    await stub.close();
  }
});

test('requests that meet one lock at once open the inbox once', async () => {
  const stub = await sealedStub({ key: KEY });
  try {
    const opener = new InboxOpener('agent-token', KEY);
    const all = await Promise.all([1, 2, 3].map(() => opener.fetch(stub.url, '/v1/cards', { method: 'GET' })));
    assert.deepEqual(all.map((r) => r.status), [200, 200, 200]);
    assert.equal(stub.calls.filter((c) => c.route === '/v1/key/open').length, 1);
  } finally {
    await stub.close();
  }
});

test('an inbox that stays locked after the open ends the request, never a loop', async () => {
  const stub = await sealedStub({ key: KEY, relockAfterOpen: true });
  try {
    const opener = new InboxOpener('agent-token', KEY);
    await assert.rejects(opener.fetch(stub.url, '/v1/cards', { method: 'GET' }), StillLocked);
    assert.equal(stub.calls.filter((c) => c.route === '/v1/cards').length, 2);
    assert.equal(stub.calls.filter((c) => c.route === '/v1/key/open').length, 1);
  } finally {
    await stub.close();
  }
});

test('a wrong key is refused in one sentence that never holds the key', async () => {
  const stub = await sealedStub({ key: KEY });
  const wrong = 'W'.repeat(43);
  try {
    const opener = new InboxOpener('agent-token', wrong);
    const err = await opener.fetch(stub.url, '/v1/cards', { method: 'GET' }).catch((e: unknown) => e);
    assert.ok(err instanceof KeyRefused);
    assert.match(err.message, /not this inbox's/);
    assert.doesNotMatch(`${err.message} ${err.stack} ${inspect(err)}`, new RegExp(wrong));
    assert.equal(stub.calls.filter((c) => c.route === '/v1/cards').length, 1);
  } finally {
    await stub.close();
  }
});

test('a client with a token and no key says how to get the key, and sends nothing to open', async () => {
  const stub = await sealedStub({ key: KEY });
  try {
    const opener = new InboxOpener('agent-token', undefined);
    const err = await opener.fetch(stub.url, '/v1/cards', { method: 'GET' }).catch((e: unknown) => e);
    assert.ok(err instanceof KeyMissing);
    assert.equal(err.message, KEY_MISSING);
    assert.match(err.message, /your-attention login/);
    assert.match(err.message, /pair/);
    assert.equal(err.message.split(/(?<=\.) /).length, 1, 'one sentence');
    assert.deepEqual(stub.calls.map((c) => c.route), ['/v1/cards']);
  } finally {
    await stub.close();
  }
});

test('a 428 that asks for something other than the key passes through', async () => {
  const stub = await sealedStub({ key: KEY, other428: true });
  try {
    const res = await new InboxOpener('agent-token', KEY).fetch(stub.url, '/v1/cards', { method: 'GET' });
    assert.equal(res.status, 428);
    assert.deepEqual(stub.calls.map((c) => c.route), ['/v1/cards']);
  } finally {
    await stub.close();
  }
});

test('an inbox that is not sealed never sees the key', async () => {
  const stub = await sealedStub({ key: KEY, sealed: false });
  try {
    const opener = new InboxOpener('agent-token', KEY);
    assert.equal((await opener.fetch(stub.url, '/v1/cards', { method: 'GET' })).status, 200);
    assert.equal(await opener.openIfLocked(stub.url), 'open');
    assert.ok(stub.calls.every((c) => c.route !== '/v1/key/open' && !(c.body ?? '').includes(KEY)));
  } finally {
    await stub.close();
  }
});

test('before a stream connects, a locked inbox is opened, and one without a key reports it', async () => {
  const stub = await sealedStub({ key: KEY });
  try {
    assert.equal(await new InboxOpener('agent-token', undefined).openIfLocked(stub.url), 'needs-key');
    assert.equal(stub.locked, true);
    assert.equal(await new InboxOpener('agent-token', KEY).openIfLocked(stub.url), 'opened');
    assert.equal(stub.locked, false);
    await assert.rejects(new InboxOpener('agent-token', 'W'.repeat(43)).openIfLocked((stub.lock(), stub.url)), KeyRefused);
  } finally {
    await stub.close();
  }
});

test('an opener prints without its key', () => {
  const opener = new InboxOpener('agent-token', KEY);
  assert.doesNotMatch(`${inspect(opener, { showHidden: true, depth: 5 })} ${JSON.stringify(opener)} ${String(opener)}`, new RegExp(KEY));
});
