// A passkey beside the PIN, on the page: enrolling one on this browser, opening a second tab with it, and a cancelled
// prompt leaving the PIN where it was. The authenticator is Chromium's virtual one: no real credential is involved.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox({ pinPrompt: true }); });
test.afterEach(async () => { await inbox.close(); });

/** The inbox at localhost, which is an RP ID: WebAuthn refuses an IP address, and localhost counts as secure. */
const at = (hash = '') => `${inbox.server.url.replace('127.0.0.1', 'localhost')}/${hash}`;
const signIn = (page: Page) => page.goto(at(`#token=${inbox.server.ownerToken}`));

/** Playwright's virtual authenticator for the whole context, so every tab of it meets the same one. */
const virtualAuthenticator = (page: Page) => page.context().credentials.install();

/** Set the PIN on a signed-in tab, which also enrols a passkey of the virtual authenticator. */
async function enrolPasskey(page: Page) {
  await signIn(page);
  await page.getByLabel('New PIN').fill('2468');
  await page.getByLabel('Again').fill('2468');
  await page.getByRole('button', { name: 'Set PIN' }).click();
  await expect(page.getByRole('form', { name: 'Set a PIN' })).toBeHidden();
  await page.getByRole('button', { name: 'Passkeys' }).click();
  const panel = page.getByRole('form', { name: 'Passkeys' });
  await expect(panel).toBeVisible();
  await panel.getByLabel('Current PIN').fill('2468');
  await panel.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(panel.locator('.passkey-label')).toHaveText('This browser');
  await panel.getByRole('button', { name: 'Close' }).click();
}

test('a passkey opens a new tab, and the PIN still opens one', async ({ page }) => {
  await virtualAuthenticator(page);
  await enrolPasskey(page);
  // The credential the page made is a discoverable passkey of this origin.
  const kept = await page.context().credentials.get({ rpId: 'localhost' });
  expect(kept.map((c) => c.rpId)).toEqual(['localhost']);
  expect(kept[0]?.signCount).toBe(0);

  // A new tab of the same browser shares the cookie but not its unlock token, so it asks for the lock.
  const tab = await page.context().newPage();
  await tab.goto(at());
  await expect(tab.getByRole('heading', { name: 'Unlock your inbox' })).toBeVisible();
  await tab.getByRole('button', { name: 'Use a passkey' }).click();
  await expect(tab.locator('.bar .pill.on')).toBeVisible();
  await expect(tab.getByRole('heading', { name: 'Unlock your inbox' })).toBeHidden();

  // The passkey the tab used has counted its assertions.
  expect((await page.context().credentials.get({ rpId: 'localhost' }))[0]?.signCount).toBeGreaterThan(0);

  // A third tab, with the passkeys removed, types the PIN. Removal asks for the same PIN as adding one.
  await page.getByRole('button', { name: 'Passkeys' }).click();
  const panel = page.getByRole('form', { name: 'Passkeys' });
  await expect(panel.getByRole('button', { name: 'Remove' }).first()).toBeDisabled();
  await panel.getByLabel('Current PIN').fill('2468');
  await panel.getByRole('button', { name: 'Remove' }).first().click();
  await expect(panel.getByText('This inbox holds no passkey yet.')).toBeVisible();
  const third = await page.context().newPage();
  await third.goto(at());
  // The lock screen comes first, so the absence below is the page's answer about this origin, not an empty document.
  await expect(third.getByRole('heading', { name: 'Unlock your inbox' })).toBeVisible();
  await expect(third.getByRole('button', { name: 'Use a passkey' })).toHaveCount(0);
  await third.getByLabel('PIN').fill('2468');
  await third.getByRole('button', { name: 'Unlock' }).click();
  await expect(third.locator('.bar .pill.on')).toBeVisible();
});

test('a browser without WebAuthn still lists and removes a passkey', async ({ page }) => {
  await virtualAuthenticator(page);
  await enrolPasskey(page);

  // A page at a plain-HTTP LAN address has no WebAuthn at all. It keeps the PIN, and the panel, because removing a
  // passkey needs nothing but the PIN.
  const plain = await page.context().newPage();
  await plain.addInitScript(() => {
    Object.defineProperty(window, 'PublicKeyCredential', { value: undefined, configurable: true });
    Object.defineProperty(navigator, 'credentials', { value: undefined, configurable: true });
  });
  await plain.goto(at());
  await plain.getByLabel('PIN').fill('2468');
  await plain.getByRole('button', { name: 'Unlock' }).click();
  await expect(plain.locator('.bar .pill.on')).toBeVisible();

  await plain.getByRole('button', { name: 'Passkeys' }).click();
  const panel = plain.getByRole('form', { name: 'Passkeys' });
  await expect(panel.locator('.passkey-label')).toHaveText('This browser');
  await expect(panel.getByText(/has no passkey support/)).toBeVisible();
  await panel.getByLabel('Current PIN').fill('2468');
  await panel.getByRole('button', { name: 'Remove' }).first().click();
  await expect(panel.getByText('This inbox holds no passkey yet.')).toBeVisible();
});

test('an IP address lists the passkey and offers no way to add one', async ({ page }) => {
  await virtualAuthenticator(page);
  await enrolPasskey(page);

  // The same inbox at 127.0.0.1: a different host, so a fresh sign-in, and a host that no credential can bind to.
  const ip = await page.context().newPage();
  await ip.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);
  await ip.getByLabel('PIN').fill('2468');
  await ip.getByRole('button', { name: 'Unlock' }).click();
  await expect(ip.locator('.bar .pill.on')).toBeVisible();
  await ip.getByRole('button', { name: 'Passkeys' }).click();
  const panel = ip.getByRole('form', { name: 'Passkeys' });
  // The enrolments belong to the inbox, so they list here, and the sentence explains why Add is gone.
  await expect(panel.locator('.passkey-label')).toHaveText('This browser');
  await expect(panel.getByText(/This address is an IP address/)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Add a passkey' })).toHaveCount(0);
});

test('a passkey prompt that never answers leaves the PIN working', async ({ page }) => {
  await virtualAuthenticator(page);
  await enrolPasskey(page);

  const tab = await page.context().newPage();
  await tab.goto(at());
  await expect(tab.getByRole('button', { name: 'Use a passkey' })).toBeVisible();
  // The sheet stays up, as it does when the person walks away without approving it.
  await tab.evaluate(() => {
    Object.defineProperty(navigator.credentials, 'get', { value: () => new Promise(() => {}), configurable: true });
  });
  await tab.getByRole('button', { name: 'Use a passkey' }).click();
  await expect(tab.getByRole('button', { name: 'Waiting for the passkey…' })).toBeVisible();

  // The PIN is its own wait: its field and button stay live, and it opens the tab.
  await tab.getByLabel('PIN').fill('2468');
  await expect(tab.getByRole('button', { name: 'Unlock' })).toBeEnabled();
  await tab.getByRole('button', { name: 'Unlock' }).click();
  await expect(tab.locator('.bar .pill.on')).toBeVisible();
});

test('a lockout holds back the PIN, and the passkey still opens the tab', async ({ page }) => {
  await virtualAuthenticator(page);
  await enrolPasskey(page);
  // Five wrong keys, as another tab would send them, start the lockout the page shows.
  for (let i = 0; i < 5; i++) await inbox.server.inbox.pin.check('0'.repeat(64));
  expect(inbox.server.inbox.pin.status().lockedUntil).toBeTruthy();

  const tab = await page.context().newPage();
  await tab.goto(at());
  await expect(tab.getByText(/Too many wrong PINs/)).toBeVisible();
  await expect(tab.getByRole('button', { name: 'Unlock' })).toBeDisabled();
  // The lockout guards the PIN, and the passkey answers the fingerprint instead of a guess.
  await tab.getByRole('button', { name: 'Use a passkey' }).click();
  await expect(tab.locator('.bar .pill.on')).toBeVisible();
  // It spends no try and it lifts no lockout.
  expect(inbox.server.inbox.pin.status().lockedUntil).toBeTruthy();
});

test('a cancelled passkey leaves the PIN working, with a message and no wait', async ({ page }) => {
  await virtualAuthenticator(page);
  await enrolPasskey(page);

  // The person dismisses the sheet: the browser rejects with NotAllowedError, as a cancel or a timeout does.
  const tab = await page.context().newPage();
  await tab.addInitScript(() => {
    navigator.credentials.get = () => Promise.reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'));
  });
  await tab.goto(at());
  await tab.getByRole('button', { name: 'Use a passkey' }).click();
  await expect(tab.getByText('The passkey was cancelled or timed out. Type the PIN instead.')).toBeVisible();
  // No wrong PIN was counted, so the lock is not a lockout, and the PIN opens the tab.
  await tab.getByLabel('PIN').fill('2468');
  await tab.getByRole('button', { name: 'Unlock' }).click();
  await expect(tab.locator('.bar .pill.on')).toBeVisible();
});
