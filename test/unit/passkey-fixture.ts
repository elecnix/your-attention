// A passkey of a test's own: a software authenticator, with the CBOR and DER an authenticator writes. No real credential
// is involved.
import { fromB64url, toB64url, type CreationOptions } from '../../src/core/passkey.ts';

export const ORIGIN = 'https://inbox.test';
export const FLAG_UP = 0x01;
export const FLAG_UV = 0x04;
export const FLAG_AT = 0x40;

export const bytesOf = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(new TextEncoder().encode(text));
export const sha256bytes = async (text: string): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytesOf(text)));
export const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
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

export interface AssertionShape { id: string; clientDataJSON: string; authenticatorData: string; signature: string }
export interface RegistrationShape { clientDataJSON: string; attestationObject: string; transports: string[]; label: string }

export class FakeAuthenticator {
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

  /** The algorithm and public key as an enrollment stores them, which a carrier pins. */
  async pinned(): Promise<{ alg: number; publicKey: JsonWebKey }> {
    return { alg: this.kind === 'rsa' ? -257 : -7, publicKey: (await crypto.subtle.exportKey('jwk', this.keys.publicKey)) as JsonWebKey };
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
  async assert(origin: string, options: { challenge: string; rpId: string }, opts: { rpId?: string; flags?: number; signWith?: FakeAuthenticator; count?: number; type?: string; crossOrigin?: boolean } = {}): Promise<AssertionShape> {
    const clientData = JSON.stringify({ type: opts.type ?? 'webauthn.get', challenge: options.challenge, origin, crossOrigin: opts.crossOrigin ?? false });
    this.signCount = opts.count ?? this.signCount + 1;
    const authData = await this.authData(opts.rpId ?? options.rpId, opts.flags ?? FLAG_UP | FLAG_UV, false);
    const signer = opts.signWith ?? this;
    const signed = concat(authData, await sha256bytes(clientData));
    // ES256 signs raw r||s, which an authenticator writes in DER. RS256 signs the message itself.
    const raw = new Uint8Array(await crypto.subtle.sign(signer.kind === 'rsa' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash: 'SHA-256' }, signer.keys.privateKey, signed));
    return { id: toB64url(signer.id), clientDataJSON: toB64url(bytesOf(clientData)), authenticatorData: toB64url(authData), signature: toB64url(signer.kind === 'rsa' ? raw : derSig(raw)) };
  }
}
