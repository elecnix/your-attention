// A passkey opens a locked tab beside the PIN. The inbox checks a one-time challenge, the origin, the RP ID, the
// user-verification flag and the signature, then hands out the same unlock token the PIN does. Every test here
// keeps its key in this process: no real credential is involved.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { COOKIE, createHandler } from '../../src/core/http.ts';
import { Inbox } from '../../src/core/inbox.ts';
import { PASSKEY_CHALLENGE_MS, fromB64url, toB64url, type CreationOptions, type RequestOptions } from '../../src/core/passkey.ts';
import { PIN_TRIES, UNLOCK_HEADER, pinKey } from '../../src/core/pin.ts';
import { MemoryStorage } from '../../src/core/storage.ts';

const ORIGIN = 'https://inbox.test';
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(new TextEncoder().encode(text));
const sha256bytes = async (text: string): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytesOf(text)));
const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

// ---- A CBOR encoder, for the attestation object the inbox decodes ----

type Cbor = number | string | Uint8Array | boolean | null | Map<unknown, unknown> | Cbor[];

function cborHead(major: number, n: number): Uint8Array<ArrayBuffer> {
  const big = (size: number): Uint8Array => {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) out[size - 1 - i] = Math.floor(n / 2 ** (8 * i)) & 0xff;
    return out;
  };
  if (n < 24) return new Uint8Array([(major << 5) | n]);
  if (n < 0x100) return concat(new Uint8Array([(major << 5) | 24]), big(1));
  if (n < 0x10000) return concat(new Uint8Array([(major << 5) | 25]), big(2));
  if (n < 0x100000000) return concat(new Uint8Array([(major << 5) | 26]), big(4));
  return concat(new Uint8Array([(major << 5) | 27]), big(8));
}

function cbor(value: Cbor): Uint8Array<ArrayBuffer> {
  if (typeof value === 'number') return cborHead(value >= 0 ? 0 : 1, value >= 0 ? value : -1 - value);
  if (typeof value === 'string') { const b = bytesOf(value); return concat(cborHead(3, b.length), b); }
  if (value instanceof Uint8Array) return concat(cborHead(2, value.length), value);
  if (value === true) return new Uint8Array([0xf5]);
  if (value === false) return new Uint8Array([0xf4]);
  if (value === null) return new Uint8Array([0xf6]);
  if (value instanceof Map) return concat(cborHead(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k as Cbor), cbor(v as Cbor)]));
  return concat(cborHead(4, value.length), ...value.map(cbor));
}

// ---- A fake authenticator: a P-256 key in this process, never a real credential ----

/** An ECDSA signature as an authenticator writes it, in DER, out of the 64 bytes Web Crypto produces. */
function derSig(raw: Uint8Array): Uint8Array<ArrayBuffer> {
  const int = (part: Uint8Array): Uint8Array => {
    let i = 0;
    while (i < part.length - 1 && part[i] === 0) i++;
    let body = part.slice(i);
    if ((body[0] ?? 0) & 0x80) body = concat(new Uint8Array([0]), body);
    return concat(new Uint8Array([0x02, body.length]), body);
  };
  const a = int(raw.slice(0, 32));
  const b = int(raw.slice(32));
  return concat(new Uint8Array([0x30, a.length + b.length]), a, b);
}

interface AssertionShape { id: string; clientDataJSON: string; authenticatorData: string; signature: string }
interface RegistrationShape { clientDataJSON: string; attestationObject: string; transports: string[]; label: string }

class FakeAuthenticator {
  readonly keys: CryptoKeyPair;
  readonly id: Uint8Array<ArrayBuffer>;
  /** The credential's algorithm: ES256, as a platform authenticator makes, or RS256, as Windows Hello does. */
  readonly kind: 'ec' | 'rsa';
  signCount = 0;

  private constructor(keys: CryptoKeyPair, id: Uint8Array<ArrayBuffer>, kind: 'ec' | 'rsa') {
    this.keys = keys;
    this.id = id;
    this.kind = kind;
  }

  static async make(id: Uint8Array<ArrayBuffer> = crypto.getRandomValues(new Uint8Array(32)), kind: 'ec' | 'rsa' = 'ec'): Promise<FakeAuthenticator> {
    const keys = (kind === 'ec'
      ? await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
      : await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    return new FakeAuthenticator(keys, id, kind);
  }

  private async cose(): Promise<Map<unknown, unknown>> {
    const jwk = (await crypto.subtle.exportKey('jwk', this.keys.publicKey)) as JsonWebKey;
    if (this.kind === 'rsa') return new Map<unknown, unknown>([[1, 3], [3, -257], [-1, fromB64url(jwk.n, 'n')], [-2, fromB64url(jwk.e, 'e')]]);
    return new Map<unknown, unknown>([[1, 2], [3, -7], [-1, 1], [-2, fromB64url(jwk.x, 'x')], [-3, fromB64url(jwk.y, 'y')]]);
  }

  private async authData(rpId: string, flags: number, withCredential: boolean): Promise<Uint8Array<ArrayBuffer>> {
    const head = concat(await sha256bytes(rpId), new Uint8Array([flags]), new Uint8Array([0, 0, 0, this.signCount]));
    if (!withCredential) return head;
    const cose = cbor(await this.cose());
    // After the head comes the AAGUID, 16 zero bytes for an authenticator that names itself to nobody.
    return concat(head, new Uint8Array(16), new Uint8Array([(this.id.length >> 8) & 0xff, this.id.length & 0xff]), this.id, cose);
  }

  /** An attestation object for navigator.credentials.create, with the RP ID and flags a test chooses. */
  async create(origin: string, options: CreationOptions, opts: { rpId?: string; flags?: number } = {}): Promise<RegistrationShape> {
    const clientData = JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false });
    const authData = await this.authData(opts.rpId ?? options.rp.id, opts.flags ?? FLAG_UP | FLAG_UV | FLAG_AT, true);
    const attestation = cbor(new Map<unknown, unknown>([['fmt', 'none'], ['attStmt', new Map<unknown, unknown>()], ['authData', authData]]));
    return { clientDataJSON: toB64url(bytesOf(clientData)), attestationObject: toB64url(attestation), transports: ['internal'], label: 'This laptop' };
  }

  /** An assertion for navigator.credentials.get. `signWith` signs with another key, as a forged one would. */
  async assert(origin: string, options: RequestOptions, opts: { rpId?: string; flags?: number; signWith?: FakeAuthenticator; count?: number } = {}): Promise<AssertionShape> {
    const clientData = JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false });
    this.signCount = opts.count ?? this.signCount + 1;
    const authData = await this.authData(opts.rpId ?? options.rpId, opts.flags ?? FLAG_UP | FLAG_UV, false);
    const signer = opts.signWith ?? this;
    const signed = concat(authData, await sha256bytes(clientData));
    // ES256 signs raw r||s, which an authenticator writes in DER. RS256 signs the message itself.
    const raw = new Uint8Array(await crypto.subtle.sign(signer.kind === 'rsa' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash: 'SHA-256' }, signer.keys.privateKey, signed));
    return { id: toB64url(signer.id), clientDataJSON: toB64url(bytesOf(clientData)), authenticatorData: toB64url(authData), signature: toB64url(signer.kind === 'rsa' ? raw : derSig(raw)) };
  }
}

// ---- The inbox, its page and passkey routes ----

async function setup(opts: { now?: { at: number } } = {}) {
  const clock = opts.now ?? { at: 1_000_000 };
  const now = () => clock.at;
  const inbox = new Inbox(new MemoryStorage(), now, undefined, { pinIterations: 1000 });
  const handle = createHandler(inbox, { heartbeatMs: 50 });
  const link = (await inbox.createToken('device', 'owner')).secret;
  const other = (await inbox.createToken('phone', 'owner')).secret;
  const agent = (await inbox.createToken('agents', 'agent')).secret;
  const call = (method: string, path: string, o: { token?: string; cookie?: string; unlock?: string; body?: unknown; origin?: string | null } = {}) =>
    handle(new Request(`https://inbox.test${path}`, {
      method,
      headers: {
        ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
        ...(o.cookie ? { cookie: `${COOKIE}=${encodeURIComponent(o.cookie)}`, 'x-your-attention': '1' } : {}),
        ...(o.unlock ? { [UNLOCK_HEADER]: o.unlock } : {}),
        ...(o.origin === null ? {} : { origin: o.origin ?? ORIGIN }),
      },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    }));
  const json = async <T>(res: Response): Promise<T> => (await res.json()) as T;
  const key = (pin: string) => pinKey(pin, inbox.pin.status().salt ?? '', inbox.pin.status().iterations);
  /** A tab that types the PIN and keeps the unlock token it gets. */
  const unlockWithPin = async (pin = '2468', as = { cookie: link }) => {
    const res = await call('POST', '/v1/unlock', { ...as, body: { key: await key(pin) } });
    return { status: res.status, body: await json<{ unlock?: string; triesLeft?: number; lockedUntil?: number; error?: string }>(res) };
  };
  /** A page that has set the PIN and stays unlocked, which is the tab that may enrol a passkey. */
  const page = async () => {
    await inbox.pin.set('2468');
    const { body } = await unlockWithPin();
    return { unlock: body.unlock ?? '', current: () => key('2468') };
  };
  return { inbox, call, json, link, other, agent, key, unlockWithPin, page, clock };
}

type PasskeyPage = Awaited<ReturnType<typeof setup>>;

/** Enrol a fresh fake credential on a page that is unlocked. */
async function enrol(s: PasskeyPage, page: { unlock: string; current: () => Promise<string> }, origin = ORIGIN, clock = s.clock) {
  const fake = await FakeAuthenticator.make();
  const options = await s.json<CreationOptions>(await s.call('POST', '/v1/passkeys/options', { cookie: s.link, unlock: page.unlock, body: { current: await page.current() }, origin }));
  assert.ok(options.challenge, 'the inbox hands out a challenge');
  const attestation = await fake.create(origin, options);
  // The register call proves the same PIN as the options call.
  const res = await s.call('POST', '/v1/passkeys', { cookie: s.link, unlock: page.unlock, body: { ...attestation, current: await page.current() }, origin });
  const body = await s.json<{ passkey?: { id: string }; error?: string }>(res);
  assert.equal(res.status, 200, body.error);
  return { fake, id: body.passkey?.id ?? '', options, createdAt: clock.at };
}

/** The options a locked tab asks for, and the assertion its authenticator answers. */
async function locked(fake: FakeAuthenticator, s: PasskeyPage, origin = ORIGIN) {
  const res = await s.call('POST', '/v1/unlock/passkey/options', { cookie: s.link, origin });
  const options = await s.json<RequestOptions & { error?: string; allowCredentials?: unknown[] }>(res);
  return { status: res.status, options, assertion: options.challenge ? await fake.assert(origin, options) : undefined };
}

describe('a passkey beside the PIN', () => {
  it('enrols a credential and opens a locked tab with it, without the PIN', async () => {
    const s = await setup();
    const page = await s.page();
    const { fake, id } = await enrol(s, page);
    assert.ok(id);
    const list = await s.json<{ passkeys: { id: string; label: string; origin: string }[] }>(await s.call('GET', '/v1/passkeys', { cookie: s.link, unlock: page.unlock }));
    assert.deepEqual(list.passkeys.map((p) => [p.id, p.label, p.origin]), [[id, 'This laptop', ORIGIN]]);
    assert.equal(s.inbox.pin.status().passkeys, 1);

    const lock = await locked(fake, s);
    assert.equal(lock.status, 200);
    assert.equal(lock.options.allowCredentials?.length, 1, 'only this inbox\'s credential is offered');
    assert.equal(lock.options.rpId, 'inbox.test');
    assert.equal(lock.options.userVerification, 'required');
    // A fresh tab has no unlock token, and the passkey alone opens it.
    const res = await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: lock.assertion });
    const body = await s.json<{ unlock?: string }>(res);
    assert.equal(res.status, 200);
    assert.ok(body.unlock);
    assert.equal((await s.call('GET', '/v1/state', { cookie: s.link, unlock: body.unlock })).status, 200);
    // The PIN's own count is untouched, because a passkey never guesses.
    assert.equal(s.inbox.pin.status().triesLeft, PIN_TRIES);
  });

  it('leaves the PIN working, with every try, when the person cancels or the passkey fails', async () => {
    const s = await setup();
    const page = await s.page();
    const { fake } = await enrol(s, page);
    // Cancelled: the page asks for options and the person dismisses the sheet, so nothing is posted.
    const lock = await locked(fake, s);
    assert.equal(lock.status, 200);
    assert.equal(s.inbox.pin.status().triesLeft, PIN_TRIES, 'asking for options spends no PIN try');

    // A forged signature, from a key the inbox never kept.
    const impostor = await FakeAuthenticator.make(fake.id);
    const forged = await fake.assert(ORIGIN, lock.options, { signWith: impostor, count: 9 });
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: forged })).status, 401);
    // And a credential the inbox never kept, with a challenge of its own so the refusal is the unknown id's.
    const stranger = await FakeAuthenticator.make();
    const fresh = await locked(fake, s);
    const noSuch = await stranger.assert(ORIGIN, fresh.options);
    const refused = await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: noSuch });
    assert.equal(refused.status, 401);
    assert.match(((await s.json<{ error?: string }>(refused)).error ?? ''), /no such passkey/);

    assert.equal(s.inbox.pin.status().triesLeft, PIN_TRIES, 'a failed passkey spends no PIN try');
    const pin = await s.unlockWithPin();
    assert.equal(pin.status, 200, 'the PIN path still opens the tab');
  });

  it('refuses an assertion made for another origin, whatever Origin header the request carries', async () => {
    const s = await setup();
    const page = await s.page();
    const { fake } = await enrol(s, page);
    const lock = await locked(fake, s);
    // A page that copies the inbox collects nothing: the authenticator signs another origin.
    const elsewhere = await fake.assert('https://evil.test', lock.options);
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: elsewhere })).status, 401);

    // The other way: the assertion is for the inbox, but it arrives from another origin's page.
    const again = await locked(fake, s);
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: again.assertion, origin: 'https://evil.test' })).status, 401);
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: again.assertion, origin: null })).status, 400);
    assert.equal(s.inbox.pin.status().triesLeft, PIN_TRIES);
  });

  it('binds the credential to the RP ID and refuses a passkey made for another host', async () => {
    const s = await setup();
    const page = await s.page();
    const { fake } = await enrol(s, page);
    const lock = await locked(fake, s);
    const otherRp = await fake.assert(ORIGIN, lock.options, { rpId: 'evil.test' });
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: otherRp })).status, 401);
  });

  it('spends each challenge once, and only for the sign-in that asked for it', async () => {
    const s = await setup();
    const page = await s.page();
    const { fake } = await enrol(s, page);
    const lock = await locked(fake, s);
    const first = await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: lock.assertion });
    assert.equal(first.status, 200);
    // A captured assertion, sent again, opens nothing: the challenge is gone.
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: lock.assertion })).status, 401);

    // A challenge the inbox gave one owner token does not answer for another.
    const forLink = await locked(fake, s);
    const asOther = await s.call('POST', '/v1/unlock/passkey', { cookie: s.other, body: forLink.assertion });
    assert.equal(asOther.status, 401);
  });

  it('needs the person verified, not just the device unlocked', async () => {
    const s = await setup();
    const page = await s.page();
    const { fake } = await enrol(s, page);
    const lock = await locked(fake, s);
    const noUv = await fake.assert(ORIGIN, lock.options, { flags: FLAG_UP, count: 7 });
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: noUv })).status, 401);
  });

  it('refuses a challenge older than five minutes', async () => {
    const s = await setup();
    const page = await s.page();
    const { fake } = await enrol(s, page);
    const lock = await locked(fake, s);
    s.clock.at += PASSKEY_CHALLENGE_MS + 1;
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: lock.assertion })).status, 401);
  });

  it('refuses an assertion whose counter goes back, which is what a copied authenticator does', async () => {
    const s = await setup();
    const page = await s.page();
    const { fake } = await enrol(s, page);
    const one = await locked(fake, s);
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: one.assertion })).status, 200);
    const later = await locked(fake, s);
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: later.assertion })).status, 200);
    const back = await locked(fake, s);
    const replayed = await fake.assert(ORIGIN, back.options, { count: 1 });
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: replayed })).status, 401);
  });

  it('never enrols from a locked tab, and needs the PIN the page knows', async () => {
    const s = await setup();
    await s.inbox.pin.set('2468');
    const lockedTab = await s.call('POST', '/v1/passkeys/options', { cookie: s.link, body: { current: await s.key('2468') } });
    assert.equal(lockedTab.status, 423);
    assert.equal((await s.call('POST', '/v1/passkeys', { cookie: s.link, body: {} })).status, 423);

    const page = await s.page();
    assert.equal((await s.call('POST', '/v1/passkeys/options', { cookie: s.link, unlock: page.unlock, body: {} })).status, 403);
    const wrong = await s.call('POST', '/v1/passkeys/options', { cookie: s.link, unlock: page.unlock, body: { current: await s.key('1111') } });
    assert.equal(wrong.status, 401);
    assert.equal(s.inbox.pin.status().triesLeft, PIN_TRIES - 1, 'the wrong PIN counts as a try, as it does everywhere');
    assert.equal((await s.call('GET', '/v1/passkeys', { cookie: s.link, unlock: page.unlock })).status, 200);
  });

  it('opens a tab with a passkey during a PIN lockout, and keeps the lockout for the PIN', async () => {
    const s = await setup();
    const page = await s.page();
    const { fake } = await enrol(s, page);
    for (let i = 0; i < PIN_TRIES; i++) await s.unlockWithPin('1111');
    assert.ok(s.inbox.pin.status().lockedUntil, 'the fifth wrong PIN starts a lockout');
    const lock = await locked(fake, s);
    assert.equal((await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: lock.assertion })).status, 200);
    assert.ok(s.inbox.pin.status().lockedUntil, 'a passkey never lifts the PIN lockout');
    assert.equal((await s.unlockWithPin()).status, 429);
  });

  it('drops every passkey when the PIN goes, so a new PIN does not revive them', async () => {
    const s = await setup();
    const page = await s.page();
    const { fake } = await enrol(s, page);
    assert.equal(s.inbox.pin.status().passkeys, 1);
    const res = await s.call('DELETE', '/v1/pin', { cookie: s.link, unlock: page.unlock, body: { current: await page.current() } });
    assert.equal(res.status, 200);
    assert.equal(s.inbox.pin.status().passkeys, 0);
    await s.inbox.pin.set('1357');
    const lock = await locked(fake, s);
    assert.equal(lock.status, 409, 'the old passkey is no passkey of this inbox');
  });

  it('keeps one inbox\'s passkeys out of another inbox on the same origin', async () => {
    const a = await setup();
    const b = await setup();
    const pageA = await a.page();
    const { fake } = await enrol(a, pageA);
    const pageB = await b.page();
    await enrol(b, pageB);

    // The same host serves both inboxes, so the credential ids must decide, and each inbox offers only its own.
    const lockB = await locked(fake, b);
    assert.equal(lockB.status, 200);
    assert.equal(lockB.options.allowCredentials?.length, 1);
    assert.equal((await b.call('POST', '/v1/unlock/passkey', { cookie: b.link, body: lockB.assertion })).status, 401);

    const lockA = await locked(fake, a);
    assert.equal((await a.call('POST', '/v1/unlock/passkey', { cookie: a.link, body: lockA.assertion })).status, 200);
  });

  it('offers no passkey at an address that has none, and needs a PIN before one can exist', async () => {
    const s = await setup();
    await s.inbox.pin.set('2468');
    assert.equal((await s.call('POST', '/v1/unlock/passkey/options', { cookie: s.link })).status, 409);
    await s.inbox.pin.clear();
    assert.equal((await s.call('POST', '/v1/unlock/passkey/options', { cookie: s.link })).status, 409);

    const page = await s.page();
    const { fake } = await enrol(s, page);
    // A passkey enrolled on https://inbox.test does not open the inbox at another host.
    assert.equal((await s.call('POST', '/v1/unlock/passkey/options', { cookie: s.link, origin: 'https://other.test' })).status, 409);
    assert.equal((await s.call('POST', '/v1/unlock/passkey/options', { cookie: s.link, origin: 'http://192.168.2.40:7777' })).status, 409);
    void fake;
  });

  it('lists passkeys oldest first, whatever order storage returns them in', async () => {
    const s = await setup();
    const page = await s.page();
    // The fixture writes the newer passkey first, so insertion order and creation order disagree.
    s.clock.at = 2_000_000;
    const older = await enrol(s, page);
    s.clock.at = 1_500_000;
    const newer = await enrol(s, page);
    const list = await s.json<{ passkeys: { id: string; createdAt: number }[] }>(await s.call('GET', '/v1/passkeys', { cookie: s.link, unlock: page.unlock }));
    assert.deepEqual(list.passkeys.map((p) => p.id), [newer.id, older.id]);
    assert.deepEqual(list.passkeys.map((p) => p.createdAt), [1_500_000, 2_000_000]);
    // And removing one leaves the other, under the same PIN rule as adding one.
    assert.equal((await s.call('DELETE', `/v1/passkeys/${older.id}`, { cookie: s.link, unlock: page.unlock })).status, 403);
    assert.equal((await s.call('DELETE', `/v1/passkeys/${older.id}`, { cookie: s.link, unlock: page.unlock, body: { current: await s.key('1111') } })).status, 401);
    assert.equal((await s.call('DELETE', `/v1/passkeys/${older.id}`, { cookie: s.link, unlock: page.unlock, body: { current: await page.current() } })).status, 200);
    const left = await s.json<{ passkeys: { id: string }[] }>(await s.call('GET', '/v1/passkeys', { cookie: s.link, unlock: page.unlock }));
    assert.deepEqual(left.passkeys.map((p) => p.id), [newer.id]);
  });

  it('refuses a CBOR text string that is not UTF-8 with a 400, not a crash', async () => {
    const s = await setup();
    const page = await s.page();
    const fake = await FakeAuthenticator.make();
    const options = await s.json<CreationOptions>(await s.call('POST', '/v1/passkeys/options', { cookie: s.link, unlock: page.unlock, body: { current: await page.current() } }));
    const good = await fake.create(ORIGIN, options);
    // A CBOR map whose `fmt` value is a one-byte text string of 0xff, which no UTF-8 decoder takes.
    const broken = new Uint8Array([0xa1, 0x63, 0x66, 0x6d, 0x74, 0x61, 0xff]);
    const res = await s.call('POST', '/v1/passkeys', { cookie: s.link, unlock: page.unlock, body: { ...good, attestationObject: toB64url(broken), current: await page.current() } });
    assert.equal(res.status, 400);
    assert.match(((await s.json<{ error?: string }>(res)).error ?? ''), /UTF-8/);
  });

  it('takes an RS256 credential as well as an ES256 one', async () => {
    const s = await setup();
    const page = await s.page();
    const rsa = await FakeAuthenticator.make(crypto.getRandomValues(new Uint8Array(32)), 'rsa');
    const options = await s.json<CreationOptions>(await s.call('POST', '/v1/passkeys/options', { cookie: s.link, unlock: page.unlock, body: { current: await page.current() } }));
    const res = await s.call('POST', '/v1/passkeys', { cookie: s.link, unlock: page.unlock, body: { ...(await rsa.create(ORIGIN, options)), current: await page.current() } });
    assert.equal(res.status, 200, JSON.stringify(await s.json(res)));
    const lock = await locked(rsa, s);
    assert.equal(lock.status, 200);
    const open = await s.call('POST', '/v1/unlock/passkey', { cookie: s.link, body: lock.assertion });
    assert.equal(open.status, 200);
    assert.ok((await s.json<{ unlock?: string }>(open)).unlock);
  });

  it('needs the PIN on the register call, not only on the options call', async () => {
    const s = await setup();
    const page = await s.page();
    const fake = await FakeAuthenticator.make();
    const options = await s.json<CreationOptions>(await s.call('POST', '/v1/passkeys/options', { cookie: s.link, unlock: page.unlock, body: { current: await page.current() } }));
    const attestation = await fake.create(ORIGIN, options);
    assert.equal((await s.call('POST', '/v1/passkeys', { cookie: s.link, unlock: page.unlock, body: attestation })).status, 403);
    assert.equal((await s.call('POST', '/v1/passkeys', { cookie: s.link, unlock: page.unlock, body: { ...attestation, current: await s.key('1111') } })).status, 401);
    assert.equal((await s.call('POST', '/v1/passkeys', { cookie: s.link, unlock: page.unlock, body: { ...attestation, current: await page.current() } })).status, 200);
  });

  it('refuses an agent token every passkey route', async () => {
    const s = await setup();
    const page = await s.page();
    const { id } = await enrol(s, page);
    assert.equal((await s.call('GET', '/v1/passkeys', { token: s.agent })).status, 403);
    assert.equal((await s.call('POST', '/v1/passkeys/options', { token: s.agent, body: {} })).status, 403);
    assert.equal((await s.call('DELETE', `/v1/passkeys/${id}`, { token: s.agent })).status, 403);
  });
});
