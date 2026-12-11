// The new label marks a card that arrived and still waits for the person. Sending the answer ends the wait, so the row
// loses the label at the click, without a reload, though the person never clicked the row.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

const row = (page: Page, title: string) => page.locator('.queue .q', { hasText: title });
const heading = (page: Page, name: string) => page.locator('.queue h3', { hasText: name });
const post = (id: string, title: string, priority: string, topic: string) =>
  inbox.agent.post({ id, agent: 's-fresh', title, priority, tags: { topic } });

test('a new card loses its new label when the person answers it', async ({ page }) => {
  await post('np-a', 'The card answered first', 'now', 'billing');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'The card answered first' }).click();
  await post('np-b', 'A card that arrives new', 'soon', 'billing');
  await expect(row(page, 'A card that arrives new').locator('.new')).toHaveText('new');
  // The answer to the card before it opens this one, so the person never clicked its row.
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.locator('.card-title')).toHaveText('A card that arrives new');
  await expect(row(page, 'A card that arrives new').locator('.new')).toHaveText('new');
  // The label leaves at the click, before the inbox's state catches up and without a reload.
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(row(page, 'A card that arrives new').locator('.new')).toHaveCount(0);
  await expect.poll(async () => (await inbox.state()).states['np-b']).not.toBe('open');
  await expect(row(page, 'A card that arrives new').locator('.new')).toHaveCount(0);
});

test('a collapsed group loses its new label when the person answers the card', async ({ page }) => {
  await post('np-c', 'A card that folds first', 'now', 'billing');
  await inbox.open(page);
  await page.locator('.group-by select').selectOption('tag:topic');
  await page.locator('.q', { hasText: 'A card that folds first' }).click();
  await page.locator('.queue h3', { hasText: 'billing' }).locator('button.fold').click();
  // A card that arrives in the collapsed group marks its heading.
  await post('np-d', 'A card that folds in new', 'soon', 'billing');
  await expect(heading(page, 'billing').locator('.new')).toHaveText('new');
  await expect(row(page, 'A card that folds in new')).toHaveCount(0);
  // Opening the group moves the label from its heading back to its card.
  await heading(page, 'billing').locator('button.fold').click();
  await expect(heading(page, 'billing').locator('.new')).toHaveCount(0);
  await expect(row(page, 'A card that folds in new').locator('.new')).toHaveText('new');
  // The answer to the first card opens this one, which keeps the label until it is answered.
  await page.locator('.q', { hasText: 'A card that folds first' }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.locator('.card-title')).toHaveText('A card that folds in new');
  await expect(row(page, 'A card that folds in new').locator('.new')).toHaveText('new');
  // The label leaves at the click, and the heading claims no card that no longer waits.
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(row(page, 'A card that folds in new').locator('.new')).toHaveCount(0);
  // The answered card left the group for Sent, so no heading claims it.
  await expect.poll(async () => (await inbox.state()).states['np-d']).not.toBe('open');
  await expect(page.locator('.queue h3 .new')).toHaveCount(0);
});
