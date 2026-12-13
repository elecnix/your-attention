import type { Sealed } from '../src/core/types.ts';

export const APPROVAL_TTL_MS: number;
export function carrierKeyId(jwk: JsonWebKey): Promise<string>;
export function approvalChallenge(bytes: string): Promise<Uint8Array<ArrayBuffer>>;

export interface PagePasskey { credential: string; rpId: string; transports?: string[] }
/** What navigator.credentials.get answers, as far as this reads it. */
export interface PageAssertion { id: string; response: { clientDataJSON: ArrayBufferLike; authenticatorData: ArrayBufferLike; signature: ArrayBufferLike } }

export function signApproval(
  approval: { card: string; version: number; index: number; pane: string; text: string },
  to: { carrierKey: JsonWebKey; passkey: PagePasskey },
  opts: { sign: (payload: string, passkey: PagePasskey) => Promise<PageAssertion>; now?: () => number },
): Promise<Sealed>;
