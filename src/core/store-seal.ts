// The key of a sealed hosted inbox, and the seal of each value it stores. Web Crypto only.
//
// The inbox key K is 32 random bytes that the inbox's clients keep, written as 43 characters of base64url. The inbox
// holds it in memory while a client has the inbox open and never stores it. From K it derives, with HKDF-SHA-256, one
// AES-256-GCM key for stored values (label `store`), one for file bytes (label `file`), and one HMAC key that names
// each sealed row (label `row`), so a row's id does not show what it holds. A stored check, an HMAC-SHA-256 of a fixed
// label under K, refuses a wrong key before anything is opened. A sealed value is the 12-byte IV followed by the
// ciphertext and its tag. The associated data binds the value to its place, so a value moved to another row, another
// collection or another inbox does not open. Nothing here logs, and no error message carries the key or a value.

const enc = new TextEncoder();

/** A route that needs content, on an inbox that has no key in memory. The HTTP layer answers it with 428. */
export class KeyNeeded extends Error {
  constructor() {
    super('this inbox is locked: open it with its key');
  }
}

/** The label whose HMAC under K is the stored key check. */
const CHECK_LABEL = 'your-attention inbox key check';

/** Read the 43-character base64url form of a key. Anything else is undefined. */
export function parseInboxKey(text: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(text)) return undefined;
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '=');
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  // 43 characters carry 258 bits, so the last character must leave its two spare bits clear.
  return bytes.length === 32 && encodeKey(bytes) === text ? bytes : undefined;
}

/** The 43-character base64url form of 32 key bytes. */
export function encodeKey(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Base64 in chunks, since spreading a large buffer into one call overflows the stack. */
export function toBase64(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** The check value the inbox stores to refuse a wrong key: HMAC-SHA-256 of a fixed label under K, in hex. */
export async function keyCheck(key: Uint8Array<ArrayBuffer>): Promise<string> {
  const mac = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', mac, enc.encode(CHECK_LABEL)));
}

/** Whether two check values are equal, in time that does not depend on where they differ. */
export function sameCheck(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function derive(key: Uint8Array<ArrayBuffer>, label: string, alg: { name: 'AES-GCM'; length: 256 } | { name: 'HMAC'; hash: 'SHA-256' }, usages: ('encrypt' | 'decrypt' | 'sign')[]): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(label) }, base, alg, false, usages);
}

/** The keys an open inbox derives from K. They live in memory only, beside the plaintext they open. */
export class InboxKeys {
  private readonly store: CryptoKey;
  private readonly file: CryptoKey;
  private readonly row: CryptoKey;

  private constructor(store: CryptoKey, file: CryptoKey, row: CryptoKey) {
    this.store = store;
    this.file = file;
    this.row = row;
  }

  static async derive(key: Uint8Array<ArrayBuffer>): Promise<InboxKeys> {
    const aes = { name: 'AES-GCM', length: 256 } as const;
    return new InboxKeys(
      await derive(key, 'store', aes, ['encrypt', 'decrypt']),
      await derive(key, 'file', aes, ['encrypt', 'decrypt']),
      await derive(key, 'row', { name: 'HMAC', hash: 'SHA-256' }, ['sign']),
    );
  }

  /** Seal a stored value: the IV, then the ciphertext and its tag. */
  sealValue(ad: string, plain: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    return seal(this.store, ad, plain);
  }

  /** Open a stored value. A wrong key, other associated data or a changed byte throws. */
  openValue(ad: string, sealed: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    return open(this.store, ad, sealed);
  }

  sealFile(ad: string, plain: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
    return seal(this.file, ad, plain);
  }

  openFile(ad: string, sealed: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    return open(this.file, ad, sealed);
  }

  /** The id a sealed row is stored under: an HMAC of its collection and its own id, in hex. */
  async rowId(collection: string, id: string): Promise<string> {
    return hex(await crypto.subtle.sign('HMAC', this.row, enc.encode(`${collection}\n${id}`))).slice(0, 40);
  }
}

async function seal(key: CryptoKey, ad: string, plain: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(ad) }, key, plain as Uint8Array<ArrayBuffer>));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return out;
}

async function open(key: CryptoKey, ad: string, sealed: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (sealed.length < 12 + 16) throw new Error('a sealed value is too short');
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.subarray(0, 12), additionalData: enc.encode(ad) }, key, sealed.subarray(12)));
  } catch {
    // Web Crypto says only that the operation failed. The message names the cause and nothing of the value.
    throw new Error('a sealed value did not open: the key, its place or its bytes differ');
  }
}

/** The associated data of a stored value: the inbox, the collection and the row. */
export function valuePlace(inbox: string, collection: string, row: string): string {
  return `${inbox}\n${collection}\n${row}`;
}
