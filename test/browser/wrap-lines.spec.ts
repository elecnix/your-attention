// A code block whose lines run past its edge gets one Wrap lines button beside Copy, and one saved choice wraps them all.
// Scrolling stays the default, because a wrapped table looks broken with no sign of why.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

const LONG = `curl ${'--header "x-long: value" '.repeat(20)}https://example.com`;
const TABLE = ['NAME'.padEnd(120) + 'STATE'.padEnd(120) + 'AGE', 'web'.padEnd(120) + 'ready'.padEnd(120) + '4d'].join('\n');
const fence = (code: string) => `\`\`\`\n${code}\n\`\`\``;

/** The element that scrolls: OpenUI draws its code in a div. */
const SCROLLER = 'pre, .openui-code-block-syntax-highlighter';
/** Each block of the card, the ones the page draws and the ones OpenUI draws. */
const blocks = (page: Page) => page.locator('.focus-card :is(.code-block, .openui-code-block-wrapper)');
const wrapButton = (within: Locator) => within.getByRole('button', { name: 'Wrap lines', exact: true });
const copyButton = (within: Locator) => within.getByRole('button', { name: 'Copy', exact: true });
/** How far the block's code runs past its edge, in pixels. */
const overflow = (block: Locator) => block.locator(SCROLLER).evaluate((el) => el.scrollWidth - el.clientWidth);

/** A card with a long and a short block in its text, and a long CodeBlock in its body. */
async function openMixed(page: Page, id: string): Promise<void> {
  await inbox.agent.post({ id, agent: `s-${id}`, title: `Mixed ${id}`, priority: 'now', text: `${fence(LONG)}\n\nThen:\n\n${fence('npm test')}`,
    body: `root = Card([c])\nc = CodeBlock("sh", ${JSON.stringify(LONG)})` });
  await inbox.open(page);
  await inbox.openCard(page, `Mixed ${id}`);
  await expect(blocks(page)).toHaveCount(3);
}

test('a block with a long line shows Wrap lines at the left of Copy, and a short one does not', async ({ page }) => {
  await openMixed(page, 'shows');
  for (const n of [0, 2]) {
    const block = blocks(page).nth(n);
    const wrap = wrapButton(block);
    await expect(wrap).toBeVisible();
    await expect(wrap).toHaveAttribute('aria-pressed', 'false');
    await expect(wrap).toHaveAttribute('title', 'Wrap lines');
    const [w, c] = [(await wrap.boundingBox())!, (await copyButton(block).boundingBox())!];
    expect(w.x + w.width).toBeLessThanOrEqual(c.x);
    expect([w.y, w.width, w.height]).toEqual([c.y, c.width, c.height]);
  }
  await expect(copyButton(blocks(page).nth(1))).toBeVisible();
  await expect(wrapButton(blocks(page).nth(1))).toHaveCount(0);
});

test('one press wraps every block that overflows, and the button stays to undo it', async ({ page }) => {
  await openMixed(page, 'press');
  const [first, last] = [blocks(page).first(), blocks(page).last()];
  await wrapButton(first).click();
  for (const block of [first, last]) {
    await expect(wrapButton(block)).toHaveAttribute('aria-pressed', 'true');
    expect(await overflow(block)).toBe(0);
  }
  // The keyboard presses it too, and its name never changes.
  await wrapButton(last).focus();
  await page.keyboard.press('Space');
  await expect(wrapButton(first)).toHaveAttribute('aria-pressed', 'false');
  expect(await overflow(first)).toBeGreaterThan(0);
  await page.keyboard.press('Enter');
  await expect(wrapButton(first)).toHaveAttribute('aria-pressed', 'true');
});

test('after a reload the blocks open wrapped, and so does a card that arrives later', async ({ page }) => {
  await openMixed(page, 'reload');
  await wrapButton(blocks(page).first()).click();
  await page.reload();
  await inbox.openCard(page, 'Mixed reload');
  for (const n of [0, 2]) {
    await expect(wrapButton(blocks(page).nth(n))).toHaveAttribute('aria-pressed', 'true');
    expect(await overflow(blocks(page).nth(n))).toBe(0);
  }
  await inbox.agent.post({ id: 'later', agent: 's-later', title: 'Posted later', priority: 'now', text: fence(LONG) });
  await inbox.openCard(page, 'Posted later');
  await expect(wrapButton(blocks(page))).toHaveAttribute('aria-pressed', 'true');
  expect(await overflow(blocks(page))).toBe(0);
});

test('a block of aligned columns scrolls by default, so its columns stay aligned', async ({ page }) => {
  await inbox.agent.post({ id: 'table', agent: 's-table', title: 'Aligned output', priority: 'now', text: fence(TABLE) });
  await inbox.open(page);
  await inbox.openCard(page, 'Aligned output');
  const pre = blocks(page).locator('pre');
  expect(await overflow(blocks(page))).toBeGreaterThan(0);
  await expect(pre).toHaveCSS('white-space', 'pre');
  await expect(pre).toHaveCSS('overflow-x', 'auto');
});

test('a block that starts to overflow when its column narrows gets the button, and keeps it when the column widens', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 800 });
  await inbox.agent.post({ id: 'narrow', agent: 's-narrow', title: 'Narrow column', priority: 'now', text: fence('x'.repeat(60)) });
  await inbox.open(page);
  await inbox.openCard(page, 'Narrow column');
  await expect(copyButton(blocks(page))).toBeVisible();
  await expect(wrapButton(blocks(page))).toHaveCount(0);
  await page.setViewportSize({ width: 400, height: 800 });
  await expect(wrapButton(blocks(page))).toBeVisible();
  await page.setViewportSize({ width: 1600, height: 800 });
  await expect.poll(() => overflow(blocks(page))).toBe(0);
  await expect(wrapButton(blocks(page))).toBeVisible();
});

test('Copied shows over the Copy button, above the block, and neither button moves', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: inbox.server.url });
  await openMixed(page, 'copied');
  for (const n of [0, 2]) {
    const block = blocks(page).nth(n);
    const places = async (copy: Locator) => [await wrapButton(block).boundingBox(), await copy.boundingBox()];
    const before = await places(copyButton(block));
    await copyButton(block).click();
    const copied = block.getByRole('button', { name: 'Copied', exact: true });
    await expect(copied).toBeVisible();
    expect(await places(copied)).toEqual(before);
    const note = page.locator('.copy-toast[data-show]');
    await expect(note).toHaveText('Copied');
    const [t, b] = [(await note.boundingBox())!, (await block.boundingBox())!];
    expect(t.y + t.height).toBeLessThanOrEqual(b.y + 0.5);
    await expect(note).toHaveCount(0);
  }
});

test('a block whose text changes to a long line in place gets the button', async ({ page }) => {
  await inbox.agent.post({ id: 'patched', agent: 's-patched', title: 'Patched block', priority: 'now', text: fence('npm test') });
  await inbox.open(page);
  await inbox.openCard(page, 'Patched block');
  await expect(wrapButton(blocks(page))).toHaveCount(0);
  await blocks(page).locator('code').evaluate((el, text) => { el.firstChild!.nodeValue = text; }, LONG);
  await expect(wrapButton(blocks(page))).toBeVisible();
});

/** How many of the block's buttons cover a line of its code. */
const covering = (block: Locator) => block.evaluate((el) => {
  const text = document.createRange();
  text.selectNodeContents(el.querySelector('code')!);
  const lines = [...text.getClientRects()];
  return [...el.querySelectorAll('button')].filter((b) => {
    const r = b.getBoundingClientRect();
    return lines.some((l) => l.left < r.right && l.right > r.left && l.top < r.bottom && l.bottom > r.top);
  }).length;
});

test('no line of a wrapped block runs under its two buttons, at rest or while Copy says how the copy went', async ({ page }) => {
  const solid = 'x'.repeat(600);
  await inbox.agent.post({ id: 'under', agent: 's-under', title: 'Under the buttons', priority: 'now', text: fence(solid),
    body: `root = Card([c])\nc = CodeBlock("sh", ${JSON.stringify(solid)})` });
  // The page copies through the clipboard, then through a command, so a copy fails once both refuse.
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined, configurable: true });
    document.execCommand = () => !(window as { copyFails?: boolean }).copyFails;
  });
  await inbox.open(page);
  await inbox.openCard(page, 'Under the buttons');
  await expect(blocks(page)).toHaveCount(2);
  await wrapButton(blocks(page).first()).click();
  for (const n of [0, 1]) {
    const block = blocks(page).nth(n);
    await expect(wrapButton(block)).toHaveAttribute('aria-pressed', 'true');
    expect(await covering(block)).toBe(0);
    const height = (await block.boundingBox())!.height;
    for (const [copyFails, word] of [[false, 'Copied'], [true, 'Copy failed']] as const) {
      await page.evaluate((v) => { (window as { copyFails?: boolean }).copyFails = v; }, copyFails);
      await copyButton(block).click();
      await expect(block.getByRole('button', { name: word, exact: true })).toBeVisible();
      expect(await covering(block), `while Copy reads ${word}`).toBe(0);
      expect((await block.boundingBox())!.height).toBe(height);
      await expect(copyButton(block)).toBeVisible();
    }
  }
});

test('a short block does not inherit the button of the card that was open before it', async ({ page }) => {
  await inbox.agent.post({ id: 'was-long', agent: 's-was-long', title: 'Long before', priority: 'now', text: fence(LONG) });
  await inbox.agent.post({ id: 'is-short', agent: 's-is-short', title: 'Short after', priority: 'now', text: fence('npm test') });
  await inbox.open(page);
  await inbox.openCard(page, 'Long before');
  await expect(wrapButton(blocks(page))).toBeVisible();
  await inbox.openCard(page, 'Short after');
  await expect(blocks(page)).toContainText('npm test');
  await expect(wrapButton(blocks(page))).toHaveCount(0);
  await inbox.openCard(page, 'Long before');
  await expect(wrapButton(blocks(page))).toHaveCount(1);
});

test('in a block without Wrap lines, Copied still shows inside the Copy button, with no note', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: inbox.server.url });
  await openMixed(page, 'inside');
  const word = (copy: Locator) => copy.evaluate((el) => getComputedStyle(el, '::before').content);
  const short = blocks(page).nth(1);
  const width = (await copyButton(short).boundingBox())!.width;
  await copyButton(short).click();
  const copied = short.getByRole('button', { name: 'Copied', exact: true });
  await expect(copied).toBeVisible();
  expect(await word(copied)).toBe('"Copied"');
  expect((await copied.boundingBox())!.width).toBeGreaterThan(width);
  await expect(page.locator('.copy-toast[data-show]')).toHaveCount(0);
  // Beside Wrap lines the note says it, so the button holds no word.
  for (const n of [0, 2]) {
    await copyButton(blocks(page).nth(n)).click();
    const beside = blocks(page).nth(n).getByRole('button', { name: 'Copied', exact: true });
    await expect(beside).toBeVisible();
    expect(await word(beside)).toBe('none');
  }
});
