// The page's half of a sealed approval: one approved sentence, signed by the person's passkey and sealed to the carrier
// that types it, so the inbox forwards bytes it cannot read or write. src/core/approval-payload.ts reads what this
// writes. SPEC.md, "The sealed approval".
import { seal } from './sealed.js';

/** How long after signing a carrier may still type. */
export const APPROVAL_TTL_MS = 5 * 60_000;

const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sha256 = async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));

/** RFC 7638: the id of an RSA public key, the same wherever it is computed. */
export const carrierKeyId = async (jwk) => b64url(await sha256(JSON.stringify({ e: jwk.e, kty: jwk.kty, n: jwk.n })));

/** What starts an approval's challenge, so no other use of the passkey signs one: SPEC.md, "Passkey signing uses". */
export const APPROVAL_PREFIX = 'your-attention approval v1\0';

/** The challenge the passkey signs for these payload bytes: the prefix, then their SHA-256. */
export const approvalChallenge = async (bytes) => new Uint8Array([...new TextEncoder().encode(APPROVAL_PREFIX), ...await sha256(bytes)]);

/** Seal `approval`, `{card, version, index, pane, text}` as the page shows it, to the carrier. `sign(bytes, passkey)`
 * asks the passkey for an assertion over those bytes' challenge: in the page it is pin.js's. */
export async function signApproval(approval, { carrierKey, passkey }, { sign, now = Date.now }) {
  const { card, version, index, pane, text } = approval;
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  // The keys in order: these bytes are what is signed, and a carrier takes no other form of them.
  const payload = JSON.stringify({ card, carrier: await carrierKeyId(carrierKey), expiresAt: now() + APPROVAL_TTL_MS, index, nonce, pane, text, version });
  const a = await sign(payload, passkey);
  const r = a.response;
  return seal(carrierKey, JSON.stringify({ payload, id: a.id, clientDataJSON: b64url(r.clientDataJSON), authenticatorData: b64url(r.authenticatorData), signature: b64url(r.signature) }));
}
