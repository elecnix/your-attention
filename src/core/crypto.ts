// Ids, secrets and hashes, with Web Crypto only.

/** Bytes, or a buffer of them, as lowercase hex. */
export const hex = (bytes: Uint8Array | ArrayBuffer): string => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Base64 in chunks, since spreading a large buffer into one call overflows the stack. */
export function toBase64(buf: ArrayBuffer | Uint8Array): string {
  const all = new Uint8Array(buf);
  let text = '';
  for (let i = 0; i < all.length; i += 0x8000) text += String.fromCharCode(...all.subarray(i, i + 0x8000));
  return btoa(text);
}

/** Two strings of the same length compared in time that does not depend on where they differ. */
export function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomId(bytes = 8): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** A six-digit code the person compares on both screens when pairing. */
export function pairingCode(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
  return String(n % 1_000_000).padStart(6, '0');
}

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return hex(new Uint8Array(digest));
}

/** A token secret: the token id, a dot, and 32 random bytes. */
export function newSecret(id: string): string {
  return `${id}.${randomId(32)}`;
}
