// The key of a sealed hosted inbox, as the page makes, reads, keeps and sends it (#510, #512).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { addressWithKey, hasKeyParam, hashWithoutKey, isKey, inboxOpener, keyInHash, keyStore, newKey, retryLocked } from '../../web/inbox-key.js';

const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const OTHER = `${'z'.repeat(42)}w`;
/** 43 characters whose last one carries bits past the 32 bytes: the same bytes as KEY to a lax decoder, refused by the inbox. */
const STRAY = `${KEY.slice(0, 42)}9`;

/** A stand-in for window.fetch that answers each request with the status the test picks, and records what it saw. */
function fakeFetch(answer: (url: string, init: RequestInit | undefined, n: number) => Response | Promise<Response>) {
  const seen: { url: string; body: string | null }[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push({ url, body: typeof init?.body === 'string' ? init.body : null });
    return answer(url, init, seen.length);
  };
  return { fn: fn as typeof fetch, seen };
}
const status = (s: number, body?: unknown) => new Response(body === undefined || s === 204 ? null : JSON.stringify(body), { status: s, headers: { 'content-type': 'application/json' } });

/** A Storage stand-in, as localStorage behaves. */
function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return { get length() { return m.size; }, clear: () => m.clear(), getItem: (k) => m.get(k) ?? null, key: (i) => [...m.keys()][i] ?? null, removeItem: (k) => { m.delete(k); }, setItem: (k, v) => { m.set(k, String(v)); } };
}

describe('the inbox key', () => {
  it('is 32 random bytes as 43 characters of base64url', () => {
    const k = newKey();
    assert.match(k, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(newKey(), k);
    assert.equal(newKey(() => new Uint8Array(32).map((_, i) => i)), KEY);
  });

  /** Each case as [input, what the function answers]. */
  const answers = <T, R>(fn: (x: T) => R, cases: [T, R][]) => { for (const [input, want] of cases) assert.equal(fn(input), want, String(input)); };

  it('reads the key after the # of an address, beside a sign-in token or a card', () => {
    answers(keyInHash, [[`#k=${KEY}`, KEY], [`#token=t1.x&k=${KEY}`, KEY], [`#&k=${KEY}&card=c1`, KEY], ['#token=t1.x', null], ['#k=short', null], [`#kk=${KEY}`, null], ['', null]]);
  });

  it('takes only canonical base64url: 43 characters whose last one carries no stray bits', () => {
    answers(isKey, [[KEY, true], [OTHER, true], [STRAY, false], [`${KEY}=`, false], [KEY.replace('A', '+'), false]]);
    answers(keyInHash, [[`#k=${STRAY}`, null]]);
    answers(hasKeyParam, [[`#k=${STRAY}`, true], ['#token=t1', false]]);
    for (let i = 0; i < 200; i++) assert.equal(isKey(newKey()), true);
  });

  it('drops only the key from the part after the #', () => {
    answers(hashWithoutKey, [[`#k=${KEY}`, ''], [`#&k=${KEY}`, ''], [`#token=t1.x&k=${KEY}`, '#token=t1.x'], [`#k=${KEY}&card=c1`, '#card=c1'], ['#card=c1', '#card=c1']]);
  });

  it('puts the key after the # of an address, never in its path or query', () => {
    answers((a: string) => addressWithKey(a, KEY), [['https://h/i/abc/', `https://h/i/abc/#k=${KEY}`], ['https://h/i/abc/#signin=code1', `https://h/i/abc/#signin=code1&k=${KEY}`], ['https://h/i/abc/?x=1', `https://h/i/abc/?x=1#k=${KEY}`], ['#k=abcd', `#k=${KEY}`], [`#card=c1&k=${OTHER}`, `#card=c1&k=${KEY}`], ['#', `#k=${KEY}`]]);
    assert.equal(keyInHash(addressWithKey('#k=abcd&card=c1', KEY)), KEY);
    assert.equal(addressWithKey('https://h/i/abc/', null), 'https://h/i/abc/');
    const url = new URL(addressWithKey('https://h/i/abc/?x=1#signin=c', KEY));
    assert.ok(!url.pathname.includes(KEY) && !url.search.includes(KEY));
  });

  it('refuses a null key, and reports it as unsaved', () => {
    const storage = memoryStorage();
    const store = keyStore(storage, '/i/aaa/');
    assert.equal(store.set(null as unknown as string), false);
    assert.equal(store.get(), null);
    assert.equal(storage.length, 0);
  });

  it('keeps the key in the storage of this inbox address alone, and reports a write that did not stick', () => {
    const storage = memoryStorage();
    const a = keyStore(storage, '/i/aaa/');
    const b = keyStore(storage, '/i/bbb/');
    assert.equal(a.get(), null);
    assert.equal(a.set(KEY), true);
    assert.equal(a.get(), KEY);
    assert.equal(b.get(), null);
    const broken = keyStore({ ...memoryStorage(), getItem: () => null, setItem: () => {} } as Storage, '/i/aaa/');
    assert.equal(broken.set(KEY), false);
    assert.equal(keyStore(null, '/i/aaa/').get(), null);
    assert.equal(keyStore(null, '/i/aaa/').set(KEY), false);
    const throwing = keyStore({ getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } } as unknown as Storage, '/i/aaa/');
    assert.equal(throwing.get(), null);
    assert.equal(throwing.set(KEY), false);
  });
});

describe('opening and sealing the inbox', () => {
  it('opens with POST /v1/key/open and reads 204 and 403', async () => {
    const f = fakeFetch((_u, init) => status(JSON.parse(String(init?.body)).key === KEY ? 204 : 403, { error: 'not this inbox\'s key' }));
    const opener = inboxOpener(f.fn, '/i/abc/');
    assert.equal(await opener.open(KEY), 'open');
    assert.equal(await opener.open(OTHER), 'wrong');
    assert.deepEqual(f.seen.map((s) => s.url), ['/i/abc/v1/key/open', '/i/abc/v1/key/open']);
    assert.equal(f.seen[0]?.body, JSON.stringify({ key: KEY }));
  });

  it('reads no key as none, a sign-in it needs as signed-out, and anything else as failed', async () => {
    assert.equal(await inboxOpener(fakeFetch(() => status(204)).fn, '/').open(null), 'none');
    assert.equal(await inboxOpener(fakeFetch(() => status(401)).fn, '/').open(KEY), 'signed-out');
    assert.equal(await inboxOpener(fakeFetch(() => status(500)).fn, '/').open(KEY), 'failed');
    assert.equal(await inboxOpener((() => Promise.reject(new TypeError('offline'))) as typeof fetch, '/').open(KEY), 'failed');
  });

  it('sends one open for requests that hit the lock together', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const f = fakeFetch(async () => { await gate; return status(204); });
    const opener = inboxOpener(f.fn, '/');
    const both = Promise.all([opener.open(KEY), opener.open(KEY)]);
    release();
    assert.deepEqual(await both, ['open', 'open']);
    assert.equal(f.seen.length, 1);
    assert.equal(await opener.open(KEY), 'open');
    assert.equal(f.seen.length, 2);
  });

  it('seals with POST /v1/key, and opens an inbox that answers it is sealed already', async () => {
    const f = fakeFetch((u) => status(u.endsWith('/v1/key') ? 409 : 204));
    assert.equal(await inboxOpener(f.fn, '/i/abc/').seal(KEY), 'open');
    assert.deepEqual(f.seen.map((s) => s.url), ['/i/abc/v1/key', '/i/abc/v1/key/open']);
    assert.equal(await inboxOpener(fakeFetch(() => status(204)).fn, '/').seal(KEY), 'open');
    assert.equal(await inboxOpener(fakeFetch(() => status(403)).fn, '/').seal(KEY), 'failed');
  });
});

describe('a request that meets the lock', () => {
  const locked = () => status(428, { need: 'key' });

  it('opens the inbox and repeats the request once', async () => {
    const f = fakeFetch((u, _i, n) => (u.endsWith('/v1/key/open') ? status(204) : n === 1 ? locked() : status(200, { ok: true })));
    const opener = inboxOpener(f.fn, '/i/abc/');
    const r = await retryLocked(f.fn, opener, () => KEY, '/i/abc/v1/cards/c1/answer', { method: 'POST', body: '{"comment":"half typed"}' });
    assert.equal(r.status, 200);
    assert.deepEqual(f.seen.map((s) => s.url), ['/i/abc/v1/cards/c1/answer', '/i/abc/v1/key/open', '/i/abc/v1/cards/c1/answer']);
    assert.equal(f.seen[2]?.body, '{"comment":"half typed"}');
  });

  it('repeats a Request whose body the first try read', async () => {
    const bodies: string[] = [];
    const fn = (async (input: RequestInfo | URL) => {
      const req = input as Request;
      if (req.url.endsWith('/v1/key/open')) return status(204);
      bodies.push(await req.text());
      return bodies.length === 1 ? locked() : status(200);
    }) as typeof fetch;
    const opener = inboxOpener(((url: string) => fn(new Request(`http://h${url}`, { method: 'POST' }))) as typeof fetch, '/');
    const r = await retryLocked(fn, opener, () => KEY, new Request('http://h/v1/x', { method: 'POST', body: 'payload' }));
    assert.equal(r.status, 200);
    assert.deepEqual(bodies, ['payload', 'payload']);
  });

  it('gives the 428 back when this browser holds no key, or a wrong one, and repeats nothing', async () => {
    const f = fakeFetch((u) => (u.endsWith('/v1/key/open') ? status(403) : locked()));
    const opener = inboxOpener(f.fn, '/');
    assert.equal((await retryLocked(f.fn, opener, () => null, '/v1/state')).status, 428);
    assert.equal((await retryLocked(f.fn, opener, () => OTHER, '/v1/state')).status, 428);
    assert.deepEqual(f.seen.map((s) => s.url), ['/v1/state', '/v1/state', '/v1/key/open']);
  });

  it('repeats only once, even when the inbox locks again at once', async () => {
    const f = fakeFetch((u) => (u.endsWith('/v1/key/open') ? status(204) : locked()));
    const r = await retryLocked(f.fn, inboxOpener(f.fn, '/'), () => KEY, '/v1/state');
    assert.equal(r.status, 428);
    assert.equal(f.seen.filter((s) => s.url === '/v1/state').length, 2);
  });

  it('leaves a 428 that asks for something other than the key alone', async () => {
    const f = fakeFetch(() => status(428, { need: 'something else' }));
    assert.equal((await retryLocked(f.fn, inboxOpener(f.fn, '/'), () => KEY, '/v1/state')).status, 428);
    assert.equal(f.seen.length, 1);
  });
});
