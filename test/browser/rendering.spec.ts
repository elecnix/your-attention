import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

const b64 = (s: string) => Buffer.from(s).toString('base64');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

test('attachments render by type: a gallery, Markdown, CSV, JSON, and a download', async ({ page }) => {
  await inbox.agent.post({ id: 'files', agent: 's-files', title: 'Review the files', priority: 'now', attachments: [
    { src: `data:image/png;base64,${png}`, name: 'a.png', alt: 'Layout A' },
    { src: `data:image/png;base64,${png}`, name: 'b.png', alt: 'Layout B' },
    { src: `data:text/markdown;base64,${b64('# Plan\n\n- **bridge** first')}`, name: 'plan.md' },
    { src: `data:text/csv;base64,${b64('name,score\nbridge,3')}`, name: 'scores.csv' },
    { src: `data:application/json;base64,${b64('{"ok":true}')}`, name: 'data.json' },
    { src: `data:application/zip;base64,${b64('PK')}`, name: 'logs.zip' },
  ] });
  await inbox.open(page);
  await expect(page.locator('.gallery img')).toHaveCount(2);
  await expect(page.locator('.markdown h3')).toHaveText('Plan');
  await expect(page.locator('.markdown strong')).toHaveText('bridge');
  await expect(page.locator('table.csv td').first()).toHaveText('bridge');
  await expect(page.locator('.file pre')).toContainText('"ok": true');
  const zip = page.locator('a.file-name', { hasText: 'logs.zip' });
  await expect(zip).toHaveAttribute('href', /\/v1\/attachments\/[^?]+$/);
});

test('an image with a description shows it as a caption, and an image with only a file name shows none', async ({ page }) => {
  await inbox.agent.post({ id: 'captions', agent: 's-captions', title: 'Compare the layouts', text: 'Pick one layout.', priority: 'now', attachments: [
    { src: `data:image/png;base64,${png}`, name: 'a.png', alt: 'The queue grouped by agent' },
    { src: `data:image/png;base64,${png}`, name: 'b.png' },
    // A description is one word here, and a single word is still a description rather than a file name.
    { src: `data:image/png;base64,${png}`, name: 'c.png', alt: 'Tooltip' },
    { src: `data:image/png;base64,${png}`, name: 'The outbox folded away' },
    { src: `data:image/png;base64,${png}`, name: 'Screenshot 2026-11-30 at 10.14.30.png' },
  ] });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Compare the layouts' }).click();
  const figures = page.locator('.gallery figure');
  await expect(figures).toHaveCount(5);
  await expect(page.getByRole('figure')).toHaveCount(5);
  // A caption under each described image, and under the one whose only text reads as prose. Bare file names get none.
  await expect(page.locator('.gallery figcaption')).toHaveCount(3);
  const caption = figures.nth(0).locator('figcaption');
  await expect(caption).toHaveText('The queue grouped by agent');
  await expect(figures.nth(2).locator('figcaption')).toHaveText('Tooltip');
  await expect(figures.nth(3).locator('figcaption')).toHaveText('The outbox folded away');
  await expect(figures.nth(1).locator('figcaption')).toHaveCount(0);
  await expect(figures.nth(4).locator('figcaption')).toHaveCount(0);
  // The image keeps its alt and the tooltip stays, so the caption is not read twice.
  await expect(figures.nth(0).locator('img')).toHaveAttribute('alt', 'The queue grouped by agent');
  await expect(figures.nth(0).locator('.image-open')).toHaveAttribute('title', 'The queue grouped by agent');
  await expect(figures.nth(1).locator('.image-open')).toHaveAttribute('title', 'b.png');
  await expect(caption).toHaveAttribute('aria-hidden', 'true');
  // The caption reads in the card's body color, at the body size.
  const style = (selector: string) => page.locator(selector).first().evaluate((el) => { const s = getComputedStyle(el); return [s.color, s.fontSize]; });
  expect(await style('.gallery figcaption')).toEqual(await style('.focus-card .card-text'));
  // The caption sits under its image.
  const img = await figures.nth(0).locator('img').boundingBox();
  const cap = await caption.boundingBox();
  expect(cap && img && cap.y >= img.y + img.height).toBe(true);
});

test('an HTML attachment opens in a tab, even one an older agent posted as octet-stream', async ({ page }) => {
  await inbox.agent.post({ id: 'report', agent: 's-report', title: 'Read the report', priority: 'now', attachments: [
    { src: `data:application/octet-stream;base64,${b64('<h1>Friction report</h1>')}`, name: 'report.html' },
  ] });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Read the report' }).click();
  const link = page.locator('a.file-name', { hasText: 'report.html' });
  await expect(link).not.toHaveAttribute('download', /.*/);
  const [tab] = await Promise.all([page.context().waitForEvent('page'), link.click()]);
  await expect(tab.locator('h1')).toHaveText('Friction report');
});

test('an attachment whose address ends in no name draws its picture, from the type its address answers', async ({ page }) => {
  // The shape of a GitHub user attachment: an address that ends in an identifier, and an answer that states the type.
  const url = 'https://example.com/user-attachments/assets/031bf7ec-064e-42c8-914c-7f9b7ad05c78';
  const answering: typeof globalThis.fetch = async () => new Response(null, { headers: { 'content-type': 'image/png' } });
  const stand = await startInbox({ fetch: answering });
  try {
    // The page loads the picture from the address itself, so the test answers it here, as the host would.
    await page.route(url, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from(png, 'base64') }));
    await stand.agent.post({ id: 'by-url', agent: 's-url', title: 'The new layout', priority: 'now', attachments: [{ src: url, alt: 'The layout' }] });
    await stand.open(page);
    await page.locator('.q', { hasText: 'The new layout' }).click();
    await expect(page.locator('.attachments .gallery img')).toHaveCount(1);
    await expect(page.locator('.attachments .file')).toHaveCount(0);
  } finally {
    await stand.close();
  }
});

test('an attachment whose address says nothing still posts, as the file it cannot be drawn as', async ({ page }) => {
  const url = 'https://example.com/download/9f2c1a7b';
  const silent: typeof globalThis.fetch = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
  const stand = await startInbox({ fetch: silent });
  try {
    await stand.agent.post({ id: 'silent', agent: 's-silent', title: 'The export', priority: 'now', attachments: [{ src: url, alt: 'The export' }] });
    await stand.open(page);
    await page.locator('.q', { hasText: 'The export' }).click();
    await expect(page.locator('.attachments .file-name')).toHaveText('9f2c1a7b');
    await expect(page.locator('.attachments .gallery img')).toHaveCount(0);
  } finally {
    await stand.close();
  }
});

test('card links show the linked title, and the linked card lists its backlinks', async ({ page }) => {
  await inbox.agent.post({ id: 'base', agent: 's-links', title: 'Pick the database', priority: 'later' });
  await inbox.agent.post({ id: 'linker', agent: 's-links', title: 'Plan the migration', text: 'This depends on [[base]].', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Plan the migration' }).click();
  await expect(page.locator('a.card-link')).toHaveText('Pick the database');
  await page.locator('a.card-link').click();
  await expect(page.locator('.card-title')).toHaveText('Pick the database');
  await expect(page.locator('.chain')).toContainText('Linked from Plan the migration');
});

test('a patched card shows what changed, and the agent label', async ({ page }) => {
  await inbox.agent.post({ id: 'spec', agent: 's-patch', title: 'Approve the spec', text: 'Use SQLite.', priority: 'now' });
  await inbox.agent.patch('spec', [{ old: 'SQLite', new: 'SQLite with FTS5' }]);
  await inbox.agent.status('spec', 'waiting on CI');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Approve the spec' }).click();
  await expect(page.locator('.status', { hasText: 'waiting on CI' })).toBeVisible();
  await page.locator('.focus-card .changes-mark').click();
  await expect(page.locator('.changes .add')).toContainText('SQLite with FTS5');
});

test('the queue groups by agent or by a tag when asked, and by nothing at first', async ({ page }) => {
  await inbox.agent.post({ id: 'g1', agent: 'agent-x', title: 'Grouped one', tags: { topic: 'release' } });
  await inbox.agent.post({ id: 'g2', agent: 'agent-y', title: 'Grouped two', tags: { topic: 'docs' } });
  await inbox.open(page);
  await expect(page.locator('.queue h3').first().locator('.fold-name')).toHaveText('Waiting for you');
  await page.locator('.group-by select').selectOption('agent');
  await expect(page.locator('.queue h3', { hasText: 'agent-x' })).toBeVisible();
  await page.locator('.group-by select').selectOption('tag:topic');
  await expect(page.locator('.queue h3', { hasText: 'release' })).toBeVisible();
});

test('a card with its own body and options still has an answer form', async ({ page }) => {
  await inbox.agent.post({ id: 'tpl', agent: 's-tpl', title: 'Which port?', priority: 'now', body: 'root = Card([CardHeader("Port choice", "From a template")])', options: [{ id: 'o1', label: '8080' }, { id: 'o2', label: '9090' }] });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Which port?' }).click();
  await expect(page.getByText('Port choice')).toBeVisible();
  await expect(page.getByText('9090', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send answer' })).toBeVisible();
});

test('"What changed" lists every edit, field by field', async ({ page }) => {
  await inbox.agent.post({ id: 'multi', agent: 's-multi', title: 'Edited often', text: 'one', recommendation: 'A', priority: 'now' });
  await inbox.agent.patch('multi', [{ old: 'one', new: 'two' }]);
  await inbox.agent.patch('multi', [{ old: 'A', new: 'B' }], 'recommendation');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Edited often' }).click();
  await page.locator('.focus-card .changes-mark').click();
  await expect(page.locator('.changes')).toContainText('2 edits');
  await expect(page.locator('.changes .field')).toContainText(['Recommendation', 'Text']);
});

test('a PDF from the inbox shows in a frame without a sandbox', async ({ page }) => {
  await inbox.agent.post({ id: 'pdf', agent: 's-pdf', title: 'Read the PDF', priority: 'now', attachments: [{ src: `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64')}`, name: 'doc.pdf' }] });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Read the PDF' }).click();
  const frame = page.locator('iframe.pdf');
  await expect(frame).toBeVisible();
  expect(await frame.getAttribute('sandbox')).toBeNull();
});

test('the queue border drags or takes arrow keys to resize the queue, and the width stays after a reload', async ({ page }) => {
  await inbox.open(page);
  const queue = page.locator('.queue');
  const handle = page.getByRole('separator', { name: 'Resize the card list' });
  const before = (await queue.boundingBox())!.width;
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + 40, { steps: 5 });
  await page.mouse.up();
  const wider = (await queue.boundingBox())!.width;
  expect(Math.abs(wider - before - 120)).toBeLessThan(4);
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => Math.round((await queue.boundingBox())!.width)).toBe(Math.round(wider - 16));
  await page.reload();
  await expect.poll(async () => Math.round((await queue.boundingBox())!.width)).toBe(Math.round(wider - 16));
});

test('text in the inbox and in its cards is IBM Plex Sans ExtraLight, larger than the defaults, and code stays monospace', async ({ page }) => {
  await inbox.agent.post({ id: 'type', agent: 's-type', title: 'Typography', attachments: [{ src: `data:text/markdown;base64,${b64('Run `npm test` first.')}`, name: 'steps.md' }] });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Typography' }).click();
  const font = (sel: string) => page.locator(sel).first().evaluate((el) => { const s = getComputedStyle(el); return { family: s.fontFamily, size: parseFloat(s.fontSize) }; });
  expect((await font('body')).size).toBe(18);
  expect((await font('.card-title')).family).toMatch(/^"IBM Plex Sans"/);
  expect((await font('.focus-card code')).family).toContain('monospace');
  // Headings and bold words stand out by color, at the weight and spacing of the text around them.
  for (const sel of ['body', '.queue h3', '.card-title']) {
    expect(await page.locator(sel).first().evaluate((el) => getComputedStyle(el).fontWeight), sel).toBe('200');
  }
  expect(await page.locator('.card-title').first().evaluate((el) => getComputedStyle(el).letterSpacing)).toMatch(/^(0px|normal)$/);
});

test('the inbox serves the font itself, and the page loads the other scripts only for the text that needs them', async ({ page }) => {
  const fonts: string[] = [];
  page.on('request', (r) => { if (r.resourceType() === 'font') fonts.push(r.url()); });
  await inbox.agent.post({ id: 'glyphs-fr', agent: 's-glyphs', title: 'Déjà vu, cœur et garçon', text: 'Plain text.' });
  await inbox.openCard(page, 'Déjà vu, cœur et garçon');
  await page.evaluate(() => document.fonts.ready);
  const loaded = () => page.evaluate(() => [...document.fonts].filter((f) => f.family.includes('IBM Plex Sans') && f.status === 'loaded').length);
  expect(await loaded()).toBeGreaterThanOrEqual(1);
  expect(fonts.some((f) => f.includes('Cyrillic'))).toBe(false);
  expect(fonts.every((f) => f.startsWith(`${inbox.server.url}/fonts/`))).toBe(true);
  await inbox.agent.post({ id: 'glyphs-ru', agent: 's-glyphs', title: 'Glyphs beyond Latin', text: 'Привет → x ≤ 5' });
  await page.locator('.q', { hasText: 'Glyphs beyond Latin' }).click();
  await expect.poll(() => fonts.filter((f) => /Cyrillic|Pi/.test(f)).length).toBe(2);
  const res = await page.request.get(`${inbox.server.url}/fonts/IBMPlexSans-ExtraLight-Latin1.woff2`);
  expect(res.headers()['content-type']).toBe('font/woff2');
  expect(res.headers()['cache-control']).toBe('max-age=86400');
});

test('a diagram measures its labels in the page font, even when the font arrives late', async ({ page }) => {
  await page.route('**/fonts/*Pi.woff2', async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
  await inbox.agent.post({ id: 'late-font', agent: 's-late-font', title: 'A diagram with arrows', text: '```mermaid\nflowchart LR\n  A["≤ ≥ ≠ → ← ≤ ≥ ≠ → ←"] --> B[Done]\n```' });
  await inbox.openCard(page, 'A diagram with arrows');
  const label = page.locator('.focus-card svg[id^="diagram-"] .nodeLabel').first();
  await label.waitFor();
  expect(await page.evaluate(() => document.fonts.check('200 16px "IBM Plex Sans"', '≤→'))).toBe(true);
});

test('the top bar links to the project on GitHub', async ({ page }) => {
  await inbox.open(page);
  const link = page.getByRole('link', { name: 'Your Attention on GitHub' });
  await expect(link).toHaveAttribute('href', 'https://github.com/elecnix/your-attention');
  await expect(link.locator('svg')).toBeVisible();
});

test('a queue width saved on a wider window shrinks to fit a narrower one', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('queueWidth', '2000'));
  await page.setViewportSize({ width: 1000, height: 800 });
  await inbox.open(page);
  expect((await page.locator('.queue').boundingBox())!.width).toBeLessThanOrEqual(640);
});

test('a card triage sent back shows its content on request', async ({ page }) => {
  const own = await startInbox();
  try {
    const ext = { token: 'tx', role: 'extension' as const };
    const calls: { id: string }[] = [];
    own.server.inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as { id: string }));
    await own.agent.post({ id: 'back', agent: 's-back', title: 'Thoughts?', text: 'The body triage judged.' });
    own.server.inbox.hookVerdict(ext, calls[0]!.id, 'return', 'Say what you recommend.');
    await own.open(page);
    await page.locator('.q', { hasText: 'Thoughts?' }).click();
    await expect(page.locator('.closed-line')).toContainText('Sent back to its agent');
    await page.getByRole('button', { name: 'Show card' }).click();
    await expect(page.getByText('The body triage judged.')).toBeVisible();
  } finally {
    await own.close();
  }
});

test('the browser back and forward buttons move between the cards you opened', async ({ page }) => {
  await inbox.agent.post({ id: 'nav-a', agent: 's-nav', title: 'First card to read', priority: 'now' });
  await inbox.agent.post({ id: 'nav-b', agent: 's-nav', title: 'Second card, linking back', text: 'See [[nav-a]].', priority: 'now' });
  await inbox.open(page);
  const title = page.locator('.focus-card .card-title');
  await page.locator('.q', { hasText: 'First card to read' }).click();
  await expect(title).toHaveText('First card to read');
  await page.locator('.chain a', { hasText: 'Second card, linking back' }).click();
  await expect(title).toHaveText('Second card, linking back');
  await page.goBack();
  await expect(title).toHaveText('First card to read');
  await page.goForward();
  await expect(title).toHaveText('Second card, linking back');
  await page.reload();
  await expect(title).toHaveText('Second card, linking back');
});

test('a malformed card id in the address opens the inbox as usual', async ({ page }) => {
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&card=%`);
  await page.locator('.bar .pill.on').waitFor();
  await expect(page.locator('.queue')).toBeVisible();
});

test('a revision marks the words it changed, not only the lines', async ({ page }) => {
  await inbox.agent.post({ id: 'words', agent: 's-words', title: 'Pick the cache', text: 'Use Redis for the cache layer.', priority: 'now' });
  await inbox.agent.post({ id: 'words', agent: 's-words', title: 'Pick the cache', text: 'Use SQLite for the cache layer.', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Pick the cache' }).click();
  await page.locator('.focus-card .changes-mark').click();
  await expect(page.locator('.changes .del mark')).toHaveText(['Redis']);
  await expect(page.locator('.changes .add mark')).toHaveText(['SQLite']);
});

test('the queue names an agent by its session name, and by its id when it has none', async ({ page }) => {
  await inbox.agent.post({ id: 'named', agent: 'claude:0000-named', title: 'From a named session', origin: { harness: 'claude-code', name: 'Release prep' } });
  await inbox.agent.post({ id: 'unnamed', agent: 'claude:0000-plain', title: 'From an unnamed session' });
  await inbox.open(page);
  await page.locator('.group-by select').selectOption('agent');
  await expect(page.locator('.queue h3', { hasText: 'Release prep' })).toBeVisible();
  await expect(page.locator('.queue h3', { hasText: 'claude:0000-plain' })).toBeVisible();
  await expect(page.locator('.queue h3', { hasText: 'claude:0000-named' })).toHaveCount(0);
});

test('a card says which agent it is from, and where it sits in herdr', async ({ page }) => {
  await inbox.agent.post({ id: 'placed', agent: 'claude:0000-placed', title: 'Placed card', from: 'the release agent',
    origin: { harness: 'claude-code', name: 'Release prep', herdrPane: 'w3:p2', herdrWorkspace: 'DevEx', herdrTab: 'login fix' } });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Placed card' }).click();
  // The Agent chip names the session, so the quiet line under it says the rest, and the stated from follows the chip.
  await expect(page.locator('.focus-card .tag.agent')).toHaveText('Agent: Release prep');
  await expect(page.locator('.focus-card .from')).toHaveText('From the release agent');
  await expect(page.locator('.focus-card .origin .item').first()).toHaveText('claude-code');
  await expect(page.locator('.focus-card .herdr-place')).toHaveText('herdr: workspace DevEx › tab login fix');
});

test('a card with no from names its agent by its handle, never by the session name of its main checkout, and makes up no From line', async ({ page }) => {
  // Claude Code names a session after the last part of its working directory plus two characters, so every session
  // started in `main` is called something like `main-9c`, and the person cannot tell one from another.
  const main = { harness: 'claude-code', session: '0000-main', name: 'main-9c', handle: 'cc-keen-serval-92', host: 'hawthorne', cwd: '/home/n/Source/your-attention/main', herdrPane: 'w3:p2', herdrWorkspace: 'DevEx', herdrTab: 'ya-363' };
  await inbox.agent.post({ id: 'handled', agent: 'claude:0000-main', title: 'Which release tag?', origin: main });
  await inbox.agent.post({ id: 'stated', agent: 'claude:0000-stated', title: 'Ship the fix?', from: 'cc-keen-serval-92, the release agent', origin: { ...main, session: '0000-stated', herdrPane: 'w3:p3' } });
  await inbox.agent.post({ id: 'plain', agent: 'claude:0000-plain', title: 'Run the migration?', origin: { harness: 'claude-code', session: '0000-plain', name: 'main-9c', host: 'hawthorne' } });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Which release tag?' }).click();
  await expect(page.locator('.focus-card .tag.agent')).toHaveText('Agent: cc-keen-serval-92');
  await expect(page.locator('.focus-card .from')).toHaveCount(0);
  await expect(page.locator('.focus-card .origin .item')).toHaveText(['main-9c', 'claude-code', 'hawthorne', '/home/n/Source/your-attention/main', 'herdr: workspace DevEx › tab ya-363']);
  await expect(page.locator('.focus-card .herdr-place')).toHaveText('herdr: workspace DevEx › tab ya-363');
  await page.locator('.q', { hasText: 'Ship the fix?' }).click();
  await expect(page.locator('.focus-card .from')).toHaveText('From cc-keen-serval-92, the release agent');
  await expect(page.locator('.focus-card .herdr-place')).toHaveText('herdr: workspace DevEx › tab ya-363');
  await page.locator('.q', { hasText: 'Run the migration?' }).click();
  await expect(page.locator('.focus-card .tag.agent')).toHaveText('Agent: main-9c');
  await expect(page.locator('.focus-card .from')).toHaveCount(0);
  await expect(page.locator('.focus-card .origin .item')).toHaveText(['claude-code', 'hawthorne']);
  await page.locator('.group-by select').selectOption('agent');
  // The queue names the group after the handle, and the two sessions of this test share it, so they share one heading.
  const heading = page.locator('.queue h3').filter({ hasText: 'cc-keen-serval-92' });
  await expect(heading).toHaveCount(1);
  await expect(heading).toContainText('cc-keen-serval-92');
});

test('a card whose quiet line has only its tab still offers Open session, among the icons of its first row', async ({ page }) => {
  // The chip names the session, so the quiet line says only the tab. Open session is an icon of the first row, so it
  // never depends on what the line under the chip says.
  await inbox.agent.post({ id: 'pane-only', agent: 'claude:0000-pane', title: 'Restart the worker?', origin: { name: 'main-9c', herdrTab: 'ya-363', herdrPane: 'w3:p2' } });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Restart the worker?' }).click();
  await expect(page.locator('.focus-card .tag.agent')).toHaveText('Agent: main-9c');
  await expect(page.locator('.focus-card .from')).toHaveCount(0);
  await expect(page.locator('.focus-card .origin .item')).toHaveText(['herdr: tab ya-363']);
  await expect(page.locator('.focus-card .card-actions').getByRole('button', { name: 'Open session' })).toHaveCount(1);
});

test('a line rewritten from scratch shows as removed and added, with no words marked', async ({ page }) => {
  await inbox.agent.post({ id: 'rewrite', agent: 's-rewrite', title: 'Rewrite the plan', text: 'Ship it Friday.', priority: 'now' });
  await inbox.agent.post({ id: 'rewrite', agent: 's-rewrite', title: 'Rewrite the plan', text: 'Wait until QA signs off.', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Rewrite the plan' }).click();
  await page.locator('.focus-card .changes-mark').click();
  await expect(page.locator('.changes .del')).toHaveText('− Ship it Friday.');
  await expect(page.locator('.changes .add')).toHaveText('+ Wait until QA signs off.');
  await expect(page.locator('.changes mark')).toHaveCount(0);
});

test('Escape clears the card pane until you pick a card, and back brings the card again', async ({ page }) => {
  await inbox.agent.post({ id: 'esc-a', agent: 's-esc', title: 'Escape me', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Escape me' }).click();
  const title = page.locator('.focus-card .card-title');
  await expect(title).toHaveText('Escape me');
  await page.locator('.focus-card textarea').first().focus();
  await page.keyboard.press('Escape');
  await expect(title).toHaveText('Escape me');
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Escape');
  await expect(title).toHaveCount(0);
  await expect(page.locator('.focus-card.done')).toContainText('No card selected');
  await expect(page.locator('.q.focus')).toHaveCount(0);
  await inbox.agent.post({ id: 'esc-b', agent: 's-esc', title: 'Arrives while cleared', priority: 'now' });
  await expect(page.locator('.q', { hasText: 'Arrives while cleared' })).toBeVisible();
  await expect(title).toHaveCount(0);
  await page.goBack();
  await expect(title).toHaveText('Escape me');
  await page.locator('.q', { hasText: 'Arrives while cleared' }).click();
  await expect(title).toHaveText('Arrives while cleared');
});

test('opening the inbox selects a card waiting for you, never one you already sent', async ({ page }) => {
  const own = await startInbox();
  try {
    await own.agent.post({ id: 'sent-1', agent: 's-sent', title: 'Already answered' });
    await own.agent.post({ id: 'wait-1', agent: 's-sent', title: 'Still waiting' });
    await own.open(page);
    await page.locator('.q', { hasText: 'Already answered' }).click();
    await own.server.inbox.answer('sent-1', { comment: 'done' });
    await expect(page.locator('.queue')).toContainText('Outbox');
    await page.goto(`${own.server.url}/`);
    await expect(page.locator('.focus-card .card-title')).toHaveText('Still waiting');
  } finally {
    await own.close();
  }
});

test('a card shows each widget its body placed, filled with its own values', async ({ page }) => {
  await inbox.agent.saveWidget('pull-request', fs.readFileSync(path.join(import.meta.dirname, '../../examples/widgets/pull-request.openui'), 'utf8'));
  await inbox.agent.post({ id: 'prs', agent: 's-prs', title: 'Merge these two?', priority: 'now', options: [{ id: 'yes', label: 'Merge both' }], body: [
    'root = Card([a, b])',
    'a = widget pull-request {"title": "Add stop", "subtitle": "#12", "state": "CI green", "url": "https://github.com/elecnix/your-attention/pull/12"}',
    'b = widget pull-request {"title": "Name agents", "subtitle": "#13", "state": "CI running", "url": "https://github.com/elecnix/your-attention/pull/13"}',
  ].join('\n') });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Merge these two?' }).click();
  await expect(page.locator('.focus-card').getByText('Add stop')).toBeVisible();
  await expect(page.locator('.focus-card').getByText('CI running')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open the pull request' })).toHaveCount(2);
  await expect(page.getByText('Merge both')).toBeVisible();
});

test('card text renders Markdown links, lists and bare addresses, and keeps its line breaks and card links', async ({ page }) => {
  await inbox.agent.post({ id: 'md-target', agent: 's-md', title: 'The earlier decision', priority: 'later' });
  await inbox.agent.post({ id: 'md-text', agent: 's-md', title: 'Merge order?', priority: 'now', text: [
    'Goal: merge **three** pull requests.',
    'Second line of the goal.',
    '',
    '1. [#12, fix the build](https://github.com/example/repo/pull/12). Ready.',
    '2. Ticket https://example.com/T-4, see [[md-target]].',
    '',
    'A [bad link](javascript:alert(1)) stays text.',
  ].join('\n') });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Merge order?' }).click();
  const text = page.locator('.card-text');
  await expect(text.locator('a[href="https://github.com/example/repo/pull/12"]')).toHaveText('#12, fix the build');
  await expect(text.locator('a[href="https://example.com/T-4"]')).toHaveText('https://example.com/T-4');
  await expect(text.locator('ol li')).toHaveCount(2);
  await expect(text.locator('strong')).toHaveText('three');
  await expect(text.locator('p').first()).toHaveText('Goal: merge three pull requests.\nSecond line of the goal.');
  await expect(text.locator('li a.card-link')).toHaveText('The earlier decision');
  await expect(text.locator('a[href^="javascript"]')).toHaveCount(0);
  await expect(text).toContainText('bad link');
});

test('the tab icon is the ✋ emoji, with a red dot while a card waits for you', async ({ page }) => {
  const own = await startInbox();
  try {
    const icon = page.locator('link[rel="icon"]');
    await own.open(page);
    await expect(page.locator('.focus-card.done')).toBeVisible();
    await expect(icon).toHaveAttribute('href', 'favicon.svg');
    await own.agent.post({ id: 'icon-wait', agent: 's-icon', title: 'Pick a color?', priority: 'now' });
    await expect(icon).toHaveAttribute('href', 'favicon-waiting.svg');
    await own.agent.close('icon-wait', 'resolved', 'Picked it myself.');
    await expect(icon).toHaveAttribute('href', 'favicon.svg');
    for (const f of ['favicon.svg', 'favicon-waiting.svg']) {
      const res = await page.request.get(new URL(f, page.url()).href);
      expect(res.headers()['content-type']).toBe('image/svg+xml');
    }
  } finally { await own.close(); }
});

test('a broom in the Sent header clears read and closed cards, without scrolling to the bottom', async ({ page }) => {
  const own = await startInbox();
  try {
    await own.agent.post({ id: 'br-wait', agent: 's-broom', title: 'Still waiting here', priority: 'now' });
    await own.agent.post({ id: 'br-gone', agent: 's-broom', title: 'Closed already', priority: 'later' });
    await own.agent.close('br-gone', 'retracted', 'Not needed.');
    await own.open(page);
    const sent = page.locator('.queue h3', { has: page.locator('.fold-name', { hasText: /^Sent$/ }) });
    const broom = sent.getByRole('button', { name: 'Clear 1 read or closed card' });
    await expect(broom).toBeVisible();
    await broom.click();
    await expect(page.locator('.q', { hasText: 'Closed already' })).toHaveCount(0);
    await expect(page.locator('.q', { hasText: 'Still waiting here' })).toBeVisible();
    await expect(sent.locator('.clear-sent')).toHaveCount(0);
  } finally { await own.close(); }
});

test('a blocked agent card offers the dialog choices, and saves the one you pick', async ({ page }) => {
  const own = await startInbox();
  try {
    await own.agent.post({ id: 'blk', agent: 'herdr:w9:p1', kind: 'blocked', title: 'build is waiting for you', priority: 'now', text: 'Do you want to proceed?',
      options: [{ id: 'o1', label: 'Yes' }, { id: 'o2', label: 'No, and tell Claude what to do differently (esc)' }],
      screen: 'Bash command\n  npm run build\nDo you want to proceed?\n❯ 1. Yes\n  2. No, and tell Claude what to do differently (esc)', origin: { harness: 'claude', herdrPane: 'w9:p1', name: 'build' } });
    await own.open(page);
    const frame = page.locator('.focus-card');
    await expect(frame.getByText('npm run build')).toBeVisible();
    await frame.getByText('No, and tell Claude what to do differently (esc)', { exact: true }).last().click();
    await frame.getByRole('button', { name: 'Press it in the session' }).click();
    await expect.poll(async () => (await own.state()).answers['blk']?.values['choice']).toBe('o2');
  } finally { await own.close(); }
});

test('the page takes its events over a WebSocket, and a new card shows without a reload', async ({ page }) => {
  const opened = page.waitForEvent('websocket', (ws) => /\/v1\/ws\?page=1/.test(ws.url()));
  await inbox.open(page);
  await opened;
  await inbox.agent.post({ id: 'live', agent: 's-live', title: 'Arrives over the page socket', priority: 'now' });
  await expect(page.getByText('Arrives over the page socket').first()).toBeVisible();
});

test('skip for now walks down the queue in its order, and wraps around at the end', async ({ page }) => {
  const own = await startInbox();
  try {
    for (const n of ['One', 'Two', 'Three', 'Four']) await own.agent.post({ id: `skip-${n}`, agent: `s-skip-${n}`, title: `Card ${n}`, priority: 'now', options: [{ id: 'y', label: 'Yes' }] });
    await own.open(page);
    const queue = await page.locator('nav.queue button.q .t').allTextContents();
    const titles = queue.map((t) => /Card \w+/.exec(t)?.[0]).filter((t): t is string => !!t);
    expect(titles).toHaveLength(4);
    await page.locator('nav.queue button.q', { hasText: titles[0] }).click();
    const focused = () => page.locator('nav.queue button.q.focus .t');
    const visited: string[] = [];
    for (let i = 1; i <= 4; i++) {
      await page.getByRole('button', { name: 'Skip for now' }).click();
      await expect(focused()).toContainText(titles[i % 4]!);
      visited.push(titles[i % 4]!);
    }
    expect(visited).toEqual([titles[1], titles[2], titles[3], titles[0]]);
  } finally {
    await own.close();
  }
});

test('the recommendation stands out: a labeled callout at the card text size, above the options, on every kind of card', async ({ page }) => {
  await inbox.agent.post({ id: 'rec-plain', agent: 's-rec', title: 'Merge the fix?', priority: 'now', text: 'The stream ends early.',
    recommendation: 'Merge it.', options: [{ id: 'y', label: 'Merged' }] });
  await inbox.agent.post({ id: 'rec-html', agent: 's-rec', title: 'An HTML card with a recommendation', priority: 'now', html: '<p>Hi</p>', recommendation: 'Read it first.' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Merge the fix?' }).click();
  const rec = page.locator('.focus-card .recommendation');
  await expect(rec).toHaveText(/Recommendation\s*Merge it\./);
  const size = (l: import('@playwright/test').Locator) => l.evaluate((el) => getComputedStyle(el).fontSize);
  const weight = (l: import('@playwright/test').Locator) => l.evaluate((el) => Number(getComputedStyle(el).fontWeight));
  // The label stands out by the accent color alone, at the weight of the text.
  expect(await weight(rec.locator('.label'))).toBe(await weight(rec.locator('.markdown p')));
  expect(await rec.locator('.label').evaluate((el) => getComputedStyle(el).color)).not.toBe(await rec.locator('.markdown p').evaluate((el) => getComputedStyle(el).color));
  expect(await size(rec.locator('.markdown p'))).toBe(await size(page.locator('.focus-card .card-text p').first()));
  // A light marker: a line at its left and no fill, so it never looks like the selected card or a picked option.
  expect(await rec.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  expect(await rec.evaluate((el) => [getComputedStyle(el).borderTopWidth, getComputedStyle(el).borderLeftStyle])).toEqual(['0px', 'solid']);
  // The page draws it once, above the options.
  await expect(page.locator('.focus-card').getByText('Recommendation: Merge it.')).toHaveCount(0);
  const recY = (await rec.boundingBox())!.y;
  expect(recY).toBeLessThan((await page.locator('.focus-card').getByText('Merged').first().boundingBox())!.y);
  await page.locator('.q', { hasText: 'An HTML card with a recommendation' }).click();
  await expect(page.locator('.focus-card .recommendation')).toHaveText(/Read it first\./);
});

test('a recommended option carries a Recommended tag and the recommendation inside its box, below its description', async ({ page }) => {
  await inbox.agent.post({ id: 'rec-flag', agent: 's-rec-opt', title: 'Merge the retry fix?', priority: 'now', text: 'CI is green.',
    recommendation: 'Tests pass, and the change is **small**.', options: [{ id: 'm', label: 'Merge', description: 'This agent merges the pull request.', recommended: true }, { id: 'w', label: 'Wait', description: 'This agent waits a day.' }] });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Merge the retry fix?' }).click();
  const merge = page.locator('.focus-card .openui-option-card', { hasText: 'Merge' }).first();
  const wait = page.locator('.focus-card .openui-option-card', { hasText: 'Wait' }).first();
  // The recommendation moves inside the option it recommends, so the card says it once.
  await expect(page.locator('.focus-card .recommendation')).toHaveCount(0);
  await expect(merge.locator('.rec-tag')).toHaveText('Recommended');
  await expect(merge.locator('.rec-in-option .card-text strong')).toHaveText('small');
  await expect(wait.locator('.rec-tag')).toHaveCount(0);
  const below = (await merge.locator('.rec-in-option').boundingBox())!.y;
  expect(below).toBeGreaterThan((await merge.locator('.openui-option-card__subtitle').boundingBox())!.y);
  // The tag never looks like a pick: the box is not checked, and its fill and border match the other option's.
  await expect(merge).toHaveAttribute('aria-checked', 'false');
  const look = (l: import('@playwright/test').Locator) => l.evaluate((el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el).borderTopColor]);
  expect(await look(merge)).toEqual(await look(wait));
  expect(await merge.locator('.rec-tag').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  // The tag stands out from the recommendation under it by its color, as the Recommendation label does.
  const weight = (l: import('@playwright/test').Locator) => l.evaluate((el) => Number(getComputedStyle(el).fontWeight));
  expect(await weight(merge.locator('.rec-tag'))).toBe(await weight(merge.locator('.rec-in-option .card-text p').first()));
  const color = (l: import('@playwright/test').Locator) => l.evaluate((el) => getComputedStyle(el).color);
  expect(await color(merge.locator('.rec-tag'))).not.toBe(await color(merge.locator('.rec-in-option .card-text p').first()));
  // Picking it still works and looks as before.
  await merge.click();
  await expect(merge).toHaveAttribute('aria-checked', 'true');
});

test('an option the recommendation starts with is the recommended one, and the earlier-card fold still reads', async ({ page }) => {
  await inbox.agent.post({ id: 'rec-infer', agent: 's-rec-infer', title: 'Give PR CI a Datadog key?', priority: 'now',
    recommendation: 'Go ahead. A read-only key exposes nothing.', options: [{ id: 'g', label: 'Go ahead' }, { id: 'n', label: 'No Datadog key in PR CI' }] });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Give PR CI a Datadog key?' }).click();
  const go = page.locator('.focus-card .openui-option-card', { hasText: 'Go ahead' }).first();
  await expect(page.locator('.focus-card .recommendation')).toHaveCount(0);
  await expect(go.locator('.rec-tag')).toHaveText('Recommended');
  // The box says the pick once: the recommendation drops the label it starts with.
  await expect(go.locator('.rec-in-option .card-text')).toHaveText('A read-only key exposes nothing.');
  await expect(page.locator('.focus-card .rec-tag')).toHaveCount(1);
  await go.click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await inbox.agent.post({ id: 'rec-infer-2', agent: 's-rec-infer', title: 'Which Datadog site?', priority: 'now', follows: 'rec-infer', text: 'The key is ready.' });
  await page.locator('.q', { hasText: 'Which Datadog site?' }).click();
  const earlier = page.locator('.focus-card details.earlier');
  await earlier.locator('summary').click();
  await expect(earlier.locator('.ans')).toContainText('Go ahead');
});

test('a recommendation that names no option keeps its own box, and no option gets the tag', async ({ page }) => {
  await inbox.agent.post({ id: 'rec-none', agent: 's-rec-none', title: 'Store sessions where?', priority: 'now',
    recommendation: 'SQLite, since the laptop build needs one file.', options: [{ id: 's', label: 'Use SQLite' }, { id: 'p', label: 'Use Postgres' }] });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Store sessions where?' }).click();
  await expect(page.locator('.focus-card .recommendation')).toHaveText(/Recommendation\s*SQLite, since/);
  await expect(page.locator('.focus-card .rec-tag')).toHaveCount(0);
});

test('an answer opens the card after the one you answered, not the card you skipped', async ({ page }) => {
  const own = await startInbox();
  try {
    for (const n of ['One', 'Two', 'Three']) await own.agent.post({ id: `ans-${n}`, agent: `s-ans-${n}`, title: `Card ${n}`, priority: 'now', options: [{ id: 'y', label: 'Yes' }] });
    await own.open(page);
    const queue = await page.locator('nav.queue button.q .t').allTextContents();
    const titles = queue.map((t) => /Card \w+/.exec(t)?.[0]).filter((t): t is string => !!t);
    expect(titles).toHaveLength(3);
    const focused = () => page.locator('nav.queue button.q.focus .t');
    await page.locator('nav.queue button.q', { hasText: titles[0] }).click();
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await expect(focused()).toContainText(titles[1]!);
    await page.locator('.focus-card button', { hasText: 'Send answer' }).click();
    await expect(focused()).toContainText(titles[2]!);
  } finally {
    await own.close();
  }
});

test('a waiting card raises its hand in its level\'s color, and the person can change a level\'s color', async ({ page }) => {
  const own = await startInbox();
  try {
    for (const p of ['now', 'soon', 'later']) await own.agent.post({ id: `hand-${p}`, agent: `s-hand-${p}`, title: `Hand ${p}`, priority: p });
    await own.open(page);
    const hand = (p: string) => page.locator('nav.queue button.q', { hasText: `Hand ${p}` }).locator('.ico').evaluate((el) => getComputedStyle(el).color);
    expect(await hand('now')).toBe('rgb(229, 72, 77)');
    expect(await hand('soon')).toBe('rgb(201, 161, 0)');
    expect(['rgb(229, 72, 77)', 'rgb(201, 161, 0)']).not.toContain(await hand('later'));
    const levels = (await (await fetch(`${own.server.url}/v1/priorities`, { headers: { authorization: `Bearer ${own.server.ownerToken}` } })).json()) as { id: string }[];
    await fetch(`${own.server.url}/v1/priorities`, { method: 'PUT', headers: { authorization: `Bearer ${own.server.ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(levels.map((l) => (l.id === 'later' ? { ...l, color: '#00aa00' } : l))) });
    await expect.poll(() => hand('later')).toBe('rgb(0, 170, 0)');
  } finally {
    await own.close();
  }
});

test('the line under a queue header is brighter than the panel border', async ({ page }) => {
  await inbox.open(page);
  const [line, panel] = await page.locator('nav.queue h3').first().evaluate((el) => [getComputedStyle(el).borderBottomColor, getComputedStyle(el.closest('nav')!).borderTopColor]);
  expect(line).not.toBe(panel);
});

test('a line under each queue header sets its section apart', async ({ page }) => {
  await inbox.agent.post({ id: 'header-line', agent: 's-line', title: 'Under a header', priority: 'now' });
  await inbox.open(page);
  const headers = page.locator('nav.queue h3');
  expect(await headers.count()).toBeGreaterThan(1);
  for (const border of await headers.evaluateAll((els) => els.map((el) => { const c = getComputedStyle(el); return `${c.borderBottomStyle} ${c.borderBottomWidth}`; }))) expect(border).toBe('solid 1px');
});

test('the queue headers use the text color, and the cards you sent are dimmer than the ones that wait', async ({ page }) => {
  await inbox.agent.post({ id: 'waits-dim', agent: 's-dim', title: 'Still waits', priority: 'now' });
  await inbox.agent.post({ id: 'sent-dim', agent: 's-dim', title: 'Already sent', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Already sent' }).click();
  await page.locator('.focus-card button', { hasText: 'Send answer' }).click();
  const color = (l: import('@playwright/test').Locator) => l.evaluate((el) => getComputedStyle(el).color);
  const ink = await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--ink').trim());
  const muted = await page.evaluate(() => { const d = document.createElement('div'); d.style.color = 'var(--muted)'; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; });
  const inkRgb = await page.evaluate((v) => { const d = document.createElement('div'); d.style.color = v; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; }, ink);
  await page.locator('.focus-card').click();
  await expect.poll(() => color(page.locator('.queue h3', { has: page.locator('.fold-name', { hasText: /^Sent$/ }) }))).toBe(inkRgb);
  await expect.poll(() => color(page.locator('.q', { hasText: 'Already sent' }).locator('.t'))).toBe(muted);
  expect(await color(page.locator('.q', { hasText: 'Still waits' }).locator('.t'))).toBe(inkRgb);
});

test('a tall HTML card and a long attachment grow with the card, so the page is the only scroll', async ({ page }) => {
  const b64 = (s: string) => Buffer.from(s).toString('base64');
  const long = Array.from({ length: 80 }, (_, i) => `- line ${i + 1}`).join('\n');
  await inbox.agent.post({ id: 'tall', agent: 's-tall', title: 'A tall card', priority: 'now',
    html: '<div id=top>Top</div><div style="height:1500px"></div><div id=end>End</div>',
    attachments: [{ src: `data:text/markdown;base64,${b64(`# Notes\n\n${long}`)}`, name: 'notes.md' }] });
  await inbox.server.inbox.setSettings({ allowHtml: true });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'A tall card' }).click();
  const show = page.getByRole('button', { name: 'Show this card' });
  if (await show.isVisible()) await show.click();
  const frame = page.locator('iframe.html-card');
  await expect.poll(async () => (await frame.boundingBox())?.height ?? 0).toBeGreaterThan(1500);
  const inner = await page.frameLocator('iframe.html-card').locator('html').evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(inner).toBeLessThanOrEqual(1);
  const md = page.locator('.file .markdown');
  await expect(md).toContainText('line 80');
  expect(await md.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
});

test('the buttons in a card row line up on one height, and the dismiss button stays square with its icon centred', async ({ page }) => {
  // A card whose body is widgets draws the row OpenUI keeps, and the page's own footer draws the same row for an HTML card.
  await inbox.agent.post({ id: 'row-widgets', agent: 's-row', title: 'One row of widget buttons', priority: 'now', options: [{ id: 'y', label: 'Yes' }] });
  await inbox.agent.post({ id: 'row-html', agent: 's-row', title: 'One row of HTML buttons', priority: 'now', html: '<p style="margin:0">One line</p>' });
  await inbox.server.inbox.setSettings({ allowHtml: true });
  await inbox.open(page);
  const dismiss = 'Dismiss without telling the agent';
  /** The boxes of the two text buttons and the icon button, and of the icon, read in one layout. */
  const measure = (row: import('@playwright/test').Locator, text: string, icon: string) => row.evaluate((el, names: string[]) => {
    const texts = [...el.querySelectorAll(names[0]!)];
    const box = (node: Element) => {
      const b = node.getBoundingClientRect();
      return { top: b.top, width: b.width, height: b.height, centreX: b.x + b.width / 2, centreY: b.y + b.height / 2 };
    };
    const iconButton = el.querySelector(names[1]!)!;
    return { send: box(texts[0]!), skip: box(texts[1]!), icon: box(iconButton), glyph: box(iconButton.querySelector('svg')!) };
  }, [text, icon] as string[]);
  /** The three visible buttons stand on one top edge and reach one height, and the icon button is a square, its glyph
   * centred. Reading the rendered boxes means a later token change that breaks the match fails this test. */
  const expectLined = async (row: import('@playwright/test').Locator, text: string, icon: string, at: string) => {
    const { send, skip, icon: dismissBox, glyph } = await measure(row, text, icon);
    expect(Math.abs(skip.height - send.height), `Skip for now against Send answer ${at}`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(dismissBox.height - send.height), `the dismiss button against Send answer ${at}`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(skip.top - send.top), `Skip for now's top ${at}`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(dismissBox.top - send.top), `the dismiss button's top ${at}`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(dismissBox.width - dismissBox.height), `the dismiss button stays square ${at}`).toBeLessThanOrEqual(0.5);
    expect(Math.abs(glyph.centreX - dismissBox.centreX), `the glyph's centre across ${at}`).toBeLessThanOrEqual(1);
    expect(Math.abs(glyph.centreY - dismissBox.centreY), `the glyph's centre down ${at}`).toBeLessThanOrEqual(1);
  };
  const rows = [
    ['One row of widget buttons', '.openui-buttons', '.openui-button-base', '.openui-icon-button'],
    ['One row of HTML buttons', '.html-answer-actions', '.btn', '.icon-btn'],
  ] as const;
  for (const [title, row, text, icon] of rows) {
    await page.locator('.q', { hasText: title }).click();
    const buttons = page.locator(`.focus-card ${row}`).last();
    await expect(buttons.getByRole('button', { name: dismiss })).toBeVisible();
    await expectLined(buttons, text, icon, `on ${title}`);
    // The row reads one height from the design tokens, so a larger text scale moves all three together.
    await page.evaluate(() => document.documentElement.style.setProperty('--text-scale', '1.4'));
    await expectLined(buttons, text, icon, `at a larger text scale on ${title}`);
    await page.evaluate(() => document.documentElement.style.removeProperty('--text-scale'));
  }
});

test('a short HTML card shrinks to its content and stays that height', async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: true });
  await inbox.agent.post({ id: 'short-html', agent: 's-short', title: 'A short HTML card', priority: 'now', html: '<p style="margin:0;height:40px">One line</p>' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'A short HTML card' }).click();
  const frame = page.locator('iframe.html-card');
  await expect.poll(async () => (await frame.boundingBox())?.height ?? 0).toBeLessThan(80);
  const first = (await frame.boundingBox())?.height;
  await page.setViewportSize({ width: 900, height: 700 });
  await page.waitForTimeout(500);
  expect((await frame.boundingBox())?.height).toBe(first);
});

test('a card body reads in the dim text color, with its title and bold words in the bright one', async ({ page }) => {
  await inbox.agent.post({ id: 'dim-body', agent: 's-dim-body', title: 'Dim body', text: 'Plain words and **bold words**.', recommendation: 'Do the safe thing.', options: [{ id: 'o1', label: 'Go' }], priority: 'now',
    body: 'root = Card([head, t, tbl, f])\nhead = CardHeader("Ticket header", "Its subtitle")\nt = TextContent("Body text from OpenUI.")\ntbl = Table([Col("Ticket", ["T-1"])])\nf = Form("f", none, [fc])\nnone = Buttons([])\nfc = FormControl("Priority", RadioGroup("prio", [RadioItem("Urgent", "", "u"), RadioItem("Low", "", "l")]))' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Dim body' }).click();
  const color = (sel: string) => page.locator(sel).first().evaluate((el) => getComputedStyle(el).color);
  const token = (name: string) => page.evaluate((n) => { const d = document.createElement('div'); d.style.color = `var(${n})`; document.body.append(d); const c = getComputedStyle(d).color; d.remove(); return c; }, name);
  const [muted, ink] = [await token('--body-text'), await token('--ink')];
  expect(await color('.focus-card .card-text p')).toBe(muted);
  expect(await color('.focus-card .card-text strong')).toBe(ink);
  expect(await color('.focus-card .card-title')).toBe(ink);
  expect(await page.locator('.focus-card').getByText('Body text from OpenUI.').evaluate((el) => getComputedStyle(el).color)).toBe(muted);
  expect(await page.locator('.focus-card td').first().evaluate((el) => getComputedStyle(el).color)).toBe(muted);
  const textColor = (text: string) => page.locator('.focus-card').getByText(text, { exact: true }).first().evaluate((el) => getComputedStyle(el).color);
  expect(await textColor('Ticket header')).toBe(ink);
  expect(await textColor('Its subtitle')).toBe(muted);
  expect(await textColor('Priority')).toBe(ink);
  expect(await textColor('Urgent')).toBe(muted);
});

test('a card that waits for you shows a raised hand in the queue, and a sent one does not', async ({ page }) => {
  await inbox.agent.post({ id: 'hand-wait', agent: 's-hand', title: 'Raise a hand for me', priority: 'now' });
  await inbox.agent.post({ id: 'hand-sent', agent: 's-hand', title: 'Already answered hand', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Already answered hand' }).click();
  await page.locator('.focus-card button', { hasText: 'Send answer' }).click();
  const icon = (title: string) => page.locator('.q', { hasText: title }).locator('.ico');
  await expect(icon('Raise a hand for me')).toHaveAttribute('aria-label', 'to answer');
  expect(await icon('Raise a hand for me').locator('path').first().getAttribute('d')).toBe('M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2');
  await expect.poll(async () => icon('Already answered hand').locator('path').first().getAttribute('d')).not.toBe('M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2');
});

test('the selected card shows a filled hand, and the other waiting cards an outline', async ({ page }) => {
  await inbox.agent.post({ id: 'fill-a', agent: 's-fill', title: 'Filled hand one', priority: 'now' });
  await inbox.agent.post({ id: 'fill-b', agent: 's-fill', title: 'Filled hand two', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Filled hand one' }).click();
  const filled = (title: string) => page.locator('.q', { hasText: title }).locator('.ico path.fill').count();
  await expect.poll(() => filled('Filled hand one')).toBe(1);
  expect(await filled('Filled hand two')).toBe(0);
  await page.locator('.q', { hasText: 'Filled hand two' }).click();
  await expect.poll(() => filled('Filled hand two')).toBe(1);
  expect(await filled('Filled hand one')).toBe(0);
});

test('the card shows its rough age at the top right, and the age moves on with the clock', async ({ page }) => {
  await page.clock.install({ time: Date.now() });
  await inbox.agent.post({ id: 'aged', agent: 's-age', title: 'How old am I', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'How old am I' }).click();
  const age = page.locator('.focus-card .meta .age');
  await expect(age).toHaveText('just now');
  await page.clock.fastForward(15 * 60_000);
  await expect(age).toHaveText('15 min ago');
  await page.clock.fastForward(60 * 60_000);
  await expect(age).toHaveText('1 h 20 min ago');
  // The card's icons follow the age, and the focus mode button closes the row.
  const toggle = page.locator('.focus-card .meta .focus-toggle');
  const group = page.locator('.focus-card .meta .card-actions');
  const [right, left, end, meta] = await Promise.all([age.evaluate((el) => el.getBoundingClientRect().right), group.evaluate((el) => el.getBoundingClientRect().left), toggle.evaluate((el) => el.getBoundingClientRect().right), page.locator('.focus-card .meta').evaluate((el) => el.getBoundingClientRect().right)]);
  expect(left - right).toBeGreaterThanOrEqual(0);
  expect(left - right).toBeLessThan(10);
  expect(Math.abs(meta - end)).toBeLessThan(2);
});

test('a reply an agent sent before linked follow-ups draws its Markdown on the card', async ({ page }) => {
  await inbox.agent.post({ id: 'reply-md', agent: 's-reply-md', title: 'Reply with Markdown', priority: 'now' });
  inbox.seedReplies('reply-md', ['**Deployed.** See [the run](https://example.com/run).\n\n- one\n- two']);
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Reply with Markdown' }).click();
  await expect(page.locator('.focus-card details')).toHaveCount(0);
  const reply = page.locator('.focus-card .reply-msg');
  await expect(reply.locator('strong', { hasText: 'Deployed.' })).toBeVisible();
  await expect(reply.locator('a[href="https://example.com/run"]')).toHaveText('the run');
  await expect(reply.locator('li')).toHaveCount(2);
  await expect(reply).not.toContainText('**');
  // Nothing in the queue or on the card offers an answer to a reply.
  await expect(page.locator('nav.queue h3', { hasText: 'Agent replied' })).toHaveCount(0);
  await expect(page.locator('.follow-up')).toHaveCount(0);
});

test('a link to a cleared card shows its title, and every unknown link on the card costs one request', async ({ page }) => {
  await inbox.agent.post({ id: 'cleared-a', agent: 's-cleared', title: 'Deploy to staging?', priority: 'now', text: 'The fix passes its tests.' });
  await inbox.agent.post({ id: 'cleared-b', agent: 's-cleared', title: 'Rotate the key?', priority: 'now' });
  await inbox.agent.close('cleared-a', 'resolved', 'Deployed.');
  await inbox.agent.close('cleared-b', 'resolved', 'Rotated.');
  inbox.server.inbox.archive({ token: 'test', role: 'owner' });
  await inbox.agent.post({ id: 'cleared-next', agent: 's-cleared', title: 'Promote to prod?', priority: 'now', text: 'Follows [[cleared-a]] and [[cleared-b]], not [[never-was]].' });
  const lookups: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/v1/cards?ids=')) lookups.push(r.url()); });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Promote to prod?' }).click();
  const text = page.locator('.focus-card .card-text');
  await expect(text.locator('.cleared-link', { hasText: 'Deploy to staging?' })).toHaveAttribute('title', /^Cleared on .+\nTaken back \(no longer waiting\) on .+\n\nThe fix passes its tests\.$/);
  await expect(text.locator('.cleared-link', { hasText: 'Rotate the key?' })).toBeVisible();
  await expect(text.locator('.unknown-link')).toHaveText('never-was');
  await expect(text.locator('.dead-link')).toHaveCount(0);
  expect(lookups).toHaveLength(1);
});

test('a link to a cleared card opens that card, which says it was cleared', async ({ page }) => {
  const here = inbox.server.url;
  await inbox.agent.post({ id: 'open-gone', agent: 's-open', title: 'Keep the old index?', priority: 'now', text: 'The old index serves the search page.' });
  await inbox.agent.close('open-gone', 'retracted', 'Not needed.');
  inbox.server.inbox.archive({ token: 'test', role: 'owner' });
  await inbox.agent.post({ id: 'open-next', agent: 's-open', title: 'Drop the old index?', priority: 'now', text: `After [[open-gone]], see [the same card](${here}/#card=open-gone).` });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Drop the old index?' }).click();
  const card = page.locator('.focus-card');
  const link = card.locator('.card-text a.cleared-link', { hasText: 'Keep the old index?' });
  await expect(link).toHaveCSS('cursor', 'pointer');
  await link.click();
  await expect(card.locator('h2.card-title')).toHaveText('Keep the old index?');
  // The person opened it to read it, so its text shows, under the line that says how it ended.
  await expect(card.locator('.card-text')).toBeVisible();
  await expect(card.locator('.card-text')).toContainText('The old index serves the search page.');
  await expect(page.locator('.closed-line')).toContainText('Not needed.');
  await expect(page.locator('.closed-line button', { hasText: 'Hide card' })).toBeVisible();
  await expect(card.locator('.note', { hasText: /^Cleared on / })).toBeVisible();
  // It takes no answer, so nothing on it says an answer is waiting for the agent.
  await expect(card.locator('.pill')).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe('#card=open-gone');
  // Back returns to the card with the link, and a link by the inbox's own address opens the cleared card too.
  await page.goBack();
  await expect(card.locator('h2.card-title')).toHaveText('Drop the old index?');
  await card.locator('.card-text a.cleared-link', { hasText: 'the same card' }).click();
  await expect(card.locator('h2.card-title')).toHaveText('Keep the old index?');
  // So does the card's address, opened in a new tab.
  await page.goto(`${here}/#card=open-gone`);
  await expect(page.locator('.focus-card h2.card-title')).toHaveText('Keep the old index?');
});

test('a cleared card opened from a link stays on screen through a state change, and is fetched once', async ({ page }) => {
  await inbox.agent.post({ id: 'stay-gone', agent: 's-stay', title: 'Rotate the old key?', priority: 'now', text: 'The old key signs nothing now.' });
  await inbox.agent.close('stay-gone', 'retracted', 'Rotated by hand.');
  inbox.server.inbox.archive({ token: 'test', role: 'owner' });
  await inbox.agent.post({ id: 'stay-next', agent: 's-stay', title: 'Revoke the old key?', priority: 'now', text: 'After [[stay-gone]].' });
  const fetches: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/v1/cards/stay-gone')) fetches.push(r.url()); });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Revoke the old key?' }).click();
  await page.locator('.focus-card .card-text a.cleared-link').click();
  const title = page.locator('.focus-card h2.card-title');
  await expect(title).toHaveText('Rotate the old key?');
  // A new card changes the state, and the page refreshes it while the cleared card is open.
  await inbox.agent.post({ id: 'stay-new', agent: 's-stay', title: 'A new question?', priority: 'later' });
  await expect(page.locator('.q', { hasText: 'A new question?' })).toBeVisible();
  await expect(title).toHaveText('Rotate the old key?');
  expect(fetches).toHaveLength(1);
});

test('a link to a card the inbox does not have leaves the card you were reading on screen', async ({ page }) => {
  const here = inbox.server.url;
  await inbox.agent.post({ id: 'miss-first', agent: 's-miss', title: 'The first card in the queue?', priority: 'now' });
  await inbox.agent.post({ id: 'miss-read', agent: 's-miss', title: 'The card being read?', priority: 'later', text: `See [a card that never was](${here}/#card=never-stored).` });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'The card being read?' }).click();
  await page.locator('.focus-card .card-text a', { hasText: 'a card that never was' }).click();
  await expect(page.locator('.focus-card h2.card-title')).toHaveText('The card being read?');
  await expect.poll(() => new URL(page.url()).hash).toBe('#card=miss-read');
});

test('the address of a card the inbox does not have says so, and keeps its address', async ({ page }) => {
  const here = inbox.server.url;
  await inbox.agent.post({ id: 'nf-waiting', agent: 's-nf', title: 'A card waiting for you?', priority: 'now' });
  await inbox.open(page);
  await page.goto(`${here}/#card=never-stored-here`);
  await expect(page.locator('.focus-card.done')).toHaveText(/This inbox has no card never-stored-here\./);
  await expect(page.locator('.focus-card h2.card-title')).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe('#card=never-stored-here');
});

test('a card link shows whether its card was answered, taken back, cleared or is still waiting', async ({ page }) => {
  const here = inbox.server.url;
  const owner = { token: 'test', role: 'owner' as const };
  await inbox.agent.post({ id: 'out-gone', agent: 's-out', title: 'Old question?', priority: 'now' });
  await inbox.agent.close('out-gone', 'retracted', 'Not needed.');
  inbox.server.inbox.archive(owner);
  await inbox.agent.post({ id: 'out-answered', agent: 's-out', title: 'Pick a region?', priority: 'now' });
  await inbox.agent.post({ id: 'out-back', agent: 's-out', title: 'Rename the table?', priority: 'now' });
  await inbox.agent.post({ id: 'out-open', agent: 's-out', title: 'Bump the version?', priority: 'now' });
  await inbox.agent.post({ id: 'out-own', agent: 's-out', title: 'Rotate the key?', priority: 'now' });
  await inbox.server.inbox.answer('out-answered', {});
  await inbox.agent.close('out-back', 'self-answered', 'Found it in the docs.');
  await inbox.agent.close('out-own', 'retracted', 'Done by hand.');
  await inbox.agent.post({ id: 'out-list', agent: 's-out', title: 'What next?', priority: 'now',
    text: `After [[out-answered]], [[out-back]], [[out-open]] and [[out-gone]], see [the key](${here}/#card=out-own) and [the old one](${here}/#card=out-gone).` });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'What next?' }).click();
  const text = page.locator('.focus-card .card-text');
  const answered = text.locator('.card-link', { hasText: 'Pick a region?' });
  await expect(answered.locator('.link-outcome')).toHaveText('answered');
  await expect(answered.locator('.link-outcome')).toHaveAttribute('data-outcome', 'answered');
  await expect(answered).toHaveAttribute('title', /^Answered on .+\n\nPick a region\?/);
  const back = text.locator('.card-link', { hasText: 'Rename the table?' });
  await expect(back.locator('.link-outcome')).toHaveText('taken back');
  await expect(back).toHaveAttribute('title', /^Taken back \(answered by agent\) on /);
  await expect(text.locator('.card-link', { hasText: 'Bump the version?' }).locator('.link-outcome')).toHaveCount(0);
  const gone = text.locator('.cleared-link', { hasText: 'Old question?' });
  await expect(gone.locator('.link-outcome')).toHaveText('taken back');
  await expect(gone).toHaveAttribute('title', /^Cleared on .+\nTaken back \(retracted by agent\) on /);
  const own = text.locator('a.card-link', { hasText: 'the key' });
  await expect(own.locator('.link-outcome')).toHaveText('taken back');
  // An own-address link to a cleared card stays a link to that card's address, with the cleared look and its outcome.
  const old = text.locator('a.cleared-link', { hasText: 'the old one' });
  await expect(old).toHaveAttribute('href', `${here}/#card=out-gone`);
  await expect(old.locator('.link-outcome')).toHaveText('taken back');
  await expect(old).toHaveAttribute('title', /^Cleared on .+\nTaken back \(retracted by agent\) on /);
  // The word reads without a hover, in both themes, from the page's color tokens.
  const [okColor, warnColor] = await page.evaluate(() => ['--ok', '--warn'].map((t) => { const s = document.createElement('span'); s.style.color = `var(${t})`; document.body.append(s); const c = getComputedStyle(s).color; s.remove(); return c; }));
  await expect(answered.locator('.link-outcome')).toHaveCSS('color', okColor!);
  await expect(back.locator('.link-outcome')).toHaveCSS('color', warnColor!);
  // A click opens the cleared card on the page, as for any own-address link, since a new tab would ask a locked inbox
  // for its PIN again.
  let popups = 0;
  page.on('popup', () => { popups += 1; });
  await old.click();
  await expect(page.locator('.focus-card h2.card-title')).toHaveText('Old question?');
  expect(popups).toBe(0);
});

test('a link to this inbox\'s own card address opens that card in place, not in a new tab', async ({ page }) => {
  const here = inbox.server.url;
  await inbox.agent.post({ id: 'linked-b', agent: 's-own', title: 'Ship the invoice fix?', priority: 'now', text: 'The fix passes its tests.' });
  await inbox.agent.post({ id: 'linked-a', agent: 's-own', title: 'Merge cards waiting?', priority: 'now', text: `First [#3282](${here}/#card=linked-b), then the rest.` });
  let popups = 0;
  page.on('popup', () => { popups += 1; });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Merge cards waiting?' }).click();
  await page.locator('.focus-card .card-text a.card-link', { hasText: '#3282' }).click();
  await expect(page.locator('.focus-card .card-title')).toHaveText('Ship the invoice fix?');
  expect(popups).toBe(0);
});
