// A card that answers the inbox's ask that a session post one reads differently from a card the session chose to send, and
// it sorts below every card the session chose, whatever their priorities: the person never asked for it.
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => {
  inbox = await startInbox();
  // The chosen card is the least urgent level and the asked one the most urgent, so only the mark can put the asked card last.
  await inbox.agent.post({ id: 'ask-chosen', agent: 's-ask', title: 'Ship the fix?', priority: 'later', text: 'The session chose to ask this one.' });
  await inbox.agent.post({ id: 'ask-asked', agent: 's-ask', title: 'Anything to report?', priority: 'now', text: 'The inbox asked the session for a card, and this one answers.', asked: true });
});
test.afterAll(async () => { await inbox.close(); });

test('the asked card carries the mark and lists below the chosen one, whatever their priorities', async ({ page }) => {
  await inbox.open(page);
  const chosen = page.locator('.queue .q', { hasText: 'Ship the fix?' });
  const asked = page.locator('.queue .q', { hasText: 'Anything to report?' });

  // The chosen card has no mark, and the asked card says why it is there.
  await expect(chosen.locator('.asked')).toHaveCount(0);
  await expect(asked.locator('.asked')).toHaveText('Asked for');
  await expect(asked.locator('.asked')).toHaveAttribute('title', /asked this session for a card, and this one answers/);

  // The chosen card is the lowest priority and arrives first, so it still comes first in the queue.
  expect(await page.locator('.queue .q .t-title').allInnerTexts()).toEqual(['Ship the fix?', 'Anything to report?']);

  // The card itself carries the same chip, beside its priority.
  await asked.click();
  const meta = page.locator('.focus-card .meta');
  await expect(meta.locator('.asked')).toHaveText('Asked for');
  await expect(meta.locator('.asked')).toHaveAttribute('title', /asked this session for a card, and this one answers/);
  await expect(meta.locator('.prio')).toHaveCount(1);

  // A card the session chose to send carries no mark on its header either.
  await chosen.click();
  await expect(page.locator('.focus-card .card-title')).toHaveText('Ship the fix?');
  await expect(page.locator('.focus-card .meta .asked')).toHaveCount(0);
});
