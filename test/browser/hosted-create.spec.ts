// The product from the outside: a person creates a hosted inbox on the landing page, saves its address, and opens it in
// another browser. The landing page, the Worker and the Durable Object are the real ones, on wrangler dev.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { ROOT, bearer, seedInvite, startHosted } from '../cloudflare/wrangler-dev.ts';

const INVITE = 'landing-code-0123456789ab';
let folder = '';
let hosted: Awaited<ReturnType<typeof startHosted>> | undefined;

test.beforeAll(async () => {
  test.setTimeout(150_000);
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-landing-'));
  const built = spawnSync(process.execPath, ['scripts/cloudflare-assets.mjs'], { cwd: ROOT, encoding: 'utf8' });
  expect(built.status, built.stderr).toBe(0);
  seedInvite(folder, INVITE, 1);
  hosted = await startHosted(folder);
});

test.afterAll(async () => {
  await hosted?.stop();
  fs.rmSync(folder, { recursive: true, force: true });
});

/** Run the CLI against a home of its own, with the lines it reads on standard input. */
function cli(home: string, args: string[], input = ''): string {
  const env = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: home, YOUR_ATTENTION_URL: '', YOUR_ATTENTION_TOKEN: '' };
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts'), ...args], { env, input, encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

test('an inbox created on the landing page is sealed at once, and the saved key opens it in another browser', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const base = hosted!.base;
  const keyCalls: string[] = [];
  page.on('request', (r) => { if (/\/v1\/key(\/open)?$/.test(r.url())) keyCalls.push(new URL(r.url()).pathname.replace(/^.*(?=\/v1\/)/, '')); });
  // What the inbox says before its own page has run: the creation sealed it, not the page.
  let atCreation: { sealed: boolean } | undefined;
  let owner = '';
  await page.route('**/new', async (route) => {
    const res = await route.fetch();
    if (res.status() === 201) {
      const made = (await res.json()) as { url: string; login: string };
      owner = decodeURIComponent(made.login.split('#token=')[1] ?? '');
      atCreation = (await (await fetch(`${made.url}v1/info`)).json()) as { sealed: boolean };
    }
    await route.fulfill({ response: res });
  });
  await page.goto(`${base}/`);
  const plex = () => page.evaluate(async () => { await document.fonts.ready; return [...document.fonts].some((f) => f.family.includes('IBM Plex Sans') && f.status === 'loaded'); });
  expect(await plex()).toBe(true);
  await page.getByPlaceholder('Invite code').fill(INVITE);
  await page.getByLabel('Never ask me for a PIN').check();
  await page.getByRole('button', { name: 'Create my inbox' }).click();
  await page.waitForURL(/\/i\/[0-9a-f]{32}\//);
  await page.locator('.bar .pill.on').waitFor();
  expect(await plex()).toBe(true);
  const font = await page.request.get(new URL('fonts/IBMPlexSans-ExtraLight-Cyrillic.woff2', page.url()).href);
  expect(font.headers()['cache-control']).toBe('max-age=86400');
  expect(atCreation?.sealed).toBe(true);
  await expect(page.locator('.bar .sealed-mark')).toBeVisible();
  // The page opened the inbox with the key of its address, and had nothing left to seal.
  expect(keyCalls).toEqual(['/v1/key/open']);
  await expect.poll(() => new URL(page.url()).hash).toMatch(/^#k=[A-Za-z0-9_-]{43}$/);
  const address = page.url();
  const key = new URL(address).hash.slice('#k='.length);
  await expect(page.getByRole('region', { name: 'Save the address of this inbox' })).toContainText(address);

  // The person hands the saved address to the CLI, whose sign-in link opens the inbox in a browser that has no key.
  const url = address.split('#')[0]!;
  const posted = await bearer(url, owner)('POST', 'v1/cards', { id: 'c1', agent: 's1', title: 'Ship it?', options: [{ id: 'o1', label: 'Yes' }] });
  expect(posted.status).toBe(201);
  const home = path.join(folder, 'home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'owner.json'), JSON.stringify({ url: url.replace(/\/$/, ''), token: owner }), { mode: 0o600 });
  cli(home, ['login'], `${address}\n`);
  const link = cli(home, ['login-url', '--with-key']);
  expect(link).toContain(`&k=${key}`);
  const other = await browser.newContext();
  try {
    const second = await other.newPage();
    await second.goto(link);
    await expect(second.locator('.card-title')).toHaveText('Ship it?');
    await expect(second.locator('.bar .sealed-mark')).toBeVisible();
  } finally {
    await other.close();
  }
});
