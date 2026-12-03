// A saved widget version may carry preview(context). The page runs it in a sandboxed iframe and draws the returned HTML;
// a previewer that throws or hangs leaves one muted line, and a version with no code draws no preview at all. The
// neutral widget here is bracket-notes, which knows nothing about any product.
import { expect, test } from '@playwright/test';
import { Client } from '../../src/client.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
let owner: Client;
test.beforeAll(async () => {
  inbox = await startInbox();
  owner = new Client({ url: inbox.server.url, token: inbox.server.ownerToken });
  const source = [
    'root = Card([box, preview])',
    'box = FormControl("Note", field)',
    'field = TextArea("message", "", 4, {}, {{message}})',
    'preview = WidgetPreview("bracket-notes", "message")',
  ].join('\n');
  const extension = {
    source: `
function render(context) { return JSON.parse(context).answer.message; }
function preview(context) { var v = JSON.parse(context); return "<pre>[* " + v.answer.message + " *]</pre>"; }
`,
  };
  await owner.saveWidget('bracket-notes', source, undefined, { when: 'A note.', response: '{{message}}', extension });
  await owner.saveWidget('broken-preview', source.replaceAll('bracket-notes', 'broken-preview'), undefined, {
    when: 'A note.', response: '{{message}}',
    extension: { source: 'function preview() { throw new Error("boom") }' },
  });
  await owner.saveWidget('no-preview', source.replaceAll('bracket-notes', 'no-preview'), undefined, { when: 'A note.', response: '{{message}}' });
});
test.afterAll(async () => { await inbox.close(); });

const post = (id: string, widget: string) => inbox.agent.post({
  id, agent: `s-${id}`, title: `Note ${id}?`, priority: 'now',
  body: `root = Card([note])\nnote = widget ${widget} ${JSON.stringify({ message: 'Hi.' })}`,
});

test('the widget preview draws its own HTML in a sandboxed iframe and follows the typed text', async ({ page }) => {
  await post('ext', 'bracket-notes');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Note ext?' }).click();
  const frame = page.frameLocator('.focus-card .widget-preview-frame');
  await expect(frame.locator('pre')).toHaveText('[* Hi. *]');
  // The iframe cannot reach this origin: it runs without allow-same-origin.
  expect(await page.locator('.focus-card .widget-preview-frame').getAttribute('sandbox')).toBe('allow-scripts');
  // Every keystroke re-posts the context, and the previewer redraws.
  const field = page.locator('.focus-card textarea[name="message"]');
  await field.fill('Bye.');
  await expect(frame.locator('pre')).toHaveText('[* Bye. *]');
});

test('a previewer that throws leaves one muted line, and the field still takes an answer', async ({ page }) => {
  await post('broken', 'broken-preview');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Note broken?' }).click();
  await expect(page.locator('.focus-card .widget-preview-failure')).toHaveText('The preview could not draw.');
  await expect(page.locator('.focus-card .widget-preview-frame')).toHaveCount(0);
  await page.locator('.focus-card textarea[name="message"]').fill('Still works.');
  await page.locator('.focus-card button', { hasText: 'Send answer' }).click();
  const detail = await inbox.detail('broken');
  expect(detail.answer?.values.message).toBe('Still works.');
});

test('a widget version with no extension draws no preview at all', async ({ page }) => {
  await post('plain', 'no-preview');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Note plain?' }).click();
  await expect(page.locator('.focus-card textarea[name="message"]')).toBeVisible();
  await expect(page.locator('.focus-card .widget-preview-frame')).toHaveCount(0);
  await expect(page.locator('.focus-card .widget-preview-failure')).toHaveCount(0);
});
