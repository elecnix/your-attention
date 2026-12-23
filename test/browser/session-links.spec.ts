// A card can point at another agent's session with a herdr link, and a click focuses that session in herdr.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox, htmlCardFrame } from './inbox.ts';

let inbox: TestInbox;
let calls: string;
test.beforeAll(async () => {
  // A stand-in for herdr that records each command it gets.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-herdr-'));
  calls = path.join(dir, 'calls');
  const bin = path.join(dir, 'herdr');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${calls}'\necho '{}'\n`, { mode: 0o755 });
  process.env['HERDR_BIN_PATH'] = bin;
  inbox = await startInbox();
});
test.afterAll(async () => { await inbox.close(); });
test.beforeEach(() => { fs.rmSync(calls, { force: true }); });

const focused = (): string[] => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []);

test('a session link in the card text focuses that tab in herdr, and opens no page', async ({ page }) => {
  await inbox.agent.post({ id: 'link-text', agent: 's-orch', title: 'A blocked agent', priority: 'now',
    text: 'The release agent waits on a permission: [release agent](https://herdr.invalid/v1/tab/w7:t3).' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'A blocked agent' }).click();
  const link = page.locator('.focus-card a.session-link', { hasText: 'release agent' });
  await expect(link).toBeVisible();
  // The chip lays its icon and text out in a row, centered on one line, so the icon sits level with the text.
  expect(await link.evaluate((el) => [getComputedStyle(el).display, getComputedStyle(el).alignItems, getComputedStyle(el, '::before').verticalAlign])).toEqual(['inline-flex', 'center', 'baseline']);
  const pages = page.context().pages().length;
  await link.click();
  await expect.poll(focused).toEqual(['tab focus w7:t3']);
  expect(page.context().pages().length).toBe(pages);
});

test('a session link in a body focuses that pane', async ({ page }) => {
  await inbox.agent.post({ id: 'link-body', agent: 's-orch', title: 'Two stuck agents', priority: 'now',
    body: 'root = Card([t])\nt = TextContent("See [the CI agent](https://herdr.invalid/v1/agent/w2:p5).")' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Two stuck agents' }).click();
  await page.locator('.focus-card a', { hasText: 'the CI agent' }).click();
  await expect.poll(focused).toEqual(['agent focus w2:p5']);
});

test('a session link in an HTML card focuses that workspace', async ({ page }) => {
  await inbox.agent.post({ id: 'link-html', agent: 's-orch', title: 'A workspace to look at', priority: 'now',
    html: '<p><a id=go href="https://herdr.invalid/v1/workspace/w9">the deploy workspace</a></p>' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'A workspace to look at' }).click();
  await page.getByRole('button', { name: 'Show this card' }).click();
  const pages = page.context().pages().length;
  await (await htmlCardFrame(page)).locator('#go').click();
  // The click on Show this card activated the page, so the link waits for that activation to end.
  await expect.poll(focused, { timeout: 10_000 }).toEqual(['workspace focus w9']);
  expect(page.context().pages().length).toBe(pages);
});

// This inbox runs herdr itself, so the replies of a hosted inbox are stand-ins here. test/unit/focus-spawner.test.ts
// holds the inbox's own side.
test('a session that did not open says why on its card, with the machine and what to run there', async ({ page }) => {
  const error = 'No spawner is paired for hawthorne, so nothing there can open this session. On hawthorne, in a checkout of the your-attention repository, run node examples/spawner/spawner.ts pair <inbox address> --hosts hawthorne. Approve the pairing card, then run node examples/spawner/spawner.ts run, and keep it running.';
  const asked: unknown[] = [];
  let status = 409;
  const reply = async (route: import('@playwright/test').Route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill({ status, json: status === 200 ? { ok: true } : { error } });
  };
  await page.route('**/v1/focus', reply);
  await page.route('**/v1/cards/*/open', reply);
  await inbox.agent.post({ id: 'link-far', agent: 's-far', title: 'A tab on another machine', priority: 'now', origin: { host: 'hawthorne', herdrPane: 'w1:p3' },
    text: 'Look at [the far tab](https://herdr.invalid/v1/tab/w7:t3).' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'A tab on another machine' }).click();
  const link = page.locator('.focus-card a.session-link', { hasText: 'the far tab' });
  const note = page.locator('.focus-card').getByRole('alert').filter({ hasText: 'The session did not open' });
  await link.click();
  await expect(note).toHaveText(`The session did not open: ${error}`);
  await expect(link).toHaveAttribute('data-failed', 'Could not open');
  expect(asked).toEqual([{ href: 'https://herdr.invalid/v1/tab/w7:t3', card: 'link-far' }]);
  if (process.env['FOCUS_SHOT']) await page.screenshot({ path: process.env['FOCUS_SHOT'] });
  status = 200;
  await link.click();
  await expect(note).toHaveCount(0);
  status = 409;
  await page.getByRole('button', { name: 'Open session' }).click();
  await expect(note).toHaveText(`The session did not open: ${error}`);
});

test('a session link of the earlier card asks for that card\'s machine, not the one on screen', async ({ page }) => {
  const asked: unknown[] = [];
  await page.route('**/v1/focus', async (route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, json: { error: 'No spawner is paired for vandenberg.' } });
  });
  await inbox.agent.post({ id: 'earlier-far', agent: 's-chain', title: 'Look there first', priority: 'now', origin: { host: 'vandenberg' }, text: 'See [the first tab](https://herdr.invalid/v1/tab/w1:t1).' });
  await inbox.agent.post({ id: 'later-near', agent: 's-chain', title: 'Then look here', priority: 'now', origin: { host: 'hawthorne' }, follows: 'earlier-far', text: 'Done there.' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Then look here' }).click();
  const earlier = page.locator('.focus-card details.earlier');
  await earlier.locator('summary').click();
  await earlier.locator('a.session-link', { hasText: 'the first tab' }).click();
  // The card on screen shows why, since the earlier one has no place of its own for it.
  await expect(page.locator('.focus-card').getByRole('alert').filter({ hasText: 'The session did not open' })).toContainText('vandenberg');
  expect(asked).toEqual([{ href: 'https://herdr.invalid/v1/tab/w1:t1', card: 'earlier-far' }]);
});
