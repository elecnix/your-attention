// A plain-http page is a secure context only at a loopback address. Everywhere else the browser withholds `crypto.subtle`,
// and a field that seals must say so instead of showing a field that could not seal.
import http from 'node:http';
import os from 'node:os';
import { expect, test } from '@playwright/test';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

test('a loopback page is a secure context and the network address is not', async ({ page }) => {
  const server = http.createServer((_q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<!doctype html><title>probe</title>'); });
  await new Promise<void>((r) => server.listen(0, '0.0.0.0', r));
  const port = (server.address() as { port: number }).port;
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
  try {
    await page.goto(`http://127.0.0.1:${port}/`);
    expect(await page.evaluate(() => ({ secure: window.isSecureContext, subtle: typeof crypto.subtle }))).toEqual({ secure: true, subtle: 'object' });
    if (!lan) { test.skip(true, 'this machine has no network address, so there is no second origin to compare'); return; }
    await page.goto(`http://${lan}:${port}/`);
    expect(await page.evaluate(() => ({ secure: window.isSecureContext, subtle: typeof crypto.subtle }))).toEqual({ secure: false, subtle: 'undefined' });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('a page with no secure context says what it needs, and shows no field that could not seal', async ({ page }) => {
  const secrets = new SecretRequests();
  const sealing = await secrets.prepare(`root = Card([key])\nkey = widget secret ${JSON.stringify({ name: 'TOKEN' })}`);
  const posted = await inbox.agent.post({ agent: 's-insecure', title: 'Token on an insecure page', priority: 'now', body: sealing.body });
  sealing.keep(posted.id);
  // A page from the network address reports this itself. Overriding it asks the same question without needing that address.
  await page.addInitScript(() => { Object.defineProperty(window, 'isSecureContext', { value: false }); });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Token on an insecure page' }).click();
  const note = page.locator('.focus-card .note.warn', { hasText: 'not a secure context' });
  await expect(note).toBeVisible();
  await expect(note).toContainText('crypto.subtle');
  await expect(note).toContainText('localhost');
  expect(await page.getByLabel('TOKEN').count()).toBe(0);
});
