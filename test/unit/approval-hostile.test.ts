// A hostile inbox and the page's one other passkey prompt. The unlock signs whatever challenge the inbox sends, so an
// inbox that sends the hash of an approval it wrote must still get nothing a carrier types.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openApproval, PayloadRefusal } from '../../src/core/approval-payload.ts';
import { toB64url } from '../../src/core/passkey.ts';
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
});
