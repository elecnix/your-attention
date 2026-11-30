// A card whose agent has no connection: the page says that once, as what the inbox knows, and never claims the
// session is gone or offline, since the inbox cannot see the session itself.
import { expect, test } from '@playwright/test';
import type { Answer, Card } from '../../src/core/types.ts';
import type { Storage } from '../../src/core/storage.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

test('an orphaned card shows exactly one disconnected notice, and its list icon keeps the hover text', async ({ page }) => {
  await inbox.agent.post({ id: 'gone', agent: 'claude:quiet', title: 'Merge the release?', text: 'The build is green.' });
  // Two hours pass with no connection from that session, so the inbox reads the card as orphaned.
  const store = (inbox.server.inbox as unknown as { store: Storage }).store;
  const card = store.get<Card>('cards', 'gone')!;
  const old = Date.now() - 2 * 60 * 60 * 1000;
  store.put('cards', 'gone', { ...card, createdAt: old, updatedAt: old });
  await inbox.open(page);
  await expect(page.locator('.q .ico.s.orphaned').first()).toHaveAttribute('data-tip', 'not connected');
  await page.locator('.q', { hasText: 'Merge the release?' }).click();

  const focus = page.locator('.focus-card');
  const notice = focus.locator('.pill.off');
  await expect(notice).toHaveCount(1);
  await expect(notice).toHaveText('Not connected: no session is coming back for this card, so the answer is kept for whichever session takes the card');
  // That pill is the whole notice: no state label beside it, and neither old wording anywhere on the card.
  await expect(focus.locator('.status.warn')).toHaveCount(0);
  await expect(focus).not.toContainText('its agent is gone');
  await expect(focus).not.toContainText('offline');
});

test('an answer to an orphaned card says the inbox keeps it for whichever session takes the card', async ({ page }) => {
  await inbox.agent.post({ id: 'held', agent: 'claude:quiet', title: 'Deploy the fix?', text: 'The suite is green.' });
  inbox.backdate('held', Date.now() - 2 * 60 * 60 * 1000);
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Deploy the fix?' }).click();
  const focus = page.locator('.focus-card');
  await expect(focus.locator('.pill.off')).toHaveText('Not connected: no session is coming back for this card, so the answer is kept for whichever session takes the card');
  await focus.locator('textarea').fill('Yes, deploy it.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  // The card answered, so it leaves the queue for the outbox, and the answer is held rather than delivered.
  await expect.poll(async () => (await inbox.state()).states['held']).toBe('answered');
  await page.goto(`${inbox.server.url}/#card=held`);
  await page.reload();
  const kept = 'No session will take this answer: its session has not been connected for an hour, so the inbox keeps the answer for whichever session takes the card.';
  await expect(page.locator('.focus-card .note').filter({ hasText: kept })).toHaveCount(1);
  await expect(page.locator('.focus-card .ico.s.delivered')).toHaveAttribute('data-tip', kept);
  // The pill above the card carries the same fact, never the reconnect it cannot promise.
  await expect(page.locator('.focus-card .pill.off')).toHaveText('Not connected: no session is coming back for this card, so the answer is kept for whichever session takes the card');
  // An agent still finds the answer in the dead-letter list, and a claim hands it on.
  const waiting = await (await fetch(`${inbox.server.url}/v1/dead-letters`, { headers: { authorization: `Bearer ${inbox.server.ownerToken}` } })).json() as { card: Card; answer: Answer }[];
  expect(waiting.find((d) => d.card.id === 'held')?.answer.held?.why).toBe(kept);
});
