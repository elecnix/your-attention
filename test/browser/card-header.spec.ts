// The open card's header, in three rows: the card's state with one group of icons for what the person can do with the
// card, then who sent it, then the card's own tags. Open session, Forward and Hand over are icons beside the focus toggle,
// each with a name, a tooltip on hover and on focus, and a target a thumb can hit on a phone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { devices, expect, test, type Locator, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
// A stand-in for herdr that records each command it gets, so a click on Open session shows the pane it focused.
let calls: string;
const focused = (): string[] => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []);
test.beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-herdr-'));
  calls = path.join(dir, 'calls');
  const bin = path.join(dir, 'herdr');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${calls}'\necho '{}'\n`, { mode: 0o755 });
  process.env['HERDR_BIN_PATH'] = bin;
});
test.beforeEach(async () => {
  fs.rmSync(calls, { force: true });
  inbox = await startInbox();
});
test.afterEach(async () => { await inbox.close(); });

// Set SHOTS to a folder to keep a picture of each header, for the pull request.
const shot = (page: Page, name: string) => process.env['SHOTS'] ? page.locator('.focus-card').screenshot({ path: `${process.env['SHOTS']}/${name}.png` }) : undefined;

const ORIGIN = { harness: 'claude-code', session: 's-full', name: 'main-9c', handle: 'cc-keen-serval-92', host: 'hawthorne', cwd: '/home/someone/Source/your-attention/feat-518-card-header', herdrPane: 'w3:p2', herdrWorkspace: 'DevEx', herdrTab: 'ya-518' };

/** The card of the owner's screenshot: an agent with a stated `from`, a herdr pane, tags, and every action. */
async function postFull(over: Record<string, unknown> = {}) {
  await inbox.agent.post({ id: 'full', agent: 'claude:s-full', title: 'Which header layout?', from: 'ya-design, the design owner', tags: { repo: 'your-attention', issue: '518' }, origin: ORIGIN, options: [{ id: 'a', label: 'Three rows' }], ...over });
}

const head = (page: Page) => page.locator('.focus-card .card-head');
const actions = (page: Page) => head(page).locator('.card-actions');
const names = (group: Locator) => group.getByRole('button').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));

test('the header draws three rows, and the three actions are icons in one group with the focus toggle', async ({ page }) => {
  await postFull();
  await inbox.openCard(page, 'Which header layout?');
  await shot(page, 'header-full');
  const rows = head(page).locator(':scope > .head-row');
  await expect(rows).toHaveCount(3);
  // Each row sits under the one before it, and none holds only a button.
  const tops = await rows.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
  expect(new Set(tops).size).toBe(3);
  for (const row of await rows.all()) expect(await row.evaluate((e) => [...e.querySelectorAll(':scope > *')].every((c) => c.tagName === 'BUTTON'))).toBe(false);
  // The group sits in the first row, in this order, with the focus toggle last.
  expect(await names(actions(page))).toEqual(['Open session', 'Forward to another agent', 'Hand over to another agent', 'Turn on focus mode']);
  await expect(rows.first().locator('.card-actions')).toHaveCount(1);
  // No text button for them remains in the header.
  await expect(head(page).locator('.btn')).toHaveCount(0);
  // Row 2 leads with the Agent chip, then the stated from; row 3 holds only the card's own tags.
  await expect(rows.nth(1).locator('.tag.agent')).toHaveText('Agent: cc-keen-serval-92');
  await expect(rows.nth(1).locator('.from')).toHaveText('From ya-design, the design owner');
  await expect(rows.nth(1).locator('.origin')).toContainText('main-9c · claude-code · hawthorne');
  await expect(rows.nth(1).locator('.origin .herdr-place')).toHaveText('herdr: workspace DevEx › tab ya-518');
  await expect(rows.nth(2).locator('.tag')).toHaveText(['repo: your-attention', 'issue: 518']);
  await expect(rows.nth(2).locator('.tag.agent')).toHaveCount(0);
  // The handle shows once in the whole header.
  expect(((await head(page).innerText()).match(/cc-keen-serval-92/g) || []).length).toBe(1);
});

test('a card with no stated from makes up no From line, and one with no tags has no third row', async ({ page }) => {
  await inbox.agent.post({ id: 'plain', agent: 'claude:s-plain', title: 'Restart the worker?', origin: ORIGIN });
  await inbox.openCard(page, 'Restart the worker?');
  await shot(page, 'header-no-from');
  await expect(head(page).locator(':scope > .head-row')).toHaveCount(2);
  await expect(head(page).locator('.from')).toHaveCount(0);
  await expect(head(page).locator('.tag.agent')).toHaveText('Agent: cc-keen-serval-92');
  await expect(head(page).locator('.origin .herdr-place')).toHaveText('herdr: workspace DevEx › tab ya-518');
  expect(((await head(page).innerText()).match(/cc-keen-serval-92/g) || []).length).toBe(1);
});

test('each icon names its action, shows a tooltip on hover and on keyboard focus, and draws a focus ring', async ({ page }) => {
  await postFull();
  await inbox.openCard(page, 'Which header layout?');
  for (const name of ['Open session', 'Forward to another agent', 'Hand over to another agent']) {
    const button = actions(page).getByRole('button', { name, exact: true });
    await expect(button).toHaveAttribute('data-tip', name);
    const tip = () => button.evaluate((e) => getComputedStyle(e, '::after').content);
    await button.hover();
    await expect.poll(tip).toContain(name);
    await page.mouse.move(0, 0);
    await button.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(button).toBeFocused();
    await expect.poll(tip).toContain(name);
    expect(await button.evaluate((e) => getComputedStyle(e).outlineStyle !== 'none' || getComputedStyle(e).borderColor !== 'rgba(0, 0, 0, 0)')).toBe(true);
  }
});

test('the icons open each dialog and the session, by pointer and by keyboard', async ({ page }) => {
  await postFull();
  await inbox.openCard(page, 'Which header layout?');
  for (const [name, dialog] of [['Forward to another agent', 'Forward this card'], ['Hand over to another agent', 'Hand over this card']] as const) {
    await actions(page).getByRole('button', { name }).click();
    await expect(page.getByRole('dialog', { name: dialog })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: dialog })).toHaveCount(0);
    await actions(page).getByRole('button', { name }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: dialog })).toBeVisible();
    await page.keyboard.press('Escape');
  }
  await actions(page).getByRole('button', { name: 'Open session' }).click();
  await expect.poll(focused).toEqual(['agent focus w3:p2']);
  await actions(page).getByRole('button', { name: 'Open session' }).focus();
  await page.keyboard.press('Enter');
  await expect.poll(focused).toEqual(['agent focus w3:p2', 'agent focus w3:p2']);
});

test('a blocked card offers a forward alone, since its own session takes the answer', async ({ page }) => {
  await inbox.agent.post({ id: 'blocked', agent: 'claude:s-blocked', kind: 'blocked', deliver: 'none', title: 'api-tests is waiting for you', screen: 'Allow?\n❯ 1. Yes', origin: ORIGIN });
  await inbox.openCard(page, 'api-tests is waiting for you');
  expect(await names(actions(page))).toEqual(['Forward to another agent', 'Turn on focus mode']);
});

test('a long folder keeps its end, with the whole path in a tooltip and on a tap', async ({ page }) => {
  await postFull();
  await inbox.openCard(page, 'Which header layout?');
  const cwd = head(page).locator('.origin .cwd');
  await expect(cwd).toHaveAttribute('title', ORIGIN.cwd);
  await expect(cwd.locator('.cwd-tail')).toHaveText('/your-attention/feat-518-card-header');
  await expect(cwd).toHaveAttribute('aria-expanded', 'false');
  await cwd.click();
  await expect(cwd).toHaveAttribute('aria-expanded', 'true');
  await expect(cwd).toHaveText(ORIGIN.cwd);
});

test('a cleared card names its agent by its handle, though the state no longer lists it', async ({ page }) => {
  await postFull();
  await inbox.agent.close('full', 'resolved', 'Three rows.');
  inbox.server.inbox.archive({ token: 'test', role: 'owner' } as never);
  await inbox.agent.post({ id: 'next', agent: 'claude:s-next', title: 'Read the cleared card', text: 'See [[full]].' });
  await inbox.openCard(page, 'Read the cleared card');
  await page.locator('.focus-card .card-text a.cleared-link', { hasText: 'Which header layout?' }).click();
  await expect(page.locator('.focus-card h2.card-title')).toHaveText('Which header layout?');
  await expect(head(page).locator('.tag.agent')).toHaveText('Agent: cc-keen-serval-92');
  // A cleared card is no longer the person's to move, and its session still opens.
  expect(await names(actions(page))).toEqual(['Open session', 'Turn on focus mode']);
  expect(((await head(page).innerText()).match(/cc-keen-serval-92/g) || []).length).toBe(1);
});

test.describe('on a phone', () => {
  const { defaultBrowserType: _webkit, ...iphone } = devices['iPhone 15'];
  test.use(iphone);

  test('the state wraps before the icons shrink, every icon is 44 pixels, and nothing scrolls sideways', async ({ page }) => {
    await postFull({ status: 'waiting on the design review of the header' });
    await inbox.openCard(page, 'Which header layout?');
    await shot(page, 'header-full-phone');
    const row = head(page).locator(':scope > .head-row').first();
    for (const box of await actions(page).getByRole('button').evaluateAll((els) => els.map((e) => e.getBoundingClientRect()))) {
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    // The group keeps the first line: the state wraps under it, on lines of its own.
    const [group, state] = [await actions(page).boundingBox(), await row.locator('.head-state').boundingBox()];
    expect(group!.y).toBeLessThanOrEqual(state!.y + 1);
    expect(state!.height).toBeGreaterThan(group!.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
