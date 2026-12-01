// The tag limit on the page: a tag stored longer than the limit the owner sets shows cut, and Group by that tag groups
// the cards under the same cut value the inbox reports.
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
const long = `${'r'.repeat(60)}-tail`;
const settings = (body: Record<string, unknown>) => fetch(`${inbox.server.url}/v1/settings`, {
  method: 'PUT',
  headers: { authorization: `Bearer ${inbox.server.ownerToken}`, 'content-type': 'application/json', 'x-your-attention': '1' },
  body: JSON.stringify(body),
});

test.beforeAll(async () => {
  inbox = await startInbox();
  // A tag of 65 characters goes in while the limit is high, and two cards share its first 64 so a shorter limit groups them.
  expect((await settings({ maxTagChars: 200 })).status).toBe(200);
  await inbox.agent.post({ id: 'tl-one', agent: 's-tl', title: 'Ship the invoice fix?', priority: 'now', tags: { repo: long } });
  await inbox.agent.post({ id: 'tl-two', agent: 's-tl', title: 'Refund the duplicate charge?', priority: 'soon', tags: { repo: `${long}-two` } });
});
test.afterAll(async () => { await inbox.close(); });

test('a tag stored longer than the limit shows cut, and Group by that tag groups the cards at the same length', async ({ page }) => {
  expect((await settings({ maxTagChars: 64 })).status).toBe(200);
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Ship the invoice fix?' }).click();
  // The chip names the tag cut to 64 characters, the length the inbox stores and reports.
  const chip = page.locator('.focus-card .tags .tag', { hasText: 'repo:' }).locator('.tag-label');
  await expect(chip).toHaveText(`repo: ${long.slice(0, 64)}`);
  await page.locator('.group-by select').selectOption('tag:repo');
  await expect(page.locator('.queue h3 .fold-name', { hasText: long.slice(0, 64) })).toHaveCount(1);
  await expect(page.locator('.queue h3 .fold-name', { hasText: long.slice(0, 64) })).toHaveText(long.slice(0, 64));
});
