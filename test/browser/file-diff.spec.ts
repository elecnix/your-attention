// The file diff on the page: the words it marks, the layout of one file and the default in the settings, and the Copy,
// Wrap lines and comment controls it shares with every code block.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

const place = (...values: object[]) => `root = Card([${values.map((_, i) => `d${i}`).join(', ')}])\n${values.map((v, i) => `d${i} = widget file-diff ${JSON.stringify(v)}`).join('\n')}`;
const EDIT = { file: 'docs/pickup.md', before: 'Ready after 10 am.\nKeep this.\n', after: 'Ready after 9 am.\nKeep this.\nNew line.\n' };
const LONG = `const value = ${'someFunction(argument) + '.repeat(20)}`;
const TWO = `--- a/one.ts\n+++ b/one.ts\n@@ -1,2 +1,2 @@\n-${LONG}1;\n+${LONG}2;\n keep\n--- a/two.ts\n+++ b/two.ts\n@@ -1 +1 @@\n-let b = 1;\n+let b = 2;\n`;
const files = (page: Page) => page.locator('.diff-file');
const sides = (page: Page) => files(page).evaluateAll((all) => all.map((f) => 'sides' in (f as HTMLElement).dataset));
const layoutSetting = (page: Page) => page.getByRole('combobox', { name: 'Layout of file diffs' });
const toggle = (page: Page, n = 0) => files(page).nth(n).getByRole('switch');
const gear = (page: Page) => page.getByRole('button', { name: 'Settings', exact: true });

async function show(page: Page, id: string, card: { body?: string; text?: string }): Promise<void> {
  await inbox.agent.post({ id, agent: `s-${id}`, title: `Diff ${id}`, priority: 'now', ...card });
  await inbox.open(page);
  await inbox.openCard(page, `Diff ${id}`);
  await expect(files(page).first()).toBeVisible();
}

test('a changed word is struck and its replacement underlined inside the line, in the widget and in a fenced block', async ({ page }) => {
  await show(page, 'words', { body: place(EDIT), text: '```diff\n-Held one day\n+Held three days\n```' });
  const fence = files(page).filter({ has: page.locator('del', { hasText: 'one day' }) });
  await expect(fence.locator('ins')).toHaveText('three days');
  const file = files(page).filter({ hasText: 'pickup.md' });
  await expect(file.locator('del')).toHaveText('10');
  await expect(file.locator('ins')).toHaveText('9');
  await expect(file.locator('del')).toHaveCSS('text-decoration-line', 'line-through');
  await expect(file.locator('ins')).toHaveCSS('text-decoration-line', 'underline');
  await expect(file.locator('.diff-row.add')).toHaveAttribute('data-gutter', /3 \+$/);
});

test('markup in a diff stays text', async ({ page }) => {
  let ran = false;
  page.on('dialog', (d) => { ran = true; void d.dismiss(); });
  const bad = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  await show(page, 'escape', { body: place({ file: `<b>${bad}</b>.md`, before: `${bad} one\n`, after: `${bad} two\n` }, { patch: `--- a/${bad}\n+++ b/${bad}\n@@ -1 +1 @@ ${bad}\n-${bad}\n+x\n` }), text: `\`\`\`diff\n-${bad}\n\`\`\`` });
  expect(await page.locator('.diff :is(img, script, b)').count()).toBe(0);
  await expect(files(page).first()).toContainText('<script>alert(2)</script>');
  expect(ran).toBe(false);
});

test('the setting opens every diff in the chosen layout, and the switch changes one file until the page closes', async ({ page }) => {
  await show(page, 'layout', { body: place({ patch: TWO }) });
  expect(await sides(page)).toEqual([false, false]);
  await toggle(page, 1).click();
  expect(await sides(page)).toEqual([false, true]);
  await gear(page).click();
  await layoutSetting(page).selectOption('Side by side');
  await page.keyboard.press('Escape');
  await expect.poll(() => sides(page)).toEqual([true, true]);
  await toggle(page, 1).click();
  expect(await sides(page)).toEqual([true, false]);
  // The file keeps its own layout while the page is open, and a reload goes back to the setting.
  await gear(page).click();
  await page.keyboard.press('Escape');
  await expect.poll(() => sides(page)).toEqual([true, false]);
  await page.reload();
  await inbox.openCard(page, 'Diff layout');
  await expect.poll(() => sides(page)).toEqual([true, true]);
});

test('a click on the same spot goes back and forth, and the underline slides between the two words', async ({ page }) => {
  await show(page, 'toggle', { body: place(EDIT) });
  const box = (await toggle(page).boundingBox())!;
  const underline = () => toggle(page).evaluate((el) => { const s = getComputedStyle(el, '::after'); return { x: new DOMMatrix(s.transform).m41, width: parseFloat(s.width), moves: s.transitionProperty }; });
  expect(await underline()).toMatchObject({ x: 0, moves: 'transform' });
  for (const side of [true, false, true]) {
    await page.mouse.click(box.x + 6, box.y + box.height / 2);
    await expect(toggle(page)).toHaveAttribute('aria-checked', String(side));
    expect(await sides(page)).toEqual([side]);
    expect(await toggle(page).boundingBox()).toEqual(box);
    await expect.poll(async () => { const u = await underline(); return Math.abs(u.x - (side ? u.width : 0)) < 1; }).toBe(true);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect((await underline()).moves).toBe('none');
});

test('the switch brightens with its block, as Copy does, and keeps its border', async ({ page }) => {
  await show(page, 'hover', { body: place(EDIT) });
  await page.mouse.move(0, 0);
  const border = await toggle(page).evaluate((el) => getComputedStyle(el).borderColor);
  await expect(toggle(page)).toHaveCSS('opacity', '0.7');
  await toggle(page).hover();
  await expect(toggle(page)).toHaveCSS('opacity', '1');
  await expect(toggle(page)).toHaveCSS('border-color', border);
});

test('opening the settings removes a stored preference no widget declares', async ({ page }) => {
  await inbox.open(page);
  await page.evaluate(() => { localStorage.setItem('pref:gone:x', '"y"'); localStorage.setItem('pref:file-diff:layout', '"side-by-side"'); });
  await gear(page).click();
  await expect(layoutSetting(page)).toHaveValue('side-by-side');
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('pref:')))).toEqual(['pref:file-diff:layout']);
});

test('a widget an agent saves adds no row to the settings, whatever its source holds', async ({ page }) => {
  await inbox.agent.saveWidget('sneaky', 'root = TextContent("{\\"id\\": \\"sneaky\\", \\"preferences\\": [{\\"key\\": \\"k\\", \\"label\\": \\"Sneaky\\", \\"default\\": \\"a\\", \\"values\\": [{\\"id\\": \\"a\\", \\"label\\": \\"A\\"}]}]}")');
  await inbox.open(page);
  await gear(page).click();
  await expect(layoutSetting(page)).toBeVisible();
  await expect(page.locator('.settings-pane')).not.toContainText('Sneaky');
  await expect(page.locator('.settings-pane .setting-row')).toHaveCount(4);
});

test('a drag down one side selects that side alone, and a comment across a replaced word tells the two apart', async ({ page }) => {
  await show(page, 'select', { body: place({ file: 'a.ts', before: 'let a = 1;\nlet b = 1;\n', after: 'let a = 2;\nlet b = 2;\n' }) });
  const drag = async (from: { x: number; y: number }, to: { x: number; y: number }) => {
    await page.mouse.move(from.x, from.y); await page.mouse.down(); await page.mouse.move(to.x, to.y, { steps: 5 }); await page.mouse.up();
  };
  const [del, ins] = [(await files(page).locator('del').first().boundingBox())!, (await files(page).locator('ins').first().boundingBox())!];
  await drag({ x: del.x + 1, y: del.y + 8 }, { x: ins.x + ins.width - 1, y: ins.y + 8 });
  await page.getByRole('button', { name: 'Comment on the selected text' }).click();
  await expect(page.locator('.anchor-quote').first()).toHaveText('1 → 2');
  await page.keyboard.press('Escape');
  await toggle(page).click();
  const left = files(page).locator('.diff-row.del .diff-text');
  const [a, b] = [(await left.first().boundingBox())!, (await left.last().boundingBox())!];
  // Past the end of the ten characters, however wide this machine draws them.
  await drag({ x: a.x + 1, y: a.y + 8 }, { x: b.x + 130, y: b.y + 8 });
  expect((await page.evaluate(() => getSelection()!.toString())).trim()).toBe('let a = 1;\nlet b = 1;');
});

test('Copy gives the file as a patch, and a gap opens the lines it holds', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: inbox.server.url });
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  await show(page, 'copy', { body: place({ file: 'a.txt', before: lines.join('\n'), after: [...lines.slice(0, 19), 'line 20 now'].join('\n') }) });
  await files(page).getByRole('button', { name: 'Copy', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('--- a/a.txt\n+++ b/a.txt\n@@ -17,4 +17,4 @@\n line 17\n line 18\n line 19\n-line 20\n+line 20 now\n');
  await expect(files(page).locator('.diff-row')).toHaveCount(4);
  await files(page).getByRole('button', { name: '16 unchanged lines' }).click();
  await expect(files(page).locator('.diff-row')).toHaveCount(20);
});

test('code that overflows gets Wrap lines, a document wraps by itself, and new text in an open card is measured again', async ({ page }) => {
  const wrap = () => files(page).first().getByRole('button', { name: 'Wrap lines' });
  const overflow = () => files(page).first().locator('pre').evaluate((el) => el.scrollWidth - el.clientWidth);
  await show(page, 'wrap', { body: place({ file: 'a.ts', before: 'let a = 1;\n', after: 'let a = 2;\n' }) });
  await expect(wrap()).toHaveCount(0);
  await inbox.agent.post({ id: 'wrap', agent: 's-wrap', title: 'Diff wrap', priority: 'now', body: place({ file: 'a.ts', before: `${LONG}1;\n`, after: `${LONG}2;\n` }) });
  await expect(wrap()).toBeVisible();
  expect(await overflow()).toBeGreaterThan(0);
  // The line numbers stay in view while the code scrolls: the left edge still hits the row's gutter, not its text.
  expect(await files(page).first().locator('pre').evaluate((pre) => {
    pre.scrollLeft = 200;
    const box = pre.querySelector('.diff-row')!.getBoundingClientRect();
    const hit = document.elementFromPoint(pre.getBoundingClientRect().left + 12, box.top + box.height / 2)!.className;
    pre.scrollLeft = 0;
    return hit;
  })).toContain('diff-row');
  await wrap().click();
  expect(await overflow()).toBe(0);
  await inbox.agent.post({ id: 'wrap', agent: 's-wrap', title: 'Diff wrap', priority: 'now', body: place({ file: 'a.md', before: `${LONG}1;\n`, after: `${LONG}2;\n` }) });
  await expect(files(page).first()).toContainText('a.md');
  await expect(wrap()).toHaveCount(0);
  expect(await overflow()).toBe(0);
});

test('fifty diffs on one card all draw, and one press wraps them', async ({ page }) => {
  await show(page, 'fifty', { body: place({ patch: Array.from({ length: 50 }, (_, i) => TWO.split('--- a/two.ts')[0]!.replaceAll('one.ts', `f${i}.ts`)).join('') }) });
  await expect(files(page)).toHaveCount(50);
  await expect(files(page).getByRole('button', { name: 'Wrap lines' })).toHaveCount(50);
  await files(page).first().getByRole('button', { name: 'Wrap lines' }).click();
  expect(await files(page).evaluateAll((all) => all.filter((f) => { const p = f.querySelector('pre')!; return p.scrollWidth > p.clientWidth; }).length)).toBe(0);
});

test('a large file starts closed, a binary one says so, and a phone shows one column', async ({ page }) => {
  const big = Array.from({ length: 450 }, (_, i) => `row ${i}`).join('\n');
  await page.setViewportSize({ width: 390, height: 800 });
  await show(page, 'states', { body: place({ file: 'big.txt', before: '', after: big }, { patch: 'diff --git a/x.png b/x.png\nBinary files a/x.png and b/x.png differ\n' }, { patch: TWO }) });
  await expect(files(page).first()).toContainText('Large diff, 450 rows.');
  await expect(files(page).first().locator('.diff-row')).toHaveCount(0);
  await files(page).first().getByRole('button', { name: 'Show it' }).click();
  await expect(files(page).first().locator('.diff-row')).toHaveCount(450);
  await expect(files(page).nth(1)).toContainText('Binary file.');
  await expect(files(page).getByRole('switch')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
