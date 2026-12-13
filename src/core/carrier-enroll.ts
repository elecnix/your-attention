// The carrier's side of enrollment: which passkey of the person it believes. An offer comes from the inbox and changes
// nothing that is pinned. Only the person, in the carrier's terminal, confirming the fingerprint the page also shows,
// pins it. SPEC.md, "Enrolling a carrier".
import { toB64url } from './passkey.ts';

export interface PasskeyOffer { credential: string; alg: number; publicKey: JsonWebKey; origin: string; rpId: string }

/** What a carrier keeps: the passkey it types for, and one the inbox offered that the person has not confirmed. */
export interface CarrierTrust { pinned?: PasskeyOffer; offered?: PasskeyOffer }

const sha256 = async (text: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));

/** What the person compares with the page. It covers the carrier's own key id too, so a page that was given another
 * carrier's key shows another fingerprint. web/approval-seal.js computes the same. */
export async function offerFingerprint({ alg, credential, origin, publicKey: k, rpId }: PasskeyOffer, carrierKey: JsonWebKey): Promise<string> {
  const carrier = toB64url(await sha256(JSON.stringify({ e: carrierKey.e, kty: carrierKey.kty, n: carrierKey.n })));
  const publicKey = k.kty === 'EC' ? { crv: k.crv, kty: k.kty, x: k.x, y: k.y } : { e: k.e, kty: k.kty, n: k.n };
  const hash = await sha256(JSON.stringify({ alg, carrier, credential, origin, publicKey, rpId }));
  return [...hash.subarray(0, 10)].map((b) => b.toString(16).padStart(2, '0')).join('').match(/.{4}/g)!.join('-');
}

/** An offer of the right shape, with no other field, or undefined. */
function readOffer(raw: unknown): PasskeyOffer | undefined {
  const { credential, alg, publicKey, origin, rpId } = (raw ?? {}) as Record<string, unknown>;
  if (typeof credential !== 'string' || typeof origin !== 'string' || typeof rpId !== 'string' || (alg !== -7 && alg !== -257)) return undefined;
  if (!publicKey || typeof publicKey !== 'object') return undefined;
  return { credential, alg, publicKey: publicKey as JsonWebKey, origin, rpId };
}

const same = (a: PasskeyOffer, b: PasskeyOffer): boolean => a.credential === b.credential && a.alg === b.alg && a.origin === b.origin && a.rpId === b.rpId
  && (['kty', 'crv', 'x', 'y', 'n', 'e'] as const).every((k) => a.publicKey[k] === b.publicKey[k]);

/** Take what the inbox offered. The pinned passkey never changes here. */
export function receiveOffer(trust: CarrierTrust, raw: unknown, log: (line: string) => void): CarrierTrust {
  const offer = readOffer(raw);
  if (!offer) { log('refused a passkey offer that lacks a field'); return trust; }
  if (!trust.pinned) { log('the inbox offered a passkey: run `trust` here to compare its fingerprint and pin it'); return { offered: offer }; }
  if (same(trust.pinned, offer)) return { pinned: trust.pinned };
  log('refused a passkey that differs from the pinned one, which stays. To change it, run `trust` here and compare the fingerprint');
  return { pinned: trust.pinned, offered: offer };
}

/** Pin the offered passkey, when `fingerprint` is its own: the one the person compared, so an offer that changed since
 * is not pinned in its place. */
export async function confirmOffer(trust: CarrierTrust, fingerprint: string, carrierKey: JsonWebKey): Promise<CarrierTrust> {
  if (!trust.offered) throw new Error('no passkey waits for a confirmation: send one from the Passkeys panel of the page');
  if (await offerFingerprint(trust.offered, carrierKey) !== fingerprint.trim().toLowerCase()) throw new Error('the fingerprints do not match, so nothing is pinned');
  return { pinned: trust.offered };
}
