// The messages the person sent sit in the Outbox until a session acknowledges them. One whose target has gone shows the
// not-connected icon, and one the owner marks handled moves to Sent with the outcome under it (issue #625).
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

const owner = { token: 'owner', role: 'owner' as const };
// Set SHOTS to a folder to keep a dark picture of the page on a desktop and on a phone, for the pull request.
async function shots(page: Page, name: string, hover: Locator): Promise<void> {
  const dir = process.env['SHOTS'];
  if (!dir) return;
  await page.emulateMedia({ colorScheme: 'dark' });
  for (const [size, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
    await page.setViewportSize(viewport);
    await hover.scrollIntoViewIfNeeded();
    await hover.hover();
    await page.screenshot({ path: `${dir}/${name}-${size}.png` });
  }
  await page.setViewportSize({ width: 1280, height: 720 });
}

test('a message nobody will read shows in the Outbox, and a handled one moves to Sent with its outcome', async ({ page }) => {
  const core = inbox.server.inbox;
  // run-1 of the friction-report series left two hours ago, so no session will read what the person sends it.
  (core as unknown as { store: { put: (t: string, k: string, v: unknown) => void } }).store.put('presence', 'run-1', { agent: 'run-1', online: false, lastSeen: Date.now() - 2 * 60 * 60 * 1000, series: 'friction-report' });
  const held = await core.sendCard(owner, { agent: 'run-1', text: 'Rerun the report with the new filter' });
  const handled = await core.sendCard(owner, { agent: 'run-1', text: 'Drop the flaky job from the list' });
  await core.sendCard(owner, { agent: 'docs-beta', text: 'Read the new style guide' });
  core.outboxHandle(owner, handled.id, { outcome: 'Dropped it myself.' });
  await inbox.open(page);

  const outbox = page.locator('.queue h3', { has: page.locator('.fold-name', { hasText: /^Outbox$/ }) });
  await expect(outbox.locator('.fold')).toHaveAttribute('data-tip', 'Answered or sent, not read by the agent yet');
  const row = page.locator(`.q[data-message="${held.id}"]`);
  await expect(row).toContainText('To run-1');
  await expect(row.locator('.ico.s')).toHaveAttribute('data-tip', 'No session is waiting for this message. A later run of its series can still take it.');
  await expect(page.locator('.q.message', { hasText: 'Read the new style guide' }).locator('.ico.s')).toHaveAttribute('data-tip', 'Waiting for docs-beta to connect');

  const done = page.locator(`.q[data-message="${handled.id}"]`);
  await expect(done.locator('.handled')).toHaveText('Cleared: Dropped it myself.');
  await expect(done).toHaveClass(/dim/);
  const broom = page.locator('.queue h3', { has: page.locator('.fold-name', { hasText: /^Sent$/ }) }).locator('.clear-sent');
  await expect(broom).toHaveAttribute('data-tip', 'Clear 1 forwarded or handled message and 1 message nobody will read');
  await shots(page, 'outbox-message', row.locator('.ico.s'));
  await shots(page, 'sent-handled', done);
  await broom.click();
  await expect(page.locator(`.q[data-message="${held.id}"]`)).toHaveCount(0);
  await expect(page.locator(`.q[data-message="${handled.id}"]`)).toHaveCount(0);
  await expect(page.locator('.q.message', { hasText: 'Read the new style guide' })).toBeVisible();
});

test('a card the owner forwarded from the outbox shows the forward glyph in Sent, as a forwarded message does', async ({ page }) => {
  const core = inbox.server.inbox;
  await inbox.agent.post({ id: 'fwd-card', agent: 'claude:fwd-run', title: 'Which filter for the nightly report?' });
  await core.answer('fwd-card', { comment: 'The CI one.' });
  await core.outboxForward(owner, 'fwd-card', { to: 'first-mate' });
  await inbox.open(page);
  const row = page.locator('.q', { hasText: 'Which filter for the nightly report?' }).filter({ has: page.locator('.handled') });
  await expect(row.locator('.handled')).toHaveText('Forwarded to first-mate');
  // The forward glyph, not the circle a kind without an icon falls back to.
  const drawn = await row.locator('.ico.s svg path').evaluateAll((ps) => ps.map((p) => p.getAttribute('d')));
  expect(drawn).toEqual(['m15 17 5-5-5-5', 'M4 18v-2a4 4 0 0 1 4-4h12']);
});
