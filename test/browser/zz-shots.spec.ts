import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';
import { sealedStub } from './sealed-stub.ts';

const KEY = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8';
const SHOTS = process.env['SHOTS'] ?? process.cwd();
let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });
test.use({ colorScheme: 'dark' });
for (const size of [{ name: 'desktop', viewport: { width: 1440, height: 900 } }, { name: 'phone', viewport: { width: 390, height: 844 } }]) {
  test(`top bar ${size.name}`, async ({ page }) => {
    fs.mkdirSync(SHOTS, { recursive: true });
    await inbox.server.inbox.pin.set('2468');
    const stub = sealedStub({ sealed: true, key: KEY });
    await stub.install(page);
    await page.setViewportSize(size.viewport);
    await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&k=${KEY}`);
    // The PIN set on the inbox makes this tab unlock once, then the bar shows the passkeys and lock icons.
    const locked = await page.getByRole('heading', { name: 'Unlock your inbox' }).waitFor({ timeout: 5_000 }).then(() => true, () => false);
    if (locked) {
      await page.getByLabel('PIN').fill('2468');
      await page.getByRole('button', { name: 'Unlock' }).click();
    }
    await page.locator('.bar .pill.on').waitFor();
    await expect(page.locator('.bar .passkeys-open')).toBeVisible();
    await expect(page.locator('.bar .lock-tab')).toBeVisible();
    await expect(page.locator('.bar .sealed-mark')).toBeVisible();
    await expect(page.locator('.bar .settings-open')).toBeVisible();
    await inbox.agent.post({ id: 'shot', agent: 's-shot', title: 'Ship the sealed inbox?', text: 'The page keeps the key on this device.', priority: 'now' });
    await expect(page.locator('.card-title')).toHaveText('Ship the sealed inbox?');
    await page.screenshot({ path: path.join(SHOTS, `top-${size.name}.png`) });
  });
}
