import type { Sealed } from '../src/core/types.ts';

export const APPROVAL_TTL_MS: number;
export function carrierKeyId(jwk: JsonWebKey): Promise<string>;
export function approvalDigest(bytes: string): Promise<string>;
export function approvalChallenge(bytes: string): Promise<Uint8Array<ArrayBuffer>>;

export interface PagePasskey { credential: string; rpId: string; transports?: string[] }
/** What navigator.credentials.get answers, as far as this reads it. */
export interface PageAssertion { id: string; response: { clientDataJSON: ArrayBufferLike; authenticatorData: ArrayBufferLike; signature: ArrayBufferLike } }

export function signApproval(
  approval: { card: string; version: number; index: number; pane: string; text: string },
  to: { carrierKey: JsonWebKey; passkey: PagePasskey },
  opts: { sign: (payload: string, passkey: PagePasskey) => Promise<PageAssertion>; now?: () => number },
): Promise<{ sealed: Sealed; digest: string; nonce: string; expiresAt: number }>;

export const ENROLL_PREFIX: string;
export function enrollChallenge(bytes: string): Promise<Uint8Array<ArrayBuffer>>;
/** The passkey as GET /v1/passkeys lists it, as far as this reads it. */
export interface EnrolledPasskey { credential: string; alg: number; publicKey: JsonWebKey; origin: string; rpId: string; transports?: string[] }
export function enrollmentFingerprint(passkey: EnrolledPasskey, carrierKey: JsonWebKey): Promise<string>;
export function checkOwnPasskey(
  passkey: EnrolledPasskey,
  carrierKey: JsonWebKey,
  opts: { sign: (bytes: string, passkey: PagePasskey) => Promise<PageAssertion> },
): Promise<{ fingerprint: string; proof: { id: string; clientDataJSON: string; authenticatorData: string; signature: string } }>;
