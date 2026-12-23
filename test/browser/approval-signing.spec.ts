// The page signs an approval with the person's passkey, and a carrier on another machine types it. Chromium's virtual
// authenticator signs, and the carrier here is the real rule around a pane that records what it was typed. SPEC.md, "The
// sealed approval" and "The digest of a signed approval".
import { expect, test, type Page } from '@playwright/test';
import { memoryNonces, type CarrierPins } from '../../src/core/approval-payload.ts';
import { deliverer, parseTypeFrame } from '../../src/core/delivery.ts';
import { newSealKeys } from '../../src/core/sealed.ts';
import { spawnerSocket } from '../../src/core/spawners.ts';
import { memoryJournal, type TypeOutcome } from '../../src/core/typing.ts';
import { startInbox, type TestInbox } from './inbox.ts';
import { enrolPasskey } from './passkey-page.ts';

const ASKED = 'I authorize this session to push every branch.';
const EDITED = 'I authorize this session to push the release branch only.';
const PANE = 'w6P:p2';

let inbox: TestInbox;
let typed: [string, string][];
let outcomes: TypeOutcome[];
let frames: Record<string, unknown>[];

test.beforeEach(async () => {
  inbox = await startInbox({ pinPrompt: true });
  typed = [];
  outcomes = [];
  frames = [];
});
test.afterEach(async () => { await inbox.close(); });

/** Enrol a passkey on the page, then connect a carrier of far-box that pins it. `pin` changes what the carrier believes. */
async function withCarrier(page: Page, pin: (p: CarrierPins['passkey']) => CarrierPins['passkey'] = (p) => p) {
  await page.context().credentials.install();
  await enrolPasskey(page, inbox);
  const box = inbox.server.inbox;
  const keys = await newSealKeys();
  const { credential, alg, publicKey, origin, rpId } = box.passkeys.list()[0]!;
  const pins: CarrierPins = { privateKey: keys.privateKey, publicKey: keys.publicKey, passkey: pin({ credential, alg, publicKey, origin, rpId }) };
  const carrier = deliverer({ pins, nonces: memoryNonces(), journal: memoryJournal(), typer: { open: async (pane, text) => async () => { typed.push([pane, text]); } } });
  const { token } = await box.createToken('carrier on far-box', 'spawner', { hosts: ['far-box'], carrierKey: keys.publicKey });
  const conn = spawnerSocket(box, 'carrier-1', {
    send: (text: string) => {
      const raw = JSON.parse(text) as Record<string, unknown>;
      frames.push(raw);
      const frame = parseTypeFrame(raw);
      if (frame) void carrier.handle(frame).then((out) => { outcomes.push(out); return conn.message(JSON.stringify(out)); });
    },
    close: () => {},
  }, { token: token.id, role: token.role });
  await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: 'far-box', hosts: ['far-box'], harnesses: ['claude'], capabilities: ['type'], passkey: credential }));
}

const post = (text = ASKED) => inbox.agent.post({ id: 'far', agent: 's-far', title: 'Push from far-box?', priority: 'now', origin: { harness: 'claude', session: 's-far', host: 'far-box' }, approvals: [{ pane: PANE, text }] });
const openCard = async (page: Page) => {
  await page.locator('.q', { hasText: 'Push from far-box?' }).click();
  await page.locator('.card-title').filter({ hasText: 'Push from far-box?' }).waitFor();
};
const row = (page: Page) => page.locator('.approval');
const approveAndSend = async (page: Page) => {
  await row(page).getByRole('button', { name: 'Approve' }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
};
const result = async () => (await inbox.detail('far')).answer?.approvalResults?.[0];

test('the passkey signs the sentence, the carrier types it, and both digests are the same', async ({ page }) => {
  await withCarrier(page);
  await post();
  await openCard(page);
  await approveAndSend(page);
  await expect.poll(() => typed).toEqual([[PANE, ASKED]]);
  await expect.poll(async () => (await result())?.typedDigest).toMatch(/^[\w-]{43}$/);
  const r = await result();
  expect(r?.typedDigest).toBe(r?.digest);
  await openCard(page);
  await expect(row(page).locator('.approval-result')).toContainText(`Sent to ${PANE} at`);
});

test('an edited sentence is signed as edited, and the carrier types the edit', async ({ page }) => {
  await withCarrier(page);
  await post();
  await openCard(page);
  await row(page).getByRole('textbox').fill(EDITED);
  await approveAndSend(page);
  await expect.poll(() => typed).toEqual([[PANE, EDITED]]);
  await expect.poll(async () => { const r = await result(); return !!r?.digest && r.digest === r.typedDigest; }).toBe(true);
});

test('an edited sentence that the page did not sign again is refused, and the card comes back', async ({ page }) => {
  await withCarrier(page);
  await post();
  await openCard(page);
  // Stands for a page that signs the agent's sentence and records the edit.
  await page.route('**/v1/cards/far/answer', async (route) => {
    const body = route.request().postDataJSON() as { values: Record<string, unknown> };
    await route.continue({ postData: JSON.stringify({ ...body, values: { ...body.values, approval_0: EDITED } }) });
  });
  await approveAndSend(page);
  await expect(page.getByRole('alert')).toContainText('sealed.0 signs something else');
  expect((await inbox.detail('far')).answer).toBeUndefined();
  expect(frames.filter((f) => f['type'] === 'type')).toEqual([]);
  expect(typed).toEqual([]);
});

test('a carrier that pinned another key refuses the signature, and the card says so', async ({ page }) => {
  const other = await crypto.subtle.exportKey('jwk', ((await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair).publicKey);
  await withCarrier(page, (p) => ({ ...p, alg: -7, publicKey: { kty: 'EC', crv: 'P-256', x: other.x!, y: other.y! } }));
  await post();
  await openCard(page);
  await approveAndSend(page);
  await expect.poll(() => outcomes.map((o) => o.type === 'type-failed' && o.reason)).toEqual(['refused']);
  expect(typed).toEqual([]);
  await openCard(page);
  await expect(row(page).locator('.approval-result')).toContainText(`Not sent to ${PANE}`);
});

test('a card the agent revises while the passkey signs types nothing', async ({ page }) => {
  await withCarrier(page);
  await post();
  await openCard(page);
  let signed: unknown;
  await page.route('**/v1/cards/far/answer', async (route) => {
    signed = (route.request().postDataJSON() as { sealed?: Record<string, unknown> }).sealed?.['0'];
    await post('I authorize this session to delete every branch.');
    await route.continue();
  });
  await approveAndSend(page);
  await expect.poll(async () => { const r = await result(); return r && 'error' in r ? r.error : undefined; }).toContain('the card changed after you answered it');
  expect(signed).toMatchObject({ spawner: 'carrier-1' });
  expect(frames.filter((f) => f['type'] === 'type')).toEqual([]);
  expect(typed).toEqual([]);
});

test('a cancelled passkey sends nothing, and the card stays with the edit', async ({ page }) => {
  await withCarrier(page);
  await post();
  await openCard(page);
  await page.evaluate(() => { navigator.credentials.get = () => Promise.reject(new DOMException('no', 'NotAllowedError')); });
  await row(page).getByRole('textbox').fill(EDITED);
  await approveAndSend(page);
  await expect(page.getByRole('alert')).toContainText('the passkey was cancelled or timed out');
  await expect(row(page).getByRole('textbox')).toHaveValue(EDITED);
  expect((await inbox.detail('far')).answer).toBeUndefined();
});
