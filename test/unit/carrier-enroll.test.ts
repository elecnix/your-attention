// How a carrier comes to believe one passkey: the page proves the key the inbox named is the person's own, and the carrier
// pins it only when the person confirms in its terminal that both show one fingerprint. SPEC.md, "Enrolling a carrier".
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { confirmOffer, offerFingerprint, receiveOffer, type CarrierTrust, type PasskeyOffer } from '../../src/core/carrier-enroll.ts';
import { toB64url } from '../../src/core/passkey.ts';
import { newSealKeys } from '../../src/core/sealed.ts';
import { checkOwnPasskey, enrollmentFingerprint } from '../../web/approval-seal.js';
import { credentialsGet, pinPage } from './approval-fixture.ts';
import { FakeAuthenticator, ORIGIN } from './passkey-fixture.ts';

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
      assert.equal(await pageCheck(r.auth, r.offer, r.carrier), await offerFingerprint(r.offer, r.carrier));
    }
  });

  // The inbox gives the page the public key. A changed database could give the page and the carrier one key of its own,
  // and the two fingerprints would match.
  it('shows none for a public key the person\'s passkey does not hold', async () => {
    const r = await setup();
    const attacker = await setup();
    await assert.rejects(pageCheck(r.auth, { ...r.offer, publicKey: attacker.offer.publicKey }, r.carrier), /does not hold/);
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

  it('pins nothing until the person confirms', async () => {
    const r = await setup();
    const { log } = logged();
    const trust = receiveOffer({}, r.offer, log);
    assert.equal(trust.pinned, undefined);
    assert.deepEqual(trust.offered, r.offer);
    const confirmed = await confirmOffer(trust, await offerFingerprint(r.offer, r.carrier), r.carrier);
    assert.deepEqual(confirmed, { pinned: r.offer });
  });

  it('refuses to pin a key that was substituted on the way', async () => {
    const r = await setup();
    const attacker = await setup();
    const { log } = logged();
    const trust = receiveOffer({}, { ...r.offer, publicKey: attacker.offer.publicKey }, log);
    // The person reads the page's fingerprint, which is of their own key, and the carrier's offer has another.
    await assert.rejects(confirmOffer(trust, await offerFingerprint(r.offer, r.carrier), r.carrier), /do not match/);
    assert.equal(trust.pinned, undefined);
  });

  it('refuses a key change that arrives without a confirmation, and logs it', async () => {
    const r = await setup();
    const next = await setup();
    const { lines, log } = logged();
    const trust: CarrierTrust = receiveOffer({ pinned: r.offer }, next.offer, log);
    assert.deepEqual(trust.pinned, r.offer);
    assert.match(lines.join('\n'), /refused a passkey that differs from the pinned one/);
    const confirmed = await confirmOffer(trust, await offerFingerprint(next.offer, r.carrier), r.carrier);
    assert.deepEqual(confirmed.pinned, next.offer);
  });

  it('stays quiet when the offer is the pinned passkey', async () => {
    const r = await setup();
    const { lines, log } = logged();
    assert.deepEqual(receiveOffer({ pinned: r.offer }, r.offer, log), { pinned: r.offer });
    assert.deepEqual(lines, []);
  });

  it('keeps what it has when an offer lacks a field', async () => {
    const r = await setup();
    const { lines, log } = logged();
    for (const bad of [null, 'x', {}, { ...r.offer, credential: 1 }, { ...r.offer, publicKey: 'k' }]) {
      assert.deepEqual(receiveOffer({ pinned: r.offer }, bad, log), { pinned: r.offer });
    }
    assert.equal(lines.length, 5);
  });
});
