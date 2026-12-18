// Scratch check, never committed: the page of #512 against the real hosted build of #511 on `wrangler dev`.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { newSealKeys, openSealed } from '../../src/core/sealed.ts';
import type { Sealed } from '../../src/core/types.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const WRANGLER = path.join(ROOT, 'node_modules', '.bin', 'wrangler');
const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-real-512-'));
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' };
let dev: ChildProcess | undefined;
let port = 0;
let base = '';
const freePort = (): Promise<number> => new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); }); });

async function startDev() {
  let out = ''; let devOut = '';
  dev = spawn(WRANGLER, ['dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--var', 'MODE:hosted', '--var', 'INBOX_ID_SECRET:test-address-key', '--persist-to', persist, '--show-interactive-dev-session=false'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  dev.stdout?.on('data', (d) => { out += String(d); devOut = out; });
  dev.stderr?.on('data', (d) => { out += String(d); devOut = out; });
  const end = Date.now() + 120_000;
  while (!/Ready on/.test(out)) {
    if (Date.now() > end || dev.exitCode !== null) throw new Error(`wrangler dev did not start:\n${out}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}
async function stopDev() {
  if (!dev) return;
  const d = dev;
  const gone = new Promise((r) => d.once('exit', r));
  d.kill();
  await gone;
  dev = undefined;
}

test.describe.configure({ mode: 'serial', timeout: 300_000 });
test.use({ colorScheme: 'dark' });
test.beforeAll(async () => {
  test.setTimeout(300_000);
  const seed = spawnSync(WRANGLER, ['kv', 'key', 'put', 'invite:test-code-0123456789ab', '5 2099-01-01T00:00:00Z', '--binding', 'INVITES', '--local', '--persist-to', persist], { cwd: ROOT, env, encoding: 'utf8' });
  if (seed.status !== 0) throw new Error(seed.stderr);
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  await startDev();
});
test.afterAll(async () => { await stopDev(); fs.rmSync(persist, { recursive: true, force: true }); });

test('the harness seal call answers 204 against wrangler dev', async () => {
  const key = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
  const created = await fetch(`${base}/new`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: 'test-code-0123456789ab' }) });
  const body = (await created.json()) as { url: string; login: string };
  expect(created.status).toBe(201);
  const token = /#token=([^&]+)/.exec(body.login)?.[1];
  expect(token).toBeTruthy();
  const sealed = await fetch(`${body.url}v1/key`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ key }) });
  const text = await sealed.text();
  console.log(`SEAL STATUS ${sealed.status} ${text}`);
  if (sealed.status !== 204) console.log(`WRANGLER TAIL\n${(devOut ?? '').slice(-4000)}`);
  expect(sealed.status).toBe(204);
});

test('create, reload, a lock while typing, a second browser with and without the key, and a pairing', async ({ page, browser }) => {
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  const frames: string[] = [];
  const sockets: string[] = [];
  const t0 = Date.now(); const mark = (w: string) => console.log(`WS ${w} at ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  page.on('websocket', (ws) => { sockets.push(ws.url()); mark('open'); ws.on('close', () => mark('close')); ws.on('framereceived', (f) => { if (typeof f.payload === 'string' && f.payload.includes('"locked"')) frames.push(f.payload); }); });
  let made: { url: string; login: string } | undefined;
  await page.route(`${base}/new`, async (route) => { const res = await route.fetch(); const body = await res.text(); made = JSON.parse(body); await route.fulfill({ response: res, body }); });
  await page.goto(`${base}/`);
  await page.getByPlaceholder('Invite code').fill('test-code-0123456789ab');
  await page.getByRole('button', { name: 'Create my inbox' }).click();
  await expect.poll(() => made).toBeTruthy();
  const { url: inboxUrl, login } = made!;
  const owner = /#token=([^&]+)/.exec(login)![1]!;
  await page.locator('.bar .pill.on').waitFor({ timeout: 30_000 });
  const key = await page.evaluate(() => localStorage.getItem(`ya-key:${location.pathname}`));
  expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await expect.poll(() => new URL(page.url()).hash).toBe(`#k=${key}`);
  const info = await (await fetch(`${inboxUrl}v1/info`)).json() as { sealed: boolean; locked: boolean };
  expect(info).toMatchObject({ sealed: true, locked: false });
  await expect(page.locator('.bar .sealed-mark')).toBeVisible();
  await page.screenshot({ path: path.join(process.env['SHOTS'] ?? os.tmpdir(), 'real-created.png') });

  const call = (method: string, p: string, body?: unknown) => fetch(`${inboxUrl}${p.replace(/^\//, '')}`, { method, headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  expect((await call('POST', '/v1/cards', { id: 'r1', agent: 's-real', title: 'Which port?', text: 'For the dev server.' })).status).toBe(201);
  await expect(page.locator('.q', { hasText: 'Which port?' })).toBeVisible({ timeout: 15_000 });
  await page.locator('.q', { hasText: 'Which port?' }).click();
  await page.locator('textarea').first().fill('Use 4816, the');

  // The inbox restarts: the object forgets the key, and its storage stays.
  const opens = () => requests.filter((r) => r.endsWith('/v1/key/open')).length;
  const before = opens();
  await stopDev();
  await startDev();
  await expect.poll(opens, { timeout: 30_000 }).toBeGreaterThan(before);
  await expect(page.locator('.bar .pill.on')).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('textarea').first()).toHaveValue('Use 4816, the');
  await page.locator('textarea').first().pressSequentially(' one after 4815.');
  const beforeSend = opens();
  mark('restart-2');
  await stopDev();
  await startDev();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(opens, { timeout: 30_000 }).toBeGreaterThan(beforeSend);
  await expect.poll(async () => ((await (await call('GET', '/v1/cards/r1')).json()) as { answer?: { comment: string } }).answer?.comment, { timeout: 20_000 }).toBe('Use 4816, the one after 4815.');
  await expect(page.getByRole('alert')).toHaveCount(0);

  // Quiet: the object is evicted and wakes without its key, and the page's socket stays up.
  const socketsBeforeIdle = sockets.length;
  mark('idle-start');
  await page.locator('.q', { hasText: 'Which port?' }).waitFor();
  expect((await call('POST', '/v1/cards', { id: 'r2', agent: 's-real', title: 'Which branch?', text: 'For the release.' })).status).toBe(201);
  await page.locator('.q', { hasText: 'Which branch?' }).click({ timeout: 15_000 });
  await page.locator('textarea').first().fill('main, the');
  let lockedSeen = false;
  const end = Date.now() + 45_000;
  while (Date.now() < end && !lockedSeen) {
    await new Promise((r) => setTimeout(r, 2_000));
    lockedSeen = ((await (await fetch(`${inboxUrl}v1/info`)).json()) as { locked: boolean }).locked;
  }
  console.log(`IDLE: locked seen ${lockedSeen}, locked frames ${frames.length}, sockets before ${socketsBeforeIdle} after ${sockets.length}`);
  const beforeIdleSend = opens();
  await page.locator('textarea').first().pressSequentially(' one we tag.', { delay: 30 });
  await expect(page.locator('textarea').first()).toHaveValue('main, the one we tag.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => ((await (await call('GET', '/v1/cards/r2')).json()) as { answer?: { comment: string } }).answer?.comment, { timeout: 20_000 }).toBe('main, the one we tag.');
  await expect(page.getByRole('alert')).toHaveCount(0);
  console.log(`IDLE SEND: opens before ${beforeIdleSend} after ${opens()}, locked frames ${frames.length}, sockets ${sockets.length}`);

  mark('idle-end');
  // A reload with the address alone.
  await stopDev();
  await startDev();
  await page.goto(inboxUrl);
  await expect(page.locator('.q', { hasText: 'Which port?' })).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => new URL(page.url()).hash).toMatch(new RegExp(`(^#|&)k=${key}$`));

  // A second browser without the key, then with the full address.
  const code = async () => ((await (await call('POST', '/v1/sign-in-codes', {})).json()) as { code: string }).code;
  const ctx = await browser.newContext({ colorScheme: 'dark', viewport: { width: 390, height: 844 } });
  const other = await ctx.newPage();
  other.on('request', (r) => requests.push(r.url()));
  await other.goto(`${inboxUrl}#signin=${await code()}`);
  await expect(other.getByRole('heading', { name: 'This inbox is sealed' })).toBeVisible({ timeout: 30_000 });
  await expect(other.locator('body')).not.toContainText('Which port?');
  await expect(other.locator('.where-key')).toContainText('your-attention login-url --with-key');
  await other.screenshot({ path: path.join(process.env['SHOTS'] ?? os.tmpdir(), 'real-sealed-phone.png') });
  await other.goto(`${inboxUrl}#signin=${await code()}&k=${key}`);
  await other.reload();
  await expect(other.locator('.q', { hasText: 'Which port?' })).toBeVisible({ timeout: 30_000 });
  await ctx.close();

  // A pairing whose session sent a public key gets the inbox key, sealed to it.
  const { publicKey, privateKey } = await newSealKeys();
  const paired = (await (await fetch(`${inboxUrl}v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'laptop-real', role: 'agent', publicKey }) })).json()) as { id: string };
  await page.locator('.q', { hasText: 'laptop-real' }).click({ timeout: 20_000 });
  await page.getByText('Approve', { exact: true }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  let collected: { status: string; token?: string; key?: Sealed } = { status: '' };
  await expect.poll(async () => { if (!collected.token) collected = (await (await fetch(`${inboxUrl}v1/pair/${paired.id}`)).json()) as typeof collected; return !!collected.token; }, { timeout: 20_000 }).toBe(true);
  expect(collected.token).toBeTruthy();
  expect(await openSealed(privateKey, collected.key!)).toBe(key);
  for (const r of requests) expect(new URL(r).pathname + new URL(r).search).not.toContain(key!);
});
