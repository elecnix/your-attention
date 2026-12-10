// The icon buttons of the top bar: each one names what it opens, and no two draw the same outline.
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

type Shape = { tag: string; x: number; y: number; w: number; h: number };
type Drawn = { label: string; title: string; shapes: Shape[] };

/** Every top-bar button that shows an icon, with the box of each shape it draws, measured from the icon's own corner. */
async function barIcons(page: import('@playwright/test').Page): Promise<Drawn[]> {
  return page.locator('.bar-inner button:has(svg)').evaluateAll((buttons) => buttons.map((b) => {
    // Only drawn shapes have a box: a <title>, <desc> or <defs> draws nothing, so the scan leaves it out.
    const parts = [...b.querySelectorAll('svg > *')].filter((p): p is SVGGraphicsElement => p instanceof SVGGraphicsElement);
    const boxes = parts.map((p) => ({ tag: p.tagName, box: p.getBBox() }));
    const left = Math.min(...boxes.map((s) => s.box.x));
    const top = Math.min(...boxes.map((s) => s.box.y));
    return {
      label: b.getAttribute('aria-label') ?? '',
      title: b.getAttribute('title') ?? '',
      shapes: boxes.map(({ tag, box }) => ({ tag, x: box.x - left, y: box.y - top, w: box.width, h: box.height })),
    };
  }));
}

/** Two icons look alike when they draw the same kinds of shape, of nearly the same size, in nearly the same places. */
function alike(a: Shape[], b: Shape[]) {
  const near = (p: number, q: number) => Math.abs(p - q) <= 1;
  return a.length === b.length && a.every((s, i) => {
    const t = b[i]!;
    return s.tag === t.tag && near(s.x, t.x) && near(s.y, t.y) && near(s.w, t.w) && near(s.h, t.h);
  });
}

test('each top-bar icon button says what it opens, and no two of them draw the same icon', async ({ page }) => {
  await inbox.open(page);
  const drawn = await barIcons(page);
  const labels = drawn.map((d) => d.label);
  expect(labels).toEqual(expect.arrayContaining(['Devices signed in to this inbox', 'One-time codes for two-factor sign-in']));
  for (const d of drawn) {
    expect(d.label, 'every icon button has a name').not.toBe('');
    expect(d.title, `${d.label} shows its name on hover`).toBe(d.label);
  }
  expect(new Set(labels).size, 'no two buttons share a name').toBe(labels.length);

  const twins = drawn.flatMap((a, i) => drawn.slice(i + 1).filter((b) => alike(a.shapes, b.shapes)).map((b) => `${a.label} / ${b.label}`));
  expect(twins, 'pairs of buttons whose icons draw the same outline').toEqual([]);
});
