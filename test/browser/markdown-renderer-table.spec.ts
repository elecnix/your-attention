// A body's MarkDownRenderer draws a table the way the card's text field does: as a table, not as one line of pipes.
// Nicolas reported it from a card of his own at 0.2.17, a four-column table written with \n escapes inside the
// renderer's string literal, which came back as raw text at laptop and phone width.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

// The escapes are the point: the OpenUI literal carries backslash-n, as the card Nicolas reported did.
const TABLE = '| Claim | Bedrock | LLM API | OpenRouter |\\n| -- | -- | -- | -- |\\n'
  + '| A long claim that needs to wrap over more than one line | True | True | False: the old value is dropped |\\n'
  + '| A second claim | True | False | True |\\n'
  + '| A third claim | False | True | True |';
const BODY = `root = Card([t])\nt = MarkDownRenderer("${TABLE}")\n`;

const drawn = (page: Page) => page.locator('.focus-card .card-body table');

/** Reads the table a body drew, and what sits around it, so a failure says what was drawn instead. */
async function shape(page: Page) {
  return page.locator('.focus-card .card-body').first().evaluate((el) => {
    const table = el.querySelector('table');
    if (!table) return { table: false, text: (el.textContent ?? '').replace(/\s+/g, ' ').slice(0, 240) };
    const head = Array.from(table.querySelectorAll('thead th')).map((c) => (c.textContent ?? '').trim());
    const rows = Array.from(table.querySelectorAll('tbody tr')).map((r) => r.querySelectorAll('td').length);
    return { table: true, head, rows };
  });
}

for (const [name, viewport] of [['laptop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`a table in MarkDownRenderer draws as a table at ${name} width`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await inbox.agent.post({ id: `table-${name}`, agent: 's-table', title: 'A table in a body', body: BODY });
    await inbox.openCard(page, 'A table in a body');
    await expect(drawn(page), 'the body drew its table as text').toBeVisible();
    const got = await shape(page);
    expect(got.head).toEqual(['Claim', 'Bedrock', 'LLM API', 'OpenRouter']);
    expect(got.rows).toEqual([4, 4, 4]);
    // The table is the card's own, not a box around it: a wrapper here breaks the anchors the remark feature finds.
    expect(await page.locator('.focus-card .card-text > table').count()).toBe(1);
  });
}

test('a picture in prose names an attachment of the card, as the Image widget does', async ({ page }) => {
  // A tiny PNG, so the page has something to load: the address is not the point, the name is.
  const src = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  await inbox.agent.post({
    id: 'named-picture', agent: 's-table', title: 'A named picture',
    body: 'root = Card([t])\nt = MarkDownRenderer("![A chart](chart.png)")\n',
    attachments: [{ src, name: 'chart.png', alt: 'A chart' }],
  });
  await inbox.openCard(page, 'A named picture');
  const drawn = page.locator('.focus-card .card-body img');
  await expect(drawn).toHaveCount(1);
  // The picture comes from the card's attachment, not from a relative address the page would have to fetch.
  await expect(drawn.first()).toHaveAttribute('src', /\/v1\/attachments\//);
});

test('a bare name with no attachment stays text, and the page fetches nothing', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (r) => { if (/missing-picture\.png/.test(r.url())) asked.push(r.url()); });
  await inbox.agent.post({
    id: 'bare-name', agent: 's-table', title: 'A bare picture name',
    body: 'root = Card([t])\nt = MarkDownRenderer("![A chart](missing-picture.png)")\n',
  });
  await inbox.openCard(page, 'A bare picture name');
  await expect(page.locator('.focus-card .card-body img')).toHaveCount(0);
  await expect(page.locator('.focus-card .card-body code')).toContainText('missing-picture.png');
  expect(asked, 'no request for a name that is no address').toEqual([]);
});
