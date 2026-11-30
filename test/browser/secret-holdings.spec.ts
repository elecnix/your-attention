// The secrets an agent holds, listed at the end of a card: the rows with when each arrived, the card it came from and
// its deadline; the checkbox that takes one back with the answer; the same list read-only on a card already answered,
// whose Forget button ends the record on the spot; a card whose agent holds nothing drawing nothing at all; and the line
// above the form that names the record a value sent there would replace.
// Run `npm run storybook:build` first.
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
/** Open the stand-in inbox's card of that title from the queue. */
const openCard = (page: Page, title: string) => page.locator('.q', { hasText: title }).click();
const rows = (page: Page) => page.locator('fieldset.secret-holdings > .holding-row');
/** The body the page posted to the stand-in inbox, for the request whose path ends with `end`. */
async function posted(page: Page, end: string): Promise<Record<string, unknown>> {
  await expect.poll(() => page.evaluate((e) => ((window as unknown as { __posted?: { path: string }[] }).__posted ?? []).some((p) => p.path.endsWith(e)), end)).toBe(true);
  const all = await page.evaluate(() => (window as unknown as { __posted: { path: string; body: Record<string, unknown> }[] }).__posted);
  return all.find((p) => p.path.endsWith(end))!.body;
}
const take = (page: Page, name: string) => page.getByRole('checkbox', { name: `Keep ${name}: uncheck to take it back with your answer` });

test('a card lists the secrets its agent holds, with when each arrived, the card it came from, its deadline and its source', async ({ page }) => {
  await story(page, 'page--secret-holdings-card');
  await openCard(page, 'Deploy the new build?');
  const section = page.locator('fieldset.secret-holdings');
  await expect(section.getByText('Secrets this agent holds')).toBeVisible();
  await expect(rows(page)).toHaveCount(2);
  const held = rows(page).filter({ hasText: 'OLLAMA_API_KEY' });
  // The card this one came from is not in the queue, so the row names its card by id; the other names the card on screen.
  await expect(held).toContainText('received 3 d ago, from "setup"');
  await expect(held).toContainText('until ');
  await expect(held).toContainText('from age on laptop');
  await expect(rows(page).filter({ hasText: 'DATABASE_URL' })).toContainText('received 2 h ago, from "Deploy the new build?"');
  // Every row starts checked: the person keeps the secret unless they take it back.
  await expect(take(page, 'OLLAMA_API_KEY')).toBeChecked();
  await expect(take(page, 'DATABASE_URL')).toBeChecked();
});

test('says above the form which record a value sent here would replace, and says it only where a name is already held', async ({ page }) => {
  await story(page, 'page--secret-replaces-card');
  await openCard(page, 'Passphrase for the openrouter management key?');
  const note = page.locator('.focus-card .note', { hasText: 'The agent already holds VAULT_PASSPHRASE' });
  await expect(note).toBeVisible();
  await expect(note).toContainText('from "Passphrase for the terraform apply?"');
  await expect(note).toContainText('until ');
  await expect(note).toContainText('A value you send here replaces it.');
  // A field whose name no record holds draws the note nowhere.
  await expect(page.locator('.focus-card .note', { hasText: 'The agent already holds OPENAI_API_KEY' })).toHaveCount(0);
});

test('unchecking a secret sends its id as revokeSecrets with the answer, and leaves the rest of the answer alone', async ({ page }) => {
  await story(page, 'page--secret-holdings-card');
  await openCard(page, 'Deploy the new build?');
  await take(page, 'OLLAMA_API_KEY').uncheck();
  await expect(take(page, 'OLLAMA_API_KEY')).not.toBeChecked();
  // Nothing is revoked on the click itself: the page posts no answer, and no revocation of its own.
  const posted0 = await page.evaluate(() => (window as unknown as { __posted?: { path: string }[] }).__posted ?? []);
  expect(posted0.filter((p) => /\/(?:answer|revoke)$|\/v1\/secrets\//.test(p.path))).toEqual([]);
  await page.getByRole('button', { name: 'Send answer' }).click();
  const body = await posted(page, '/answer');
  expect(body['revokeSecrets']).toEqual(['held-1']);
  expect(body['version']).toBe(1);
});

test('a card whose agent holds nothing draws no such list', async ({ page }) => {
  await story(page, 'page--secret-holdings-card');
  await openCard(page, 'Rename the retry flag?');
  await expect(page.locator('.focus-card h2.card-title')).toHaveText('Rename the retry flag?');
  await expect(page.locator('fieldset.secret-holdings')).toHaveCount(0);
});

test('a card already answered lists the secrets read-only, and Forget ends the record there', async ({ page }) => {
  await story(page, 'page--secret-holdings-answered-card');
  await openCard(page, 'Deploy the new build?');
  await expect(rows(page)).toHaveCount(2);
  // An answered card takes no answer to carry a revocation, so the rows carry no checkbox and end on a click instead.
  await expect(page.locator('fieldset.secret-holdings input')).toHaveCount(0);
  await page.getByRole('button', { name: 'Forget OLLAMA_API_KEY' }).click();
  await posted(page, '/v1/secrets/held-1');
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByText('OLLAMA_API_KEY')).toHaveCount(0);
});
