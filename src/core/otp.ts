// One-time codes: an inbox holds a TOTP key, such as the authenticator key of an npm account, and a code comes back
// when an agent redeems the ticket that the person's approval of an `otp` card minted. The digits go to the agent's
// session sealed to the card's public key, and nothing else ever holds them: not the answer, not a log, not a hook.
// Your own inbox keeps each key in a file its user reads. A hosted inbox keeps only ciphertext sealed to the person's
// devices, which it cannot open, so a code needs one of those devices online to compute it. SPEC.md#one-time-codes
// holds the contract. Web Crypto only, so your own inbox and the hosted one share it.
import { InboxError } from './inbox.ts';
import type { Sealed } from './types.ts';

/** RFC 6238 with the parameters every authenticator app and npm use: HMAC-SHA-1, six digits, 30-second steps. */
export const STEP_MS = 30_000;
export const DIGITS = 6;
/** The steps the verifier accepts on each side of the current one, to absorb clock skew. */
export const WINDOW = 1;
/** How long a ticket stays redeemable after the person approves. An agent with an open stream redeems in seconds; the
 * rest covers an agent busy with a command, or one whose stream reconnects. Past it the approval no longer stands for
 * the moment the person gave it, and the agent asks again. */
export const TICKET_MS = 10 * 60_000;
/** The shortest key the inbox takes, 80 bits, which is what older authenticator services issue. */
export const MIN_KEY_BYTES = 10;
export const MAX_PURPOSE_CHARS = 300;
/** A key's label, as a card names it: `npm`, `npm-elecnix`. */
export const KEY_LABEL = /^[a-z0-9][a-z0-9._-]{0,39}$/;
/** An agent id, as a session reports it on its stream. */
export const AGENT_ID = /^\S{1,80}$/;
/** How long a device has to compute a code after a redemption asks it. A code lives 30 seconds, so a wait past this
 * fails the redemption instead of handing back a step that has gone. */
export const MINT_MS = 15_000;
/** The opening secret, as a client holds it and sends it: 32 bytes as 64 lowercase hex digits. */
export const KEK_TEXT = /^[0-9a-f]{64}$/;
/** The bytes the opening secret is made of, so a client can make one. */
export const KEK_BYTES = 32;

/** One key's bytes, sealed under the opening secret with AES-256-GCM, the label as associated data so a box cannot be
 * moved to another key. The inbox stores this and cannot open it: a client supplies the secret for one mint. */
export interface OtpSeal {
  iv: string;
  data: string;
}

/** What a hosted inbox asks the page for, when a redemption needs a code: the opening secret alone. The inbox reads the
 * key, checks its checksum, computes one code, and drops both before it answers. */
export interface OtpOpen {
  type: 'otp.open';
  id: string;
  key: string;
  purpose: string;
  field: string;
  card: string;
  publicKey: string;
  deadline: number;
}

/** What a hosted inbox stores for one key: a box under the opening secret, or a row the Worker-secret scheme wrote,
 * which this inbox no longer opens. */
export type StoredOtpKey = { kind: 'box'; box: OtpSeal } | { kind: 'legacy' };

/** Where an inbox keeps its keys, and what a redemption needs from it. Your own inbox writes a file of mode 0600 in its
 * home folder, and reads a key inside a redemption to compute one code. A hosted inbox stores only bytes sealed under
 * the opening secret its paired clients hold, which it never keeps: a redemption takes that secret from the page for
 * one code, and writes neither. */
export interface FileOtpKeys {
  readonly mode: 'file';
  /** Which inbox holds the keys, and how, in a phrase the card shows: "your own inbox on mbp, in a file only its
   * user reads". */
  readonly holder: string;
  save(label: string, key: Uint8Array): Promise<void>;
  /** The key, or undefined when none has that label. It throws when the stored key no longer decrypts. */
  load(label: string): Promise<Uint8Array | undefined>;
  remove(label: string): Promise<void>;
}

export interface SealedOtpKeys {
  readonly mode: 'sealed';
  readonly holder: string;
  /** Store the box a client sealed, over any box this label had. */
  save(label: string, box: OtpSeal): Promise<void>;
  /** The box this inbox stores for a key, or the mark of a row an earlier scheme wrote, which it cannot open. */
  load(label: string): Promise<StoredOtpKey | undefined>;
  remove(label: string): Promise<void>;
}

export type OtpKeyStore = FileOtpKeys | SealedOtpKeys;

/** What the inbox keeps about an enrolled key in its own storage. The key itself lives in the key store. */
export interface OtpKeyRecord {
  label: string;
  /** The agent ids that may post a card for this key. */
  allow: string[];
  /** SHA-256 of the key's bytes, hex, taken at enrollment, so a key that changed in storage is refused. */
  checksum: string;
  enrolledAt: number;
  /** Set on a key a hosted inbox sealed under the opening secret. A record without it is a row the Worker-secret scheme
   * wrote, which this inbox no longer opens, and which the person enrolls again. */
  sealed?: 'opening-secret';
  /** When the inbox last issued a code from this key. Never which code. */
  lastIssuedAt?: number;
}

/** What `GET /v1/otp/keys` answers for each key: no key bytes and no checksum. */
export interface OtpKeyInfo {
  label: string;
  allow: string[];
  enrolledAt: number;
  lastIssuedAt?: number;
  /** A key the Worker-secret scheme enrolled, which this inbox no longer opens: it needs enrolling again. */
  legacy?: true;
}

/** What a hosted inbox says about a key an earlier scheme enrolled: it opens nothing, and the person enrolls it again. */
export function otpLegacyText(label: string): string {
  return `the key ${label} was enrolled under the Worker-secret scheme this inbox no longer opens: enroll it again from the page, or with \`your-attention otp enroll ${label}\`. The inbox sent no code`;
}

const b64 = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));
const unb64 = (text: string): Uint8Array => Uint8Array.from(atob(String(text)), (c) => c.charCodeAt(0));

/** The opening secret as an AES-GCM key, or a refusal that says what a client sends. */
async function kekKey(kek: string): Promise<CryptoKey> {
  if (!KEK_TEXT.test(kek)) throw new InboxError(400, "the opening secret is 32 bytes as 64 lowercase hex digits, such as the one `your-attention otp kek` prints");
  const raw = new Uint8Array(KEK_BYTES);
  for (let i = 0; i < KEK_BYTES; i++) raw[i] = parseInt(kek.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

/** A new opening secret, for the client that makes the first copy of it. */
export function newKek(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(KEK_BYTES)), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Seal one key's bytes under the opening secret, with its label as associated data. */
export async function sealOtpKey(kek: string, label: string, bytes: Uint8Array): Promise<OtpSeal> {
  const key = await kekKey(kek);
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(label) }, key, new Uint8Array(bytes));
  return { iv: b64(iv), data: b64(new Uint8Array(data as ArrayBuffer)) };
}

export const isOtpSeal = (v: unknown): v is OtpSeal =>
  !!v && typeof v === 'object' && typeof (v as OtpSeal).iv === 'string' && typeof (v as OtpSeal).data === 'string';

/** Open one key's bytes, refusing when the secret is not the one that sealed them or the box moved to another label. */
export async function openOtpKey(kek: string, label: string, box: OtpSeal): Promise<Uint8Array> {
  const key = await kekKey(kek);
  try {
    const opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) as BufferSource, additionalData: new TextEncoder().encode(label) }, key, unb64(box.data) as BufferSource);
    return new Uint8Array(opened);
  } catch {
    throw new InboxError(400, `the opening secret does not open the key ${label}: a wrong secret leaves every byte of it closed, so nothing was enrolled or issued`);
  }
}

/** A ticket the person's approval minted, in the inbox's storage. */
export interface OtpTicket {
  id: string;
  card: string;
  field: string;
  agent: string;
  /** The id of the token that posted the card. Only that token redeems the ticket. */
  token: string;
  key: string;
  purpose: string;
  /** The card's public key, as JWK text, which the code is sealed to. */
  publicKey: string;
  approvedAt: number;
  expiresAt: number;
  issuedAt?: number;
  /** When the person ended the approval before it was redeemed, by dismissing the card. */
  endedAt?: number;
}

/** An otp field's value in the answer once the person approved: the ticket, never a code. */
export interface OtpApproval {
  ticket: string;
  key: string;
  purpose: string;
  approvedAt: number;
  /** When the ticket stops being redeemable. */
  expiresAt: number;
  /** When the inbox issued the code, once the agent redeemed the ticket. */
  issuedAt?: number;
}

export function isOtpApproval(v: unknown): v is OtpApproval {
  if (!v || typeof v !== 'object') return false;
  const a = v as Record<string, unknown>;
  return typeof a['ticket'] === 'string' && typeof a['key'] === 'string' && typeof a['expiresAt'] === 'number';
}

export const isOtpDecline = (v: unknown): boolean => Boolean(v && typeof v === 'object' && (v as { decline?: unknown }).decline === true);

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32, as authenticator setups show it: any case, with spaces and padding ignored. */
export function base32Decode(text: string): Uint8Array {
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const c of clean) {
    const i = B32.indexOf(c);
    if (i < 0) throw new InboxError(400, `the key is not base32: it holds ${JSON.stringify(c)}, and base32 has only the letters A to Z and the digits 2 to 7`);
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

export function base32Encode(bytes: Uint8Array): string {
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

/** The key the person gives at enrollment: the base32 text an authenticator setup shows, or its whole `otpauth://`
 * address. An address must ask for the parameters this inbox computes, since a code from any other would fail. */
export function readKey(input: string): Uint8Array {
  const text = String(input ?? '').trim();
  if (!text) throw new InboxError(400, 'give the key: the base32 text the service shows when you set up an authenticator, or its otpauth:// address');
  let secret = text;
  if (/^otpauth:/i.test(text)) {
    let url: URL;
    try { url = new URL(text); } catch { throw new InboxError(400, 'the otpauth:// address does not parse'); }
    if (url.host.toLowerCase() !== 'totp') throw new InboxError(400, `the address is for ${url.host || 'no type'} codes, and this inbox computes only time-based (totp) codes`);
    const p = url.searchParams;
    const algorithm = (p.get('algorithm') ?? 'SHA1').toUpperCase();
    if (algorithm !== 'SHA1') throw new InboxError(400, `the address asks for ${algorithm}, and this inbox computes SHA1 codes only`);
    if ((p.get('digits') ?? '6') !== String(DIGITS)) throw new InboxError(400, `the address asks for ${p.get('digits')} digits, and this inbox computes ${DIGITS}`);
    if ((p.get('period') ?? '30') !== String(STEP_MS / 1000)) throw new InboxError(400, `the address asks for steps of ${p.get('period')} seconds, and this inbox computes steps of ${STEP_MS / 1000}`);
    secret = p.get('secret') ?? '';
    if (!secret) throw new InboxError(400, 'the otpauth:// address has no secret');
  }
  const key = base32Decode(secret);
  if (key.length < MIN_KEY_BYTES) throw new InboxError(400, `the key is ${key.length} bytes, and a TOTP key has at least ${MIN_KEY_BYTES}: check that you copied all of it`);
  return key;
}

/** The time step that contains `at`, in epoch milliseconds. */
export const stepOf = (at: number): number => Math.floor(at / STEP_MS);

/** The code of one step, per RFC 4226 section 5.3 with the step as its counter. */
async function codeAt(key: Uint8Array, step: number): Promise<string> {
  const hmacKey = await crypto.subtle.importKey('raw', new Uint8Array(key), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const counter = new Uint8Array(8);
  new DataView(counter.buffer).setBigUint64(0, BigInt(step));
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, counter));
  const offset = mac[mac.length - 1]! & 0x0f;
  const bin = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

/** The code for the step that contains `at`. */
export function totp(key: Uint8Array, at: number): Promise<string> {
  return codeAt(key, stepOf(at));
}

/** Whether `code` is the code of the step that contains `at`, or of a step at most WINDOW away from it. */
export async function verifyTotp(key: Uint8Array, code: string, at: number): Promise<boolean> {
  if (!new RegExp(`^\\d{${DIGITS}}$`).test(String(code))) return false;
  const now = stepOf(at);
  let match = false;
  // Every step in the window is computed, so the time taken does not say which step matched.
  for (let s = now - WINDOW; s <= now + WINDOW; s++) if (await codeAt(key, s) === code) match = true;
  return match;
}

export async function keyChecksum(key: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(key)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The code to send for `at`, and when its step ends. It refuses rather than send a code that would fail: a key whose
 * bytes differ from the ones enrolled, or a code the verifier does not accept. `compute` is the generator, which a test
 * replaces to prove the verifier stops a wrong code. */
export async function issueCode(label: string, key: Uint8Array, checksum: string, at: number, compute: (key: Uint8Array, at: number) => Promise<string> = totp): Promise<{ code: string; expiresAt: number }> {
  if (await keyChecksum(key) !== checksum) {
    throw new InboxError(500, `the key ${label} is damaged: its bytes no longer match the ones enrolled, so the inbox sent no code. Enroll it again with \`your-attention otp enroll ${label}\``);
  }
  const code = await compute(key, at);
  if (!(await verifyTotp(key, code, at))) {
    throw new InboxError(500, `the code computed from the key ${label} failed the inbox's own check, so the inbox sent no code. Enroll the key again with \`your-attention otp enroll ${label}\``);
  }
  return { code, expiresAt: (stepOf(at) + 1) * STEP_MS };
}

/** A UTC clock time for messages, such as 14:03:12 UTC. */
export const utc = (at: number): string => `${new Date(at).toISOString().slice(11, 19)} UTC`;
