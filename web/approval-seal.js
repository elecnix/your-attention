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

/** The digest of a signed approval: the SHA-256 of the exact bytes, which the inbox records and the carrier reports. */
export const approvalDigest = async (bytes) => b64url(await sha256(bytes));

/** The challenge the passkey signs for these payload bytes: the prefix, then their SHA-256. */
export const approvalChallenge = async (bytes) => new Uint8Array([...new TextEncoder().encode(APPROVAL_PREFIX), ...await sha256(bytes)]);

/** Seal `approval`, `{card, version, index, pane, text}` as the page shows it, to the carrier. `sign(bytes, passkey)`
 * asks the passkey for an assertion over those bytes' challenge: in the page it is pin.js's. With the sealed value come the
 * digest of the signed bytes, and the nonce and expiry the inbox needs to compute that digest from what it records. */
export async function signApproval(approval, { carrierKey, passkey }, { sign, now = Date.now }) {
  const { card, version, index, pane, text } = approval;
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  // The keys in order: these bytes are what is signed, and a carrier takes no other form of them.
  const expiresAt = now() + APPROVAL_TTL_MS;
  const payload = JSON.stringify({ card, carrier: await carrierKeyId(carrierKey), expiresAt, index, nonce, pane, text, version });
  const a = await sign(payload, passkey);
  const r = a.response;
  const sealed = await seal(carrierKey, JSON.stringify({ payload, id: a.id, clientDataJSON: b64url(r.clientDataJSON), authenticatorData: b64url(r.authenticatorData), signature: b64url(r.signature) }));
  return { sealed, digest: await approvalDigest(payload), nonce, expiresAt };
}

// Enrolling a carrier: SPEC.md, "Enrolling a carrier". The inbox names the passkey's public key, so the page shows its
// fingerprint only after the person's own passkey signed and that key verified the signature here.

/** What starts an enrollment's challenge: SPEC.md, "Passkey signing uses". */
export const ENROLL_PREFIX = 'your-attention enroll v1\0';
export const enrollChallenge = async (bytes) => new Uint8Array([...new TextEncoder().encode(ENROLL_PREFIX), ...await sha256(bytes)]);

/** The one form of what a carrier pins, with its own key id, as src/core/carrier-enroll.ts writes it. */
const enrollment = async ({ alg, credential, origin, publicKey: k, rpId }, carrierKey) => JSON.stringify({
  alg, carrier: await carrierKeyId(carrierKey), credential, origin,
  publicKey: k.kty === 'EC' ? { crv: k.crv, kty: k.kty, x: k.x, y: k.y } : { e: k.e, kty: k.kty, n: k.n }, rpId,
});

const fingerprintOf = async (bytes) => [...(await sha256(bytes)).subarray(0, 10)].map((b) => b.toString(16).padStart(2, '0')).join('').match(/.{4}/g).join('-');

/** What the person compares between this page and the carrier's terminal. */
export const enrollmentFingerprint = async (passkey, carrierKey) => fingerprintOf(await enrollment(passkey, carrierKey));

/** An authenticator writes an ECDSA signature in DER, and Web Crypto verifies the two 32-byte numbers side by side. */
function rawSignature(der) {
  const out = new Uint8Array(64);
  let at = 2;
  for (const half of [0, 32]) {
    const length = der[at + 1];
    let n = der.subarray(at + 2, at + 2 + length);
    while (n.length > 32) n = n.subarray(1);
    out.set(n, half + 32 - n.length);
    at += 2 + length;
  }
  return out;
}

async function holds({ alg, publicKey }, assertion, challenge) {
  const r = assertion.response;
  const data = new Uint8Array(r.clientDataJSON);
  if (JSON.parse(new TextDecoder().decode(data)).challenge !== b64url(challenge)) return false;
  const signed = new Uint8Array([...new Uint8Array(r.authenticatorData), ...new Uint8Array(await crypto.subtle.digest('SHA-256', data))]);
  const ec = alg === -7;
  const key = await crypto.subtle.importKey('jwk', publicKey, ec ? { name: 'ECDSA', namedCurve: 'P-256' } : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const signature = new Uint8Array(r.signature);
  return crypto.subtle.verify(ec ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' }, key, ec ? rawSignature(signature) : signature, signed);
}

/** The fingerprint to show for `passkey` and the carrier of `carrierKey`, once the person's passkey proved it holds that
 * public key, with that proof for the carrier. `sign(bytes, passkey)` is pin.js's signEnrollment. */
export async function checkOwnPasskey(passkey, carrierKey, { sign }) {
  const bytes = await enrollment(passkey, carrierKey);
  const assertion = await sign(bytes, passkey);
  if (assertion.id !== passkey.credential || !(await holds(passkey, assertion, await enrollChallenge(bytes)).catch(() => false))) {
    throw new Error('Your passkey does not hold the public key the inbox names for it, so this page shows no fingerprint. Do not confirm anything on the carrier.');
  }
  const r = assertion.response;
  const proof = { id: assertion.id, clientDataJSON: b64url(r.clientDataJSON), authenticatorData: b64url(r.authenticatorData), signature: b64url(r.signature) };
  return { fingerprint: await fingerprintOf(bytes), proof };
}
