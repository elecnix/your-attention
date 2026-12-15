// What a spec does to have a passkey on its test inbox: Chromium's virtual authenticator, and the page's own enrolment.
import { expect, type Page } from '@playwright/test';
import type { TestInbox } from './inbox.ts';

/** The inbox at localhost, which is an RP ID: WebAuthn refuses an IP address, and localhost counts as secure. */
export const atLocalhost = (inbox: TestInbox, hash = '') => `${inbox.server.url.replace('127.0.0.1', 'localhost')}/${hash}`;

/** Set the PIN on a signed-in tab, then enrol a passkey of the virtual authenticator. The context needs
 * `page.context().credentials.install()` first, so every tab of it meets the same authenticator. */
export async function enrolPasskey(page: Page, inbox: TestInbox) {
  await page.goto(atLocalhost(inbox, `#token=${inbox.server.ownerToken}`));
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
