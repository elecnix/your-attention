// Sending a passkey to a carrier, on the page: the page proves the key the inbox names is the person's own, shows the
// fingerprint the carrier also shows, and shows none when the two differ. SPEC.md, "Enrolling a carrier".
import { expect, test, type Page } from '@playwright/test';
import { offerFingerprint, pageSigned, type OfferedPasskey } from '../../src/core/carrier-enroll.ts';
import { newSealKeys } from '../../src/core/sealed.ts';
import { spawnerSocket } from '../../src/core/spawners.ts';
import { startInbox, type TestInbox } from './inbox.ts';
import { enrolPasskey } from './passkey-page.ts';

let inbox: TestInbox;
let carrierKey: JsonWebKey;
/** The frames the inbox sent the stand-in carrier. */
let sent: { type?: string; passkey?: Omit<OfferedPasskey, 'proof'>; proof?: OfferedPasskey['proof'] }[];

test.beforeEach(async () => {
  inbox = await startInbox({ pinPrompt: true });
  carrierKey = (await newSealKeys()).publicKey;
  sent = [];
  const box = inbox.server.inbox;
  const { token } = await box.createToken('spawner on hawthorne', 'spawner', { hosts: ['hawthorne'], carrierKey });
  const conn = spawnerSocket(box, 'carrier-1', { send: (text: string) => { sent.push(JSON.parse(text) as (typeof sent)[number]); }, close: () => {} }, { token: token.id, role: token.role });
  await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: 'hawthorne', hosts: ['hawthorne'], harnesses: ['claude'], capabilities: ['resume'] }));
});
test.afterEach(async () => { await inbox.close(); });

async function openPanel(page: Page) {
  await page.context().credentials.install();
  await enrolPasskey(page, inbox);
  await page.getByRole('button', { name: 'Passkeys' }).click();
  return page.getByRole('form', { name: 'Passkeys' });
}

test('sending a passkey shows the fingerprint the carrier computes, and gives it the proof', async ({ page }) => {
  const panel = await openPanel(page);
  await panel.getByRole('button', { name: 'Send to spawner on hawthorne' }).click();
  await expect(panel.locator('.carrier-fingerprint')).toBeVisible();
  const offer = sent.find((f) => f.type === 'passkey-offer');
  const offered = { ...offer!.passkey!, proof: offer!.proof! };
  await expect(panel.locator('.carrier-fingerprint')).toHaveText(await offerFingerprint(offered, carrierKey));
  expect(await pageSigned(offered, carrierKey)).toBe(true);
  await expect(panel.getByRole('status')).toContainText('confirm only if it shows the same fingerprint');
});

// The inbox names the public key and the credential id, so a changed database could name ones of its own.
for (const field of ['publicKey', 'credential'] as const) {
  test(`a substituted ${field === 'publicKey' ? 'public key' : 'credential id'} shows no fingerprint and sends nothing`, async ({ page }) => {
    const panel = await openPanel(page);
    const other = field === 'publicKey'
      ? await crypto.subtle.exportKey('jwk', ((await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair).publicKey)
      : Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    await page.route('**/v1/passkeys', async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as { passkeys: Record<string, unknown>[] };
      await route.fulfill({ response: res, json: { passkeys: body.passkeys.map((p) => ({ ...p, [field]: other })) } });
    });
    await panel.getByRole('button', { name: 'Close' }).click();
    await page.getByRole('button', { name: 'Passkeys' }).click();
    await panel.getByRole('button', { name: 'Send to spawner on hawthorne' }).click();
    await expect(panel.getByRole('alert')).toContainText(field === 'publicKey' ? 'shows no fingerprint' : 'Nothing was sent');
    await expect(panel.locator('.carrier-fingerprint')).toHaveCount(0);
    expect(sent.filter((f) => f.type === 'passkey-offer')).toHaveLength(0);
  });
}
