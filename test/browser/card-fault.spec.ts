// A card the page cannot draw takes no other card with it. The tests write each card straight into storage, as an inbox
// that checked less stored it.
import { expect, test, type Page } from '@playwright/test';
import type { Card } from '../../src/core/types.ts';
import { openDialog, startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

/** A card selected at load with these stored fields, and a second card behind it in the queue. */
async function stored(fields: Record<string, unknown>): Promise<void> {
  await inbox.agent.post({ id: 'good', agent: 's-good', title: 'Good card', text: 'All fine here.', priority: 'later' });
  await inbox.agent.post({ id: 'bad', agent: 's-bad', title: 'Bad card', text: 'Look.', recommendation: 'Say yes.', priority: 'now' });
  const store = inbox.server.inbox['store'];
  store.put('cards', 'bad', { ...store.get<Card>('cards', 'bad'), ...fields });
}

function pageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

const UNUSABLE: [string, unknown][] = [
  ['a text', 'Yes, No'],
  ['an object', { a: 1 }],
  ['a list with a null entry', [null, { label: 'Yes' }]],
  ['a list with an entry that has no label', [{ id: 'x' }]],
];

for (const [what, options] of UNUSABLE) {
  test(`a card whose options are ${what} draws without options, and searching and forwarding still work`, async ({ page }) => {
    const errors = pageErrors(page);
    await stored({ options });
    inbox.listen('s-other');
    await inbox.open(page);
    await expect(page.locator('.focus-card .card-title')).toHaveText('Bad card');
    await expect(page.locator('.focus-card')).toContainText('Say yes.');
    await expect(page.locator('.focus-card [role="radio"], .focus-card [role="checkbox"]')).toHaveCount(0);
    await expect(page.locator('.q', { hasText: 'Good card' })).toBeVisible();
    await page.getByRole('searchbox', { name: 'Search cards' }).fill('Look');
    await expect(page.locator('.q', { hasText: 'Bad card' })).toBeVisible();
    await page.getByRole('searchbox', { name: 'Search cards' }).fill('');
    await page.locator('.focus-card').getByRole('button', { name: 'Forward' }).click();
    const dialog = page.locator('.forward-dialog');
    await dialog.locator('input[value="s-other"]').check();
    const reply = page.waitForResponse((r) => r.url().endsWith('/v1/cards/bad/forward'));
    await dialog.getByRole('button', { name: 'Forward' }).click();
    // The copy goes and the dialog closes, or the dialog says why it did not. The page stays either way.
    if ((await reply).ok()) await expect(dialog).toHaveCount(0);
    else await expect(dialog).toContainText('The card did not go');
    await expect(page.locator('.q', { hasText: 'Good card' })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

// Questions that are not a list are a fault the options repair does not touch, so it reaches the boundary.
test('a card the page cannot draw says so in its place, leaves the other cards working, and can be dismissed', async ({ page }) => {
  const errors = pageErrors(page);
  await stored({ questions: 'kumquat' });
  await inbox.open(page);
  const pane = page.locator('.focus-card');
  await expect(pane).toContainText('The page couldn\'t draw this card.');
  await expect(pane.locator('.card-title')).toHaveText('Bad card');
  await expect(page.locator('.q', { hasText: 'Good card' })).toBeVisible();
  // Another card draws as usual, and coming back shows the line again.
  // A card the search cannot read is not found, and the others still are.
  const search = page.getByRole('searchbox', { name: 'Search cards' });
  await search.fill('card');
  await expect(page.locator('.q', { hasText: 'Good card' })).toBeVisible();
  await expect(page.locator('.q', { hasText: 'Bad card' })).toHaveCount(0);
  await search.fill('');
  await page.locator('.q', { hasText: 'Good card' }).click();
  await expect(pane).toContainText('All fine here.');
  await page.locator('.q', { hasText: 'Bad card' }).click();
  await expect(pane).toContainText('The page couldn\'t draw this card.');
  await pane.getByRole('button', { name: 'Dismiss' }).click();
  await expect.poll(async () => (await inbox.state()).states['bad']).toBe('closed');
  await expect(pane.locator('.card-title')).toHaveText('Good card');
  expect(errors).toEqual([]);
});

test('a card the page could not draw draws again at a new version', async ({ page }) => {
  await stored({ questions: 'kumquat' });
  await inbox.open(page);
  await expect(page.locator('.focus-card')).toContainText('The page couldn\'t draw this card.');
  await inbox.agent.post({ id: 'bad', agent: 's-bad', title: 'Bad card', text: 'Look again.', priority: 'now' });
  await expect(page.locator('.focus-card')).toContainText('Look again.');
});

test('a card with a body that the page cannot draw stays with the person, and nothing is sent to its agent', async ({ page }) => {
  const reports: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/draw-fault')) reports.push(r.url()); });
  await stored({ body: 'note = TextContent("A note.")', questions: 'kumquat' });
  await inbox.open(page);
  await expect(page.locator('.focus-card')).toContainText('The page couldn\'t draw this card.');
  // A report would go 300 ms after the fault, and would close the card.
  await page.waitForTimeout(1_000);
  expect(reports).toEqual([]);
  expect((await inbox.state()).states['bad']).toBe('open');
});

test('an earlier card the page cannot draw leaves the card that follows it in place', async ({ page }) => {
  await inbox.agent.post({ id: 'first', agent: 's-bad', title: 'First card', text: 'Look.', priority: 'now' });
  await inbox.server.inbox.answer('first', { values: {}, comment: 'Done.' });
  await inbox.agent.post({ id: 'next', agent: 's-bad', title: 'Next card', text: 'All fine here.', follows: 'first', priority: 'now' });
  const store = inbox.server.inbox['store'];
  store.put('cards', 'first', { ...store.get<Card>('cards', 'first'), questions: 'kumquat' });
  await inbox.open(page);
  await expect(page.locator('.focus-card .card-title')).toHaveText('Next card');
  await expect(page.locator('.focus-card')).toContainText('The page couldn\'t draw the card before this one.');
  await expect(page.locator('.focus-card')).toContainText('All fine here.');
  // The live question is still the person's to answer.
  await page.locator('.focus-card').getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.state()).answers['next']).toBeDefined();
  expect((await inbox.state()).states['next']).not.toBe('closed');
});
