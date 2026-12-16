// A card whose agent has no connection says what happens to the answer once, as one `.start-line`, however often the
// card draws again and after a revision.
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

const lines = (page: import('@playwright/test').Page) => page.locator('.focus-card .start-line');

test('an HTML card shows the start line once', async ({ page }) => {
  await inbox.agent.post({ id: 'h', agent: 's-h', title: 'An HTML card', priority: 'now', html: '<p>x</p>' });
  await inbox.openCard(page, 'An HTML card');
  await expect(lines(page)).toHaveCount(1);
  await page.waitForTimeout(1500);
  await expect(lines(page)).toHaveCount(1);
});

test('a plain card shows the start line once', async ({ page }) => {
  await inbox.agent.post({ id: 'p', agent: 's-p', title: 'A plain card', priority: 'now', options: [{ id: 'a', label: 'A' }] });
  await inbox.openCard(page, 'A plain card');
  await expect(lines(page)).toHaveCount(1);
  await page.waitForTimeout(1500);
  await expect(lines(page)).toHaveCount(1);
});

test('a revision of an HTML card keeps one start line', async ({ page }) => {
  await inbox.agent.post({ id: 'r', agent: 's-r', title: 'A revised card', priority: 'now', html: '<p>First</p>' });
  await inbox.openCard(page, 'A revised card');
  await expect(lines(page)).toHaveCount(1);
  await inbox.agent.post({ id: 'r', agent: 's-r', title: 'A revised card', priority: 'now', html: '<p>Second</p>' });
  await expect(page.locator('iframe.html-card, .html-gate')).toHaveCount(1);
  await page.waitForTimeout(1500);
  await expect(lines(page)).toHaveCount(1);
});
