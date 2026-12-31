// The sealed approval: the page seals one approved sentence to one carrier and signs it with the person's passkey, and
// the carrier types only what passes every check here. SPEC.md, "The sealed approval".
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { APPROVAL_MAX_MS, PayloadRefusal, openApproval } from '../../src/core/approval-payload.ts';
import { toB64url } from '../../src/core/passkey.ts';
import { openSealed } from '../../src/core/sealed.ts';
import { APPROVAL_TTL_MS, approvalChallenge, signApproval } from '../../web/approval-seal.js';
import { seal } from '../../web/sealed.js';
import { APPROVAL, PLACE, pinPage, setup, signWith, type AssertOptions } from './approval-fixture.ts';
import { FLAG_UP, FLAG_UV, FakeAuthenticator, ORIGIN } from './passkey-fixture.ts';

type Rig = Awaited<ReturnType<typeof setup>>;

const sign = async (r: Rig, opts: AssertOptions = {}, approval = APPROVAL) =>
  (await signApproval(approval, { carrierKey: r.keys.publicKey, passkey: r.passkey }, { sign: signWith(r.auth, opts), now: r.now })).sealed;
const open = (r: Rig, sealed: Awaited<ReturnType<typeof sign>>, expected = PLACE) => openApproval(sealed, r.pins, { expected, nonces: r.nonces, now: r.now });
const refused = (p: Promise<unknown>, why: RegExp) => assert.rejects(p, (e: unknown) => e instanceof PayloadRefusal && why.test(e.message));

/** The bytes the page signed, read back out of what it sealed. */
const signedBytes = async (r: Rig) => (JSON.parse(await openSealed(r.keys.privateKey, await sign(r))) as { payload: string }).payload;

describe('a sealed approval', () => {
  for (const kind of ['ec', 'rsa'] as const) {
    it(`opens to the approved sentence, signed with an ${kind === 'ec' ? 'ES256' : 'RS256'} passkey`, async () => {
      const r = await setup(kind);
      const got = await open(r, await sign(r));
      assert.match(got.digest, /^[\w-]{43}$/);
      assert.deepEqual({ ...got, nonce: '', digest: '' }, { digest: '', ...APPROVAL, carrier: r.carrier, expiresAt: r.clock.at + APPROVAL_TTL_MS, nonce: '' });
      assert.match(got.nonce, /^[A-Za-z0-9_-]{22}$/);
    });
  }

  it('signs JSON with sorted keys and no whitespace, with the carrier key id inside', async () => {
    const r = await setup();
    const bytes = await signedBytes(r);
    const p = JSON.parse(bytes) as Record<string, unknown>;
    assert.deepEqual(Object.keys(p), ['card', 'carrier', 'expiresAt', 'index', 'nonce', 'pane', 'text', 'version']);
    assert.equal(bytes, JSON.stringify(p));
    assert.equal(p['carrier'], r.carrier);
  });

  it('asks the passkey to verify the person, for the pinned credential alone', async () => {
    const r = await setup();
    let asked: Record<string, unknown> = {};
    const page = await pinPage((o) => { asked = o.publicKey as unknown as Record<string, unknown>; throw new Error('seen'); });
    await assert.rejects(page.signApprovalPayload('{}', r.passkey), /seen/);
    assert.equal(asked['userVerification'], 'required');
    assert.equal(asked['rpId'], 'inbox.test');
    assert.equal((asked['allowCredentials'] as unknown[]).length, 1);
  });

  it('shows the inbox neither the sentence nor the pane', async () => {
    const r = await setup();
    const wire = JSON.stringify(await sign(r));
    assert.ok(!wire.includes('authorize') && !wire.includes('w1:pA'));
  });

  it('refuses a signature of another key', async () => {
    const r = await setup();
    const forger = signWith(await FakeAuthenticator.make());
    const { sealed } = await signApproval(APPROVAL, { carrierKey: r.keys.publicKey, passkey: r.passkey }, { sign: async (p, k) => ({ ...(await forger(p, k)), id: k.credential }), now: r.now });
    await refused(open(r, sealed), /signature does not verify/);
  });

  it('refuses another credential id', async () => {
    const r = await setup();
    const other = await FakeAuthenticator.make();
    await refused(open(r, (await signApproval(APPROVAL, { carrierKey: r.keys.publicKey, passkey: r.passkey }, { sign: signWith(other), now: r.now })).sealed), /another passkey/);
  });

  it('refuses clientData that is not webauthn.get', async () => {
    const r = await setup();
    await refused(open(r, await sign(r, { type: 'webauthn.create' })), /webauthn\.get/);
  });

  it('signs 59 bytes: the approval prefix, a zero byte and the hash of the payload', async () => {
    const r = await setup();
    let asked = new Uint8Array();
    const page = await pinPage((o) => { asked = new Uint8Array(o.publicKey.challenge); throw new Error('seen'); });
    await assert.rejects(page.signApprovalPayload('{}', r.passkey), /seen/);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('{}')));
    assert.equal(asked.length, 59);
    assert.equal(new TextDecoder().decode(asked.subarray(0, 27)), 'your-attention approval v1\0');
    assert.deepEqual(asked.subarray(27), hash);
  });

  it('refuses a challenge without the prefix, or with one byte of it changed', async () => {
    const r = await setup();
    const payload = await signedBytes(r);
    const right = await approvalChallenge(payload);
    const changed = right.slice();
    changed[0]! ^= 1;
    for (const challenge of [right.slice(27), changed]) {
      const a = await r.auth.assert(ORIGIN, { challenge: toB64url(challenge), rpId: r.passkey.rpId });
      await refused(open(r, await seal(r.keys.publicKey, JSON.stringify({ payload, ...a }))), /not for this payload/);
    }
  });

  it('refuses a challenge that is not the hash of the payload', async () => {
    const r = await setup();
    const payload = await signedBytes(r);
    const sealed = JSON.parse(await openSealed(r.keys.privateKey, await sign(r))) as Record<string, string>;
    await refused(open(r, await seal(r.keys.publicKey, JSON.stringify({ ...sealed, payload }))), /not for this payload/);
  });

  it('refuses another origin, and a frame from another origin', async () => {
    const r = await setup();
    await refused(open(r, await sign(r, { origin: 'https://evil.test' })), /https:\/\/evil\.test/);
    await refused(open(r, await sign(r, { crossOrigin: true })), /answered for/);
  });

  it('refuses another RP ID', async () => {
    const r = await setup();
    await refused(open(r, await sign(r, { rpId: 'evil.test' })), /another RP ID/);
  });

  it('refuses an assertion without user presence', async () => {
    const r = await setup();
    await refused(open(r, await sign(r, { flags: FLAG_UV })), /did not verify the person/);
  });

  it('refuses an assertion without user verification', async () => {
    const r = await setup();
    await refused(open(r, await sign(r, { flags: FLAG_UP })), /did not verify the person/);
  });

  it('refuses an expired payload', async () => {
    const r = await setup();
    const sealed = await sign(r);
    r.clock.at += APPROVAL_TTL_MS;
    await refused(open(r, sealed), /expired/);
  });

  it('refuses an expiry more than ten minutes away', async () => {
    const r = await setup();
    const p = JSON.parse(await signedBytes(r)) as Record<string, unknown>;
    await refused(open(r, await r.envelope(JSON.stringify({ ...p, expiresAt: r.clock.at + APPROVAL_MAX_MS + 1 }))), /more than 10 minutes/);
    await open(r, await r.envelope(JSON.stringify({ ...p, expiresAt: r.clock.at + APPROVAL_MAX_MS })));
  });

  it('refuses a nonce it has seen, also when both arrive at once', async () => {
    const r = await setup();
    const sealed = await sign(r);
    await open(r, sealed);
    await refused(open(r, sealed), /already used/);
    const twice = await sign(r);
    const both = await Promise.allSettled([open(r, twice), open(r, twice)]);
    assert.deepEqual(both.map((b) => b.status).sort(), ['fulfilled', 'rejected']);
  });

  it('keeps a nonce unused when it refuses the payload', async () => {
    const r = await setup();
    const sealed = await sign(r);
    await refused(open(r, sealed, { ...PLACE, pane: 'w1:pB' }), /names another/);
    await open(r, sealed);
  });

  it('refuses a valid signature over another carrier\'s payload', async () => {
    const r = await setup();
    const other = await setup();
    const { sealed: theirs } = await signApproval(APPROVAL, { carrierKey: other.keys.publicKey, passkey: r.passkey }, { sign: signWith(r.auth), now: r.now });
    const inner = await openSealed(other.keys.privateKey, theirs);
    await refused(open(r, await seal(r.keys.publicKey, inner)), /another carrier/);
  });

  it('refuses a payload with any one field changed by one character', async () => {
    const r = await setup();
    const signed = JSON.parse(await openSealed(r.keys.privateKey, await sign(r))) as Record<string, string>;
    const p = JSON.parse(signed['payload'] ?? '') as Record<string, string | number>;
    for (const [field, value] of Object.entries(p)) {
      const changed = typeof value === 'number' ? value + 1 : `${value.slice(0, -1)}${value.endsWith('x') ? 'y' : 'x'}`;
      const sealed = await seal(r.keys.publicKey, JSON.stringify({ ...signed, payload: JSON.stringify({ ...p, [field]: changed }) }));
      await assert.rejects(open(r, sealed), PayloadRefusal, field);
    }
  });

  it('refuses a payload for another card, version, index or pane than the request names', async () => {
    const r = await setup();
    const sealed = await sign(r);
    for (const other of [{ card: 'c2' }, { version: 3 }, { index: 1 }, { pane: 'w1:pB' }]) await refused(open(r, sealed, { ...PLACE, ...other }), /names another/);
  });

  it('refuses signed bytes that are not the canonical form', async () => {
    const r = await setup();
    const p = JSON.parse(await signedBytes(r)) as Record<string, unknown>;
    const reversed = JSON.stringify(Object.fromEntries(Object.entries(p).reverse()));
    for (const bytes of [reversed, JSON.stringify(p, null, 1), JSON.stringify({ ...p, extra: 1 }), JSON.stringify({ ...p, index: '0' }), JSON.stringify({ ...p, text: '' }), 'null', 'not json']) {
      await refused(open(r, await r.envelope(bytes)), /not a payload/);
    }
  });

  it('refuses a payload with no signature, and what was sealed to another key', async () => {
    const r = await setup();
    const bytes = await signedBytes(r);
    await refused(open(r, await r.envelope(bytes, { drop: 'signature' })), /signature/);
    await refused(open(r, await seal(r.keys.publicKey, bytes)), /./);
    await refused(open(r, await seal((await setup()).keys.publicKey, bytes)), /was not sealed to this carrier/);
  });
});
