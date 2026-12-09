// A click on an image of a card opens it full screen, as a diagram opens, instead of in a new tab. A click, Escape or
// the back button gives the card back where the person left it. It holds for an attachment and for the images a body
// draws: Image, ImageBlock, ImageGallery and a picture in MarkDownRenderer.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

const overlay = (page: Page) => page.locator('dialog.image-zoom');
const zoomedImg = (page: Page) => overlay(page).locator('.image-zoomed > img');
const pageY = (page: Page) => page.evaluate(() => window.scrollY);
const lead = Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1}, which pushes the picture below the fold so the page has to scroll to it.`).join('\n\n');

/** A PNG of the given size, drawn in the browser: a gradient with a frame, so a screenshot shows where it sits. */
async function picture(page: Page, width: number, height: number, type = 'image/png'): Promise<string> {
  await page.goto('about:blank');
  return page.evaluate(([w, h, t]) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d')!;
    const fill = g.createLinearGradient(0, 0, w, h);
    fill.addColorStop(0, '#3b4cca'); fill.addColorStop(1, '#6fd3a0');
    g.fillStyle = fill; g.fillRect(0, 0, w, h);
    g.strokeStyle = '#ffffff'; g.lineWidth = 8; g.strokeRect(4, 4, w - 8, h - 8);
    return c.toDataURL(t, 0.6);
  }, [width, height, type] as const);
}

/** Clicks the image, and checks the overlay covers the viewport, shows the same picture, and opens no tab. */
async function zoomIn(page: Page, image: ReturnType<Page['locator']>, src: string) {
  const tabs = page.context().pages().length;
  await image.click();
  await expect(overlay(page)).toBeVisible();
  const view = page.viewportSize()!;
  expect(await overlay(page).boundingBox()).toEqual({ x: 0, y: 0, width: view.width, height: view.height });
  await expect(zoomedImg(page)).toHaveAttribute('src', src);
  await expect(page.getByRole('button', { name: 'Close the full-screen image' })).toBeFocused();
  expect(page.context().pages().length).toBe(tabs);
}

test('an image attachment opens full screen, and a click, Escape or the back button gives the card back at the same place', async ({ page }) => {
  const src = await picture(page, 640, 400);
  await inbox.agent.post({ id: 'att', agent: 's-att', title: 'A picture to zoom', text: lead, priority: 'now',
    attachments: [{ src, name: 'layout.png', alt: 'The new layout' }] });
  await inbox.openCard(page, 'A picture to zoom');
  const opener = page.locator('.gallery .image-open');
  await expect(opener).toHaveAccessibleName('Open The new layout full screen');
  await opener.scrollIntoViewIfNeeded();
  const y = await pageY(page);
  expect(y).toBeGreaterThan(200);
  const address = page.url();
  const shown = await page.locator('.gallery img').getAttribute('src');

  await zoomIn(page, opener, shown!);
  // A picture smaller than the screen opens at its own size, centered, and larger than its thumbnail.
  const box = (await zoomedImg(page).boundingBox())!;
  expect(box.width).toBeCloseTo(640, 0);
  expect(box.height).toBeCloseTo(400, 0);
  // The full picture, not the thumbnail's crop with its frame and corners.
  await expect(zoomedImg(page)).toHaveCSS('border-radius', '0px');
  await expect(zoomedImg(page)).toHaveCSS('object-fit', 'contain');
  const view = page.viewportSize()!;
  expect(Math.abs(box.x + box.width / 2 - view.width / 2)).toBeLessThan(2);
  const dir = path.join('test-results', 'image-zoom');
  fs.mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, 'attachment-open.png') });
  await page.mouse.click(10, 10);
  await expect(overlay(page)).toBeHidden();
  await expect.poll(() => pageY(page)).toBe(y);
  await expect(opener).toBeFocused();
  expect(page.url()).toBe(address);

  // A click on the picture itself closes it too.
  await zoomIn(page, opener, shown!);
  await zoomedImg(page).click();
  await expect(overlay(page)).toBeHidden();

  // Escape closes the overlay alone: the card stays open.
  await zoomIn(page, opener, shown!);
  await page.keyboard.press('Escape');
  await expect(overlay(page)).toBeHidden();
  await expect(opener).toBeFocused();
  await expect(page.locator('.focus-card .card-title')).toHaveText('A picture to zoom');

  // The back button closes it and stays on the card.
  await zoomIn(page, opener, shown!);
  await page.goBack();
  await expect(overlay(page)).toBeHidden();
  expect(page.url()).toBe(address);
  await expect(page.locator('.focus-card .card-title')).toHaveText('A picture to zoom');
});

test('a picture larger than the screen opens shrunk to fit it, with its aspect ratio', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 600 });
  const src = await picture(page, 2000, 1000);
  await inbox.agent.post({ id: 'big', agent: 's-big', title: 'A large picture', priority: 'now', attachments: [{ src, name: 'big.png' }] });
  await inbox.openCard(page, 'A large picture');
  const opener = page.locator('.gallery .image-open');
  await zoomIn(page, opener, (await page.locator('.gallery img').getAttribute('src'))!);
  const box = (await zoomedImg(page).boundingBox())!;
  expect(box.width).toBeLessThanOrEqual(800 - 32 + 1);
  expect(box.width).toBeGreaterThan(700);
  expect(box.width / box.height).toBeCloseTo(2, 1);
  expect(await overlay(page).evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(0);
  await page.keyboard.press('Escape');
  await expect(overlay(page)).toBeHidden();
});

test('the images a card body draws open full screen too, and a gallery opens no viewer of its own', async ({ page }) => {
  // Five copies share the card's 256 KB, so the picture is a small JPEG.
  const src = await picture(page, 240, 150, 'image/jpeg');
  const body = [
    'root = Card([a, b, c, d])',
    `a = Image("A chart", ${JSON.stringify(src)})`,
    `b = ImageBlock(${JSON.stringify(src)}, "A block")`,
    `c = ImageGallery([{src: ${JSON.stringify(src)}, alt: "First"}, {src: ${JSON.stringify(src)}, alt: "Second"}])`,
    // OpenUI's Markdown drops a data: address, so its picture is one the inbox serves.
    `d = MarkDownRenderer(${JSON.stringify(`A picture in Markdown:\n\n![Markdown picture](${inbox.server.url}/icon-192.png)`)})`,
  ].join('\n');
  await inbox.agent.post({ id: 'widgets', agent: 's-widgets', title: 'Pictures in a body', priority: 'now', body });
  await inbox.openCard(page, 'Pictures in a body');
  const images = page.locator('.card-body img');
  await expect(images).toHaveCount(5);
  for (let i = 0; i < 5; i++) {
    await zoomIn(page, images.nth(i), i < 4 ? src : `${inbox.server.url}/icon-192.png`);
    await expect(page.locator('.openui-gallery-modal, [class*="gallery__modal"], [class*="gallery-modal"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(overlay(page)).toBeHidden();
  }
});

test('in focus mode an image opens full screen, and Escape closes it and leaves focus mode on', async ({ page }) => {
  const src = await picture(page, 320, 200);
  await inbox.agent.post({ id: 'focus', agent: 's-focus', title: 'A picture in focus mode', priority: 'now', attachments: [{ src, name: 'shot.png' }] });
  await inbox.openCard(page, 'A picture in focus mode');
  await page.keyboard.press('ControlOrMeta+.');
  const toggle = page.locator('.focus-card .focus-toggle');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  const opener = page.locator('.gallery .image-open');
  await zoomIn(page, opener, (await page.locator('.gallery img').getAttribute('src'))!);
  await page.keyboard.press('Escape');
  await expect(overlay(page)).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
});
