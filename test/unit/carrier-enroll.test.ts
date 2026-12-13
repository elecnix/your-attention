// How a carrier comes to believe one passkey: the page proves the key the inbox named is the person's own, and the carrier
// pins it only when the person confirms in its terminal that both show one fingerprint. SPEC.md, "Enrolling a carrier".
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { confirmOffer, offerFingerprint, pageSigned, receiveOffer, type CarrierTrust, type OfferProof, type PasskeyOffer } from '../../src/core/carrier-enroll.ts';
import { toB64url } from '../../src/core/passkey.ts';
import { newSealKeys } from '../../src/core/sealed.ts';
import { checkOwnPasskey, enrollmentFingerprint } from '../../web/approval-seal.js';
import { credentialsGet, pinPage, type AssertOptions } from './approval-fixture.ts';
import { FLAG_UP, FakeAuthenticator, ORIGIN } from './passkey-fixture.ts';

const offerOf = async (auth: FakeAuthenticator): Promise<PasskeyOffer> => ({ credential: toB64url(auth.id), origin: ORIGIN, rpId: 'inbox.test', ...(await auth.pinned()) });

async function setup(kind: 'ec' | 'rsa' = 'ec') {
  const auth = await FakeAuthenticator.make(undefined, kind);
  const carrier = (await newSealKeys()).publicKey;
  return { auth, carrier, offer: await offerOf(auth) };
}

/** The page's own check, with this software passkey answering its prompt. */
const pageCheck = (auth: FakeAuthenticator, offer: PasskeyOffer, carrier: JsonWebKey) => checkOwnPasskey(offer, carrier, {
  sign: async (bytes, passkey) => (await pinPage(credentialsGet(auth))).signEnrollment(bytes, passkey),
});

/** The offer frame as the inbox sends it on: the passkey, and what the page's check signed for this carrier. */
const frame = async (auth: FakeAuthenticator, offer: PasskeyOffer, carrier: JsonWebKey) => ({ passkey: offer, proof: (await pageCheck(auth, offer, carrier)).proof });

describe('the fingerprint', () => {
  it('is the same on the page and on the carrier, five groups of four', async () => {
    for (const kind of ['ec', 'rsa'] as const) {
      const r = await setup(kind);
      const shown = await offerFingerprint(r.offer, r.carrier);
      assert.equal(await enrollmentFingerprint(r.offer, r.carrier), shown);
      assert.match(shown, /^[0-9a-f]{4}(-[0-9a-f]{4}){4}$/);
    }
  });

  it('changes with each thing the carrier pins, and with the carrier', async () => {
    const r = await setup();
    const other = await setup();
    const first = await offerFingerprint(r.offer, r.carrier);
    const changed: PasskeyOffer[] = [
      { ...r.offer, credential: other.offer.credential }, { ...r.offer, publicKey: other.offer.publicKey }, { ...r.offer, alg: -257 },
      { ...r.offer, origin: 'https://inbox.test.example' }, { ...r.offer, rpId: 'test' },
    ];
    for (const offer of changed) assert.notEqual(await offerFingerprint(offer, r.carrier), first);
    assert.notEqual(await offerFingerprint(r.offer, other.carrier), first);
  });
});

describe('the page', () => {
  it('shows a fingerprint for a passkey that signs for it', async () => {
    for (const kind of ['ec', 'rsa'] as const) {
      const r = await setup(kind);
      assert.equal((await pageCheck(r.auth, r.offer, r.carrier)).fingerprint, await offerFingerprint(r.offer, r.carrier));
    }
  });

  // The inbox gives the page the public key. A changed database could give the page and the carrier one key of its own,
  // and the two fingerprints would match.
  it('shows none for a public key the person\'s passkey does not hold', async () => {
    const r = await setup();
    const attacker = await setup();
    await assert.rejects(pageCheck(r.auth, { ...r.offer, publicKey: attacker.offer.publicKey }, r.carrier), /does not hold/);
  });

  it('shows none for a credential id other than the one that signed', async () => {
    const r = await setup();
    const attacker = await setup();
    await assert.rejects(pageCheck(r.auth, { ...r.offer, credential: attacker.offer.credential }, r.carrier), /does not hold/);
  });

  it('shows none for a signature over other bytes than the record', async () => {
    const r = await setup();
    await assert.rejects(checkOwnPasskey(r.offer, r.carrier, {
      sign: async (_bytes, passkey) => (await pinPage(credentialsGet(r.auth))).signEnrollment('other bytes', passkey),
    }), /does not hold/);
  });

  it('signs the enrollment prefix, never a bare hash or an approval challenge', async () => {
    const r = await setup();
    let asked = new Uint8Array();
    await assert.rejects(checkOwnPasskey(r.offer, r.carrier, {
      sign: async (bytes, passkey) => (await pinPage((o) => { asked = new Uint8Array(o.publicKey.challenge); throw new Error('seen'); })).signEnrollment(bytes, passkey),
    }), /seen/);
    assert.equal(new TextDecoder().decode(asked.subarray(0, 25)), 'your-attention enroll v1\0');
    assert.equal(asked.length, 25 + 32);
  });
});

describe('the carrier', () => {
  const logged = () => { const lines: string[] = []; return { lines, log: (line: string) => { lines.push(line); } }; };
  const unsigned: OfferProof = { id: 'x', clientDataJSON: 'x', authenticatorData: 'x', signature: 'x' };

  it('pins nothing until the person confirms', async () => {
    const r = await setup();
    const { log } = logged();
    const sent = await frame(r.auth, r.offer, r.carrier);
    const trust = receiveOffer({}, sent, log);
    assert.equal(trust.pinned, undefined);
    assert.deepEqual(trust.offered, { ...r.offer, proof: sent.proof });
    assert.equal(await pageSigned(trust.offered!, r.carrier), true);
    const confirmed = await confirmOffer(trust, await offerFingerprint(r.offer, r.carrier), r.carrier);
    assert.deepEqual(confirmed, { pinned: r.offer });
  });

  // What the page signed and what reached the carrier differ: each thing on the way can be swapped.
  it('refuses an offer whose record differs from the one the page signed', async () => {
    const r = await setup();
    const attacker = await setup();
    const { log } = logged();
    const sent = await frame(r.auth, r.offer, r.carrier);
    const swaps: PasskeyOffer[] = [
      { ...r.offer, publicKey: attacker.offer.publicKey }, { ...r.offer, credential: attacker.offer.credential },
      { ...r.offer, origin: 'https://inbox.test.example' }, { ...r.offer, rpId: 'test' },
    ];
    for (const passkey of swaps) {
      const trust = receiveOffer({}, { passkey, proof: sent.proof }, log);
      assert.equal(await pageSigned(trust.offered!, r.carrier), false);
      await assert.rejects(confirmOffer(trust, await offerFingerprint(passkey, r.carrier), r.carrier), /did not sign/);
    }
  });

  it('refuses a proof with another signature or credential id, or from another origin, or with no user verification', async () => {
    const r = await setup();
    const { log } = logged();
    const sent = await frame(r.auth, r.offer, r.carrier);
    const again = await frame(r.auth, r.offer, r.carrier);
    const signedWith = async (opts: AssertOptions) => (await checkOwnPasskey(r.offer, r.carrier, {
      sign: async (bytes, passkey) => (await pinPage(credentialsGet(r.auth, opts))).signEnrollment(bytes, passkey),
    })).proof;
    const proofs: OfferProof[] = [
      { ...sent.proof, signature: again.proof.signature }, { ...sent.proof, id: 'another' },
      await signedWith({ origin: 'https://evil.test' }), await signedWith({ flags: FLAG_UP }),
    ];
    for (const proof of proofs) {
      const trust = receiveOffer({}, { passkey: r.offer, proof }, log);
      assert.equal(await pageSigned(trust.offered!, r.carrier), false);
    }
  });

  it('gives another fingerprint than the page when the key was substituted on the way', async () => {
    const r = await setup();
    const attacker = await setup();
    const { log } = logged();
    const sent = await frame(r.auth, r.offer, r.carrier);
    const trust = receiveOffer({}, { ...sent, passkey: { ...r.offer, publicKey: attacker.offer.publicKey } }, log);
    await assert.rejects(confirmOffer(trust, await offerFingerprint(r.offer, r.carrier), r.carrier), /do not match/);
  });

  // A passkey of the inbox's own signs its own record well, so only the two fingerprints tell it from the person's.
  it('refuses a whole offer the inbox signed itself, by the fingerprint the person reads', async () => {
    const r = await setup();
    const attacker = await setup();
    const { log } = logged();
    const trust = receiveOffer({}, await frame(attacker.auth, attacker.offer, r.carrier), log);
    assert.equal(await pageSigned(trust.offered!, r.carrier), true);
    await assert.rejects(confirmOffer(trust, await offerFingerprint(r.offer, r.carrier), r.carrier), /do not match/);
  });

  it('gives another fingerprint than the page when the page was given another carrier key', async () => {
    const r = await setup();
    const other = await setup();
    const { log } = logged();
    const { fingerprint, proof } = await pageCheck(r.auth, r.offer, other.carrier);
    const trust = receiveOffer({}, { passkey: r.offer, proof }, log);
    await assert.rejects(confirmOffer(trust, fingerprint, r.carrier), /do not match/);
    assert.equal(await pageSigned(trust.offered!, r.carrier), false);
  });

  it('refuses a key change that arrives without a confirmation, and logs it', async () => {
    const r = await setup();
    const next = await setup();
    const { lines, log } = logged();
    const trust: CarrierTrust = receiveOffer({ pinned: r.offer }, await frame(next.auth, next.offer, r.carrier), log);
    assert.deepEqual(trust.pinned, r.offer);
    assert.match(lines.join('\n'), /refused a passkey that differs from the pinned one/);
    const confirmed = await confirmOffer(trust, await offerFingerprint(next.offer, r.carrier), r.carrier);
    assert.deepEqual(confirmed.pinned, next.offer);
  });

  it('stays quiet when the offer is the pinned passkey', async () => {
    const r = await setup();
    const { lines, log } = logged();
    assert.deepEqual(receiveOffer({ pinned: r.offer }, { passkey: r.offer, proof: unsigned }, log), { pinned: r.offer });
    assert.deepEqual(lines, []);
  });

  it('keeps what it has when an offer lacks a field', async () => {
    const r = await setup();
    const { lines, log } = logged();
    const bad = [null, 'x', {}, { passkey: { ...r.offer, credential: 1 }, proof: unsigned }, { passkey: { ...r.offer, publicKey: 'k' }, proof: unsigned },
      { passkey: r.offer }, { passkey: r.offer, proof: { ...unsigned, signature: 1 } }];
    for (const raw of bad) assert.deepEqual(receiveOffer({ pinned: r.offer }, raw, log), { pinned: r.offer });
    assert.equal(lines.length, bad.length);
  });
});
