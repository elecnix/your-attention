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
    const rect = table.getBoundingClientRect();
    const scroll = table.parentElement as HTMLElement;
    const host = (table.closest('.card-body') as HTMLElement).getBoundingClientRect();
    const cs = getComputedStyle(scroll);
    return {
      table: true, head, rows,
      width: Math.round(rect.width),
      scrollWidth: Math.round(scroll.getBoundingClientRect().width),
      hostWidth: Math.round(host.width),
      scrolls: cs.overflowX,
    };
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
    // The table sits in a box as wide as the column, which scrolls when the table needs more, so the card keeps its width.
    expect(got.scrolls).toBe('auto');
    expect(got.scrollWidth!).toBeLessThanOrEqual(got.hostWidth! + 1);
  });
}
