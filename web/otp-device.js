// This browser's side of a hosted inbox's one-time code keys. It keeps a key pair that never leaves the device, seals
// each key the person enrolls, and computes a code when the inbox asks for one, sealed to the card's key. The inbox
// stores only the wraps and cannot open one, so a code needs this page open: a code while the device is asleep cannot
// happen. The rules are SPEC.md#one-time-codes, and these functions mirror src/core/otp.ts the way pin-key.js mirrors
// src/core/pin.ts: the terminal client and the page compute the same six digits.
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

// ---- this browser's device key ----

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

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** This browser's record, when it holds a device key: its id, its name and the pair. Never leaves this device. */
export function deviceRecord() {
  return readDb('device').catch(() => undefined);
}

/** This browser's device id, or undefined when it holds no key. */
export async function deviceId() {
  return (await deviceRecord())?.id;
}

/** Make this browser a device, or return the one it is. The private half never leaves it: the inbox stores the public
 * half alone, and a wrap it stores opens with this key only. */
export async function ensureDevice(BASE) {
  const before = await deviceRecord();
  if (before) return before;
  const pair = await crypto.subtle.generateKey({ name: 'RSA-OAEP', hash: 'SHA-256', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) }, false, ['wrapKey', 'unwrapKey']);
  const publicKey = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const id = hex(crypto.getRandomValues(new Uint8Array(8)));
  const name = `this browser${navigator.userAgentData?.platform || navigator.platform ? ` on ${navigator.userAgentData?.platform || navigator.platform}` : ''}`;
  const res = await fetch(`${BASE}v1/otp/devices/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: JSON.stringify({ name, publicKey: JSON.stringify(publicKey) }) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'the inbox did not register this browser');
  const record = { id, name, publicKey, keyPair: pair };
  await writeDb('device', record);
  // Two tabs enrolling at once each make a pair; the last write wins, and the other tab holds no private key for it. So
  // this tab keeps the record it wrote, and refuses rather than seal a key to a pair it cannot keep.
  const kept = await deviceRecord();
  if (kept?.id !== id) throw new Error('another tab of this browser made the device key while this one was making its own: reload the page, then enroll again');
  return record;
}

/** Enroll a key sealed to this browser, which must be a device. The key text never leaves this function. */
export async function enroll(BASE, label, text, code, allow) {
  const record = await ensureDevice(BASE);
  const id = record.id;
  const bytes = readKey(text);
  const at = Date.now();
  if (!(await verifyTotp(bytes, String(code ?? '').replace(/\s/g, ''), at))) throw new Error(`the code does not match the key at ${new Date(at).toISOString().slice(11, 19)} UTC: check that you copied the whole key, then type the code your authenticator shows now`);
  const wrapped = await seal(record.publicKey, base32Encode(bytes));
  const res = await fetch(`${BASE}v1/otp/keys/${encodeURIComponent(label)}`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: JSON.stringify({ device: id, wrapped, checksum: await keyChecksum(bytes), ...(allow?.length ? { allow } : {}) }) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'the inbox refused the key');
  return res.json();
}

/** Answer a code request for this browser's device: open the wrap, check the bytes, compute the code for this moment,
 * and seal it to the card's key. A sentence that says why no code went is the answer when it cannot compute one. */
export async function answerMint(event, BASE) {
  const record = await deviceRecord();
  if (!record || record.id !== event.device) return;
  const mint = (body) => fetch(`${BASE}v1/otp/mint`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: JSON.stringify({ request: event.id, device: record.id, ...body }) }).catch(() => undefined);
  try {
    const bytes = base32Decode(await openSealed(record.keyPair.privateKey, event.wrapped));
    if ((await keyChecksum(bytes)) !== event.checksum) throw new Error(`the key ${event.key} is damaged: its bytes no longer match the ones enrolled, so the inbox sent no code. Enroll it again`);
    const at = Date.now();
    const code = await totp(bytes, at);
    if (!(await verifyTotp(bytes, code, at))) throw new Error(`the code computed from the key ${event.key} failed its own check, so the inbox sent no code. Enroll the key again`);
    await mint({ sealed: await seal(JSON.parse(event.publicKey), code) });
  } catch (e) {
    await mint({ error: String(e?.message || e).slice(0, 400) });
  }
}
