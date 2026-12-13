// The one place every client opens a sealed inbox: a 428 opens it with the key and repeats the request once, a stream
// that finds the inbox locked opens it before it connects, and the key never shows in what a caller can print.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { test } from 'node:test';
import { InboxOpener, KEY_LEFT_OUT, KeyMissing, LOGIN_ARGV, loginAddress, printedAddress, KeyRefused, StillLocked, isInboxKey, keyAddress, keyForUrl, login, openPairingKey, pairingApprovalKey, pairWithInbox, parseKeyAddress, KEY_MISSING, PAIR_ENDED, PAIR_LOST, PAIR_WAITING, type Paired, type Sleep } from '../../src/inbox-key.ts';
import { newSealKeys, sealValue } from '../../src/core/sealed.ts';
import { sealedStub, type SealedStub } from '../sealed-stub.ts';

const KEY = 'A'.repeat(42) + 'Q';

test('a key is 43 characters of base64url, and nothing else is', () => {
  assert.equal(isInboxKey(KEY), true);
  assert.equal(isInboxKey(Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url')), true);
  for (const bad of ['', 'A'.repeat(42), 'A'.repeat(44), `${'A'.repeat(42)}+`, `${'A'.repeat(42)}=`, 'W'.repeat(43), 42, undefined]) assert.equal(isInboxKey(bad), false, String(bad));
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
    fs.writeFileSync(path.join(home, 'owner.json'), JSON.stringify({ url: 'https://b.example/i/2', token: 'o', key: 'B'.repeat(42) + 'A' }));
    assert.equal(keyForUrl('https://a.example/i/1', home), KEY);
    assert.equal(keyForUrl('https://b.example/i/2/', home), 'B'.repeat(42) + 'A');
    assert.equal(keyForUrl('https://c.example/i/3', home), undefined);
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: 'https://a.example/i/1', token: 't', key: 'not a key' }));
    assert.equal(keyForUrl('https://a.example/i/1', home), undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

/** Run `fn` with a stand-in sealed inbox and an opener of the agent token and the key, and close the stand-in after. */
async function withStub(fn: (stub: SealedStub, opener: InboxOpener) => Promise<void>, opts: { relockAfterOpen?: boolean } = {}): Promise<void> {
  const stub = await sealedStub({ key: KEY, ...opts });
  try {
    await fn(stub, new InboxOpener('agent-token', KEY));
  } finally {
    await stub.close();
  }
}

test('a 428 opens the inbox with the key and repeats the request once', () => withStub(async (stub, opener) => {
  const res = await opener.fetch(stub.url, '/v1/cards', { method: 'GET', headers: { authorization: 'Bearer agent-token' } });
  assert.equal(res.status, 200);
  assert.deepEqual(stub.calls.map((c) => c.route), ['/v1/cards', '/v1/key/open', '/v1/cards']);
  assert.equal(stub.locked, false);
}));

test('a body goes again with the repeat, so a post that met a lock still posts', () => withStub(async (stub, opener) => {
  const res = await opener.fetch(stub.url, '/v1/cards', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"t"}' });
  assert.equal(res.status, 200);
  assert.deepEqual(stub.calls.filter((c) => c.route === '/v1/cards').map((c) => c.body), ['{"title":"t"}', '{"title":"t"}']);
}));

test('requests that meet one lock at once open the inbox once', () => withStub(async (stub, opener) => {
  const all = await Promise.all([1, 2, 3].map(() => opener.fetch(stub.url, '/v1/cards', { method: 'GET' })));
  assert.deepEqual(all.map((r) => r.status), [200, 200, 200]);
  assert.equal(stub.calls.filter((c) => c.route === '/v1/key/open').length, 1);
}));

test('one caller\'s abort does not fail another caller that shares its open', () => withStub(async (stub, opener) => {
  const first = new AbortController();
  const a = opener.open(stub.url, first.signal);
  const b = opener.open(stub.url);
  first.abort();
  await assert.rejects(a, { name: 'AbortError' });
  await b;
  assert.equal(stub.locked, false);
}));

test('a signal aborted before the open starts no open, and leaves no rejection unhandled', () => withStub(async (stub) => {
  const unhandled: unknown[] = [];
  const note = (e: unknown): void => { unhandled.push(e); };
  process.on('unhandledRejection', note);
  try {
    // A wrong key makes the open fail, which is the failure that would go unhandled.
    const wrong = new InboxOpener('agent-token', 'A'.repeat(43));
    const gone = new AbortController();
    gone.abort();
    await assert.rejects(wrong.open(stub.url, gone.signal), { name: 'AbortError' });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(unhandled, []);
    assert.equal(stub.calls.filter((c) => c.route === '/v1/key/open').length, 0, 'no open for a caller that already left');
  } finally {
    process.off('unhandledRejection', note);
  }
}));

test('the last caller leaves while the open fails, and the failure goes nowhere unhandled', () => withStub(async (stub) => {
  const unhandled: unknown[] = [];
  const note = (e: unknown): void => { unhandled.push(e); };
  process.on('unhandledRejection', note);
  try {
    const wrong = new InboxOpener('agent-token', 'A'.repeat(43));
    const gone = new AbortController();
    const a = wrong.open(stub.url, gone.signal);
    gone.abort();
    await assert.rejects(a, { name: 'AbortError' });
    for (let i = 0; i < 100 && !stub.calls.some((c) => c.route === '/v1/key/open'); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(stub.calls.some((c) => c.route === '/v1/key/open'), 'the open started before the abort');
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', note);
  }
}));

test('an inbox that stays locked after the open ends the request, never a loop', () => withStub(async (stub, opener) => {
  await assert.rejects(opener.fetch(stub.url, '/v1/cards', { method: 'GET' }), StillLocked);
  assert.equal(stub.calls.filter((c) => c.route === '/v1/cards').length, 2);
  assert.equal(stub.calls.filter((c) => c.route === '/v1/key/open').length, 1);
}, { relockAfterOpen: true }));

test('a wrong key is refused in one sentence that never holds the key', async () => {
  const stub = await sealedStub({ key: KEY });
  const wrong = 'W'.repeat(42) + 'A';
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
    await assert.rejects(new InboxOpener('agent-token', 'W'.repeat(42) + 'A').openIfLocked((stub.lock(), stub.url)), KeyRefused);
  } finally {
    await stub.close();
  }
});

test('an opener prints without its key', () => {
  const opener = new InboxOpener('agent-token', KEY);
  assert.doesNotMatch(`${inspect(opener, { showHidden: true, depth: 5 })} ${JSON.stringify(opener)} ${String(opener)}`, new RegExp(KEY));
});

const tmpHome = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'ya-login-'));
/** The mode bits of a file. Windows has none to read, so there every file answers 0o600 and the check passes. */
const mode = (f: string): number => (process.platform === 'win32' ? 0o600 : fs.statSync(f).mode & 0o777);

test('login with the key alone writes it beside each pairing of that inbox, mode 0600, after the inbox accepts it', async () => {
  const stub = await sealedStub({ key: KEY });
  const home = tmpHome();
  try {
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: stub.url, token: 'agent-token', id: 'i1' }), { mode: 0o644 });
    fs.writeFileSync(path.join(home, 'owner.json'), JSON.stringify({ url: 'https://other.example', token: 'o' }));
    const r = await login(`${stub.url}/#k=${KEY}`, home);
    assert.deepEqual(r.files, [path.join(home, 'client.json')]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'client.json'), 'utf8')), { url: stub.url, token: 'agent-token', id: 'i1', key: KEY });
    assert.equal(mode(path.join(home, 'client.json')), 0o600);
    assert.doesNotMatch(fs.readFileSync(path.join(home, 'owner.json'), 'utf8'), new RegExp(KEY));
  } finally {
    await stub.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a login-url address carries the key to a machine already paired with that inbox, and opens its locked inbox', async () => {
  // `#signin=<code>&k=<key>` is what login-url prints: the fragment's k is the key, and the sign-in code is ignored.
  const stub = await sealedStub({ key: KEY });
  const home = tmpHome();
  try {
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: stub.url, token: 'agent-token' }));
    stub.lock();
    const r = await login(`${stub.url}/#signin=abc123&k=${KEY}`, home);
    assert.deepEqual(r.files, [path.join(home, 'client.json')]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'client.json'), 'utf8')).key, KEY);
    assert.equal(stub.locked, false, 'the login opened the locked inbox with the key');
  } finally {
    await stub.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a pairing ends when the info read hangs after the token arrives, so the token it collected is saved', async () => {
  const hung = await sealedStub({ key: KEY, infoHang: true });
  try {
    hung.locked = false;
    let saved: Paired | undefined;
    const pairing = pairWithInbox(hung.url, { name: 'hung-info', role: 'agent' }, { say: () => {}, save: (p) => { saved = p; }, sleep: async () => {} });
    // The owner approves as soon as the request is there, so the token is waiting when the info read hangs.
    const id = await (async () => { for (let i = 0; i < 200; i++) { const e = [...hung.pairings.entries()][0]; if (e) return e[0]; await new Promise((r) => setTimeout(r, 10)); } throw new Error('no pairing request'); })();
    await fetch(`${hung.url}/v1/cards/pair-${id}/answer`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer owner' }, body: JSON.stringify({ values: { choice: 'approve' } }) });
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([pairing.then(() => 'paired' as const, (e: unknown) => e), new Promise((r) => { timer = setTimeout(() => r('still waiting'), 12_000); })]);
    // The timer that lost is cleared, so it cannot hold the process open after the test.
    if (timer !== undefined) clearTimeout(timer);
    assert.equal(outcome, 'paired', 'the pairing ended instead of waiting for ever');
    assert.equal(saved?.token, `token-${id}`, 'the one-time token was saved');
  } finally {
    await hung.close();
  }
});

test('login ends when the inbox accepts the info read and never answers', async () => {
  const hung = await sealedStub({ key: KEY, infoHang: true });
  const home = tmpHome();
  try {
    hung.locked = false;
    const done = login(`${hung.url}/#token=owner-token&k=${KEY}`, home).then(() => 'saved' as const, (e: unknown) => e);
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([done, new Promise((r) => { timer = setTimeout(() => r('still waiting'), 9_000); })]);
    // The timer that lost is cleared, so it cannot hold the process open after the test.
    if (timer !== undefined) clearTimeout(timer);
    assert.notEqual(outcome, 'still waiting', 'the command ended instead of waiting for ever');
    if (outcome === 'saved') assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'owner.json'), 'utf8')).key, KEY);
  } finally {
    await hung.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('login with an owner token refuses another inbox that owns owner.json, and writes nothing', async () => {
  const home = tmpHome();
  try {
    fs.writeFileSync(path.join(home, 'owner.json'), JSON.stringify({ url: 'https://other.example/i/1', token: 'old-owner' }));
    const before = fs.readFileSync(path.join(home, 'owner.json'), 'utf8');
    await assert.rejects(login(`https://this.example/i/2#token=new-owner&k=${KEY}`, home), { message: 'This machine is already the owner of https://other.example/i/1. Move ~/.your-attention/owner.json aside first if you mean to replace that pairing with https://this.example/i/2.' });
    assert.equal(fs.readFileSync(path.join(home, 'owner.json'), 'utf8'), before, 'nothing is written');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a key on the open buys nothing without the token: the stand-in refuses it as the inbox does', async () => {
  const stub = await sealedStub({ key: KEY });
  try {
    stub.locked = false;
    const noToken = await fetch(`${stub.url}/v1/key/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
    assert.equal(noToken.status, 401);
    await noToken.body?.cancel();
    const withToken = await fetch(`${stub.url}/v1/key/open`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer agent-token' }, body: JSON.stringify({ key: KEY }) });
    assert.equal(withToken.status, 204);
    await withToken.body?.cancel();
  } finally {
    await stub.close();
  }
});

test('a request whose body parses to null gets a refusal, never a handler that stops answering', async () => {
  const stub = await sealedStub({ key: KEY });
  try {
    stub.locked = false;
    const res = await fetch(`${stub.url}/v1/key/open`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer agent-token' }, body: 'null' });
    assert.equal(res.status, 400);
    await res.body?.cancel();
  } finally {
    await stub.close();
  }
});

test('login takes a pairing whose token the inbox accepts when the first one it finds is refused', async () => {
  // The inbox takes only the owner token, so client.json's agent token is refused on the open.
  const stub = await sealedStub({ key: KEY, openToken: 'owner-token' });
  const home = tmpHome();
  try {
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: stub.url, token: 'agent-token' }));
    fs.writeFileSync(path.join(home, 'owner.json'), JSON.stringify({ url: stub.url, token: 'owner-token' }));
    stub.lock();
    const r = await login(`${stub.url}/#k=${KEY}`, home);
    assert.deepEqual(r.files.sort(), [path.join(home, 'client.json'), path.join(home, 'owner.json')].sort());
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'client.json'), 'utf8')).key, KEY);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'owner.json'), 'utf8')).key, KEY);
  } finally {
    await stub.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('login refuses a wrong key and keeps nothing', async () => {
  const stub = await sealedStub({ key: KEY });
  const home = tmpHome();
  try {
    const before = JSON.stringify({ url: stub.url, token: 'agent-token' });
    fs.writeFileSync(path.join(home, 'client.json'), before);
    await assert.rejects(login(`${stub.url}#k=${'W'.repeat(42) + 'A'}`, home), KeyRefused);
    assert.equal(fs.readFileSync(path.join(home, 'client.json'), 'utf8'), before);
  } finally {
    await stub.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('login with no pairing of that inbox says to pair, or to use an address with a token', async () => {
  const home = tmpHome();
  try {
    await assert.rejects(login(`https://h.example/i/1#k=${KEY}`, home), /pair with `your-attention pair https:\/\/h.example\/i\/1` first, or log in with an address that carries a token/);
    await assert.rejects(login('https://h.example/i/1', home), /carries no key/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('login with a token and the key writes both to owner.json in one step', async () => {
  const stub = await sealedStub({ key: KEY, id: 'inbox-9' });
  const home = tmpHome();
  try {
    const r = await login(`${stub.url}#token=owner-secret&k=${KEY}`, home);
    const file = path.join(home, 'owner.json');
    assert.deepEqual(r.files, [file]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { url: stub.url, token: 'owner-secret', id: 'inbox-9', key: KEY });
    assert.equal(mode(file), 0o600);
    assert.equal(fs.existsSync(path.join(home, 'client.json')), false);
  } finally {
    await stub.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an approval seals the key to the public key the pairing sent, and the session opens it', async () => {
  const { publicKey, privateKey } = await newSealKeys();
  const sealed = await pairingApprovalKey({ id: 'pair-ab', publicKey }, 'approve', KEY);
  assert.ok(sealed);
  assert.doesNotMatch(JSON.stringify(sealed), new RegExp(KEY));
  assert.equal(await openPairingKey(privateKey, sealed), KEY);
  // Nothing to send for a denial, another card, a pairing without a public key, or an owner without the key.
  assert.equal(await pairingApprovalKey({ id: 'pair-ab', publicKey }, 'deny', KEY), undefined);
  assert.equal(await pairingApprovalKey({ id: 'c1', publicKey }, 'approve', KEY), undefined);
  assert.equal(await pairingApprovalKey({ id: 'pair-ab' }, 'approve', KEY), undefined);
  assert.equal(await pairingApprovalKey({ id: 'pair-ab', publicKey }, 'approve', undefined), undefined);
  // A session opens nothing from an answer without a sealed key, or one sealed to another key pair.
  assert.equal(await openPairingKey(privateKey, undefined), undefined);
  assert.equal(await openPairingKey((await newSealKeys()).privateKey, sealed), undefined);
});

test('a session takes the key its machine keeps, from client.json or, under the environment, from the pairing of that address', async () => {
  const { loadConfig } = await import('../../src/client.ts');
  const home = tmpHome();
  const saved = { url: process.env['YOUR_ATTENTION_URL'], token: process.env['YOUR_ATTENTION_TOKEN'] };
  try {
    delete process.env['YOUR_ATTENTION_URL'];
    delete process.env['YOUR_ATTENTION_TOKEN'];
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: 'https://a.example/i/1', token: 't', key: KEY }));
    assert.equal(loadConfig(home)?.key, KEY);
    process.env['YOUR_ATTENTION_URL'] = 'https://a.example/i/1/';
    process.env['YOUR_ATTENTION_TOKEN'] = 'other';
    assert.deepEqual(loadConfig(home), { url: 'https://a.example/i/1/', token: 'other', source: 'YOUR_ATTENTION_URL', key: KEY });
    process.env['YOUR_ATTENTION_URL'] = 'https://b.example/i/2';
    assert.equal(loadConfig(home)?.key, undefined);
    delete process.env['YOUR_ATTENTION_URL'];
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: 'https://a.example/i/1', token: 't', key: 'short' }));
    assert.equal(loadConfig(home)?.key, undefined);
  } finally {
    for (const [k, v] of [['YOUR_ATTENTION_URL', saved.url], ['YOUR_ATTENTION_TOKEN', saved.token]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a pairing the inbox denies, as one nobody approved in ten minutes expires, ends with the sentence to pair again', async () => {
  // A page holds the inbox open, so the pairing starts rather than waiting for an open.
  const stub = await sealedStub({ key: KEY, denyPairing: true });
  stub.locked = false;
  try {
    await assert.rejects(pairWithInbox(stub.url, { name: 'denied-session', role: 'agent' }, { say: () => {}, save: () => {}, sleep: async () => {} }), (e: Error) => e.message === PAIR_ENDED);
  } finally {
    await stub.close();
  }
});

test('a pairing that meets a locked inbox says so once, retries after 5 s and backs off to 30 s, and pairs once it opens', async () => {
  const stub = await sealedStub({ key: KEY });
  try {
    const said: string[] = [];
    const waits: number[] = [];
    // The clock: no time passes, each wait is recorded, the inbox opens after the sixth, and the owner approves the
    // pairing at the first wait for its approval.
    const fake: Sleep = async (ms) => {
      waits.push(ms);
      if (waits.length === 6) stub.locked = false;
      const pending = [...stub.pairings.values()].find((p) => p.status === 'pending');
      if (pending && ms === 1000) Object.assign(pending, { status: 'approved', token: 'session-token', key: await sealValue(pending.publicKey!, KEY) });
    };
    const saved: Paired[] = [];
    const p = await pairWithInbox(stub.url, { name: 'n', role: 'agent' }, { say: (l) => said.push(l), save: (x) => saved.push(x), sleep: fake });
    assert.deepEqual(saved, [p], 'the token and the key are saved together, once');
    assert.deepEqual(waits.slice(0, 6), [5000, 10000, 20000, 30000, 30000, 30000]);
    assert.deepEqual(said.filter((l) => l === PAIR_WAITING), [PAIR_WAITING], 'the sentence once, not at each try');
    assert.match(said.at(-1)!, /^Pairing code: 123456\./);
    assert.equal(stub.calls.filter((c) => c.route === '/v1/pair').length, 7);
    assert.deepEqual(p, { token: 'session-token', id: 'stub', sealed: true, key: KEY });
  } finally {
    await stub.close();
  }
});

test('a pairing that the inbox ended before an approval, or that another process collected, ends with a sentence', async () => {
  const stub = await sealedStub({ key: KEY, sealed: false });
  try {
    // The inbox forgets a pairing nobody approved within ten minutes, and then answers its id with 404.
    const gone: Sleep = async () => { stub.pairings.clear(); };
    await assert.rejects(pairWithInbox(stub.url, { name: 'n', role: 'agent' }, { say: () => {}, save: () => {}, sleep: gone }), { message: PAIR_ENDED });
    // The token of an approved pairing goes out once, so an approval without one was collected elsewhere.
    const taken: Sleep = async () => { for (const p of stub.pairings.values()) p.status = 'approved'; };
    await assert.rejects(pairWithInbox(stub.url, { name: 'n', role: 'agent' }, { say: () => {}, save: () => {}, sleep: taken }), { message: PAIR_ENDED });
    // An approval read in the moment before its token is stored is waited on, and the token then comes.
    let reads = 0;
    const late: Sleep = async () => {
      const p = [...stub.pairings.values()].at(-1)!;
      p.status = 'approved';
      if (++reads === 3) p.token = 'late-token';
    };
    assert.equal((await pairWithInbox(stub.url, { name: 'n', role: 'agent' }, { say: () => {}, save: () => {}, sleep: late })).token, 'late-token');
  } finally {
    await stub.close();
  }
});

test('an interrupt stops a pairing that waits on a locked inbox, and nothing more goes out', async () => {
  const stub = await sealedStub({ key: KEY });
  try {
    const stop = new AbortController();
    const fake: Sleep = (_ms, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      setImmediate(() => stop.abort());
    });
    await assert.rejects(pairWithInbox(stub.url, { name: 'n', role: 'agent' }, { say: () => {}, save: () => {}, signal: stop.signal, sleep: fake }), { name: 'AbortError' });
    const sent = stub.calls.length;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(stub.calls.length, sent);
    assert.equal(stub.calls.filter((c) => c.route === '/v1/pair').length, 1);
  } finally {
    await stub.close();
  }
});

test('a pairing whose token and key cannot be saved says to pair again, and collects nothing twice', async () => {
  const stub = await sealedStub({ key: KEY, sealed: false });
  try {
    const fake: Sleep = async () => {
      const pending = [...stub.pairings.values()].find((p) => p.status === 'pending');
      if (pending) Object.assign(pending, { status: 'approved', token: 'session-token' });
    };
    const order: string[] = [];
    const err = await pairWithInbox(stub.url, { name: 'n', role: 'agent' }, { say: (l) => order.push(`say ${l.slice(0, 7)}`), save: () => { order.push('save'); throw new Error('disk full'); }, sleep: fake }).catch((e: unknown) => e);
    assert.ok(err instanceof Error);
    assert.equal(err.message, PAIR_LOST);
    assert.deepEqual(order, ['say Pairing', 'save']);
    assert.equal(stub.calls.filter((c) => c.route.startsWith('/v1/pair/')).length, 1, 'collected once');
  } finally {
    await stub.close();
  }
});

test('an extension that the environment points at a sealed inbox takes the key of that address from the pairing', async () => {
  const { loadExtensionConfig } = await import('../../src/client.ts');
  const home = tmpHome();
  const saved = { url: process.env['YOUR_ATTENTION_URL'], token: process.env['YOUR_ATTENTION_TOKEN'] };
  try {
    fs.writeFileSync(path.join(home, 'owner.json'), JSON.stringify({ url: 'https://a.example/i/1', token: 'o', key: KEY }));
    process.env['YOUR_ATTENTION_URL'] = 'https://a.example/i/1';
    process.env['YOUR_ATTENTION_TOKEN'] = 'extension-token';
    assert.deepEqual(loadExtensionConfig(home), { url: 'https://a.example/i/1', token: 'extension-token', source: 'YOUR_ATTENTION_URL', key: KEY });
  } finally {
    for (const [k, v] of [['YOUR_ATTENTION_URL', saved.url], ['YOUR_ATTENTION_TOKEN', saved.token]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('login reads the address without echo, and refuses an argument that carries its key or an owner token', async () => {
  const asked: string[] = [];
  const shown: string[] = [];
  const t = {
    async ask(q: string) { shown.push(q); return ''; },
    async askHidden(q: string) { asked.push(q); return ` https://a.example/i/x#k=${KEY} `; },
    say(text: string) { shown.push(text); },
    close() {},
  };
  assert.equal(await loginAddress(undefined, t), `https://a.example/i/x#k=${KEY}`);
  assert.equal(asked.length, 1, 'the prompt does not echo what is pasted');
  assert.deepEqual(shown, []);
  assert.equal(await loginAddress('https://a.example/i/x', t), 'https://a.example/i/x', 'an address with nothing in its fragment works as before');
  await assert.rejects(loginAddress('https://a.example/i/x#token=t', t), (e: Error) => e.message === LOGIN_ARGV, 'an owner token in an argument is refused the same way');
  await assert.rejects(loginAddress(`https://a.example/i/x#signin=c&k=${KEY}`, t), (e: Error) => e.message === LOGIN_ARGV && !e.message.includes(KEY));
  // The fragment is read as parameters, so a key under a percent-encoded name is refused too.
  // An owner token in an argument stays in the process list and the shell history the same way, so it is refused too.
  await assert.rejects(loginAddress(`https://a.example/i/x#token=owner-secret&k=${KEY}`, t), (e: Error) => e.message === LOGIN_ARGV && !e.message.includes('owner-secret'));
  for (const arg of [`https://a.example/i/x#%6B=${KEY}`, `https://a.example/i/x#signin=c&%6b=${KEY}`]) {
    await assert.rejects(loginAddress(arg, t), (e: Error) => e.message === LOGIN_ARGV, arg);
  }
});

test('a printed address carries the key to a terminal or with --with-key, and elsewhere says it left it out', () => {
  const notes: string[] = [];
  const note = (l: string): void => { notes.push(l); };
  const link = 'https://a.example/i/x/#signin=c';
  assert.equal(printedAddress(link, KEY, { tty: true, withKey: false, note }), `${link}&k=${KEY}`);
  assert.equal(printedAddress(link, KEY, { tty: false, withKey: true, note }), `${link}&k=${KEY}`);
  assert.deepEqual(notes, []);
  assert.equal(printedAddress(link, KEY, { tty: false, withKey: false, note }), link);
  assert.deepEqual(notes, [KEY_LEFT_OUT]);
  assert.equal(printedAddress(link, undefined, { tty: false, withKey: false, note }), link, 'an inbox without a key says nothing');
  assert.equal(notes.length, 1);
});
