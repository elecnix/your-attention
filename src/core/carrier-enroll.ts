// The carrier's side of enrollment: which passkey of the person it believes. An offer comes from the inbox and changes
// nothing that is pinned. Only the person, in the carrier's terminal, confirming the fingerprint the page also shows,
// pins it. SPEC.md, "Enrolling a carrier".
import { PasskeyError, checkAssertionData, checkAssertionSignature, clientData, fromB64url, toB64url } from './passkey.ts';

export interface PasskeyOffer { credential: string; alg: number; publicKey: JsonWebKey; origin: string; rpId: string }

/** The assertion the page's check got over the enrollment record, each field as the authenticator wrote it. */
export interface OfferProof { id: string; clientDataJSON: string; authenticatorData: string; signature: string }

export type OfferedPasskey = PasskeyOffer & { proof: OfferProof };

/** What a carrier keeps: the passkey it types for, and one the inbox offered that the person has not confirmed. */
export interface CarrierTrust { pinned?: PasskeyOffer; offered?: OfferedPasskey }

/** What starts an enrollment's challenge, as web/approval-seal.js writes it: SPEC.md, "Passkey signing uses". */
const PREFIX = new TextEncoder().encode('your-attention enroll v1\0');

const sha256 = async (text: string): Promise<Uint8Array> => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));

const fingerprintOf = async (text: string): Promise<string> => [...(await sha256(text)).subarray(0, 10)].map((b) => b.toString(16).padStart(2, '0')).join('').match(/.{4}/g)!.join('-');

/** A carrier's key as its thumbprint hashes it (RFC 7638). */
const thumbprintInput = (k: JsonWebKey): string => JSON.stringify({ e: k.e, kty: k.kty, n: k.n });

/** What a pairing card shows for a carrier's key, and the carrier prints as it pairs. */
export const carrierFingerprint = (carrierKey: JsonWebKey): Promise<string> => fingerprintOf(thumbprintInput(carrierKey));

/** The one form of what a carrier pins, with its own key id, so a record made for another carrier's key differs. */
async function record({ alg, credential, origin, publicKey: k, rpId }: PasskeyOffer, carrierKey: JsonWebKey): Promise<string> {
  const carrier = toB64url(await sha256(thumbprintInput(carrierKey)));
  const publicKey = k.kty === 'EC' ? { crv: k.crv, kty: k.kty, x: k.x, y: k.y } : { e: k.e, kty: k.kty, n: k.n };
  return JSON.stringify({ alg, carrier, credential, origin, publicKey, rpId });
}

/** What the person compares with the page. */
export const offerFingerprint = async (offer: PasskeyOffer, carrierKey: JsonWebKey): Promise<string> => fingerprintOf(await record(offer, carrierKey));

/** Whether the offered passkey signed the record of this offer and this carrier's own key. */
export async function pageSigned({ proof, ...passkey }: OfferedPasskey, carrierKey: JsonWebKey): Promise<boolean> {
  try {
    const dataBytes = fromB64url(proof.clientDataJSON, 'clientDataJSON');
    const data = clientData(dataBytes);
    checkAssertionData(data, passkey.origin);
    const challenge = new Uint8Array([...PREFIX, ...await sha256(await record(passkey, carrierKey))]);
    if (proof.id !== passkey.credential || data.challenge !== toB64url(challenge)) return false;
    await checkAssertionSignature(passkey, dataBytes, fromB64url(proof.authenticatorData, 'authenticatorData'), fromB64url(proof.signature, 'signature'));
    return true;
  } catch (e) {
    if (e instanceof PasskeyError) return false;
    throw e;
  }
}

/** An offer of the right shape, with no other field, or undefined. */
function readOffer(raw: unknown): OfferedPasskey | undefined {
  const { passkey, proof } = (raw ?? {}) as Record<string, unknown>;
  const { credential, alg, publicKey, origin, rpId } = (passkey ?? {}) as Record<string, unknown>;
  const { id, clientDataJSON, authenticatorData, signature } = (proof ?? {}) as Record<string, unknown>;
  if (typeof credential !== 'string' || typeof origin !== 'string' || typeof rpId !== 'string' || (alg !== -7 && alg !== -257)) return undefined;
  if (!publicKey || typeof publicKey !== 'object') return undefined;
  if (typeof id !== 'string' || typeof clientDataJSON !== 'string' || typeof authenticatorData !== 'string' || typeof signature !== 'string') return undefined;
  return { credential, alg, publicKey: publicKey as JsonWebKey, origin, rpId, proof: { id, clientDataJSON, authenticatorData, signature } };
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
  if (!await pageSigned(trust.offered, carrierKey)) throw new Error('your passkey did not sign this offer for this carrier, so nothing is pinned');
  const { proof: _, ...pinned } = trust.offered;
  return { pinned };
}
