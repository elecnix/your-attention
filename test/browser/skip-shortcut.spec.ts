// Skip for now carries the key that skips the open card: a chip beside its label while the pointer rests on the button or
// the keyboard focuses it, which moves nothing, and the key itself, which opens the next card and leaves a field alone.
// Run `npm run storybook:build` first, for the stories of a card the page draws.
import { expect, test, type Page } from '@playwright/test';
import { skipAria, skipChip } from '../../web/shortcuts.js';
import { startInbox } from './inbox.ts';
import { serveStories } from './stories-server.ts';

let storybook: Awaited<ReturnType<typeof serveStories>> | undefined;
let base = '';

test.beforeAll(async () => {
  storybook = await serveStories();
  base = storybook.base;
});
test.afterAll(() => { storybook?.close(); });

const story = (page: Page, id: string) => page.goto(`${base}/iframe.html?id=${id}&viewMode=story`);
/** Whether the browser drawing the page is a Mac, read in that browser rather than in this process. */
const macOn = (page: Page) => page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent));
/** The chip of the button with this name, and the button itself. */
const skip = (page: Page) => page.getByRole('button', { name: 'Skip for now' });
const chip = (page: Page) => page.locator('.key-chip');

test('the Skip for now chip shows on hover and on keyboard focus, and at no other time, without moving the row', async ({ page }) => {
  await story(page, 'page--queue');
  await page.locator('.q', { hasText: 'Store sessions in SQLite or Postgres?' }).click();
  const button = skip(page);
  const mac = await macOn(page);
  await expect(button).toHaveAttribute('aria-keyshortcuts', skipAria(mac));
  // The chip is decorative, so the label alone names the button.
  await expect(button).toHaveAccessibleName('Skip for now');
  await expect(chip(page)).toHaveText(skipChip(mac));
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
    const mac = await macOn(page);
    await expect(button).toHaveAttribute('aria-keyshortcuts', skipAria(mac));
    await expect(button).toHaveAccessibleName('Skip for now');
    await expect(chip(page)).toHaveText(skipChip(mac));
    await expect(chip(page)).toHaveCSS('opacity', '0');
    await button.scrollIntoViewIfNeeded();
    const box = await button.boundingBox();
    await button.hover();
    await expect(chip(page)).toHaveCSS('opacity', '1');
    expect(await button.boundingBox()).toEqual(box);
  });
}

test('the key does nothing on the lock screen, where no card waits', async ({ page }) => {
  const inbox = await startInbox();
  try {
    await inbox.server.inbox.pin.set('2468');
    await inbox.agent.post({ id: 'lock-1', agent: 's-lock', title: 'Locked on this one', priority: 'now', options: [{ id: 'o1', label: 'Yes' }] });
    await inbox.agent.post({ id: 'lock-2', agent: 's-lock', title: 'Not this one', priority: 'soon', options: [{ id: 'o1', label: 'Yes' }] });
    await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);
    await page.getByLabel('PIN').fill('2468');
    await page.getByRole('button', { name: 'Unlock' }).click();
    await page.locator('.bar .pill.on').waitFor();
    await page.locator('.q', { hasText: 'Locked on this one' }).click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Locked on this one');
    // The lock screen holds no card, so the key keeps the address on the card the person left.
    const address = page.url();
    await page.getByRole('button', { name: 'Lock this tab' }).click();
    await expect(page.getByRole('heading', { name: 'Unlock your inbox' })).toBeVisible();
    // The PIN field keeps the key for itself, so the lock screen's background is where the page must refuse it.
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined));
    await page.keyboard.press('ControlOrMeta+Shift+Period');
    expect(page.url()).toBe(address);
    await page.getByLabel('PIN').fill('2468');
    await page.getByRole('button', { name: 'Unlock' }).click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Locked on this one');
  } finally {
    inbox.server.inbox.pin.clear();
    await inbox.close();
  }
});

test('the key opens the next card, and leaves a field, an extra modifier and focus mode alone', async ({ page }) => {
  const inbox = await startInbox();
  try {
    await inbox.agent.post({ id: 'key-1', agent: 's-key', title: 'Skip this one', priority: 'now', options: [{ id: 'o1', label: 'Yes' }] });
    await inbox.agent.post({ id: 'key-2', agent: 's-key', title: 'Land on this one', priority: 'soon', options: [{ id: 'o1', label: 'Yes' }] });
    await inbox.open(page);
    await page.locator('.q', { hasText: 'Skip this one' }).click();
    const title = page.locator('.focus-card .card-title');
    await expect(title).toHaveText('Skip this one');
    // The key itself opens the next card in queue order, as the button does.
    await page.keyboard.press('ControlOrMeta+Shift+Period');
    await expect(title).toHaveText('Land on this one');
    // A German layout types a colon on Shift+period, and the place of the key finds it there too.
    await page.evaluate(() => {
      const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: ':', code: 'Period', shiftKey: true, ctrlKey: !mac, metaKey: mac, bubbles: true }));
    });
    await expect(title).toHaveText('Skip this one');
    // Shift+Command+period in the comment field belongs to the field, which types its character.
    await page.locator('.q', { hasText: 'Skip this one' }).click();
    await expect(title).toHaveText('Skip this one');
    const comment = page.locator('.focus-card textarea').first();
    await comment.focus();
    await page.keyboard.press('ControlOrMeta+Shift+Period');
    await expect(title).toHaveText('Skip this one');
    // Alt is no part of the combination, so the page leaves the key to the browser.
    await page.locator('.focus-card .card-title').click();
    await page.keyboard.press('ControlOrMeta+Alt+Shift+Period');
    await expect(title).toHaveText('Skip this one');
    // The key without Shift is focus mode's, which fills the screen with this card and skips nothing.
    await page.keyboard.press('ControlOrMeta+Period');
    await expect(page.locator('.focus-card .focus-toggle')).toHaveAttribute('aria-pressed', 'true');
    await expect(title).toHaveText('Skip this one');
  } finally {
    await inbox.close();
  }
});
