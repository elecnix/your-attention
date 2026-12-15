// The preview of a pull request, an issue or a Linear ticket beside its link, on hover and on keyboard focus, at laptop
// width in the dark theme. The answers come from a stand-in machine client.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { PreviewClient, PreviewKind } from '../../src/core/previews.ts';
import { startInbox, type TestInbox } from './inbox.ts';

const PULL = 'https://github.com/octo/site/pull/12';
const ISSUE = 'https://github.com/octo/site/issues/7';
const TICKET = 'https://linear.app/octo/issue/ENG-123/fix-the-form';
const NAMED = 'https://github.com/octo/site/pull/13';
const HOUR = 3_600_000;

let kinds: PreviewKind[] = ['github', 'linear'];
let title = 'Keep the text a form loses';
/** Holds each read while set, so a test sees what the page shows before the fresh answer. */
let held: Promise<void> | undefined;
const asked: string[][] = [];
const answers = (): Record<string, unknown> => ({
  [PULL]: { kind: 'pull', repository: 'octo/site', number: 12, title, state: 'open', author: 'mona', base: 'main', head: 'keep-form-text', checks: { state: 'failing', passed: 8, failed: 1, pending: 2 }, review: 'changes requested', updated: Date.now() - 3 * HOUR },
  [ISSUE]: { kind: 'issue', repository: 'octo/site', number: 7, title: 'The form loses text on reload', state: 'closed', author: 'hubot', labels: ['bug', 'ready'], assignees: ['mona'], comments: 4, updated: Date.now() - 26 * HOUR },
  [TICKET]: { kind: 'linear', identifier: 'ENG-123', title: 'Save drafts of the form', state: 'In Progress', assignee: 'Mona Lisa', priority: 'High', updated: Date.now() - HOUR },
});
const client: PreviewClient = {
  kinds: () => kinds,
  read: async (links) => {
    await held;
    asked.push(links);
    const all = answers();
    return Object.fromEntries(links.filter((l) => l in all).map((l) => [l, all[l]]));
  },
};

let inbox: TestInbox;
test.beforeAll(async () => {
  inbox = await startInbox({ previews: client });
  await inbox.agent.post({
    id: 'previews', agent: 's-previews', title: 'Ship the form fix?', priority: 'now', pullRequests: { owner: 'octo', repo: 'site', number: 13 },
    text: `Decide whether to ship [the form fix](${PULL}).\n\nIt closes [the reload bug](${ISSUE}) and part of [the drafts ticket](${TICKET}).\n\nThe [site](https://example.com/) is unchanged.`,
  });
});
test.afterAll(async () => { await inbox.close(); });
test.beforeEach(() => { kinds = ['github', 'linear']; title = 'Keep the text a form loses'; held = undefined; asked.length = 0; inbox.server.inbox.previews.clear(); });
test.use({ viewport: { width: 1280, height: 800 }, colorScheme: 'dark' });

const popover = (page: Page) => page.locator('.link-preview');
const link = (page: Page, name: string) => page.locator('main').getByRole('link', { name });
const away = (page: Page) => page.mouse.move(5, 795);
const shot = async (page: Page, name: string) => {
  const dir = path.join('test-results', 'link-previews');
  fs.mkdirSync(dir, { recursive: true });
  await page.locator('main').screenshot({ path: path.join(dir, `${name}.png`) });
};
/** Open the card, and wait until the page has the preview of each of its links. */
async function openCard(page: Page) {
  const read = page.waitForResponse((r) => r.url().endsWith('/v1/previews'));
  await inbox.openCard(page, 'Ship the form fix?');
  await read;
}

test('a card open reads its links and the pull requests it names, before any hover', async ({ page }) => {
  await openCard(page);
  await expect.poll(() => asked.flat().sort()).toEqual([ISSUE, NAMED, PULL, TICKET].sort());
});

test('hover shows the prefetched preview, then replaces it in place when the fresh answer differs', async ({ page }) => {
  await openCard(page);
  await shot(page, 'pull-before');
  let release = () => {};
  held = new Promise((r) => { release = r; });
  title = 'Keep the text a form loses, again';
  inbox.server.inbox.previews.clear();
  await link(page, 'the form fix').hover();
  // The fresh read is held, so only the prefetched answer can be on screen.
  await expect(popover(page)).toContainText('Keep the text a form loses');
  await expect(popover(page)).not.toContainText('again');
  const drawn = await popover(page).elementHandle();
  release();
  await expect(popover(page)).toContainText('Keep the text a form loses, again');
  // The page draws all its text light, so the title has to hold its own weight against that rule.
  await expect(popover(page).locator('.link-preview-title')).toHaveCSS('font-weight', '600');
  expect(await drawn!.evaluate((e) => e.isConnected)).toBe(true);
  for (const text of ['octo/site', '#12', 'open', 'by mona', 'keep-form-text → main', 'checks failing: 8 passed, 1 failed, 2 pending', 'review: changes requested', 'updated 3 h ago']) await expect(popover(page)).toContainText(text);
  await shot(page, 'pull-after');
  await away(page);
  await expect(popover(page)).toHaveCount(0);
});

test('an issue and a ticket each show their fields, and the preview stays while the pointer is on it', async ({ page }) => {
  await openCard(page);
  await shot(page, 'issue-before');
  await link(page, 'the reload bug').hover();
  for (const text of ['octo/site', '#7', 'closed', 'by hubot', 'assigned to mona', 'bug', 'ready', '4 comments']) await expect(popover(page)).toContainText(text);
  await popover(page).hover();
  await page.waitForTimeout(400);
  await expect(popover(page)).toBeVisible();
  await shot(page, 'issue-after');
  await away(page);
  await expect(popover(page)).toHaveCount(0);
  await shot(page, 'linear-before');
  await link(page, 'the drafts ticket').hover();
  for (const text of ['ENG-123', 'In Progress', 'assigned to Mona Lisa', 'High']) await expect(popover(page)).toContainText(text);
  await shot(page, 'linear-after');
});

test('keyboard focus shows the preview, Tab reaches its links, and Escape closes it and nothing else', async ({ page }) => {
  await openCard(page);
  const fix = link(page, 'the form fix');
  await fix.focus();
  // A focus that the script moves shows as visible after a key, as a person's does.
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(fix).toBeFocused();
  await expect(popover(page)).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(popover(page).getByRole('link', { name: 'octo/site' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(popover(page)).toHaveCount(0);
  await expect(fix).toBeFocused();
  await expect(page.locator('.card-title')).toHaveText('Ship the form fix?');
});

test('a link of a kind with no client opens as a link, without a preview', async ({ page }) => {
  kinds = ['github'];
  await openCard(page);
  const ticket = link(page, 'the drafts ticket');
  await ticket.hover();
  await page.waitForTimeout(700);
  await expect(popover(page)).toHaveCount(0);
  await expect(ticket).toHaveAttribute('href', TICKET);
  await expect(ticket).toHaveAttribute('target', '_blank');
});
