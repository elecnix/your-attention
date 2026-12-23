// The sealed approval as a carrier reads it: it opens what the page sealed to it, checks that the person's passkey
// signed exactly these bytes, and only then gives back the sentence to type. web/approval-seal.js writes what this
// reads. SPEC.md, "The sealed approval" and "Passkey signing uses".
import { approvalText } from './approval-text.ts';
import { PasskeyError, checkAssertionData, checkAssertionSignature, clientData, fromB64url, toB64url } from './passkey.ts';
import { openSealed } from './sealed.ts';
import type { Sealed } from './types.ts';

/** A carrier takes no payload that expires further ahead than this. */
export const APPROVAL_MAX_MS = 10 * 60_000;

/** What starts an approval's challenge, so no other use of the passkey signs one: SPEC.md, "Passkey signing uses". */
const PREFIX = new TextEncoder().encode('your-attention approval v1\0');

export interface ApprovalPayload {
  card: string;
  /** The id of the carrier's key, so a signature for one carrier opens nothing on another. */
  carrier: string;
  expiresAt: number;
  index: number;
  nonce: string;
  pane: string;
  text: string;
  version: number;
}

/** An opened payload, with the SHA-256 of the exact bytes the passkey signed. */
export type OpenedApproval = ApprovalPayload & { digest: string };

/** What a carrier stored at enrollment: its own key pair, and the one passkey of the person that it believes. */
export interface CarrierPins {
  privateKey: CryptoKey;
  publicKey: JsonWebKey;
  passkey: { credential: string; alg: number; publicKey: JsonWebKey; origin: string; rpId: string };
}

/** The nonces a carrier has taken, each with the id of the request that took it. Each one matters until its payload
 * expires. A request that failed before it typed may come again with the same id, so `has` says a nonce is taken only
 * for another id, or for any id when it is asked without one. */
export interface Nonces {
  has(nonce: string, id?: string): boolean;
  add(nonce: string, expiresAt: number, id?: string): void;
}

export function memoryNonces(now: () => number = Date.now): Nonces {
  const seen = new Map<string, { until: number; id: string | undefined }>();
  return {
    has: (nonce, id) => {
      const took = seen.get(nonce);
      return !!took && took.until > now() && (id === undefined || took.id !== id);
    },
    add: (nonce, expiresAt, id) => {
      for (const [n, took] of seen) if (took.until <= now()) seen.delete(n);
      seen.set(nonce, { until: expiresAt, id });
    },
  };
}

/** Why a carrier types nothing. `expired` is the one refusal that says the person may approve again to the same effect:
 * the payload was good, and its time ran out. */
export class PayloadRefusal extends Error {
  readonly expired: boolean;
  constructor(message: string, expired = false) {
    super(message);
    this.expired = expired;
  }
}
const refuse = (why: string, expired = false): never => { throw new PayloadRefusal(why, expired); };

const sha256 = async (bytes: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(bytes)));

/** Whether a value has the form of a digest: 32 bytes in base64url. */
export const isDigest = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{43}$/.test(v);

/** RFC 7638: the id of an RSA public key, the same wherever it is computed. */
export async function keyId(jwk: JsonWebKey): Promise<string> {
  return toB64url(await sha256(JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n })));
}

const FIELDS = { card: 'string', carrier: 'string', expiresAt: 'number', index: 'number', nonce: 'string', pane: 'string', text: 'string', version: 'number' } as const;

/** The one canonical form of a payload: JSON, these fields alone, keys sorted, no whitespace. */
const canonical = (p: Record<string, unknown>): string => JSON.stringify(Object.fromEntries(Object.keys(FIELDS).map((k) => [k, p[k]])));

/** The digest of the bytes a passkey signs for this approval. The inbox computes it from what the answer records, so a
 * page that signed other text cannot state a digest that agrees. */
export const approvalDigest = async (p: ApprovalPayload): Promise<string> => toB64url(await sha256(canonical({ ...p })));

/** The payload of signed bytes that are its one canonical form. */
function parse(bytes: string): ApprovalPayload {
  let p: Record<string, unknown> | null = null;
  try { p = JSON.parse(bytes) as Record<string, unknown> | null; } catch { /* refused below */ }
  const names = Object.keys(FIELDS) as (keyof typeof FIELDS)[];
  const whole = !!p && typeof p === 'object' && names.every((k) => (FIELDS[k] === 'string' ? typeof p[k] === 'string' && p[k] !== '' : Number.isSafeInteger(p[k]) && (p[k] as number) >= 0));
  if (!whole || canonical(p!) !== bytes) refuse('what was signed is not a payload of this form');
  return p as unknown as ApprovalPayload;
}

/** The sentence the person approved, or a refusal. `expected` is what the request names, so a signature for one pane
 * types into no other. The nonce is taken last, and with no wait after the look, so one payload passes once, and again
 * only for the request `id` that took it. A request that states a digest types only those signed bytes. */
export async function openApproval(
  sealed: Sealed,
  pins: CarrierPins,
  opts: { expected: { card: string; version: number; index: number; pane: string; digest?: string | undefined }; nonces: Nonces; now?: () => number; id?: string },
): Promise<OpenedApproval> {
  const now = opts.now ?? Date.now;
  let envelope: Record<string, unknown>;
  try { envelope = JSON.parse(await openSealed(pins.privateKey, sealed)) as Record<string, unknown>; } catch { return refuse('this payload was not sealed to this carrier'); }
  const bytes = envelope?.['payload'];
  if (typeof bytes !== 'string') return refuse('what was sealed is not a payload of this form');
  const hash = await sha256(bytes);
  const digest = toB64url(hash);
  try {
    const part = (name: string) => fromB64url(envelope[name] || undefined, name);
    const dataBytes = part('clientDataJSON');
    const data = clientData(dataBytes);
    if (envelope['id'] !== pins.passkey.credential) refuse('another passkey signed this: pin it at this carrier first');
    checkAssertionData(data, pins.passkey.origin);
    const challenge = new Uint8Array([...PREFIX, ...hash]);
    if (data.challenge !== toB64url(challenge)) refuse('the signature is not for this payload');
    await checkAssertionSignature(pins.passkey, dataBytes, part('authenticatorData'), part('signature'));
  } catch (e) {
    if (e instanceof PasskeyError) refuse(e.message);
    throw e;
  }
  const payload = parse(bytes);
  if (payload.carrier !== await keyId(pins.publicKey)) refuse('this payload was signed for another carrier');
  const { card, version, index, pane } = opts.expected;
  if (payload.card !== card || payload.version !== version || payload.index !== index || payload.pane !== pane) refuse('the payload names another card, version, approval or pane than the request');
  if (opts.expected.digest !== undefined && opts.expected.digest !== digest) refuse('the passkey signed other bytes than the ones the answer records');
  // The person may have edited the sentence, and the inbox reads none of a sealed one, so its rules are checked here.
  try { approvalText(payload.text, `approval ${index + 1}`); } catch (e) { refuse((e as Error).message); }
  const at = now();
  if (payload.expiresAt <= at) refuse('the approval expired: approve it again', true);
  if (payload.expiresAt > at + APPROVAL_MAX_MS) refuse('the approval expires more than 10 minutes from now');
  if (opts.nonces.has(payload.nonce, opts.id)) refuse('this approval was already used');
  opts.nonces.add(payload.nonce, payload.expiresAt, opts.id);
  return { ...payload, digest };
}
