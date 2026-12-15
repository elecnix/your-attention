// An answer the inbox did not take leaves the card waiting with what the person typed, and says what to quote.
import { expect, test } from '@playwright/test';
import type { Storage } from '../../src/core/storage.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

test('a failed answer shows its reference and keeps the draft until the inbox takes it', async ({ page }) => {
  await inbox.agent.post({ id: 'fails', agent: 's-fail', title: 'What next?', text: 'See file:///home/u/report.html' });
  const store = (inbox.server.inbox as unknown as { store: Storage }).store;
  const put = store.put.bind(store);
  store.put = (collection, id, value) => {
    if (collection === 'answers') throw new Error('a storage call failed, for a test');
    put(collection, id, value);
  };
  await inbox.openCard(page, 'What next?');
  await page.locator('textarea').fill('Keep going.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  const alert = page.getByRole('alert');
  await expect(alert).toContainText(/the inbox failed and logged it as [\w-]{8}\. Try again in a moment/);
  await expect(alert).not.toContainText('storage call');
  await page.reload();
  await expect(page.locator('textarea')).toHaveValue('Keep going.');

  // A request that gets no reply at all brings the card back too.
  store.put = put;
  await page.route('**/v1/cards/fails/answer', (route) => route.abort());
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.getByRole('alert')).toContainText('the inbox did not answer. Try again in a moment');
  await expect(page.locator('textarea')).toHaveValue('Keep going.');

  await page.unroute('**/v1/cards/fails/answer');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.detail('fails')).answer?.comment).toBe('Keep going.');
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes('draft:fails')))).toEqual([]);
});
