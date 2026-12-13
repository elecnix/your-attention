// The icon buttons of the top bar: each one names what it opens, and no two draw the same outline.
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

type Shape = { tag: string; x: number; y: number; w: number; h: number };
type Drawn = { label: string; title: string; tip: string; shapes: Shape[] };

/** Every top-bar button that shows an icon, with the box of each shape it draws, measured from the icon's own corner. */
async function barIcons(page: import('@playwright/test').Page, bar = '.bar-inner'): Promise<Drawn[]> {
  return page.locator(`${bar} button:has(svg)`).evaluateAll((buttons) => buttons.map((b) => {
    // Only drawn shapes have a box: a <title>, <desc> or <defs> draws nothing, so the scan leaves it out.
    // SVGDefsElement is an SVGGraphicsElement in the DOM, though it draws nothing, so it needs its own test.
    const parts = [...b.querySelectorAll('svg > *')].filter((p): p is SVGGraphicsElement => p instanceof SVGGraphicsElement && !(p instanceof SVGDefsElement));
    const boxes = parts.map((p) => ({ tag: p.tagName, box: p.getBBox() }));
    const left = Math.min(...boxes.map((s) => s.box.x));
    const top = Math.min(...boxes.map((s) => s.box.y));
    return {
      label: b.getAttribute('aria-label') ?? '',
      title: b.getAttribute('title') ?? '',
      tip: b.getAttribute('data-tip') ?? '',
      shapes: boxes.map(({ tag, box }) => ({ tag, x: box.x - left, y: box.y - top, w: box.width, h: box.height })),
    };
  }));
}

/** Two icons look alike when they draw the same kinds of shape, of nearly the same size, in nearly the same places. */
function alike(a: Shape[], b: Shape[]) {
  const near = (p: number, q: number) => Math.abs(p - q) <= 1;
  const same = (s: Shape, t: Shape) => s.tag === t.tag && near(s.x, t.x) && near(s.y, t.y) && near(s.w, t.w) && near(s.h, t.h);
  // A set, not a sequence: the same picture drawn in another element order is still the same picture.
  const left = [...b];
  return a.length === b.length && a.every((s) => {
    const i = left.findIndex((t) => same(s, t));
    if (i < 0) return false;
    left.splice(i, 1);
    return true;
  });
}

/** The pairs of buttons whose icons look alike, by name. */
function twins(drawn: Drawn[]) {
  return drawn.flatMap((a, i) => drawn.slice(i + 1).filter((b) => alike(a.shapes, b.shapes)).map((b) => `${a.label} / ${b.label}`));
}

/** A bar of stand-in icon buttons, each one an SVG body in the 16-unit box the real icons use. */
async function standInBar(page: import('@playwright/test').Page, icons: Record<string, string>) {
  const buttons = Object.entries(icons).map(([label, body]) =>
    `<button aria-label="${label}" title="${label}"><svg viewBox="0 0 16 16" width="22" height="22" fill="none" stroke="currentColor">${body}</svg></button>`);
  await page.setContent(`<div class="stand-in">${buttons.join('')}</div>`);
  return barIcons(page, '.stand-in');
}

test('two icons that draw the same shapes in another order count as twins', async ({ page }) => {
  const circle = '<circle cx="5" cy="8" r="3"/>';
  const rect = '<rect x="9" y="4" width="5" height="8"/>';
  const drawn = await standInBar(page, { 'circle first': circle + rect, 'rect first': rect + circle });
  expect(twins(drawn)).toEqual(['circle first / rect first']);
});

test('a <defs> in an icon draws nothing, so the scan leaves it out', async ({ page }) => {
  const drawn = await standInBar(page, { 'with defs': '<defs><clipPath id="c"><rect width="16" height="16"/></clipPath></defs><circle cx="8" cy="8" r="3"/>' });
  expect(drawn[0]!.shapes.map((s) => s.tag)).toEqual(['circle']);
});

test('each top-bar icon button says what it opens, and no two of them draw the same icon', async ({ page }) => {
  await inbox.open(page);
  const drawn = await barIcons(page);
  const labels = drawn.map((d) => d.label);
  expect(labels).toEqual(expect.arrayContaining(['Devices signed in to this inbox', 'One-time codes for two-factor sign-in', 'Settings']));
  for (const d of drawn) {
    expect(d.label, 'every icon button has a name').not.toBe('');
    // An icon names itself on hover in its native title, or in the styled tooltip, which drops the title.
    expect(d.title || d.tip, `${d.label} shows its name on hover`).toBe(d.label);
  }
  expect(new Set(labels).size, 'no two buttons share a name').toBe(labels.length);

  expect(twins(drawn), 'pairs of buttons whose icons draw the same outline').toEqual([]);
});
