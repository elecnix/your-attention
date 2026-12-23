// The page tells the browser its color scheme, so a native control draws in the page's theme: on a dark page, the list a
// <select> opens is dark too, not the browser's white default. Every drop-down takes the panel and the ink of the theme.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => {
  inbox = await startInbox();
  await inbox.agent.post({ id: 'dark-controls', agent: 's-dark', title: 'Pick a release date?', priority: 'now' });
});
test.afterAll(async () => { await inbox.close(); });

const token = (page: Page, name: string) => page.evaluate((n) => {
  const probe = document.createElement('div');
  probe.style.color = `var(${n})`;
  document.body.append(probe);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
}, name);

const RESUME = 'Start a session with no connection';

for (const scheme of ['dark', 'light'] as const) {
  test(`in the ${scheme} theme, the page and every drop-down and its options draw in that theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await inbox.open(page);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByLabel(RESUME)).toBeVisible();
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(scheme);
    const panel = await token(page, '--panel');
    const ink = await token(page, '--ink');
    const selects = page.locator('select');
    expect(await selects.count()).toBeGreaterThan(1);
    for (const select of await selects.all()) {
      const look = await select.evaluate((e) => {
        const s = getComputedStyle(e);
        return { scheme: s.colorScheme, color: s.color, options: [...e.querySelectorAll('option')].filter((o) => !o.selected).map((o) => getComputedStyle(o).backgroundColor) };
      });
      expect(look.scheme).toBe(scheme);
      expect(look.color).toBe(ink);
      // The option it holds keeps a fill of its own, and every other option draws on the panel.
      for (const bg of look.options) expect(bg).toBe(panel);
    }
    const resume = await page.getByLabel(RESUME).evaluate((e) => getComputedStyle(e).backgroundColor);
    expect(resume).toBe(panel);

    // A headless screenshot never shows the native pop-up list, so the picture opens the same <select> as a list in the
    // page: its options draw with the rules the pop-up uses.
    const dir = path.join('test-results', 'dark-controls');
    fs.mkdirSync(dir, { recursive: true });
    const label = page.locator('.settings-pane .setting-row').first();
    await label.locator('select').evaluate((e: HTMLSelectElement) => { e.size = 3; });
    await label.screenshot({ path: path.join(dir, `resume-${scheme}.png`) });
  });
}

for (const scheme of ['dark', 'light'] as const) {
  test(`in the ${scheme} theme, the page's own main buttons look like a card's Send answer, with text that reads`, async ({ page }) => {
    await inbox.server.inbox.setSettings({ allowHtml: true });
    await inbox.agent.post({ id: `html-${scheme}`, agent: 's-html', title: `An HTML card, ${scheme}`, html: '<p>Hi</p>', priority: 'now' });
    await page.emulateMedia({ colorScheme: scheme });
    // The colours as the screen shows them, read back from a canvas, since a token may hold oklch().
    const look = (name: string, exact = true) => page.getByRole('button', { name, exact }).first().evaluate((el) => {
      const ctx = document.createElement('canvas').getContext('2d')!;
      const rgb = (color: string) => { ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
      const light = (c: number[]) => { const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
      const s = getComputedStyle(el);
      const [fill, text] = [rgb(s.backgroundColor), rgb(s.color)];
      const [low, high] = [light(fill), light(text)].sort((a, b) => a - b);
      return { colors: { fill, text }, contrast: (high! + 0.05) / (low! + 0.05) };
    });
    await inbox.openCard(page, 'Pick a release date?');
    const card = await look('Send answer');
    expect(card.contrast).toBeGreaterThanOrEqual(4.5);
    await page.locator('.q', { hasText: `An HTML card, ${scheme}` }).click();
    await page.locator('iframe.html-card').waitFor();
    expect((await look('Send answer')).colors).toEqual(card.colors);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Set a PIN' }).click();
    expect((await look('Set PIN')).colors).toEqual(card.colors);
  });
}
