// A card for another person on the whole page, on the stand-in inbox of the built stories: it waits in a section of its
// own, it takes no answer here, and a card another inbox sent says where it came from. Run `npm run storybook:build`
// first.
import { expect, test, type Page } from '@playwright/test';
import { serveStories } from './stories-server.ts';

let storybook: Awaited<ReturnType<typeof serveStories>> | undefined;
let base = '';

test.beforeAll(async () => {
  storybook = await serveStories();
  base = storybook.base;
});
test.afterAll(() => { storybook?.close(); });

const story = (page: Page, id: string) => page.goto(`${base}/iframe.html?id=${id}&viewMode=story`);

test('a card that went to another person waits in its own section, and takes no answer here', async ({ page }) => {
  await story(page, 'page--another-person');
  const heading = page.locator('h3.fold-heading', { hasText: 'Waiting on someone else' });
  await expect(heading).toBeVisible();
  await page.locator('.q', { hasText: 'Ship the release?' }).click();
  await expect(page.locator('.note.relayed', { hasText: 'Waiting for Alice' })).toBeVisible();
  // The card has no form: the person it waits on answers it on their own inbox.
  await expect(page.locator('textarea')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send answer' })).toHaveCount(0);
});

test('a card that went out keeps no answer form once the other person answered, and names them', async ({ page }) => {
  await story(page, 'page--another-person');
  await page.locator('.q', { hasText: 'Rotate the staging key?' }).click();
  await expect(page.locator('.note.ok', { hasText: "Alice's answer" })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send answer' })).toHaveCount(0);
});

test('a card another inbox sent says who sent it and where it is answered', async ({ page }) => {
  await story(page, 'page--another-person');
  await page.locator('.q', { hasText: 'Approve the Friday deploy' }).click();
  await expect(page.locator('.note.relayed', { hasText: "Sent by the release agent from Alice's inbox" })).toBeVisible();
  // This person answers it here, so the form is present.
  await expect(page.getByRole('button', { name: 'Send answer' })).toBeVisible();
});
