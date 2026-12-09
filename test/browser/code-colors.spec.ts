// Fenced code takes colors by its fence's language, wherever the page draws a card's Markdown: the card text, a
// TextContent in a body, and a Markdown attachment. The colors change no text, the Copy button copies the same text,
// and HTML in a block stays text.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

const b64 = (s: string) => Buffer.from(s).toString('base64');
const JSON_SRC = '{\n  "name": "inbox",\n  "port": 8080,\n  "ok": true\n}';
const MD_SRC = '# Plan\n\n- **bridge** first\n- run `npm test`';
const TS_SRC = 'export function port(): number {\n  return 8080; // the default\n}';
const HTML_SRC = '<img src=x onerror="window.__xss = 1"><script>window.__xss = 2</script>';

async function openCard(page: Page, title: string): Promise<void> {
  await inbox.open(page);
  await page.locator('.q', { hasText: title }).click();
  await expect(page.locator('.card-title')).toHaveText(title);
}
const color = (l: Locator) => l.evaluate((e) => getComputedStyle(e).color);

test('a fence colors its code by its language, and the Copy button copies the same text', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: inbox.server.url });
  await inbox.agent.post({ id: 'colors', agent: 's-colors', title: 'Colored fences', priority: 'now',
    text: `Config:\n\n\`\`\`json\n${JSON_SRC}\n\`\`\`\n\nNotes:\n\n\`\`\`markdown\n${MD_SRC}\n\`\`\`\n\nCode:\n\n\`\`\`ts\n${TS_SRC}\n\`\`\`\n\nPlain:\n\n\`\`\`\nmake all\n\`\`\`` });
  await openCard(page, 'Colored fences');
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
  await openCard(page, 'HTML in a fence');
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
  await openCard(page, 'Colored body');
  await expect(page.locator('.card-body .code-block code .tok-boolean')).toHaveText('true');
  const file = page.locator('.file .markdown .code-block code');
  await expect(file.locator('.tok-keyword').first()).toHaveText('def');
  await expect(file).toHaveText('def main():\n    return 0');
});
