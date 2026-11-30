// Skip for now carries the key that skips the open card: a chip beside its label while the pointer rests on the button or
// the keyboard focuses it, which moves nothing, and the key itself, which opens the next card and leaves a field alone.
// Run `npm run storybook:build` first, for the stories of a card the page draws.
import { expect, test, type Page } from '@playwright/test';
import { skipAria, skipChip } from '../../web/shortcuts.js';
import { startInbox, type TestInbox } from './inbox.ts';
import { serveStories } from './stories-server.ts';

let storybook: Awaited<ReturnType<typeof serveStories>> | undefined;
let base = '';
let inbox: TestInbox;

test.beforeAll(async () => {
  storybook = await serveStories();
  base = storybook.base;
  inbox = await startInbox();
});
test.afterAll(async () => {
  storybook?.close();
  await inbox.close();
});

const story = (page: Page, id: string) => page.goto(`${base}/iframe.html?id=${id}&viewMode=story`);
/** The chip of the button with this name, and the button itself. */
const skip = (page: Page) => page.getByRole('button', { name: 'Skip for now' });
const chip = (page: Page) => page.locator('.key-chip');

test('the Skip for now chip shows on hover and on keyboard focus, and at no other time, without moving the row', async ({ page }) => {
  await story(page, 'page--queue');
  await page.locator('.q', { hasText: 'Store sessions in SQLite or Postgres?' }).click();
  const button = skip(page);
  await expect(button).toHaveAttribute('aria-keyshortcuts', skipAria());
  // The chip is decorative, so the label alone names the button.
  await expect(button).toHaveAccessibleName('Skip for now');
  await expect(chip(page)).toHaveText(skipChip());
  await expect(chip(page)).toHaveCSS('opacity', '0');
  // The page scrolls the card into view, so the box a hover is compared against is the one on screen.
  await button.scrollIntoViewIfNeeded();
  const box = await button.boundingBox();
  const row = await page.locator('.openui-buttons').first().boundingBox();
  const dismiss = await page.locator('.ib-titled').first().boundingBox();
  await button.hover();
  await expect(chip(page)).toHaveCSS('opacity', '1');
  expect(await button.boundingBox()).toEqual(box);
  expect(await page.locator('.openui-buttons').first().boundingBox()).toEqual(row);
  expect(await page.locator('.ib-titled').first().boundingBox()).toEqual(dismiss);
  await page.mouse.move(0, 0);
  await expect(chip(page)).toHaveCSS('opacity', '0');
  // A keyboard moves focus onto the button, which shows the chip and moves nothing either.
  await page.getByRole('button', { name: 'Send answer' }).focus();
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  await expect(chip(page)).toHaveCSS('opacity', '1');
  expect(await button.boundingBox()).toEqual(box);
  await page.keyboard.press('Shift+Tab');
  await expect(chip(page)).toHaveCSS('opacity', '0');
});

for (const [id, name] of [['cards--html-allowed', 'an HTML card'], ['cards--guidance-broadcast', 'a guidance proposal']]) {
  test(`the Skip for now button the page draws itself carries the key too, on ${name}`, async ({ page }) => {
    await story(page, id!);
    const button = skip(page);
    await expect(button).toHaveAttribute('aria-keyshortcuts', skipAria());
    await expect(button).toHaveAccessibleName('Skip for now');
    await expect(chip(page)).toHaveText(skipChip());
    await expect(chip(page)).toHaveCSS('opacity', '0');
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    await button.hover();
    await expect(chip(page)).toHaveCSS('opacity', '1');
    expect(await button.boundingBox()).toEqual(box);
  });
}

test('the key opens the next card in queue order, as the button does', async ({ page }) => {
  await inbox.agent.post({ id: 'key-1', agent: 's-key', title: 'Skip this one', priority: 'now', options: [{ id: 'o1', label: 'Yes' }] });
  await inbox.agent.post({ id: 'key-2', agent: 's-key', title: 'Land on this one', priority: 'soon', options: [{ id: 'o1', label: 'Yes' }] });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Skip this one' }).click();
  await expect(page.locator('.focus-card .card-title')).toHaveText('Skip this one');
  await page.keyboard.press('ControlOrMeta+Shift+Period');
  await expect(page.locator('.focus-card .card-title')).toHaveText('Land on this one');
});

test('the key does nothing in a field, or with a modifier outside the combination', async ({ page }) => {
  await inbox.agent.post({ id: 'guard-1', agent: 's-guard', title: 'A field holds the key', priority: 'now', options: [{ id: 'o1', label: 'Yes' }] });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'A field holds the key' }).click();
  const title = page.locator('.focus-card .card-title');
  await expect(title).toHaveText('A field holds the key');
  // Shift+Command+period in the comment field belongs to the field, which types its character.
  const comment = page.locator('.focus-card textarea').first();
  await comment.focus();
  await page.keyboard.press('ControlOrMeta+Shift+Period');
  await expect(title).toHaveText('A field holds the key');
  // Alt is no part of the combination, so the page leaves it to the browser.
  await page.locator('.focus-card .card-title').click();
  await page.keyboard.press('ControlOrMeta+Alt+Shift+Period');
  await expect(title).toHaveText('A field holds the key');
  // The key without Shift is focus mode's, which fills the screen with this card and skips nothing.
  await page.keyboard.press('ControlOrMeta+Period');
  await expect(page.locator('.focus-card .focus-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(title).toHaveText('A field holds the key');
});
