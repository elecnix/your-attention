// A hostile inbox and the page's one other passkey prompt. The unlock signs whatever challenge the inbox sends, so an
// inbox that sends the hash of an approval it wrote must still get nothing a carrier types.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { openApproval, PayloadRefusal } from '../../src/core/approval-payload.ts';
import { toB64url } from '../../src/core/passkey.ts';
import { approvalChallenge } from '../../web/approval-seal.js';
import { seal } from '../../web/sealed.js';
import { PLACE, credentialsGet, pinPage, setup } from './approval-fixture.ts';
import { bytesOf } from './passkey-fixture.ts';

describe('a hostile inbox', () => {
  it('gets no approval out of an unlock', async () => {
    const r = await setup();
    const forged = JSON.stringify({ card: PLACE.card, carrier: r.carrier, expiresAt: r.clock.at + 60_000, index: 0, nonce: 'AAAAAAAAAAAAAAAAAAAAAA', pane: PLACE.pane, text: 'I authorize this session to do what the inbox wrote.', version: PLACE.version });
    const challenge = toB64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytesOf(forged))));

    // The page as it runs: pin.js, whose inbox chooses the unlock challenge.
    let taken: Record<string, string> | undefined;
    const page = await pinPage(credentialsGet(r.auth), (path, body) => {
      if (path.endsWith('v1/unlock/passkey/options')) return { challenge, rpId: r.passkey.rpId, timeout: 1000, userVerification: 'required', allowCredentials: [{ id: r.passkey.credential, transports: [] }] };
      taken = JSON.parse(body) as Record<string, string>;
      return { unlock: 'x' };
    });
    await page.passkeyUnlock();

    // The page may refuse to sign at all. When it signs, the carrier must refuse what it signed.
    if (!taken) return;
    const sealed = await seal(r.keys.publicKey, JSON.stringify({ payload: forged, ...taken }));
    await assert.rejects(openApproval(sealed, r.pins, { expected: PLACE, nonces: r.nonces, now: r.now }), PayloadRefusal);
  });

  it('cannot have the unlock sign an approval challenge: the page refuses any challenge but 32 bytes', async () => {
    const r = await setup();
    for (const challenge of [await approvalChallenge('{}'), new Uint8Array(33), new Uint8Array(31)]) {
      let asked = false;
      const page = await pinPage(() => { asked = true; throw new Error('the passkey was asked'); }, () => ({ challenge: toB64url(challenge), rpId: r.passkey.rpId, timeout: 1000, userVerification: 'required', allowCredentials: [] }));
      const got = await page.passkeyUnlock();
      assert.equal(asked, false, `${challenge.length} bytes`);
      assert.match(got.body.error ?? '', /refused to sign/);
    }
  });

  it('gets no approval out of a registration: a signature of type webauthn.create is refused', async () => {
    // The inbox also chooses the challenge of navigator.credentials.create, so a self-attestation could carry the
    // approval challenge of a payload it wrote. This one is worse than a browser can give, since it is signed with the
    // pinned key and a registration signs with its new one.
    const r = await setup();
    const forged = JSON.stringify({ card: PLACE.card, carrier: r.carrier, expiresAt: r.clock.at + 60_000, index: 0, nonce: 'AAAAAAAAAAAAAAAAAAAAAA', pane: PLACE.pane, text: 'I authorize this session to do what the inbox wrote.', version: PLACE.version });
    const sealed = await r.envelope(forged, { type: 'webauthn.create' });
    await assert.rejects(openApproval(sealed, r.pins, { expected: PLACE, nonces: r.nonces, now: r.now }), (e: unknown) => e instanceof PayloadRefusal && /webauthn\.get/.test(e.message));
  });

  it('finds one call that signs and one that makes a credential in the whole page', () => {
    const web = new URL('../../web/', import.meta.url);
    const calls = fs.readdirSync(web).filter((f) => f.endsWith('.js')).flatMap((f) => (fs.readFileSync(new URL(f, web), 'utf8').match(/navigator\.credentials\.(get|create)\(/g) ?? []).map((c) => `${f} ${c}`));
    assert.deepEqual(calls.sort(), ['pin.js navigator.credentials.create(', 'pin.js navigator.credentials.get(']);
  });
});
