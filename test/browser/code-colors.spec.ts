// Fenced code takes colors by its fence's language, wherever the page draws a card's Markdown: the card text, a
// TextContent in a body, and a Markdown attachment. The colors change no text, the Copy button copies the same text,
// and HTML in a block stays text.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { contrast, startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

const b64 = (s: string) => Buffer.from(s).toString('base64');
const JSON_SRC = '{\n  "name": "inbox",\n  "port": 8080,\n  "ok": true\n}';
const MD_SRC = '# Plan\n\n- **bridge** first\n- run `npm test`';
const TS_SRC = 'export function port(): number {\n  return 8080; // the default\n}';
const HTML_SRC = '<img src=x onerror="window.__xss = 1"><script>window.__xss = 2</script>';

const color = (l: Locator) => l.evaluate((e) => getComputedStyle(e).color);

test('a fence colors its code by its language, and the Copy button copies the same text', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: inbox.server.url });
  await inbox.agent.post({ id: 'colors', agent: 's-colors', title: 'Colored fences', priority: 'now',
    text: `Config:\n\n\`\`\`json\n${JSON_SRC}\n\`\`\`\n\nNotes:\n\n\`\`\`markdown\n${MD_SRC}\n\`\`\`\n\nCode:\n\n\`\`\`ts\n${TS_SRC}\n\`\`\`\n\nPlain:\n\n\`\`\`\nmake all\n\`\`\`` });
  await inbox.openCard(page, 'Colored fences');
  const blocks = page.locator('.card-text .code-block');
  await expect(blocks).toHaveCount(4);
  const json = blocks.nth(0).locator('code');
  await expect(json).toHaveAttribute('data-language', 'json');
  await expect(json).toHaveText(JSON_SRC);
  const key = json.locator('.tok-property').first();
  const value = json.locator('.tok-string').first();
  await expect(key).toHaveText('"name"');
  await expect(value).toHaveText('"inbox"');
  expect(await color(key)).not.toBe(await color(value));
  expect(await color(key)).not.toBe(await color(json));
  const md = blocks.nth(1).locator('code');
  await expect(md.locator('.tok-title')).toHaveText('# Plan');
  await expect(md).toHaveText(MD_SRC);
  await expect(blocks.nth(2).locator('code .tok-keyword').first()).toHaveText('export');
  await expect(blocks.nth(2).locator('code .tok-comment')).toHaveText('// the default');
  await expect(blocks.nth(3).locator('code span')).toHaveCount(0);

  // The Copy button stays, and copies the text as the agent wrote it.
  await blocks.nth(0).getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(blocks.nth(0).getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(JSON_SRC);

  // The colors add no scroll inside a block: each grows to its code.
  for (const pre of await page.locator('.card-text .code-block pre').all()) {
    expect(await pre.evaluate((e) => e.scrollHeight - e.clientHeight)).toBeLessThanOrEqual(0);
  }

  const dir = path.join('test-results', 'code-colors');
  fs.mkdirSync(dir, { recursive: true });
  for (const scheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await page.locator('.card-text').screenshot({ path: path.join(dir, `card-${scheme}.png`) });
  }
});

test('HTML in a fence stays text: no element it names is made, and no script it holds runs', async ({ page }) => {
  await inbox.agent.post({ id: 'inert', agent: 's-inert', title: 'HTML in a fence', priority: 'now',
    text: `\`\`\`html\n${HTML_SRC}\n\`\`\`\n\n\`\`\`markdown\n${HTML_SRC}\n\`\`\`` });
  await inbox.openCard(page, 'HTML in a fence');
  const codes = page.locator('.card-text .code-block code');
  await expect(codes).toHaveCount(2);
  await expect(codes.nth(0).locator('.tok-tag').first()).toBeVisible();
  for (const code of await codes.all()) {
    await expect(code).toHaveText(HTML_SRC);
    await expect(code.locator('img, script')).toHaveCount(0);
  }
  expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined();
});

test('a TextContent in a body and a Markdown attachment color their fences too', async ({ page }) => {
  await inbox.agent.post({ id: 'body-colors', agent: 's-body-colors', title: 'Colored body', priority: 'now',
    body: `root = Card([t])\nt = TextContent(${JSON.stringify(`Run:\n\n\`\`\`json\n{"ok": true}\n\`\`\``)})`,
    attachments: [{ src: `data:text/markdown;base64,${b64(`# Steps\n\n\`\`\`python\ndef main():\n    return 0\n\`\`\``)}`, name: 'steps.md' }] });
  await inbox.openCard(page, 'Colored body');
  await expect(page.locator('.card-body .code-block code .tok-boolean')).toHaveText('true');
  const file = page.locator('.file .markdown .code-block code');
  await expect(file.locator('.tok-keyword').first()).toHaveText('def');
  await expect(file).toHaveText('def main():\n    return 0');
});

const PATCH = 'diff --git a/run.ts b/run.ts\n--- a/run.ts\n+++ b/run.ts\n@@ -1,3 +1,3 @@\n const a = 1;\n-if (a != 2) run("old") // the old way\n+if (a != 3) run("new") // the new way\n const b = 2;\n';

for (const scheme of ['dark', 'light'] as const) {
  test(`in the ${scheme} theme, every color of code reads at the thin weight, on the ground it stands on`, async ({ page }) => {
    const id = `contrast-${scheme}`;
    await inbox.agent.post({ id, agent: 's-contrast', title: `Contrast, ${scheme}`, priority: 'now',
      body: `root = Card([t, d])\nt = TextContent(${JSON.stringify(`Run \`npm test\`.\n\n\`\`\`ts\n${TS_SRC}\n@dec class A<T> { x = /re/; y = true }\n\`\`\`\n\n\`\`\`diff\n-old\n+new\n\`\`\`\n\n\`\`\`json\n${JSON_SRC}\n\`\`\``)})\nd = widget file-diff ${JSON.stringify({ patch: PATCH })}` });
    await page.emulateMedia({ colorScheme: scheme });
    await inbox.openCard(page, `Contrast, ${scheme}`);
    await page.locator('.focus-card .diff-text ins').first().waitFor();
    const seen = await page.locator('.focus-card').evaluate((card) => {
      const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
      // Paint every ground from the page down to the element, then the text over it.
      const drawn = (el: Element, color: string) => {
        const grounds: string[] = [];
        for (let e: Element | null = el; e; e = e.parentElement) grounds.unshift(getComputedStyle(e).backgroundColor);
        const paint = (colors: string[]) => { ctx.clearRect(0, 0, 1, 1); for (const c of colors) { ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); } return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        return [paint(grounds), paint([...grounds, color])] as [number[], number[]];
      };
      const out: [string, [number[], number[]]][] = [];
      for (const el of card.querySelectorAll('code, code *')) {
        if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim())) out.push([`${el.tagName}.${el.className}: ${el.textContent!.slice(0, 20)}`, drawn(el, getComputedStyle(el).color)]);
      }
      for (const el of card.querySelectorAll('.diff-row')) out.push([`gutter of ${el.className}`, drawn(el, getComputedStyle(el, '::before').color)]);
      return out;
    });
    expect(seen.length).toBeGreaterThan(20);
    expect(seen.map(([what, colors]) => [what, contrast(...colors)] as const).filter(([, r]) => r < 4.5)).toEqual([]);
  });
}

test('code draws in JetBrains Mono at its thinnest, each character as wide as the next, and nothing joined', async ({ page }) => {
  const fonts: string[] = [];
  page.on('request', (r) => { if (r.resourceType() === 'font') fonts.push(r.url()); });
  await inbox.agent.post({ id: 'mono', agent: 's-mono', title: 'Columns of code', priority: 'now', text: '```\niiiiiiiiii\nWWWWWWWWWW\n->!==>=<=:\n┌──┬──┐│█░\n→≤≠∞✓←↑↓•…\nПриветЖщые\néàçœŒ«»ğŸß\n```' });
  await inbox.openCard(page, 'Columns of code');
  await page.evaluate(() => document.fonts.ready);
  const code = page.locator('.card-text .code-block code');
  const drawn = await code.evaluate((el) => {
    const s = getComputedStyle(el);
    const text = el.textContent!;
    const widths = text.split('\n').filter(Boolean).map((line) => {
      const at = text.indexOf(line); const range = document.createRange(); const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
      range.setStart(node, at); range.setEnd(node, at + line.length);
      return Math.round(range.getBoundingClientRect().width * 10) / 10;
    });
    return { family: s.fontFamily, weight: s.fontWeight, ligatures: s.fontVariantLigatures, spacing: s.letterSpacing, widths, want: Math.round(parseFloat(s.fontSize) * 6 * 10) / 10 };
  });
  expect(drawn.family).toMatch(/^"JetBrains Mono"/);
  expect([drawn.weight, drawn.ligatures, drawn.spacing]).toEqual(['200', 'none', 'normal']);
  // Every line holds ten characters. Chromium on Linux rounds each one to a whole pixel, so a line may miss the exact
  // width by up to half a pixel a character, and all of them must miss it alike.
  expect(drawn.widths).toHaveLength(7);
  expect(Math.max(...drawn.widths) - Math.min(...drawn.widths)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(drawn.widths[0]! - drawn.want)).toBeLessThanOrEqual(5);
  expect(fonts.filter((f) => f.includes('JetBrains')).map((f) => /ExtraLight-(\w+)/.exec(f)![1]).sort()).toEqual(['CyrillicGreek', 'Latin', 'LatinExt', 'Symbols']);
});
