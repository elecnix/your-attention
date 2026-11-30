// This browser's side of a hosted inbox's one-time code keys. It keeps a copy of the opening secret that seals every key
// the inbox stores, sends that secret for one mint, and lets the inbox compute the code and drop both. The inbox writes no
// copy of either, so a dump of its storage opens nothing, and the secret lives on the person's clients. The rules are
// SPEC.md#one-time-codes, and these functions mirror src/core/otp.ts the way pin-key.js mirrors src/core/pin.ts: the
// terminal client and the page compute the same six digits.
import { seal } from './sealed.js';

const STEP_MS = 30_000;
const DIGITS = 6;
const WINDOW = 1;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const DB = 'your-attention-codes';
const STORE = 'device';

export function base32Decode(text) {
  const clean = String(text ?? '').replace(/[\s=-]/g, '').toUpperCase();
  const out = [];
  let bits = 0;
  let value = 0;
  for (const c of clean) {
    const i = B32.indexOf(c);
    if (i < 0) throw new Error(`the key is not base32: it holds ${JSON.stringify(c)}, and base32 has only the letters A to Z and the digits 2 to 7`);
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

export function base32Encode(bytes) {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += B32[(value >> bits) & 31];
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

/** The key as the person gives it: base32 text, or the otpauth:// address the service showed. */
export function readKey(input) {
  const text = String(input ?? '').trim();
  if (!text) throw new Error('give the key: the base32 text the service shows when you set up an authenticator, or its otpauth:// address');
  let secret = text;
  if (/^otpauth:/i.test(text)) {
    const url = new URL(text);
    if (url.host.toLowerCase() !== 'totp') throw new Error(`the address is for ${url.host || 'no type'} codes, and this inbox computes only time-based (totp) codes`);
    const p = url.searchParams;
    if ((p.get('algorithm') ?? 'SHA1').toUpperCase() !== 'SHA1') throw new Error(`the address asks for ${p.get('algorithm')}, and this inbox computes SHA1 codes only`);
    if ((p.get('digits') ?? '6') !== String(DIGITS)) throw new Error(`the address asks for ${p.get('digits')} digits, and this inbox computes ${DIGITS}`);
    if ((p.get('period') ?? '30') !== String(STEP_MS / 1000)) throw new Error(`the address asks for steps of ${p.get('period')} seconds, and this inbox computes steps of ${STEP_MS / 1000}`);
    secret = p.get('secret') ?? '';
    if (!secret) throw new Error('the otpauth:// address has no secret');
  }
  const key = base32Decode(secret);
  if (key.length < 10) throw new Error(`the key is ${key.length} bytes, and a TOTP key has at least 10: check that you copied all of it`);
  return key;
}

export const stepOf = (at) => Math.floor(at / STEP_MS);

async function codeAt(key, step) {
  const hmacKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const counter = new Uint8Array(8);
  new DataView(counter.buffer).setBigUint64(0, BigInt(step));
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, counter));
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** The code for the step that contains `at`. */
export const totp = (key, at) => codeAt(key, stepOf(at));

/** Whether `code` is the code of the step that contains `at`, or of a step at most one away from it. */
export async function verifyTotp(key, code, at) {
  if (!new RegExp(`^\\d{${DIGITS}}$`).test(String(code))) return false;
  const now = stepOf(at);
  let match = false;
  for (let s = now - WINDOW; s <= now + WINDOW; s++) if ((await codeAt(key, s)) === code) match = true;
  return match;
}

/** SHA-256 of the key's bytes, hex, as the inbox stores the checksum it compares with the bytes a wrap opens to. */
export async function keyChecksum(key) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', key));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** Open a sealed value with this device's private key, as core openSealed does. */
export async function openSealed(privateKey, sealed) {
  if (sealed?.alg !== 'RSA-OAEP-256+A256GCM') throw new Error(`unknown sealing ${sealed?.alg}`);
  const aes = await crypto.subtle.unwrapKey('raw', unb64(sealed.key), privateKey, { name: 'RSA-OAEP' }, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) }, aes, unb64(sealed.data)));
}

// ---- this browser's copy of the opening secret ----

function idb() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function readDb(key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const get = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    get.onsuccess = () => resolve(get.result);
    get.onerror = () => reject(get.error);
  });
}

async function writeDb(key, value) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function deleteDb(key) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** The opening secret as a client holds and sends it: 32 bytes as 64 lowercase hex digits. */
export const KEK_TEXT = /^[0-9a-f]{64}$/;

/** This browser's record, when it holds the opening secret. A copy of this browser's storage reads it, which is the
 * limit the design states: the inbox cannot read a key, and a client that keeps the secret in a file can be read. */
export function kekRecord() {
  return readDb('kek').catch(() => undefined);
}

/** The opening secret this browser holds, or undefined when it holds none. */
export async function kek() {
  return (await kekRecord())?.kek;
}

/** Keep the opening secret this person pasted, so this browser can supply it at a mint. */
export async function saveKek(text) {
  const value = String(text ?? '').trim().toLowerCase();
  if (!KEK_TEXT.test(value)) throw new Error('an opening secret is 32 bytes as 64 lowercase hex digits, such as the one `your-attention otp kek` prints');
  await writeDb('kek', { kek: value, at: Date.now() });
  return value;
}

/** Forget this browser's copy. A mint then needs another client, and no key is lost: the inbox still holds it sealed. */
export async function forgetKek() {
  await deleteDb('kek');
}

/** Enroll a key sealed under the opening secret this browser holds. The key never reaches the inbox as plaintext it can
 * read later: the page seals it with the secret, and the inbox checks the same code the page did. */
export async function enroll(BASE, label, text, code, allow) {
  const held = await kek();
  if (!held) throw new Error('this browser holds no opening secret yet: paste the one `your-attention otp kek` prints into the one-time codes panel, then enroll again');
  const bytes = readKey(text);
  const at = Date.now();
  const typed = String(code ?? '').replace(/\s/g, '');
  if (!(await verifyTotp(bytes, typed, at))) throw new Error(`the code does not match the key at ${new Date(at).toISOString().slice(11, 19)} UTC: check that you copied the whole key, then type the code your authenticator shows now`);
  const res = await fetch(`${BASE}v1/otp/keys/${encodeURIComponent(label)}`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: JSON.stringify({ key: base32Encode(bytes), code: typed, kek: held, ...(allow?.length ? { allow } : {}) }) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'the inbox refused the key');
  return res.json();
}

/** Answer a code request with the opening secret this browser holds. The inbox opens the key, checks its checksum,
 * computes one code, and drops the secret and the key before it answers. */
export async function answerOpen(event, BASE) {
  const held = await kek();
  if (!held || !event) return;
  await fetch(`${BASE}v1/otp/open`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: JSON.stringify({ request: event.id, kek: held }) }).catch(() => undefined);
}
