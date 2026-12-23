// A passkey that opens a locked tab beside the PIN. It is a WebAuthn credential: its private key stays in the
// person's authenticator, and the browser offers it only on the origin it was made for. The inbox keeps each
// credential's public key, checks a one-time challenge, the origin, the RP ID and the user-verification flag, and
// then hands out the same unlock token that the PIN does. A passkey never changes the PIN or its guess count, so a
// failed or cancelled passkey leaves the PIN exactly as it was.
import { sha256 } from './crypto.ts';
import type { PinLock } from './pin.ts';
import type { Storage } from './storage.ts';

/** A challenge that no assertion answered for this long ends. */
export const PASSKEY_CHALLENGE_MS = 5 * 60_000;
/** The COSE algorithms the inbox accepts: ES256, then RS256. */
export const PASSKEY_ALGS = [-7, -257] as const;
export const MAX_PASSKEYS = 20;
const MAX_CHALLENGES = 32;
const MAX_CHALLENGES_PER_TOKEN = 4;
const LABEL_MAX = 60;

/** One enrolled credential, kept in `meta` under `passkey:<id>`. */
export interface Passkey {
  key: string;
  /** The first 16 hex digits of the SHA-256 of the credential id: the name routes use. */
  id: string;
  /** The credential id the authenticator chose, in base64url. */
  credential: string;
  label: string;
  /** The origin the credential was made on, and the RP ID it binds to: that origin's host name. */
  origin: string;
  rpId: string;
  alg: number;
  publicKey: JsonWebKey;
  signCount: number;
  transports: string[];
  createdAt: number;
  usedAt?: number;
}

/** What GET /v1/passkeys lists: the public half a carrier pins, and nothing secret. */
export interface PasskeyView { id: string; label: string; origin: string; createdAt: number; usedAt: number | null; credential: string; alg: number; publicKey: JsonWebKey; rpId: string }

/** A challenge keeps the id of the owner token that asked, which is its name in storage and never its secret. */
interface Challenge { key: string; kind: 'create' | 'get'; tokenId: string; origin: string; at: number }

/** Why the inbox refused a passkey. The route answers it with the status. */
export class PasskeyError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const refuse = (message: string): never => { throw new PasskeyError(401, message); };

// ---- Encodings ----

export function toB64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(text: unknown, what: string): Uint8Array<ArrayBuffer> {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) throw new PasskeyError(400, `${what} must be base64url`);
  let s: string;
  try { s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)); } catch { throw new PasskeyError(400, `${what} must be base64url`); }
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const digest = async (bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
const equalBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Decode one CBOR item, the subset WebAuthn uses: definite lengths, maps as `Map`. */
export function decodeCbor(bytes: Uint8Array, offset = 0, depth = 0): { value: unknown; end: number } {
  if (depth > 16) throw new PasskeyError(400, 'CBOR nests too deep');
  const need = (n: number) => { if (offset + n > bytes.length) throw new PasskeyError(400, 'CBOR ends early'); };
  need(1);
  const head = bytes[offset++] ?? 0;
  const major = head >> 5;
  const info = head & 31;
  let arg: number;
  if (info < 24) arg = info;
  else if (info === 24) { need(1); arg = bytes[offset] ?? 0; offset += 1; }
  else if (info === 25) { need(2); arg = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0); offset += 2; }
  else if (info === 26) { need(4); arg = new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0); offset += 4; }
  else if (info === 27) {
    need(8);
    const big = new DataView(bytes.buffer, bytes.byteOffset + offset, 8).getBigUint64(0);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new PasskeyError(400, 'CBOR number too large');
    arg = Number(big); offset += 8;
  } else throw new PasskeyError(400, 'CBOR with an indefinite length');
  switch (major) {
    case 0: return { value: arg, end: offset };
    case 1: return { value: -1 - arg, end: offset };
    case 2: need(arg); return { value: bytes.slice(offset, offset + arg), end: offset + arg };
    case 3: {
      need(arg);
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes.subarray(offset, offset + arg)); } catch { throw new PasskeyError(400, 'a CBOR text string is not UTF-8'); }
      return { value: text, end: offset + arg };
    }
    case 4: {
      const list: unknown[] = [];
      for (let i = 0; i < arg; i++) { const r = decodeCbor(bytes, offset, depth + 1); list.push(r.value); offset = r.end; }
      return { value: list, end: offset };
    }
    case 5: {
      const map = new Map<unknown, unknown>();
      for (let i = 0; i < arg; i++) {
        const k = decodeCbor(bytes, offset, depth + 1);
        const v = decodeCbor(bytes, k.end, depth + 1);
        map.set(k.value, v.value);
        offset = v.end;
      }
      return { value: map, end: offset };
    }
    case 6: return decodeCbor(bytes, offset, depth + 1);
    default:
      if (info === 20) return { value: false, end: offset };
      if (info === 21) return { value: true, end: offset };
      if (info === 22 || info === 23) return { value: null, end: offset };
      throw new PasskeyError(400, 'CBOR with a value WebAuthn does not use');
  }
}

// ---- Authenticator data ----

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

interface AuthData { rpIdHash: Uint8Array; flags: number; signCount: number; credential?: Uint8Array; publicKey?: Map<unknown, unknown> }

export function parseAuthData(bytes: Uint8Array): AuthData {
  if (bytes.length < 37) throw new PasskeyError(400, 'authenticator data is too short');
  const flags = bytes[32] ?? 0;
  const signCount = new DataView(bytes.buffer, bytes.byteOffset + 33, 4).getUint32(0);
  const out: AuthData = { rpIdHash: bytes.slice(0, 32), flags, signCount };
  if (flags & FLAG_AT) {
    if (bytes.length < 55) throw new PasskeyError(400, 'authenticator data has no credential');
    const length = ((bytes[53] ?? 0) << 8) | (bytes[54] ?? 0);
    if (length < 16 || length > 1023 || bytes.length < 55 + length) throw new PasskeyError(400, 'authenticator data has a bad credential id');
    out.credential = bytes.slice(55, 55 + length);
    const key = decodeCbor(bytes, 55 + length).value;
    if (!(key instanceof Map)) throw new PasskeyError(400, 'the credential public key is not a COSE key');
    out.publicKey = key;
  }
  return out;
}

/** A COSE public key as the JWK Web Crypto imports, with its algorithm. */
export function coseToJwk(cose: Map<unknown, unknown>): { alg: number; jwk: JsonWebKey } {
  const alg = cose.get(3);
  const bytes = (label: number): Uint8Array => {
    const v = cose.get(label);
    if (!(v instanceof Uint8Array)) throw new PasskeyError(400, 'the COSE key lacks a coordinate');
    return v;
  };
  if (alg === -7 && cose.get(1) === 2 && cose.get(-1) === 1) {
    const x = bytes(-2); const y = bytes(-3);
    if (x.length !== 32 || y.length !== 32) throw new PasskeyError(400, 'a P-256 key has 32-byte coordinates');
    return { alg, jwk: { kty: 'EC', crv: 'P-256', x: toB64url(x), y: toB64url(y) } };
  }
  if (alg === -257 && cose.get(1) === 3) {
    const n = bytes(-1);
    if (n.length < 256) throw new PasskeyError(400, 'an RSA key needs at least 2048 bits');
    return { alg, jwk: { kty: 'RSA', n: toB64url(n), e: toB64url(bytes(-2)) } };
  }
  throw new PasskeyError(400, 'the passkey uses an algorithm the inbox does not take: ES256 or RS256');
}

const importKey = (alg: number, jwk: JsonWebKey): Promise<CryptoKey> => (alg === -7
  ? crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
  : crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));

/** An ECDSA signature as an authenticator writes it, in DER, turned into the 64 bytes Web Crypto verifies. */
export function derToRaw(der: Uint8Array): Uint8Array<ArrayBuffer> {
  const bad = () => new PasskeyError(401, 'the passkey signature is not a DER ECDSA signature');
  if (der[0] !== 0x30 || der[1] !== der.length - 2) throw bad();
  const out = new Uint8Array(64);
  let at = 2;
  for (const half of [0, 32]) {
    if (der[at] !== 0x02) throw bad();
    const len = der[at + 1] ?? 0;
    let int = der.subarray(at + 2, at + 2 + len);
    if (int.length !== len || len === 0) throw bad();
    while (int.length > 32 && int[0] === 0) int = int.subarray(1);
    if (int.length > 32) throw bad();
    out.set(int, half + 32 - int.length);
    at += 2 + len;
  }
  if (at !== der.length) throw bad();
  return out;
}

async function verifySignature(alg: number, jwk: JsonWebKey, data: Uint8Array<ArrayBuffer>, signature: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const key = await importKey(alg, jwk);
  if (alg === -7) return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, derToRaw(signature), data);
  return crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, signature, data);
}

// ---- Origins ----

/** The origin a passkey route serves, from the request's Origin header, and the RP ID it binds to. A browser sends
 * the header on every POST and no page script can change it. WebAuthn runs only on https and on localhost, and an
 * RP ID is a domain, never an IP address. */
export function passkeyOrigin(header: string | null): { origin: string; rpId: string } {
  if (!header) throw new PasskeyError(400, 'a passkey needs the Origin header a browser sends');
  let url: URL;
  try { url = new URL(header); } catch { throw new PasskeyError(400, 'the Origin header is not an origin'); }
  if (url.origin !== header) throw new PasskeyError(400, 'the Origin header is not an origin');
  const host = url.hostname;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) throw new PasskeyError(409, 'a passkey needs a host name: open the inbox at localhost or at its https address, not at an IP address');
  const local = host === 'localhost' || host.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new PasskeyError(409, 'a passkey needs https, or localhost');
  return { origin: url.origin, rpId: host };
}

interface ClientData { type: string; challenge: string; origin: string; crossOrigin?: boolean }

export function clientData(bytes: Uint8Array): ClientData {
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); } catch { throw new PasskeyError(400, 'clientDataJSON is not JSON'); }
  const d = (data && typeof data === 'object' ? data : {}) as Partial<ClientData>;
  if (typeof d.type !== 'string' || typeof d.challenge !== 'string' || typeof d.origin !== 'string') throw new PasskeyError(400, 'clientDataJSON lacks type, challenge or origin');
  return d as ClientData;
}

/** The document type and origin every assertion this project accepts must name. */
export function checkAssertionData(data: ClientData, origin: string): void {
  if (data.type !== 'webauthn.get') refuse('clientDataJSON is not for webauthn.get');
  if (data.origin !== origin || data.crossOrigin === true) refuse(`the passkey answered for ${data.origin}, not for ${origin}`);
}

/** The rest of an assertion: the RP ID, the presence and verification flags, and the signature over the authenticator
 * data and the hash of the client data. */
export async function checkAssertionSignature(key: { rpId: string; alg: number; publicKey: JsonWebKey }, dataBytes: Uint8Array, authBytes: Uint8Array<ArrayBuffer>, signature: Uint8Array<ArrayBuffer>): Promise<AuthData> {
  const auth = parseAuthData(authBytes);
  if (!equalBytes(auth.rpIdHash, await digest(new TextEncoder().encode(key.rpId)))) refuse(`the passkey answered for another RP ID than ${key.rpId}`);
  if (!(auth.flags & FLAG_UP) || !(auth.flags & FLAG_UV)) refuse('the authenticator did not verify the person');
  const signed = new Uint8Array(authBytes.length + 32);
  signed.set(authBytes);
  signed.set(await digest(dataBytes), authBytes.length);
  if (!(await verifySignature(key.alg, key.publicKey, signed, signature).catch(() => false))) refuse('the passkey signature does not verify');
  return auth;
}

/** What the page passes to navigator.credentials.create, with each binary field in base64url. */
export interface CreationOptions {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: 'public-key'; alg: number }[];
  timeout: number;
  attestation: 'none';
  authenticatorSelection: { residentKey: 'preferred'; userVerification: 'required' };
  excludeCredentials: { type: 'public-key'; id: string; transports: string[] }[];
}

/** What the page passes to navigator.credentials.get. */
export interface RequestOptions {
  challenge: string;
  rpId: string;
  timeout: number;
  userVerification: 'required';
  allowCredentials: { type: 'public-key'; id: string; transports: string[] }[];
}

export interface Registration { clientDataJSON?: unknown; attestationObject?: unknown; transports?: unknown; label?: unknown }
export interface Assertion { id?: unknown; clientDataJSON?: unknown; authenticatorData?: unknown; signature?: unknown }

const view = (p: Passkey): PasskeyView => ({ id: p.id, label: p.label, origin: p.origin, createdAt: p.createdAt, usedAt: p.usedAt ?? null, credential: p.credential, alg: p.alg, publicKey: p.publicKey, rpId: p.rpId });

export class PasskeyLock {
  private readonly store: Storage;
  private readonly pin: PinLock;
  private readonly now: () => number;

  constructor(store: Storage, pin: PinLock, now: () => number = Date.now) {
    this.store = store;
    this.pin = pin;
    this.now = now;
    // A passkey sits beside the PIN. Removing the PIN removes the lock, so its passkeys go with it, and a PIN set
    // later does not bring them back.
    pin.onClear(() => { for (const p of this.all()) this.store.delete('meta', p.key); });
  }

  count(): number { return this.all().length; }

  /** What a page asks a passkey by, for the credential a carrier pinned. */
  find(credential: string): Pick<Passkey, 'credential' | 'origin' | 'rpId' | 'transports'> | undefined {
    const p = this.all().find((x) => x.credential === credential);
    return p && { credential, origin: p.origin, rpId: p.rpId, transports: p.transports };
  }

  /** The enrolled passkeys, oldest first, without their keys. */
  list(): PasskeyView[] {
    return this.all().sort((a, b) => a.createdAt - b.createdAt)
      .map(view);
  }

  remove(id: string): boolean {
    const p = this.store.get<Passkey>('meta', `passkey:${id}`);
    if (!p) return false;
    this.store.delete('meta', p.key);
    return true;
  }

  /** Options for enrolling a passkey on this origin, for a tab that proved the PIN. The route checks the gate. */
  creationOptions(token: string, originHeader: string | null): CreationOptions {
    if (!this.pin.isSet()) throw new PasskeyError(409, 'set a PIN first: a passkey opens a tab beside it');
    const { origin, rpId } = passkeyOrigin(originHeader);
    if (this.count() >= MAX_PASSKEYS) throw new PasskeyError(409, `this inbox holds ${MAX_PASSKEYS} passkeys: remove one first`);
    return {
      challenge: this.challenge('create', token, origin),
      rp: { id: rpId, name: 'Your Attention' },
      // Every inbox of the hosted service shares one RP ID, and an authenticator replaces a credential with the same
      // user id, so each inbox has its own random one.
      user: { id: this.userId(), name: `Your Attention inbox at ${origin}`, displayName: 'Your Attention inbox' },
      pubKeyCredParams: PASSKEY_ALGS.map((alg) => ({ type: 'public-key' as const, alg })),
      timeout: PASSKEY_CHALLENGE_MS,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      excludeCredentials: this.all().filter((p) => p.origin === origin).map((p) => ({ type: 'public-key' as const, id: p.credential, transports: p.transports })),
    };
  }

  /** Check a new credential against the challenge this token asked for, and keep its public key. */
  async register(token: string, originHeader: string | null, r: Registration): Promise<PasskeyView> {
    const { origin, rpId } = passkeyOrigin(originHeader);
    const dataBytes = fromB64url(r.clientDataJSON, 'clientDataJSON');
    const data = clientData(dataBytes);
    this.consume(data.challenge, 'create', token, origin);
    if (data.type !== 'webauthn.create') refuse('clientDataJSON is not for webauthn.create');
    if (data.origin !== origin || data.crossOrigin === true) refuse(`the passkey was made on ${data.origin}, not on ${origin}`);
    const att = decodeCbor(fromB64url(r.attestationObject, 'attestationObject')).value;
    const authBytes = att instanceof Map ? att.get('authData') : undefined;
    if (!(authBytes instanceof Uint8Array)) throw new PasskeyError(400, 'attestationObject has no authData');
    const auth = parseAuthData(authBytes);
    if (!equalBytes(auth.rpIdHash, await digest(new TextEncoder().encode(rpId)))) refuse(`the passkey is bound to another RP ID than ${rpId}`);
    if (!(auth.flags & FLAG_UP) || !(auth.flags & FLAG_UV)) refuse('the authenticator did not verify the person');
    if (!auth.credential || !auth.publicKey) throw new PasskeyError(400, 'attestationObject carries no credential');
    const { alg, jwk } = coseToJwk(auth.publicKey);
    await importKey(alg, jwk).catch(() => { throw new PasskeyError(400, 'the credential public key does not import'); });
    const credential = toB64url(auth.credential);
    const id = (await sha256(credential)).slice(0, 16);
    if (!this.pin.isSet()) throw new PasskeyError(409, 'set a PIN first: a passkey opens a tab beside it');
    if (this.store.get<Passkey>('meta', `passkey:${id}`)) throw new PasskeyError(409, 'this passkey is already enrolled');
    if (this.count() >= MAX_PASSKEYS) throw new PasskeyError(409, `this inbox holds ${MAX_PASSKEYS} passkeys: remove one first`);
    const transports = Array.isArray(r.transports) ? r.transports.filter((t): t is string => typeof t === 'string' && /^[a-z-]{1,20}$/.test(t)).slice(0, 8) : [];
    const label = (typeof r.label === 'string' ? r.label.trim().slice(0, LABEL_MAX) : '') || 'Passkey';
    const p: Passkey = { key: `passkey:${id}`, id, credential, label, origin, rpId, alg, publicKey: jwk, signCount: auth.signCount, transports, createdAt: this.now() };
    this.store.put<Passkey>('meta', p.key, p);
    return view(p);
  }

  /** Options to open a locked tab with a passkey of this origin. Only this inbox's credentials are allowed, so a
   * passkey another inbox of the same host enrolled is never offered. */
  requestOptions(token: string, originHeader: string | null): RequestOptions {
    if (!this.pin.isSet()) throw new PasskeyError(409, 'this inbox has no PIN');
    const { origin, rpId } = passkeyOrigin(originHeader);
    const mine = this.all().filter((p) => p.origin === origin);
    if (!mine.length) throw new PasskeyError(409, 'no passkey opens this inbox at this address: type the PIN');
    return {
      challenge: this.challenge('get', token, origin),
      rpId,
      timeout: PASSKEY_CHALLENGE_MS,
      userVerification: 'required',
      allowCredentials: mine.map((p) => ({ type: 'public-key' as const, id: p.credential, transports: p.transports })),
    };
  }

  /** Check an assertion, and give the tab an unlock token for its owner token. Nothing here touches the PIN's
   * guess count or its lockout. */
  async unlock(token: string, originHeader: string | null, a: Assertion): Promise<string> {
    const { origin, rpId } = passkeyOrigin(originHeader);
    const dataBytes = fromB64url(a.clientDataJSON, 'clientDataJSON');
    const data = clientData(dataBytes);
    // The challenge goes before any await, so one assertion opens one tab once.
    this.consume(data.challenge, 'get', token, origin);
    checkAssertionData(data, origin);
    const authBytes = fromB64url(a.authenticatorData, 'authenticatorData');
    const signature = fromB64url(a.signature, 'signature');
    const credential = toB64url(fromB64url(a.id, 'id'));
    const id = (await sha256(credential)).slice(0, 16);
    const p = this.store.get<Passkey>('meta', `passkey:${id}`);
    if (!p || p.credential !== credential) refuse('this inbox has no such passkey');
    const key = p as Passkey;
    if (key.origin !== origin || key.rpId !== rpId) refuse(`this passkey was enrolled on ${key.origin}, not on ${origin}`);
    const auth = await checkAssertionSignature(key, dataBytes, authBytes, signature);
    // Read again after the awaits: a passkey removed meanwhile, or a PIN removed with its passkeys, opens nothing.
    const kept = this.store.get<Passkey>('meta', key.key);
    if (!kept || !this.pin.isSet()) refuse('this inbox has no such passkey');
    const now = kept as Passkey;
    // The count this step has to beat is the one in storage now, and this read, the check and the write below share it
    // with no await between them, so two assertions cannot both pass on one count. A synced passkey keeps it at zero.
    if ((auth.signCount !== 0 || now.signCount !== 0) && auth.signCount <= now.signCount) refuse('the passkey counter went back: it may be a copy');
    this.store.put<Passkey>('meta', now.key, { ...now, signCount: Math.max(now.signCount, auth.signCount), usedAt: this.now() });
    return this.pin.issue(token);
  }

  sweep(): void {
    const now = this.now();
    for (const c of this.challenges()) if (now - c.at > PASSKEY_CHALLENGE_MS) this.store.delete('meta', c.key);
  }

  private all(): Passkey[] {
    return this.store.list<{ key?: unknown }>('meta').filter((m): m is Passkey => typeof m?.key === 'string' && m.key.startsWith('passkey:'));
  }

  private challenges(): Challenge[] {
    return this.store.list<{ key?: unknown }>('meta').filter((m): m is Challenge => typeof m?.key === 'string' && m.key.startsWith('passkey-challenge:'));
  }

  private userId(): string {
    const kept = this.store.get<{ key: string; id: string }>('meta', 'passkey-user');
    if (kept) return kept.id;
    const id = toB64url(crypto.getRandomValues(new Uint8Array(16)));
    this.store.put('meta', 'passkey-user', { key: 'passkey-user', id });
    return id;
  }

  /** A new one-time challenge for one owner token on one origin. */
  private challenge(kind: Challenge['kind'], tokenId: string, origin: string): string {
    this.sweep();
    const live = this.challenges().sort((a, b) => b.at - a.at);
    const own = live.filter((c) => c.tokenId === tokenId);
    for (const old of own.slice(MAX_CHALLENGES_PER_TOKEN - 1)) this.store.delete('meta', old.key);
    for (const old of live.filter((c) => !own.slice(MAX_CHALLENGES_PER_TOKEN - 1).includes(c)).slice(MAX_CHALLENGES - 1)) this.store.delete('meta', old.key);
    const challenge = toB64url(crypto.getRandomValues(new Uint8Array(32)));
    this.store.put<Challenge>('meta', `passkey-challenge:${challenge}`, { key: `passkey-challenge:${challenge}`, kind, tokenId, origin, at: this.now() });
    return challenge;
  }

  /** Take a challenge out of storage, whatever comes next, and refuse one that is not this token's on this origin. */
  private consume(challenge: string, kind: Challenge['kind'], tokenId: string, origin: string): void {
    if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) refuse('the passkey answered no challenge of this inbox');
    const c = this.store.get<Challenge>('meta', `passkey-challenge:${challenge}`);
    if (c) this.store.delete('meta', c.key);
    if (!c || c.kind !== kind) refuse('the passkey answered no challenge of this inbox, or one already used');
    const ch = c as Challenge;
    if (ch.tokenId !== tokenId) refuse('the challenge belongs to another sign-in');
    if (ch.origin !== origin) refuse(`the challenge was for ${ch.origin}, not for ${origin}`);
    if (this.now() - ch.at > PASSKEY_CHALLENGE_MS) refuse('the challenge expired: try the passkey again');
  }
}
