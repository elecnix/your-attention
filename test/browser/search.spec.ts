// The search field in the queue, beside Group by: ⌘K (Ctrl+K elsewhere) focuses it, and typing filters the queue in the
// browser over the card summaries and the whole cards the page has fetched. Typing never asks the inbox for anything.
import { expect, test, type Page } from '@playwright/test';
import { resolvedColor, startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => {
  inbox = await startInbox();
  await inbox.agent.post({ id: 'cs-invoice', agent: 's-cs', title: 'Ship the invoice fix?', text: 'Short.', priority: 'now', tags: { topic: 'billing' } });
  await inbox.agent.post({ id: 'cs-long', agent: 's-cs', title: 'Pick a cache layer', text: `${'Background paragraph. '.repeat(30)}The zebra benchmark favours Redis.`, priority: 'later' });
  await inbox.agent.post({ id: 'cs-region', agent: 's-cs', title: 'Which region?', text: 'Latency only.', priority: 'soon', tags: { repo: 'acme/api' } });
  await inbox.agent.post({ id: 'cs-done', agent: 's-cs', title: 'Rename the branch?', priority: 'later' });
  await fetch(`${inbox.server.url}/v1/cards/cs-done/answer`, { method: 'POST', headers: { authorization: `Bearer ${inbox.server.ownerToken}`, 'content-type': 'application/json', 'x-your-attention': '1' }, body: JSON.stringify({ values: {}, comment: 'Use the quokka name.', version: 1 }) });
});
test.afterAll(async () => { await inbox.close(); });

const search = (page: Page) => page.getByRole('searchbox', { name: 'Search cards' });
const titles = (page: Page) => page.locator('.queue .q .t-title').allInnerTexts();

test('the queue has a quiet search field beside Group by, and the shortcut focuses it', async ({ page }) => {
  await inbox.open(page);
  await expect(search(page)).toBeVisible();
  await expect(search(page)).not.toBeFocused();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(search(page)).toBeFocused();
  // The field sits in the queue, right of the Group by choice, next to the list it filters.
  expect(await search(page).evaluate((el) => !!el.closest('.queue'))).toBe(true);
  const [field, select] = await Promise.all([search(page).boundingBox(), page.locator('.group-by select').boundingBox()]);
  expect(field!.x).toBeGreaterThan(select!.x + select!.width - 1);
  // The word in the empty field shows whole at the queue's own width.
  const word = await search(page).evaluate((el) => {
    const s = getComputedStyle(el);
    const probe = Object.assign(document.createElement('span'), { textContent: 'Search' });
    probe.style.cssText = `position: absolute; font-size: ${s.fontSize}`;
    document.body.append(probe);
    const width = probe.getBoundingClientRect().width;
    probe.remove();
    return { width, room: el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) };
  });
  expect(word.width).toBeLessThanOrEqual(word.room);
  // The browser keeps room for a clear button, which would cut the word. An empty field looks as it does with no button.
  await search(page).blur();
  const shown = await search(page).screenshot({ animations: 'disabled' });
  await page.addStyleTag({ content: '.search-field::-webkit-search-cancel-button { display: none !important; }' });
  expect(shown.equals(await search(page).screenshot({ animations: 'disabled' }))).toBe(true);
  // Beside it, not above it: the two share a line.
  expect(Math.abs(field!.y - select!.y)).toBeLessThanOrEqual(8);
});

test('a narrow queue wraps the search field to its own line instead of overflowing', async ({ page }) => {
  await inbox.open(page);
  const field = search(page);
  const queue = page.locator('.queue');
  // The resizer sets this width, so a narrow queue at a desktop viewport is the case that used to overflow.
  await page.locator('.layout').evaluate((el) => (el as HTMLElement).style.setProperty('--queue-w', '170px'));
  await expect.poll(async () => {
    const [f, q] = await Promise.all([field.boundingBox(), queue.boundingBox()]);
    return f!.x + f!.width <= q!.x + q!.width + 1;
  }).toBe(true);
});

test('typing a card id finds that card in the queue', async ({ page }) => {
  const id = (await inbox.state()).cards.find((c) => c.title === 'Rename the branch?')!.id;
  await inbox.open(page);
  await search(page).fill(id);
  expect(await titles(page)).toEqual(['Rename the branch?']);
  await search(page).fill(id.toUpperCase());
  expect(await titles(page)).toEqual(['Rename the branch?']);
});

test('a title match filters the queue and highlights the match', async ({ page }) => {
  await inbox.open(page);
  await search(page).fill('INVOICE');
  expect(await titles(page)).toEqual(['Ship the invoice fix?']);
  await expect(page.locator('.queue .q mark')).toHaveText('invoice');
  await expect(page.locator('.queue [role=status]')).toHaveText('1 card matches');
});

test('a tag match finds the card', async ({ page }) => {
  await inbox.open(page);
  await search(page).fill('acme/api');
  expect(await titles(page)).toEqual(['Which region?']);
});

test('a match in the whole text of an opened card shows a snippet, and a card never opened is found by its summary only', async ({ page }) => {
  await inbox.open(page);
  await search(page).fill('zebra');
  await expect(page.locator('.queue .q')).toHaveCount(0);
  await expect(page.locator('.queue [role=status]')).toHaveText('No card matches');
  await search(page).fill('');
  await page.locator('.q', { hasText: 'Pick a cache layer' }).click();
  await expect(page.locator('.focus-card .card-title')).toHaveText('Pick a cache layer');
  await search(page).fill('zebra');
  expect(await titles(page)).toEqual(['Pick a cache layer']);
  await expect(page.locator('.queue .q .snippet')).toContainText('The zebra benchmark favours Redis.');
  await expect(page.locator('.queue .q .snippet mark')).toHaveText('zebra');
});

test('a match in an answer comment finds the card in Sent', async ({ page }) => {
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Rename the branch?' }).click();
  await expect(page.locator('.focus-card .note.ok')).toContainText('quokka');
  await search(page).fill('quokka');
  expect(await titles(page)).toEqual(['Rename the branch?']);
  await expect(page.locator('.queue .q .snippet')).toContainText('Use the quokka name.');
});

test('a result opens its card', async ({ page }) => {
  await inbox.open(page);
  await search(page).fill('region');
  await page.locator('.queue .q', { hasText: 'Which region?' }).click();
  await expect(page.locator('.focus-card .card-title')).toHaveText('Which region?');
  await expect(search(page)).toHaveValue('region');
});

test('typing sends no request to the inbox', async ({ page }) => {
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Pick a cache layer' }).click();
  await expect(page.locator('.focus-card .card-title')).toHaveText('Pick a cache layer');
  // Let the ahead-of-time fetches of the neighbours finish before counting.
  await page.waitForTimeout(500);
  const seen: string[] = [];
  page.on('request', (r) => seen.push(r.url()));
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type('zebra benchmark', { delay: 15 });
  await expect(page.locator('.queue .q')).toHaveCount(1);
  await page.waitForTimeout(300);
  expect(seen.filter((u) => u.startsWith(inbox.server.url) && !u.includes('/v1/person/'))).toEqual([]);
});

test('Escape clears the field and returns focus to where it was', async ({ page }) => {
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Which region?' }).click();
  const comment = page.locator('.focus-card textarea').first();
  await comment.fill('half a thought');
  await page.keyboard.press('ControlOrMeta+k');
  await expect(search(page)).toBeFocused();
  await page.keyboard.type('invoice');
  await expect(page.locator('.queue .q')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(search(page)).toHaveValue('');
  await expect(comment).toBeFocused();
  await expect(comment).toHaveValue('half a thought');
  expect((await titles(page)).length).toBe(4);
});

test('a search keeps saying so when every waiting card sits in a collapsed group', async ({ page }) => {
  const own = await startInbox();
  try {
    await own.agent.post({ id: 'cg-a', agent: 's-cg', title: 'Urgent alpha question', priority: 'now' });
    await own.agent.post({ id: 'cg-b', agent: 's-cg', title: 'Calm bravo question', priority: 'soon' });
    await own.open(page);
    await page.locator('.queue h3 .fold', { hasText: /waiting for you/i }).click();
    // A fresh visit with nothing open: the collapsed groups hide every waiting card.
    await page.goto('about:blank');
    await page.goto(own.server.url);
    await expect(page.locator('.focus-card')).toContainText('Every waiting card is in a collapsed group');
    await search(page).fill('bravo');
    await expect(page.locator('.queue [role=status]')).toHaveText('1 card matches');
    await expect(page.locator('.focus-card')).toContainText('Every waiting card is in a collapsed group');
  } finally { await own.close(); }
});

// The open card marks a match with the browser's highlight registry, so the page never rewrites the text under the
// person's caret. A test reads the ranges the browser paints, and the part of the card each one sits in.
const marksInCard = (page: Page) => page.evaluate(() => {
  const registry = (globalThis as unknown as { CSS?: { highlights?: Map<string, Set<Range>> } }).CSS?.highlights;
  const set = registry && registry.get('search-match');
  if (!set) return [] as { text: string; where: string }[];
  return [...set].map((r) => {
    const node = r.commonAncestorContainer;
    const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
    const zone = el && el.closest('.card-title, .card-text, .card-body, .note, textarea, input');
    const where = !zone ? 'card'
      : zone.tagName === 'TEXTAREA' || zone.tagName === 'INPUT' ? 'field'
        : zone.classList.contains('card-title') ? 'title'
          : zone.classList.contains('card-text') ? 'text'
            : zone.classList.contains('card-body') ? 'body' : 'note';
    return { text: r.toString(), where };
  });
});

// Whether the first match the card marks sits inside the window, which is where a card that opens on its match puts it.
const firstMarkOnScreen = (page: Page) => page.evaluate(() => {
  const registry = (globalThis as unknown as { CSS?: { highlights?: Map<string, Set<Range>> } }).CSS?.highlights;
  const range = [...((registry && registry.get('search-match')) || [])][0];
  if (!range) return false;
  const box = range.getBoundingClientRect();
  return box.top >= 0 && box.bottom <= window.innerHeight && box.height > 0;
});

// A card that holds the searched word in its title, its text, its body, a question, an option and its description.
const markedInbox = async () => {
  const own = await startInbox();
  await own.agent.post({ id: 'hl-q', agent: 's-hl', priority: 'now', title: 'Which SQLite file backs the queue?', text: 'SQLite first.',
    body: 'root = TextContent("The SQLite file sits beside the binary.")',
    questions: [{ question: 'Which SQLite build?', text: 'A SQLite build with FTS5.', options: [{ label: 'SQLite bundled', description: 'Ships with the SQLite package.' }, { label: 'Postgres' }] }] });
  return own;
};

test('a search result opens with its matches marked inside the card', async ({ page }) => {
  const own = await markedInbox();
  try {
    await own.open(page);
    await search(page).fill('sqlite');
    await page.locator('.queue .q', { hasText: 'Which SQLite file backs the queue?' }).click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Which SQLite file backs the queue?');
    // The list marks a match in the query's own case; the card marks every match, in the field it sits in.
    await expect.poll(async () => (await marksInCard(page)).length).toBeGreaterThanOrEqual(7);
    const marks = await marksInCard(page);
    expect(new Set(marks.map((m) => m.text))).toEqual(new Set(['SQLite']));
    // The title, the text, the body, the question, its text, the option and its description all hold the word.
    expect(marks.filter((m) => m.where === 'title').length).toBe(1);
    expect(marks.filter((m) => m.where === 'text').length).toBeGreaterThanOrEqual(4);
    expect(marks.filter((m) => m.where === 'body').length).toBeGreaterThanOrEqual(2);
    // The card paints a match with the fill the queue's own <mark> takes, so the two read as one highlight.
    const declared = await page.evaluate(() => {
      const rules: CSSStyleRule[] = [];
      for (const sheet of Array.from(document.styleSheets)) {
        const walk = (list: CSSRuleList) => { for (const rule of Array.from(list)) { rules.push(rule as CSSStyleRule); if ((rule as CSSGroupingRule).cssRules) walk((rule as CSSGroupingRule).cssRules); } };
        try { walk(sheet.cssRules); } catch { /* a sheet this page may not read holds nothing of ours */ }
      }
      const rule = rules.find((r) => (r.selectorText || '').includes('::highlight(search-match)'));
      return (rule && rule.style.backgroundColor) || '';
    });
    const listFill = await page.locator('.queue mark').first().evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(declared).toBeTruthy();
    expect(await resolvedColor(page, declared, '.queue')).toBe(listFill);
  } finally { await own.close(); }
});

test('a query changed in the frame that scrolls the card marks only its own terms and moves nothing', async ({ page }) => {
  const own = await startInbox();
  try {
    await own.agent.post({ id: 'frame-target', agent: 's-fr', title: 'Pick a cache layer', text: `${'Filler sentence. '.repeat(120)}The zebra benchmark favours Redis.`, priority: 'later' });
    await own.agent.post({ id: 'frame-open', agent: 's-fr', title: 'Which region?', text: 'Latency only.', priority: 'now' });
    await own.open(page);
    await page.locator('.q', { hasText: 'Which region?' }).click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Which region?');
    // Frames stop here, so the scroll this card's opening asks for waits while the query changes under it.
    await page.clock.install();
    await page.clock.pauseAt(new Date());
    await search(page).fill('zebra');
    await page.locator('.queue .q').first().click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Pick a cache layer');
    const before = await page.evaluate(() => Math.round(window.scrollY));
    await search(page).fill('benchmark');
    await expect.poll(async () => [...new Set((await marksInCard(page)).map((m) => m.text))]).toEqual(['benchmark']);
    // The frame the first query asked for has left with its render: it marks nothing and scrolls nowhere.
    await page.clock.runFor(100);
    expect([...new Set((await marksInCard(page)).map((m) => m.text))]).toEqual(['benchmark']);
    expect(await page.evaluate(() => Math.round(window.scrollY))).toBe(before);
  } finally { await own.close(); }
});

test('a card opened on a match it does not draw marks nothing, and a later term never moves the page', async ({ page }) => {
  const own = await startInbox();
  try {
    // The search reads the card id and the card never draws it, so 'zebra' finds this card and marks nothing inside it.
    await own.agent.post({ id: 'zebra-and-cache', agent: 's-hl', title: 'Pick a cache layer', text: 'Short.',
      body: `root = TextContent("${'Background paragraph. '.repeat(300)}The quokka benchmark favours Redis.")` });
    await own.agent.post({ id: 'other-region', agent: 's-hl', title: 'Which region?', text: 'Latency only.' });
    await own.open(page);
    // Another card is open when the query is typed, so this one opens under it, on a match it does not draw.
    await page.locator('.queue .q', { hasText: 'Which region?' }).click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Which region?');
    await search(page).fill('zebra');
    await expect(page.locator('.queue .q')).toHaveCount(1);
    await page.locator('.queue .q').first().click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Pick a cache layer');
    await expect.poll(async () => (await marksInCard(page)).length).toBe(0);
    // A later term does mark the card, and it sits past the bottom of the window. The page stays where the person left it:
    // a card that moves under them loses their place (DP5).
    const before = await page.evaluate(() => Math.round(window.scrollY));
    await page.keyboard.press('ControlOrMeta+k');
    await page.keyboard.type(' quokka');
    await expect.poll(async () => (await marksInCard(page)).length).toBeGreaterThanOrEqual(1);
    await page.waitForTimeout(400);
    expect(await page.evaluate(() => Math.round(window.scrollY))).toBe(before);
  } finally { await own.close(); }
});

test('changing the query changes the marks inside the open card, and clearing it removes them', async ({ page }) => {
  const own = await markedInbox();
  try {
    await own.open(page);
    await page.locator('.q', { hasText: 'Which SQLite file backs the queue?' }).click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Which SQLite file backs the queue?');
    expect(await marksInCard(page)).toEqual([]);
    await search(page).fill('SQLite');
    await expect.poll(async () => (await marksInCard(page)).length).toBeGreaterThanOrEqual(7);
    // A narrower query marks only what it matches, live, with no reload and no request.
    await search(page).fill('first');
    await expect.poll(async () => [...new Set((await marksInCard(page)).map((m) => m.text))]).toEqual(['first']);
    // A query that matches nothing in the card leaves it unmarked.
    await search(page).fill('zzz-nothing-here');
    await expect.poll(async () => (await marksInCard(page)).length).toBe(0);
    // A matching query marks it again, and emptying the field takes those marks away.
    await search(page).fill('sqlite');
    await expect.poll(async () => (await marksInCard(page)).length).toBeGreaterThanOrEqual(7);
    await search(page).fill('');
    await expect.poll(async () => (await marksInCard(page)).length).toBe(0);
  } finally { await own.close(); }
});

test('the marks never reach a field, and typing in the search leaves the field and the scroll where they were', async ({ page }) => {
  const own = await startInbox();
  try {
    await own.agent.post({ id: 'hl-long', agent: 's-hl', title: 'Pick a cache layer', text: `${'Background paragraph. '.repeat(200)}The zebra benchmark favours Redis.` });
    await own.open(page);
    await page.locator('.q', { hasText: 'Pick a cache layer' }).click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Pick a cache layer');
    const comment = page.locator('.focus-card textarea').first();
    await comment.fill('sqlite xylophone');
    await comment.evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(3, 3));
    // The search field takes the focus first, so focusing it never scrolls the page; then the person scrolls down to
    // read the card, and types.
    await search(page).focus();
    await page.evaluate(() => window.scrollBy(0, 200));
    const before = await page.evaluate(() => {
      const field = document.querySelector('.focus-card textarea') as HTMLTextAreaElement;
      return { y: Math.round(window.scrollY), value: field.value, caret: field.selectionStart };
    });
    expect(before.y).toBeGreaterThan(0);
    await page.keyboard.type('paragraph', { delay: 20 });
    await expect.poll(async () => (await marksInCard(page)).length).toBeGreaterThanOrEqual(2);
    const after = await page.evaluate(() => {
      const field = document.querySelector('.focus-card textarea') as HTMLTextAreaElement;
      return { y: Math.round(window.scrollY), value: field.value, caret: field.selectionStart };
    });
    expect(after).toEqual(before);
    // Nothing the person typed in the field is marked, and the field keeps what it held.
    const marks = await marksInCard(page);
    expect(marks.every((m) => m.text.toLowerCase() === 'paragraph' && m.where !== 'field')).toBe(true);
    expect(await comment.inputValue()).toBe('sqlite xylophone');
  } finally { await own.close(); }
});

test('a card opened under a query scrolls to its first match at a desktop and at a phone width, and a query typed later leaves the page alone', async ({ page }) => {
  const own = await startInbox();
  try {
    // A tall card opens by itself, so on a phone the matching card waits below the fold in the queue.
    await own.agent.post({ id: 'scroll-open', agent: 's-sc', title: 'Which region?', text: `${'Filler sentence. '.repeat(120)}`, priority: 'now' });
    await own.agent.post({ id: 'scroll-target', agent: 's-sc', title: 'Pick a cache layer', text: `${'Filler sentence. '.repeat(120)}The zebra benchmark favours Redis.`, priority: 'later' });
    for (const viewport of [{ width: 1280, height: 720 }, { width: 390, height: 720 }]) {
      await page.setViewportSize(viewport);
      await own.open(page);
      await expect(page.locator('.focus-card .card-title')).toHaveText('Which region?');
      await search(page).fill('zebra');
      await expect(page.locator('.queue .q')).toHaveCount(1);
      await page.locator('.queue .q').first().click();
      await expect(page.locator('.focus-card .card-title')).toHaveText('Pick a cache layer');
      // A phone also scrolls the card's own top into view as it opens, and the match must still be on screen after that.
      await expect.poll(() => firstMarkOnScreen(page)).toBe(true);
      // A query typed after the card opened never moves the page the person was reading. The field takes the focus
      // first, since on a phone it sits in the queue below the card and the browser scrolls it into view once.
      await search(page).focus();
      const before = await page.evaluate(() => Math.round(window.scrollY));
      await page.keyboard.type(' zebra');
      await expect.poll(async () => (await marksInCard(page)).length).toBeGreaterThanOrEqual(1);
      expect(await page.evaluate(() => Math.round(window.scrollY))).toBe(before);
    }
  } finally { await own.close(); }
});
