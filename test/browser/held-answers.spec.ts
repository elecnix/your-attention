// An answer no session will read stays in the outbox with the not-connected icon and a tip that says who can still take
// it, and the broom on Sent clears it with the read and closed cards (issue #625).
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

/** A card whose run retired with no agent above it, answered, so no session will read the answer. */
async function heldCard(id: string, title: string, series?: string): Promise<void> {
  await inbox.agent.post({ id, agent: `claude:${id}`, title, text: 'The daily report found three slow jobs.', ...(series ? { series } : {}), origin: { name: 'friction-report', harness: 'claude-code' } });
  inbox.server.inbox.reassign(owner, id, { to: null, why: 'the run ended' });
  await inbox.server.inbox.answer(id, { comment: 'The slow CI one first.' });
}

test('an answer nobody will read shows the not-connected icon in the outbox, and the broom clears it', async ({ page }) => {
  await heldCard('held-series', 'Which finding first?', 'friction-report');
  await heldCard('held-plain', 'Rotate the staging key?');
  await inbox.agent.post({ id: 'done-one', agent: 'claude:done', title: 'Merged already' });
  await inbox.agent.close('done-one', 'retracted', 'Not needed.');
  await inbox.open(page);

  const row = page.locator('.q', { hasText: 'Which finding first?' });
  await expect(row.locator('.ico.s')).toHaveAttribute('data-tip', 'No session is waiting for this answer. A later run of its series or a claim can still take it.');
  await expect(page.locator('.q', { hasText: 'Rotate the staging key?' }).locator('.ico.s')).toHaveAttribute('data-tip', 'No session is waiting for this answer.');

  const broom = page.locator('.queue h3', { has: page.locator('.fold-name', { hasText: /^Sent$/ }) }).locator('.clear-sent');
  await expect(broom).toHaveAttribute('data-tip', 'Clear 1 read or closed card and 2 answers nobody will read');
  await shots(page, 'held-outbox', row.locator('.ico.s'));
  await shots(page, 'broom', broom);
  await broom.click();
  await expect(page.locator('.q', { hasText: 'Which finding first?' })).toHaveCount(0);
  await expect(page.locator('.q', { hasText: 'Merged already' })).toHaveCount(0);
  const cleared = (await (await page.request.get(new URL('v1/cards/held-series', page.url()).href)).json()) as { card: { closed?: { kind: string; outcome: string } } };
  expect(cleared.card.closed).toMatchObject({ kind: 'cleared', outcome: 'no session read the answer' });
});
