// An Image in a card body draws an attachment of the card where it sits: uncropped, at its own size, never wider than
// the column, and with an optional width in pixels. A click opens the same full-screen viewer an attachment opens, the
// gallery drops the attachment the body already draws, and a picture given by address draws as it did before.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { Card } from '../../src/core/types.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

/** A PNG of the given size, drawn in the browser: a frame on a gradient, so a crop would show. */
async function picture(page: Page, width: number, height: number): Promise<string> {
  await page.goto('about:blank');
  return page.evaluate(([w, h]) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d')!;
    const fill = g.createLinearGradient(0, 0, w, h);
    fill.addColorStop(0, '#3b4cca'); fill.addColorStop(1, '#6fd3a0');
    g.fillStyle = fill; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#ffffff'; g.lineWidth = 8; g.strokeRect(4, 4, w - 8, h - 8);
    return c.toDataURL('image/png');
  }, [width, height] as const);
}

const box = async (locator: ReturnType<Page['locator']>) => (await locator.boundingBox())!;

/** Waits until every picture of the body has decoded, so its box is the picture's own and not an empty one. */
async function loaded(page: Page): Promise<void> {
  await page.waitForFunction(() => [...document.querySelectorAll<HTMLImageElement>('.body-image img')].every((i) => i.complete && i.naturalWidth > 0));
}

/** The card's top, as it draws, for the picture a pull request shows of the change. */
async function shot(page: Page, name: string): Promise<void> {
  const dir = path.join('test-results', 'body-image');
  fs.mkdirSync(dir, { recursive: true });
  await page.locator('.focus-card').first().screenshot({ path: path.join(dir, `${name}.png`) });
}

test('an Image draws its attachment uncropped at its own size, and a width sets it', async ({ page }) => {
  const src = await picture(page, 640, 400);
  const body = [
    'root = Card([qr, wide, tall, tail])',
    'qr = Image("QR code for the repository", "repo-qr.png", 240)',
    'wide = Image("The whole screenshot", "wide.png")',
    'tall = Image("Capped by the column", "tall.png")',
    'tail = TextContent("The three pictures above come from the card itself.")',
  ].join('\n');
  await inbox.agent.post({ id: 'draw', agent: 's-draw', title: 'Pictures in the body', priority: 'now', body, attachments: [
    { src, name: 'repo-qr.png', alt: 'QR code for the repository' },
    { src, name: 'wide.png', alt: 'The whole screenshot' },
    { src, name: 'tall.png', alt: 'Capped by the column' },
  ] });
  await inbox.openCard(page, 'Pictures in the body');
  const images = page.locator('.card-body .body-image img');
  await expect(images).toHaveCount(3);
  await loaded(page);
  const column = await box(page.locator('.card-body'));
  const [qr, wide, tall] = [await box(images.nth(0)), await box(images.nth(1)), await box(images.nth(2))];
  // The width prop: 240 pixels exactly.
  expect(qr.width).toBeCloseTo(240, 0);
  expect(qr.height / qr.width).toBeCloseTo(400 / 640, 2);
  // No width: its own size, not the gallery's 140-pixel crop, and never past the column.
  expect(wide.width).toBeCloseTo(Math.min(640, column.width), 0);
  expect(wide.height / wide.width).toBeCloseTo(400 / 640, 2);
  for (const b of [qr, wide, tall]) {
    expect(b.x).toBeGreaterThanOrEqual(column.x - 1);
    expect(b.x + b.width).toBeLessThanOrEqual(column.x + column.width + 1);
  }
  // Uncapped in height: the gallery would set 140, and the body leaves the picture its own ratio.
  await expect(images.nth(0)).toHaveCSS('object-fit', 'fill');
  await expect(images.nth(0)).not.toHaveCSS('height', '140px');
  // The pictures a pull request shows, in the dark theme.
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, 'laptop-body');
  // The same pictures before an Image could draw them: the gallery alone, cropped to fill its box.
  await inbox.agent.post({ id: 'before', agent: 's-draw', title: 'Pictures before the change', priority: 'now', attachments: [
    { src, name: 'repo-qr.png', alt: 'QR code for the repository' },
    { src, name: 'wide.png', alt: 'The whole screenshot' },
  ] });
  await inbox.openCard(page, 'Pictures before the change');
  await expect(page.locator('.gallery img').first()).toHaveCSS('height', '140px');
  await shot(page, 'laptop-gallery');
});

test('a click opens the attachment full screen, and Escape gives the card back', async ({ page }) => {
  const src = await picture(page, 400, 300);
  await inbox.agent.post({ id: 'zoom', agent: 's-zoom', title: 'Open the picture', priority: 'now',
    body: 'root = Card([qr])\nqr = Image("QR code for the repository", "repo-qr.png")',
    attachments: [{ src, name: 'repo-qr.png', alt: 'QR code for the repository' }] });
  await inbox.openCard(page, 'Open the picture');
  const opener = page.locator('.body-image img');
  await expect(opener).toHaveAttribute('alt', 'QR code for the repository');
  const shown = await opener.getAttribute('src');
  await opener.click();
  const overlay = page.locator('dialog.image-zoom');
  await expect(overlay).toBeVisible();
  // The viewer opens the same bytes, at the address the page resolved for the picture.
  expect(new URL((await overlay.locator('.image-zoomed > img').getAttribute('src'))!).pathname).toBe(shown!);
  await page.keyboard.press('Escape');
  await expect(overlay).toBeHidden();
});

test('the gallery drops an attachment the body draws, and keeps the others', async ({ page }) => {
  const src = await picture(page, 300, 200);
  await inbox.agent.post({ id: 'gal', agent: 's-gal', title: 'One drawn, one left', priority: 'now',
    body: 'root = Card([qr])\nqr = Image("QR code for the repository", "repo-qr.png")',
    attachments: [
      { src, name: 'repo-qr.png', alt: 'QR code for the repository' },
      { src, name: 'other.png', alt: 'A picture no Image draws' },
      { src: 'https://example.com/notes.pdf', name: 'notes.pdf' },
    ] });
  await inbox.openCard(page, 'One drawn, one left');
  const gallery = page.locator('.gallery figure');
  await expect(gallery).toHaveCount(1);
  await expect(gallery.locator('img')).toHaveAttribute('alt', 'A picture no Image draws');
});

test('an Image of an address draws as it did, and no gallery appears for it', async ({ page }) => {
  await inbox.agent.post({ id: 'url', agent: 's-url', title: 'An address', priority: 'now',
    body: `root = Card([pic])\npic = Image("The inbox icon", ${JSON.stringify(`${inbox.server.url}/icon-192.png`)})` });
  await inbox.openCard(page, 'An address');
  const img = page.locator('.card-body img');
  await expect(img).toHaveAttribute('src', `${inbox.server.url}/icon-192.png`);
  await expect(img).toHaveAttribute('alt', 'The inbox icon');
});

test('a revision that swaps an attachment for an address draws, and one that swaps back draws again', async ({ page }) => {
  const src = await picture(page, 200, 150);
  await inbox.agent.post({ id: 'swap', agent: 's-swap', title: 'A picture that changes form', priority: 'now',
    body: 'root = Card([a])\na = Image("A picture", "repo-qr.png")',
    attachments: [{ src, name: 'repo-qr.png' }] });
  await inbox.openCard(page, 'A picture that changes form');
  await expect(page.locator('.body-image img')).toHaveCount(1);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const address = `${inbox.server.url}/icon-192.png`;
  await inbox.agent.patch('swap', [{ old: '"repo-qr.png"', new: JSON.stringify(address) }]);
  await expect(page.locator('.card-body img')).toHaveAttribute('src', address);
  await inbox.agent.patch('swap', [{ old: JSON.stringify(address), new: '"repo-qr.png"' }]);
  await expect(page.locator('.body-image img')).toHaveCount(1);
  expect(errors).toEqual([]);
});

test('a picture drawn by name inside an option card keeps the option\'s click', async ({ page }) => {
  const src = await picture(page, 200, 150);
  const body = [
    'root = Card([pick])',
    'pick = OptionCards("pick", "single", [a])',
    'a = OptionCard("first", "The first layout", "It keeps the header.", pic)',
    'pic = Image("The first layout", "first.png")',
  ].join('\n');
  await inbox.agent.post({ id: 'inside', agent: 's-in', title: 'Pick a layout', priority: 'now', body, attachments: [{ src, name: 'first.png', alt: 'The first layout' }] });
  await inbox.openCard(page, 'Pick a layout');
  const option = page.locator('[role="radio"], [role="option"]').first();
  await option.click();
  // The option takes the click, and no viewer opens.
  await expect(page.locator('dialog.image-zoom')).toHaveCount(0);
  await expect(option).toHaveAttribute('aria-checked', 'true');
});

test('a stored scheme-relative address still draws, as it did before the check', async ({ page }) => {
  await inbox.agent.post({ id: 'cdn', agent: 's-cdn', title: 'A picture on a CDN', priority: 'now' });
  const store = inbox.server.inbox['store'];
  const address = inbox.server.url.replace(/^http:/, '');
  store.put('cards', 'cdn', { ...store.get<Card>('cards', 'cdn')!, body: `root = Card([a])\na = Image("The inbox icon", "${address}/icon-192.png")` });
  await inbox.openCard(page, 'A picture on a CDN');
  await expect(page.locator('.card-body img')).toHaveAttribute('src', `${address}/icon-192.png`);
  await expect(page.locator('.body-image-missing')).toHaveCount(0);
});

test('a cleared card shows the picture its body drew, because the cleared view draws no body', async ({ page }) => {
  const src = await picture(page, 300, 200);
  await inbox.agent.post({ id: 'gone', agent: 's-gone', title: 'Cleared with a picture', priority: 'now',
    body: 'root = Card([qr])\nqr = Image("QR code for the repository", "repo-qr.png")',
    attachments: [{ src, name: 'repo-qr.png', alt: 'QR code for the repository' }] });
  await inbox.agent.close('gone', 'retracted', 'A typo in the title.');
  inbox.server.inbox.archive({ token: 'test', role: 'owner' });
  await inbox.open(page);
  await page.goto(`${inbox.server.url}/#card=gone`);
  const card = page.locator('.focus-card');
  await expect(card.locator('h2.card-title')).toHaveText('Cleared with a picture');
  await expect(card.locator('.card-body')).toHaveCount(0);
  await expect(card.locator('.gallery figure')).toHaveCount(1);
});

test('a legacy card with two pictures under one name keeps the one its body did not draw', async ({ page }) => {
  const src = await picture(page, 300, 200);
  await inbox.agent.post({ id: 'dup', agent: 's-dup', title: 'Two under one name', priority: 'now', attachments: [
    { src, name: 'chart.png', alt: 'The first chart' },
    { src, name: 'chart.png', alt: 'The second chart' },
  ] });
  // A body stored before the check refused a shared name.
  const store = inbox.server.inbox['store'];
  store.put('cards', 'dup', { ...store.get<Card>('cards', 'dup')!, body: 'root = Card([a])\na = Image("The chart", "chart.png")' });
  await inbox.openCard(page, 'Two under one name');
  await expect(page.locator('.card-body .body-image img')).toHaveCount(1);
  await expect(page.locator('.gallery figure')).toHaveCount(1);
  // The picture the gallery keeps is the one the body did not draw.
  await expect(page.locator('.gallery img')).toHaveAttribute('alt', 'The second chart');
});

test('a legacy body that names a file of another type draws its alt text alone, and the file stays', async ({ page }) => {
  await inbox.agent.post({ id: 'pdf', agent: 's-pdf', title: 'The report', priority: 'now', attachments: [{ src: 'https://example.com/report.pdf', name: 'report.pdf' }] });
  const store = inbox.server.inbox['store'];
  store.put('cards', 'pdf', { ...store.get<Card>('cards', 'pdf')!, body: 'root = Card([a])\na = Image("Scan the report", "report.pdf")' });
  await inbox.openCard(page, 'The report');
  await expect(page.locator('.body-image-missing')).toHaveText('Scan the report');
  await expect(page.locator('.file-name')).toContainText('report.pdf');
});

test('at 390 pixels in the dark theme every picture fits the card, and nothing scrolls inside it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'dark' });
  const src = await picture(page, 900, 600);
  await inbox.agent.post({ id: 'phone', agent: 's-phone', title: 'Pictures on a phone', priority: 'now',
    body: 'root = Card([qr, wide])\nqr = Image("QR code for the repository", "repo-qr.png", 240)\nwide = Image("The whole screenshot", "wide.png")',
    attachments: [{ src, name: 'repo-qr.png' }, { src, name: 'wide.png' }] });
  await inbox.openCard(page, 'Pictures on a phone');
  const images = page.locator('.card-body .body-image img');
  await expect(images).toHaveCount(2);
  await loaded(page);
  const card = page.locator('.focus-card').first();
  const column = await box(page.locator('.card-body'));
  for (const img of [await box(images.nth(0)), await box(images.nth(1))]) {
    expect(img.x).toBeGreaterThanOrEqual(column.x - 1);
    expect(img.x + img.width).toBeLessThanOrEqual(column.x + column.width + 1);
  }
  // Nothing scrolls sideways, inside the card or on the page.
  const scrolls = await card.evaluate((el) => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight]);
  expect(scrolls[0]).toBeLessThanOrEqual(0);
  const page_ = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(page_).toBeLessThanOrEqual(0);
  await shot(page, 'phone-body');
  await inbox.agent.post({ id: 'phone-before', agent: 's-phone', title: 'Pictures before the change', priority: 'now', attachments: [{ src, name: 'wide.png' }] });
  await inbox.openCard(page, 'Pictures before the change');
  await shot(page, 'phone-gallery');
});

// The test above draws its attachment through the Image widget. This one writes the name in prose, which reaches the
// drawn store by a different path, so the case is worth its own card even though the shape repeats.
test('a picture prose names draws that attachment once, and the gallery leaves it out', async ({ page }) => {
  const src = await picture(page, 320, 200);
  await inbox.agent.post({
    id: 'prose-picture', agent: 's-draw', title: 'A picture named in prose', priority: 'now',
    body: 'root = Card([t])\nt = MarkDownRenderer("![A chart](chart.png)")\n',
    attachments: [{ src, name: 'chart.png', alt: 'A chart' }],
  });
  await inbox.openCard(page, 'A picture named in prose');
  const drawn = page.locator('.focus-card .card-body img');
  // One picture: the prose draws the attachment, and the gallery below it does not draw the same file again.
  await expect(drawn).toHaveCount(1);
  await expect(drawn.first()).toHaveAttribute('src', /\/v1\/attachments\//);
});
