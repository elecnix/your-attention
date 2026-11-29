// The one-time codes dialog of the real page: the bar button opens it, and an inbox that keeps its keys in a file says
// where they are and how to enroll one, because no device stores a wrap there. A hosted inbox, whose storage holds only
// wraps a device made, shows the devices and the enroll form instead, which a story draws and the unit tests cover.
import { expect, test } from '@playwright/test';
import { openDialog, startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

test('the bar button opens the one-time codes dialog, and a file inbox says where its keys live', async ({ page }) => {
  await inbox.open(page);
  const dialog = await openDialog(page, 'One-time codes');
  await expect(dialog.locator('p').first()).toHaveText(/^Your own inbox on .*, in .*otp-keys\.json, which only its user reads\.$/);
  await expect(dialog).toContainText('This inbox reads its keys in a file only its user reads.');
  await expect(dialog).toContainText('your-attention otp enroll <label> --allow <session id>');
  // A file inbox takes no device key, so the page offers none.
  await expect(dialog.getByRole('button', { name: 'Use this browser for one-time codes' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(dialog).toBeHidden();
});
