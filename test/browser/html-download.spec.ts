// An HTML card has a Download HTML icon in the header's action group, on the gate and on the frame alike. A click saves
// the card's HTML as a file built in the browser: the frame's policy, then the card's own HTML, and nothing else.
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';
import { readFileSync } from 'node:fs';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

const icon = (page: import('@playwright/test').Page) => page.locator('.focus-card .card-actions').getByRole('button', { name: 'Download HTML' });

test('a hidden HTML card downloads its HTML behind the frame policy, and the gate stays up', async ({ page }) => {
  await inbox.agent.post({ id: 'dl', agent: 's-dl', title: 'Which Layout? Pick one!', priority: 'now', html: '<p id=x>card.html</p>' });
  await inbox.openCard(page, 'Which Layout? Pick one!');
  await expect(page.locator('.html-gate')).toBeVisible();
  const [download] = await Promise.all([page.waitForEvent('download'), icon(page).click()]);
  expect(download.suggestedFilename()).toBe('which-layout-pick-one.html');
  const text = readFileSync((await download.path())!, 'utf8');
  await expect(page.locator('.html-gate')).toBeVisible();
  await expect(page.locator('iframe.html-card')).toHaveCount(0);
  await page.getByRole('button', { name: 'Show this card' }).click();
  await expect(page.locator('iframe.html-card')).toBeVisible();
  await expect(icon(page)).toBeVisible();
  // The frame's own document starts with its policy, then its helpers. The file keeps the policy and drops the helpers.
  const doc = await page.locator('iframe.html-card').getAttribute('srcdoc');
  const policy = doc!.slice(0, doc!.indexOf('<base'));
  expect(policy).toContain('Content-Security-Policy');
  expect(text).toBe(`${policy}<p id=x>card.html</p>`);
});

test('the icon comes before the other actions, and the setting stays off', async ({ page }) => {
  await inbox.agent.post({ id: 'dl2', agent: 's-dl', title: 'Order', priority: 'now', html: '<p>x</p>' });
  await inbox.openCard(page, 'Order');
  const names = await page.locator('.focus-card .card-actions').getByRole('button').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
  expect(names[0]).toBe('Download HTML');
  await icon(page).click();
  await expect(page.getByRole('button', { name: 'Always show HTML cards' })).toBeVisible();
});

test('a title with no letters or digits names the file after the card', async ({ page }) => {
  await inbox.agent.post({ id: 'sym', agent: 's-dl', title: '???', priority: 'now', html: '<p>x</p>' });
  await inbox.openCard(page, '???');
  const [d] = await Promise.all([page.waitForEvent('download'), icon(page).click()]);
  expect(d.suggestedFilename()).toBe('card-sym.html');
});

test('a long title stops at 60 characters, without a trailing dash', async ({ page }) => {
  await inbox.agent.post({ id: 'long', agent: 's-dl', title: 'word '.repeat(30), priority: 'now', html: '<p>x</p>' });
  await inbox.openCard(page, 'word '.repeat(30).trim());
  const [d] = await Promise.all([page.waitForEvent('download'), icon(page).click()]);
  expect(d.suggestedFilename()).toBe(`${'word-'.repeat(11)}word.html`);
});

test('a card without html has no Download HTML icon', async ({ page }) => {
  await inbox.agent.post({ id: 'plain', agent: 's-dl', title: 'Plain', priority: 'now', options: [{ id: 'a', label: 'A' }] });
  await inbox.openCard(page, 'Plain');
  await expect(page.locator('.focus-card .card-head')).toBeVisible();
  await expect(icon(page)).toHaveCount(0);
});
