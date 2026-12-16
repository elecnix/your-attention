// A remark anchored to the text it is about: the icon over a selection, the form a click opens, the list the card keeps,
// and the answer the agent reads. A laptop drags with the mouse; a phone selects with the browser's own handles, which the
// page never intercepts, and gets a target big enough for a thumb.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
const TEXT = 'Ship the migration on Friday. Take a backup first, and keep a rollback that has been rehearsed. Read https://example.com/runbook before you start.';
const TABLE_BODY = [
  'root = Card([table])',
  'table = Table([Col("Step", ["Back up", "Migrate"]), Col("Owner", ["Ana", "Bilal"])])',
].join('\n');

test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

/** Post a card of this test's own, so one test's answer never shows on the next one's card. */
let posted = 0;
async function textCard(text = TEXT): Promise<{ id: string; title: string }> {
  posted += 1;
  const id = `anchor-text-${posted}`;
  const title = `Ship the migration? ${posted}`;
  await inbox.agent.post({ id, agent: 's-anchor', title, text, priority: 'now' });
  return { id, title };
}

/** One page function over the text of `selector`: `whole` selects `needle`, and `first` or `last` answer the pixel inside
 * its first or last character. The text is drawn in more than one node around a link, so the needle is found by its offset
 * in the whole element. A pixel inside a glyph only, since Chromium leaves the caret where it is when the point falls
 * between two of them, and a drag from such a point selects nothing at all. */
async function textAt(page: Page, selector: string, needle: string, which: 'whole' | 'first' | 'last'): Promise<{ x?: number; y?: number; bottom?: number; right?: number }> {
  return page.evaluate(({ selector, needle, which }) => {
    const root = document.querySelector(selector);
    if (!root) throw new Error(`no ${selector}`);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes: { node: Node; start: number; length: number }[] = [];
    let text = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      nodes.push({ node, start: text.length, length: (node.textContent || '').length });
      text += node.textContent || '';
    }
    const at = text.indexOf(needle);
    if (at < 0) throw new Error(`${needle} is not drawn in ${selector}`);
    // A start at a node's boundary takes the next node, and an end takes the node it closes, so a selection that ends on a
    // link's last character still ends inside the link.
    const place = (offset: number, end: boolean) => {
      for (const n of nodes) {
        if (offset < n.start + n.length) return { node: n.node, offset: offset - n.start };
        if (end && offset === n.start + n.length) return { node: n.node, offset: n.length };
      }
      // An offset at the end of the text is the end of its last node, so the loop returns for every offset the text holds.
      // A trailing empty node would otherwise have no offset to give, and the last node's end answers it either way.
      const last = nodes[nodes.length - 1];
      if (last) return { node: last.node, offset: last.length };
      throw new Error(`${selector} has no text`);
    };
    const start = which === 'last' ? at + needle.length - 1 : at;
    const finish = which === 'whole' ? at + needle.length : start + 1;
    const from = place(start, false);
    const to = place(finish, which === 'whole');
    const range = document.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    if (which === 'whole') {
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      return {};
    }
    const r = range.getBoundingClientRect();
    return { x: Math.round(which === 'last' ? r.right - 1 : r.left + 1), y: Math.round(r.y + r.height / 2), bottom: Math.round(r.bottom), right: Math.round(r.right) };
  }, { selector, needle, which });
}

/** The middle of the first or last character of `needle`, as the page draws it in that element. */
async function char(page: Page, selector: string, needle: string, which: 'first' | 'last' = 'first'): Promise<{ x: number; y: number; bottom: number; right: number }> {
  const { x, y, bottom, right } = await textAt(page, selector, needle, which);
  return { x: x!, y: y!, bottom: bottom!, right: right! };
}

/** Open a card and wait until it is drawn where it will stay: its fonts loaded and two frames painted, since a drag read
 * before a reflow would start over other words than the ones it measured. */
async function focus(page: Page, title: string): Promise<void> {
  await page.locator('.queue .q', { hasText: title }).click();
  await expect(page.locator('.focus-card .card-title')).toHaveText(title);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(undefined)))));
}

/** Drag over `needle` as a person does with a mouse. */
async function dragOver(page: Page, selector: string, needle: string): Promise<void> {
  const [from, to] = await Promise.all([char(page, selector, needle), char(page, selector, needle, 'last')]);
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up();
}

/** Select `needle` the way a phone's own handles leave it, and let the page see the selection. */
const setSelection = (page: Page, selector: string, needle: string): Promise<void> => textAt(page, selector, needle, 'whole').then(() => undefined);

const icon = (page: Page) => page.getByRole('button', { name: 'Comment on the selected text' });
const form = (page: Page) => page.getByRole('dialog', { name: 'Comment on the selected text' });
/** The remarks drawn on the card's words, by the one key each gives the keyboard. The pointer reads them by their words. */
const marks = (page: Page) => page.locator('.anchors .mark-key');
/** What the page underlines as remarks, as the text of each range the highlight holds. */
const underlined = (page: Page, name = 'remark') => page.evaluate((name) => [...((CSS.highlights.get(name) as unknown as Set<Range>) ?? [])].map((r) => r.toString()), name);
/** Where the first remark's underline starts: the text of its node, the offset in it, and whether a table cell holds it. */
const underlineStart = (page: Page) => page.evaluate(() => {
  const r = [...((CSS.highlights.get('remark') as unknown as Set<Range>) ?? [])][0];
  return r ? { text: r.startContainer.textContent ?? '', offset: r.startOffset, inCell: !!r.startContainer.parentElement?.closest('td') } : undefined;
});
/** The remarks as quote and text, without the context around each quote, which one test checks on its own. */
const plain = (list: { quote: string; text: string }[] | undefined) => list?.map(({ quote, text }) => ({ quote, text }));
/** Put the pointer over a word of a remark's quote. */
async function overWords(page: Page, needle: string, selector = '.focus-card .card-text'): Promise<{ x: number; y: number; bottom: number }> {
  const at = await char(page, selector, needle);
  await page.mouse.move(at.x, at.y);
  return at;
}
/** Post a card of this test's own, open the page, and open the card on it. */
async function openCard(page: Page, text?: string): Promise<{ id: string; title: string }> {
  const card = await textCard(text);
  await inbox.open(page);
  await focus(page, card.title);
  return card;
}
/** Drag over `needle` and open the form from the icon the selection offers. */
async function openForm(page: Page, selector: string, needle: string): Promise<void> {
  await dragOver(page, selector, needle);
  await expect(icon(page)).toBeVisible();
  await icon(page).click();
}
/** Add a remark on `needle` through the form, as a person does. */
async function addRemark(page: Page, selector: string, needle: string, text: string): Promise<void> {
  await openForm(page, selector, needle);
  await form(page).getByRole('textbox').fill(text);
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  await expect(form(page)).toBeHidden();
}

test('a drag over the text offers the icon, and the form opens at the selection', async ({ page }) => {
  const card = await openCard(page);
  const text = page.locator('.focus-card .card-text');
  await dragOver(page, '.focus-card .card-text', 'keep a rollback that has been rehearsed');
  await expect(icon(page)).toBeVisible();
  // The icon sits at the end of the selection and below the line it ends on, so it covers none of the selected words.
  const selectionEnd = await char(page, '.focus-card .card-text', 'keep a rollback that has been rehearsed', 'last');
  const placed = await icon(page).boundingBox();
  expect(placed!.x).toBeGreaterThan(selectionEnd.right - placed!.width - 1);
  expect(placed!.y).toBeGreaterThanOrEqual(selectionEnd.bottom - 1);

  await icon(page).click();
  await expect(form(page)).toBeVisible();
  // The form shows the words it is about, and a text box ready for the thumb or the keyboard.
  await expect(form(page).locator('.anchor-quote')).toHaveText('keep a rollback that has been rehearsed');
  await expect(form(page).getByRole('textbox')).toBeFocused();
  await form(page).getByRole('textbox').fill('Who rehearses it, and when?');
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  await expect(form(page)).toBeHidden();
  // The selection ends with the form, and the words it quoted carry the remark, as a document editor's comment does: an
  // underline under them, and no list under the text and no icon beside them.
  expect(await page.evaluate(() => window.getSelection()!.isCollapsed)).toBe(true);
  await expect(marks(page)).toHaveCount(1);
  await expect.poll(() => underlined(page)).toEqual(['keep a rollback that has been rehearsed']);
  await expect(page.locator('.anchors .anchor-list')).toHaveCount(0);
  await expect(icon(page)).toHaveCount(0);
  // The pointer over the words shows the remark under them.
  const words = await overWords(page, 'rehearsed');
  const preview = page.locator('.anchors .anchor-preview');
  await expect(preview).toHaveText('Who rehearses it, and when?');
  expect((await preview.boundingBox())!.y).toBeGreaterThanOrEqual(words.bottom - 1);
  // A click on the words opens the remark's editor next to them, under their line.
  await page.mouse.click(words.x, words.y);
  const editing = page.getByRole('dialog', { name: 'Edit the comment on "keep a rollback that has been rehearsed"' });
  await expect(editing).toBeVisible();
  await expect(editing.getByRole('textbox')).toHaveValue('Who rehearses it, and when?');
  expect((await editing.boundingBox())!.y).toBeGreaterThanOrEqual(words.bottom - 1);
  await expect(preview).toHaveCount(0);
  await editing.getByRole('button', { name: 'Cancel' }).click();
  await expect(editing).toBeHidden();
  await expect(text).toBeVisible();

  await page.getByRole('button', { name: 'Send answer' }).click();
  // Each remark carries up to 32 characters on either side of its quote, as the W3C text quote selector does.
  const quote = 'keep a rollback that has been rehearsed';
  const prefix = TEXT.slice(0, TEXT.indexOf(quote)).slice(-32);
  const suffix = TEXT.slice(TEXT.indexOf(quote) + quote.length).slice(0, 32);
  await expect.poll(async () => (await inbox.detail(card.id)).answer?.comments).toEqual([
    { quote, prefix, suffix, where: { field: 'text', kind: 'paragraph' }, text: 'Who rehearses it, and when?' },
  ]);
  // The answer the person reads repeats the quote beside the remark, so what the agent reads is on the card. The page
  // opens the next card as the answer lands, so the receipt is read by opening the card again, once its row reads as
  // answered and the page has left it.
  const row = page.locator('.queue .q', { hasText: card.title });
  await expect(row.locator('.ico.open, .ico.open-filled')).toHaveCount(0);
  await focus(page, card.title);
  await expect(page.locator('.focus-card .note.ok')).toContainText(`Comment on the text, on "…${prefix}{==${quote}==}${suffix}…": Who rehearses it, and when?`);
  // Nothing waits any more: the words keep a sent remark's underline, and a click on them reads it without changing it.
  await expect(marks(page)).toHaveCount(1);
  await expect.poll(() => underlined(page, 'remark-sent')).toEqual([quote]);
  await expect(page.locator('.anchors .anchor-item')).toHaveCount(0);
  const sentAt = await overWords(page, 'rehearsed');
  await page.mouse.click(sentAt.x, sentAt.y);
  const reading = page.getByRole('dialog', { name: `Your comment on "${quote}"` });
  await expect(reading).toContainText('Who rehearses it, and when?');
  await expect(reading.getByRole('textbox')).toHaveCount(0);
});

test('a remark on words the card says twice underlines the place the person selected', async ({ page }) => {
  const card = await openCard(page, 'Friday is fine for the backup. Friday is late for the release.');
  // Select the second Friday, which the first match of the words alone would never find.
  await page.evaluate(() => {
    const root = document.querySelector('.focus-card .card-text')!;
    const node = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode()!;
    const at = node.textContent!.lastIndexOf('Friday');
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + 'Friday'.length);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await expect(icon(page)).toBeVisible();
  await icon(page).click();
  await form(page).getByRole('textbox').fill('The release can wait until Monday.');
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  const second = async () => {
    const start = await underlineStart(page);
    return !!start && start.text.lastIndexOf('Friday') === start.offset;
  };
  await expect.poll(second).toBe(true);
  // The page keeps the context with the remark, so a reload underlines the same place.
  await page.reload();
  await focus(page, card.title);
  await expect.poll(second).toBe(true);
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.detail(card.id)).answer?.comments).toEqual([
    // The context comes from the card's text alone: the title above it and the answer form below it are other parts.
    { quote: 'Friday', prefix: 'Friday is fine for the backup. ', suffix: ' is late for the release.', where: { field: 'text', kind: 'paragraph' }, text: 'The release can wait until Monday.' },
  ]);
});

test('Escape closes the form with nothing saved, and leaves the card open', async ({ page }) => {
  const card = await openCard(page);
  await openForm(page, '.focus-card .card-text', 'Take a backup first');
  await form(page).getByRole('textbox').fill('Nothing comes of this.');
  await page.keyboard.press('Escape');
  await expect(form(page)).toBeHidden();
  await expect(marks(page)).toHaveCount(0);
  // Nothing was sent either: the card is still the person's to answer.
  await expect(page.locator('.focus-card .note.ok')).toHaveCount(0);
  await expect(page.locator('.focus-card .card-title')).toHaveText(card.title);
  expect((await inbox.detail(card.id)).answer).toBeUndefined();
});

test('the form stays when the page scrolls under it, and the icon goes', async ({ page }) => {
  await openCard(page, ['Ship the migration on Friday.', ...Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of the plan.`)].join('\n\n'));
  await openForm(page, '.focus-card .card-text', 'Ship the migration on Friday');
  await expect(form(page)).toBeVisible();
  await form(page).getByRole('textbox').fill('Keep the form open through this.');
  // A phone scrolls as its keyboard opens, and a field the page focuses can scroll it too. The icon points at words whose
  // place on the page the scroll changed, so it goes; the form reads the words themselves, so it stays.
  await page.evaluate(() => window.scrollTo(0, 160));
  await expect(form(page)).toBeVisible();
  await expect(form(page).getByRole('textbox')).toHaveValue('Keep the form open through this.');
  await expect(icon(page)).toHaveCount(0);
});

test('a refused answer keeps the remarks', async ({ page }) => {
  const card = await openCard(page);
  await addRemark(page, '.focus-card .card-text', 'Take a backup first', 'Check that it restores.');
  await expect(marks(page)).toHaveCount(1);
  // The inbox refuses the answer, so nothing of it went: the remark waits with its quote for the next try.
  await page.route('**/v1/cards/*/answer', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'the inbox answered 409' }) }));
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(marks(page)).toHaveCount(1);
  await expect.poll(() => underlined(page)).toEqual(['Take a backup first']);
  expect(await page.evaluate((id) => localStorage.getItem(`remarks:${id}`), card.id)).toContain('Check that it restores.');
  expect((await inbox.detail(card.id)).answer).toBeUndefined();
});

test('a remark on words past 200 characters of card text is not called gone', async ({ page }) => {
  // The card's words run well past the length a quote keeps, and the phrase the remark quotes sits after that point.
  await openCard(page, [`${'Background paragraph. '.repeat(20)}The zebra benchmark favours Redis.`, 'before you start.'].join('\n\n'));
  await addRemark(page, '.focus-card .card-text', 'The zebra benchmark favours Redis.', 'Check the quokka numbers before you rely on it.');
  await expect(marks(page)).toHaveCount(1);
  // The words are on the card, so the remark says nothing about them being gone. The list measures the card a frame after
  // it draws, so the assertion polls that measure rather than reading before it.
  await expect(page.locator('.anchors .anchor-gone')).toHaveCount(0);
  await page.waitForTimeout(250);
  await expect(page.locator('.anchors .anchor-gone')).toHaveCount(0);
});

test('a phrase that ends the card text selects cleanly', async ({ page }) => {
  await openCard(page);
  await setSelection(page, '.focus-card .card-text', 'before you start.');
  await expect(icon(page)).toBeVisible();
  await icon(page).click();
  await expect(form(page).locator('.anchor-quote')).toHaveText('before you start.');
});

test('the form stays while the field has focus and the person types', async ({ page }) => {
  await openCard(page);
  await openForm(page, '.focus-card .card-text', 'keep a rollback that has been rehearsed');
  const field = form(page).getByRole('textbox');
  await field.click();
  // Focusing the field collapses the selection, and the page reads the selection after it settles. The form keeps the
  // quote it opened with, so nothing about the field or its words goes.
  await page.waitForTimeout(500);
  await expect(form(page)).toBeVisible();
  await field.fill('Who rehearses it, and when?');
  await page.waitForTimeout(500);
  await expect(form(page)).toBeVisible();
  await expect(field).toHaveValue('Who rehearses it, and when?');
  // A long remark scrolls inside the field instead of clipping its first lines behind the card's hidden overflow.
  await field.fill(Array.from({ length: 24 }, (_, i) => `Line ${i + 1} of the remark.`).join('\n'));
  const fieldBox = await field.evaluate((el) => ({ overflow: getComputedStyle(el).overflowY, scroll: el.scrollHeight, client: el.clientHeight }));
  expect(fieldBox.overflow).toBe('auto');
  expect(fieldBox.scroll).toBeGreaterThan(fieldBox.client);
});

test('Cancel brings the icon back over the words it quoted, and it stays after the click settles', async ({ page }) => {
  await openCard(page);
  await openForm(page, '.focus-card .card-text', 'Take a backup first');
  // The field takes focus and ends the selection, so the icon must come back from the words the form opened with.
  await form(page).getByRole('textbox').click();
  await page.waitForTimeout(400);
  await form(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(form(page)).toBeHidden();
  await expect(icon(page)).toBeVisible();
  // The Cancel click's own pointerup must not read the selection the field's focus ended, a settle later.
  await page.waitForTimeout(400);
  await expect(icon(page)).toBeVisible();
  await icon(page).click();
  await expect(form(page).locator('.anchor-quote')).toHaveText('Take a backup first');
});

test('a quote that crosses an inline element is still on the card', async ({ page }) => {
  await openCard(page, 'Run `npm test`.');
  // The selection starts inside the code span and ends on the period after it, with no space at either side.
  await addRemark(page, '.focus-card .card-text', 'npm test.', 'And check the coverage report.');
  await expect(marks(page)).toHaveCount(1);
  // Every word is still drawn, so the remark says nothing about them being gone.
  await page.waitForTimeout(250);
  await expect(page.locator('.anchors .anchor-gone')).toHaveCount(0);
});

test('a click outside closes an empty form, and leaves one that holds text open', async ({ page }) => {
  const card = await openCard(page);
  await openForm(page, '.focus-card .card-text', 'Take a backup first');
  await page.locator('.focus-card .card-title').click();
  await expect(form(page)).toBeHidden();
  await openForm(page, '.focus-card .card-text', 'Take a backup first');
  await form(page).getByRole('textbox').fill('Check that it restores.');
  // The click drops the selection, and a person cannot select exactly the same words again, so the form stays with them.
  await page.locator('.focus-card .card-title').click();
  await page.waitForTimeout(400);
  await expect(form(page)).toBeVisible();
  await expect(form(page).getByRole('textbox')).toHaveValue('Check that it restores.');
  // A field elsewhere on the page takes focus, and the form stays drawn with its words.
  const search = page.locator('.search-field');
  await search.click();
  await expect(search).toBeFocused();
  await page.waitForTimeout(400);
  await expect(form(page)).toBeVisible();
  await expect(form(page).getByRole('textbox')).toHaveValue('Check that it restores.');
  // While the form holds text, a new selection offers no icon that would open another form over the words it holds.
  await dragOver(page, '.focus-card .card-text', 'keep a rollback that has been rehearsed');
  await page.waitForTimeout(400);
  await expect(icon(page)).toHaveCount(0);
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  await expect(form(page)).toBeHidden();
  await expect(marks(page)).toHaveCount(1);
  expect(await page.evaluate((id) => localStorage.getItem(`remarks:${id}`), card.id)).toContain('Check that it restores.');
});

test('a form that holds text does not follow the person to the next card', async ({ page }) => {
  const first = await textCard();
  const second = await textCard();
  await inbox.open(page);
  await focus(page, first.title);
  await openForm(page, '.focus-card .card-text', 'Take a backup first');
  await form(page).getByRole('textbox').fill('Check that it restores.');
  // The queue moves to the other card, and the form belongs to the card it was opened on: it goes with it.
  await page.locator('.queue .q', { hasText: second.title }).click();
  await expect(page.locator('.focus-card .card-title')).toHaveText(second.title);
  await expect(form(page)).toHaveCount(0);
  await expect(marks(page)).toHaveCount(0);
  // A remark added on the second card is the second card's, and the first card keeps its typed draft.
  await openForm(page, '.focus-card .card-text', 'keep a rollback that has been rehearsed');
  await expect(form(page).getByRole('textbox')).toHaveValue('');
  await form(page).getByRole('textbox').fill('Who rehearses it?');
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  const kept = await page.evaluate(({ a, b }) => [localStorage.getItem(`remarks:${a}`), localStorage.getItem(`remarks:${b}`), localStorage.getItem(`remark-draft:${a}`)], { a: first.id, b: second.id });
  expect(kept[0]).toBeNull();
  expect(kept[1]).toContain('Who rehearses it?');
  expect(kept[2]).toContain('Check that it restores.');
  // Back on the first card, opening the form over the same words shows the text the first card was waiting with.
  await focus(page, first.title);
  await openForm(page, '.focus-card .card-text', 'Take a backup first');
  await expect(form(page).getByRole('textbox')).toHaveValue('Check that it restores.');
});

test('Escape keeps the typed text for the next opening over the same words', async ({ page }) => {
  await openCard(page);
  await openForm(page, '.focus-card .card-text', 'Take a backup first');
  await form(page).getByRole('textbox').fill('Check that it restores.');
  await page.keyboard.press('Escape');
  await expect(form(page)).toBeHidden();
  await page.locator('.focus-card .card-title').click();
  await openForm(page, '.focus-card .card-text', 'Take a backup first');
  await expect(form(page).getByRole('textbox')).toHaveValue('Check that it restores.');
});

test('a remark on one word of a commented sentence draws apart from it, and the pointer reads the smaller one', async ({ page }) => {
  await openCard(page);
  const add = async (needle: string, text: string) => {
    await dragOver(page, '.focus-card .card-text', needle);
    await expect(icon(page)).toBeVisible();
    await icon(page).click();
    await form(page).getByRole('textbox').fill(text);
    await form(page).getByRole('button', { name: 'Add comment' }).click();
    await expect(form(page)).toBeHidden();
  };
  const sentence = 'Take a backup first, and keep a rollback that has been rehearsed';
  await add(sentence, 'The whole step needs an owner.');
  await add('backup', 'A full backup, not a snapshot.');
  await expect(marks(page)).toHaveCount(2);
  // The word inside the sentence draws as its own remark, apart from the sentence's underline around it.
  await expect.poll(() => underlined(page)).toEqual([sentence]);
  await expect.poll(() => underlined(page, 'remark-inner')).toEqual(['backup']);
  const preview = page.locator('.anchors .anchor-preview');
  // The pointer reads the smaller remark under it, and the sentence's own remark over the sentence's other words.
  await overWords(page, 'backup');
  await expect(preview).toHaveText('A full backup, not a snapshot.');
  await overWords(page, 'rollback');
  await expect(preview).toHaveText('The whole step needs an owner.');
  // Back over the word, then back over the sentence: each shows its own remark again.
  await overWords(page, 'backup');
  await expect(preview).toHaveText('A full backup, not a snapshot.');
  await overWords(page, 'rehearsed');
  await expect(preview).toHaveText('The whole step needs an owner.');
  // A click opens the remark the pointer reads.
  const at = await overWords(page, 'backup');
  await page.mouse.click(at.x, at.y);
  await expect(page.getByRole('dialog', { name: 'Edit the comment on "backup"' })).toBeVisible();
});

test('the pointer already over the words when a remark is added shows it, without another move', async ({ page }) => {
  await openCard(page);
  await dragOver(page, '.focus-card .card-text', 'backup');
  await expect(icon(page)).toBeVisible();
  await icon(page).click();
  await form(page).getByRole('textbox').fill('A full backup.');
  const at = await char(page, '.focus-card .card-text', 'backup');
  // One move lands over the words in the same task as the click that adds the remark, before the page has measured where
  // its words are drawn. The pointer sends no other move, as a person who adds a comment and then holds still does.
  await page.evaluate(({ x, y }) => {
    const add = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Add comment')!;
    add.click();
    const target = document.elementFromPoint(x, y)!;
    target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: y, pointerType: 'mouse' }));
  }, at);
  await expect(form(page)).toBeHidden();
  await expect(page.locator('.anchors .anchor-preview')).toHaveText('A full backup.');
});

test('a click on the underlined words edits the remark there, and Remove takes it away', async ({ page }) => {
  const card = await openCard(page);
  const add = async (needle: string, text: string) => {
    await dragOver(page, '.focus-card .card-text', needle);
    await expect(icon(page)).toBeVisible();
    await icon(page).click();
    await form(page).getByRole('textbox').fill(text);
    await form(page).getByRole('button', { name: 'Add comment' }).click();
    await expect(form(page)).toBeHidden();
  };
  await add('Ship the migration on Friday', 'Not Friday.');
  await add('Take a backup first', 'Check that it restores.');
  await add('keep a rollback that has been rehearsed', 'Who rehearses it?');
  await expect(marks(page)).toHaveCount(3);
  await expect.poll(async () => (await underlined(page)).sort()).toEqual(['Ship the migration on Friday', 'Take a backup first', 'keep a rollback that has been rehearsed'].sort());

  // The editor names the quote it changes, and opens with the remark's own words.
  const editing = page.getByRole('dialog', { name: 'Edit the comment on "Take a backup first"' });
  const openIt = async () => {
    const at = await overWords(page, 'backup');
    await page.mouse.click(at.x, at.y);
    await expect(editing).toBeVisible();
  };
  await openIt();
  const field = editing.getByRole('textbox');
  await expect(field).toBeFocused();
  await expect(field).toHaveValue('Check that it restores.');
  // A click outside closes an editor whose words have not changed, and keeps one whose words have.
  await page.locator('.focus-card .card-title').click();
  await expect(editing).toBeHidden();
  await openIt();
  await field.fill('Restore it on staging first.');
  await page.locator('.focus-card .card-title').click();
  await page.waitForTimeout(400);
  await expect(editing).toBeVisible();
  // Cancel leaves the remark as it was.
  await editing.getByRole('button', { name: 'Cancel' }).click();
  await expect(editing).toBeHidden();
  await overWords(page, 'backup');
  await expect(page.locator('.anchors .anchor-preview')).toHaveText('Check that it restores.');

  await openIt();
  await field.fill('Restore it on staging first.');
  await editing.getByRole('button', { name: 'Save comment' }).click();
  await expect(editing).toBeHidden();
  await overWords(page, 'backup');
  await expect(page.locator('.anchors .anchor-preview')).toHaveText('Restore it on staging first.');
  // The edit is not a typed remark waiting for the same words: a new form over them opens empty.
  expect(await page.evaluate((id) => localStorage.getItem(`remark-draft:${id}`), card.id)).toBeNull();

  // The keyboard reaches each remark by a key on its words, which opens the same editor.
  const key = page.getByRole('button', { name: 'Edit the comment on "Ship the migration on Friday"' });
  await key.focus();
  await expect(key).toBeVisible();
  await page.keyboard.press('Enter');
  const first = page.getByRole('dialog', { name: 'Edit the comment on "Ship the migration on Friday"' });
  await expect(first).toBeVisible();
  await first.getByRole('button', { name: 'Remove' }).click();
  await expect(first).toBeHidden();
  await expect(marks(page)).toHaveCount(2);
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => plain((await inbox.detail(card.id)).answer?.comments)).toEqual([
    { quote: 'Take a backup first', text: 'Restore it on staging first.' },
    { quote: 'keep a rollback that has been rehearsed', text: 'Who rehearses it?' },
  ]);
});

test('a late answer carries the remarks the card waited with', async ({ page }) => {
  const card = await openCard(page);
  await addRemark(page, '.focus-card .card-text', 'Take a backup first', 'Check that it restores.');
  // The person leaves a word in the answer box, the agent takes the card back, and the card offers to send it anyway.
  await page.locator('.focus-card textarea').last().fill('One more thing.');
  await inbox.agent.close(card.id, 'retracted', 'Picked another card.');
  await expect(page.locator('.closed-line .tag')).toHaveText('Retracted by agent');
  await page.getByRole('button', { name: 'Show card' }).click();
  await expect(marks(page)).toHaveCount(1);
  await page.getByRole('button', { name: 'Send to the agent anyway' }).click();
  await expect.poll(async () => plain((await inbox.detail(card.id)).answer?.comments)).toEqual([
    { quote: 'Take a backup first', text: 'Check that it restores.' },
  ]);
});

test('a card whose id ends in draft keeps its own keys', async ({ page }) => {
  const card = await textCard();
  // The ids are chosen so the old key of one card's typed remark, `remarks:<id>:draft`, is the other card's remark list.
  posted += 1;
  const other = { id: `${card.id}:draft`, title: `Ship the other one? ${posted}` };
  await inbox.agent.post({ id: other.id, agent: 's-anchor', title: other.title, text: TEXT, priority: 'later' });
  await inbox.open(page);
  await focus(page, card.title);
  await openForm(page, '.focus-card .card-text', 'Take a backup first');
  await form(page).getByRole('textbox').fill('Draft of the first card.');
  await page.keyboard.press('Escape');
  await expect(form(page)).toBeHidden();
  // A remark on the other card writes its list, which must not be the first card's typed remark.
  await focus(page, other.title);
  await addRemark(page, '.focus-card .card-text', 'keep a rollback that has been rehearsed', 'Remark of the second card.');
  await expect(marks(page)).toHaveCount(1);
  // Back on the first card, its typed remark is still there.
  await focus(page, card.title);
  await openForm(page, '.focus-card .card-text', 'Take a backup first');
  await expect(form(page).getByRole('textbox')).toHaveValue('Draft of the first card.');
});

test('the revision diff and the agent replies take no remark', async ({ page }) => {
  posted += 1;
  const id = `anchor-revised-${posted}`;
  const title = `Ship the release? ${posted}`;
  await inbox.agent.post({ id, agent: 's-anchor', title, text: 'Ship on Thursday after the backup.', priority: 'now' });
  await inbox.agent.patch(id, [{ old: 'Ship on Thursday after the backup.', new: 'Ship on a weekday after the backup.' }], 'text');
  await inbox.open(page);
  await focus(page, title);
  // The diff shows the words a revision removed. It opens on a click, as the page draws it.
  await page.locator('.focus-card .changes-mark').click();
  await expect(page.locator('.focus-card .changes')).toBeVisible();
  await setSelection(page, '.focus-card .changes', 'Ship on Thursday');
  await page.waitForTimeout(400);
  await expect(icon(page)).toHaveCount(0);
});

test('a link under the selection is never what the icon acts on', async ({ page }) => {
  await openCard(page);
  const popups: string[] = [];
  page.on('popup', (p) => popups.push(p.url()));
  // Dragging from inside the link drags no address and selects no words: the browser keeps that gesture, and the page
  // leaves it alone.
  const link = await char(page, '.focus-card .card-text', 'https://example.com/runbook');
  await page.mouse.move(link.x, link.y);
  await page.mouse.down();
  await page.mouse.move(link.x + 80, link.y, { steps: 10 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  await expect(icon(page)).toHaveCount(0);
  expect(popups).toEqual([]);

  // A selection that is only the link offers no icon either: the address is not the remark's subject.
  await setSelection(page, '.focus-card .card-text', 'https://example.com/runbook');
  await page.waitForTimeout(400);
  await expect(icon(page)).toHaveCount(0);

  // A selection with the link among other words takes a remark, and opening the form follows neither the link nor its tab.
  await setSelection(page, '.focus-card .card-text', 'Read https://example.com/runbook before');
  await expect(icon(page)).toBeVisible();
  await icon(page).click();
  await expect(form(page)).toBeVisible();
  await expect(form(page).locator('.anchor-quote')).toHaveText('Read https://example.com/runbook before');
  expect(popups).toEqual([]);
  await page.waitForTimeout(200);
  expect(page.url()).not.toContain('example.com');
});

test('a table in a card body takes a remark too', async ({ page }) => {
  posted += 1;
  const id = `anchor-body-${posted}`;
  const title = `Who owns each step? ${posted}`;
  await inbox.agent.post({ id, agent: 's-anchor', title, body: TABLE_BODY, priority: 'soon' });
  await inbox.open(page);
  await focus(page, title);
  await addRemark(page, '.focus-card .card-body', 'Back up', 'Ana is away that week.');
  await expect.poll(() => underlined(page)).toEqual(['Back up']);
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => plain((await inbox.detail(id)).answer?.comments)).toEqual([{ quote: 'Back up', text: 'Ana is away that week.' }]);
  expect((await inbox.detail(id)).answer?.comments?.[0]?.where).toEqual({ field: 'body', kind: 'table', row: 1, column: 'Step' });
});

test('a remark says so when the agent revises away the text it quotes', async ({ page }) => {
  const card = await openCard(page, 'Ship on Thursday after the backup.');
  await addRemark(page, '.focus-card .card-text', 'Ship on Thursday', 'Not this week.');
  await expect(marks(page)).toHaveCount(1);
  await expect(page.locator('.anchors .anchor-gone')).toHaveCount(0);
  // The agent revises the card under the person, dropping the words the remark is about. With nothing to underline, the
  // remark moves to a list under the text, which says the words are gone.
  await inbox.agent.patch(card.id, [{ old: 'Ship on Thursday after the backup.', new: 'Ship on a weekday after the backup.' }], 'text');
  await expect(page.locator('.anchors .anchor-gone')).toBeVisible();
  await expect(marks(page)).toHaveCount(0);
  await expect(page.locator('.anchors .anchor-quote')).toHaveText('Ship on Thursday');
  await expect(page.locator('.anchors .anchor-gone')).toContainText('no longer on the card');
  // The remark keeps its quote, so the agent still reads which words it was about.
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => plain((await inbox.detail(card.id)).answer?.comments)).toEqual([{ quote: 'Ship on Thursday', text: 'Not this week.' }]);
});

/** Two tables that say the same words, under two headings, as one card's text. */
const TWO_TABLES = [
  'The rollout, step by step.',
  '',
  '## Staging',
  '',
  '| Step | Owner | Status |',
  '| --- | --- | --- |',
  '| Back up | Ana | Ready |',
  '| Migrate | Bilal | Waiting |',
  '',
  '## Production',
  '',
  '| Step | Owner | Status |',
  '| --- | --- | --- |',
  '| Back up | Ana | Ready |',
  '| Migrate | Bilal | Waiting |',
].join('\n');
/** The second table of TWO_TABLES, under Production. */
const PRODUCTION = '.focus-card .card-text table:nth-of-type(2)';
const STAGING = '.focus-card .card-text table:nth-of-type(1)';
/** Two paragraphs, which a selection crosses. */
const TWO_PARAGRAPHS = 'First, we back up the database.\n\nThen we migrate it during the quiet hour.';
/** One paragraph of 2,600 characters, no stretch of which repeats: each sentence names its own number. */
const LONG = Array.from({ length: 200 }, (_, i) => `Step ${String(i + 1).padStart(3, '0')} is ok.`).join(' ').slice(0, 2600).trim();

/** Each remark the inbox stored for a card, as its quote and its place. */
const sentPlaces = async (id: string) => (await inbox.detail(id)).answer?.comments?.map(({ quote, where }) => ({ quote, where }));
/** The remark over the end of row 1 and row 2 of the Production table, as the inbox stores it. */
const TWO_ROWS = { quote: 'Ready\nMigrate | Bilal', where: { field: 'text', under: 'Production', kind: 'table', row: 1, column: 'Status', rowEnd: 2, columnEnd: 'Owner' } };

/** Select `needle` in `selector`, as a phone's handles or a drag leave it, and add a remark through the icon. */
async function remarkOn(page: Page, selector: string, needle: string, text: string, tap = false): Promise<void> {
  // The end of the words goes to the middle of the screen first, where a person who drags a handle has it: a scroll takes
  // the icon away, and the icon hangs below that end, so a tap that had to scroll to it would find it gone.
  const end = await char(page, selector, needle, 'last');
  await page.evaluate((y) => window.scrollBy(0, y - innerHeight / 2), end.y);
  await setSelection(page, selector, needle);
  await expect(icon(page)).toBeVisible();
  if (tap) await icon(page).tap();
  else await icon(page).click();
  await form(page).getByRole('textbox').fill(text);
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  await expect(form(page)).toBeHidden();
}

test('a remark on table cells keeps the cells apart and says which table, row and column', async ({ page }) => {
  const card = await openCard(page, TWO_TABLES);
  await remarkOn(page, PRODUCTION, 'AnaReady', 'Ana is away in production.');
  await remarkOn(page, STAGING, 'AnaReady', 'Ana is fine on staging.');
  await expect.poll(() => underlined(page)).toEqual(['AnaReady', 'AnaReady']);
  // A selection over two rows keeps one line for each.
  await remarkOn(page, PRODUCTION, 'ReadyMigrateBilal', 'Two rows.');
  // The underlines are found again from the quote after a reload, as the page wrote it.
  await page.reload();
  await focus(page, card.title);
  await expect.poll(async () => (await underlined(page)).length).toBe(3);
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.detail(card.id)).answer?.comments?.length).toBe(3);
  const comments = (await inbox.detail(card.id)).answer!.comments!;
  expect(comments.map((c) => [c.quote, c.where])).toEqual([
    ['Ana | Ready', { field: 'text', under: 'Production', kind: 'table', row: 1, column: 'Owner', columnEnd: 'Status' }],
    ['Ana | Ready', { field: 'text', under: 'Staging', kind: 'table', row: 1, column: 'Owner', columnEnd: 'Status' }],
    [TWO_ROWS.quote, TWO_ROWS.where],
  ]);
  // The suffix follows the real end of the selection, past its cell.
  expect(comments[0]!.suffix).toBe('\nMigrate | Bilal | Waiting');
  // The answer the person reads names each place, so the two tables read as two lines.
  const row = page.locator('.queue .q', { hasText: card.title });
  await expect(row.locator('.ico.open, .ico.open-filled')).toHaveCount(0);
  await focus(page, card.title);
  const note = page.locator('.focus-card .note.ok');
  await expect(note).toContainText('Comment on the text, under "Production", table row 1, columns "Owner" to "Status", on "');
  await expect(note).toContainText('Comment on the text, under "Staging", table row 1, columns "Owner" to "Status", on "');
});

test('a remark from a table header into the rows below it says the row it ends in', async ({ page }) => {
  const card = await openCard(page, TWO_TABLES);
  await remarkOn(page, PRODUCTION, 'StatusBack up', 'Header and first row.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => sentPlaces(card.id)).toEqual([
    { quote: 'Status\nBack up', where: { field: 'text', under: 'Production', kind: 'table', column: 'Status', rowEnd: 1, columnEnd: 'Step' } },
  ]);
});

test('a button named after a quote keeps no half of an emoji where it cuts the quote', async ({ page }) => {
  // The 40th code unit of the quote is the first half of the emoji, where the name cuts it.
  const quote = `${'w'.repeat(39)}😀 and then more words`;
  await openCard(page, `${quote} after it.`);
  await remarkOn(page, '.focus-card .card-text', quote, 'Long name.');
  const name = await marks(page).first().getAttribute('aria-label');
  expect(name).toBe(`Edit the comment on "${'w'.repeat(39)}…"`);
});

test('a remark an older page wrote on table cells underlines the cells, not a paragraph that says the same words', async ({ page }) => {
  const card = await openCard(page, ['Ana Ready is the name of the playbook.', '', '| Step | Owner | Status |', '| --- | --- | --- |', '| Back up | Ana | Ready |', '| Migrate | Bilal | Waiting |'].join('\n'));
  // A page before quotes kept their cells read every cell bar as a space, so its remark quotes the two cells as "Ana Ready".
  await page.evaluate((id) => localStorage.setItem(`remarks:${id}`, JSON.stringify([{ quote: 'Ana Ready', prefix: 'Step Owner Status Back up ', suffix: ' Migrate Bilal Waiting', text: 'Ana is away.' }])), card.id);
  await page.reload();
  await focus(page, card.title);
  await expect.poll(async () => (await underlineStart(page))?.inCell).toBe(true);
});

test('a remark over two paragraphs keeps the line between them, and finds its words after a revision', async ({ page }) => {
  const card = await openCard(page, TWO_PARAGRAPHS);
  await remarkOn(page, '.focus-card .card-text', 'database.Then we migrate', 'Not in that order.');
  await expect.poll(() => underlined(page)).toEqual(['database.Then we migrate']);
  await page.reload();
  await focus(page, card.title);
  await expect.poll(() => underlined(page)).toEqual(['database.Then we migrate']);
  // The agent revises other words of the card: the remark still finds its own.
  await inbox.agent.patch(card.id, [{ old: 'quiet hour', new: 'night shift' }], 'text');
  await expect(page.locator('.focus-card .card-text')).toContainText('night shift');
  await expect.poll(() => underlined(page)).toEqual(['database.Then we migrate']);
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => sentPlaces(card.id))
    .toEqual([{ quote: 'database.\nThen we migrate', where: { field: 'text', kind: 'paragraph' } }]);
});

test('a remark on a long paragraph keeps its two ends and counts the characters between them', async ({ page }) => {
  const card = await openCard(page, LONG);
  await remarkOn(page, '.focus-card .card-text', LONG, 'All of it.');
  await expect.poll(() => underlined(page)).toEqual([LONG]);
  // The form and the list show the two ends with the count between them, as the agent reads it.
  await page.reload();
  await focus(page, card.title);
  await expect.poll(() => underlined(page)).toEqual([LONG]);
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.detail(card.id)).answer?.comments?.[0]?.omitted).toBe(LONG.length - 2000);
  const [c] = (await inbox.detail(card.id)).answer!.comments!;
  expect(c!.quote).toBe(LONG.slice(0, 1000));
  expect(c!.quoteEnd).toBe(LONG.slice(-1000));
  expect(c!.quote.length + c!.omitted! + c!.quoteEnd!.length).toBe(LONG.length);
});

const b64 = (s: string) => Buffer.from(s).toString('base64');
const SENTENCE = 'Ship the migration on Friday.';
/** Post a card with a Markdown file and a CSV file, which the page draws in place below the card's text. */
async function fileCard(): Promise<{ id: string; title: string }> {
  posted += 1;
  const id = `anchor-file-${posted}`;
  const title = `Review the plan ${posted}`;
  await inbox.agent.post({ id, agent: 's-anchor', title, text: 'Read the plan and the scores first.', priority: 'now', attachments: [
    { src: `data:text/markdown;base64,${b64(`# Plan\n\n${SENTENCE} Take a backup first.`)}`, name: 'plan.md' },
    { src: `data:text/csv;base64,${b64('name,score\nbridge,3\nharbor,5')}`, name: 'scores.csv' },
  ] });
  return { id, title };
}
const comments = async (id: string) => (await inbox.detail(id)).answer?.comments;

test('a remark on a sentence of a Markdown attachment names the file', async ({ page }) => {
  const card = await fileCard();
  await inbox.open(page);
  await focus(page, card.title);
  await addRemark(page, '.focus-card .file .markdown', SENTENCE, 'Not Friday.');
  await expect.poll(() => underlined(page)).toEqual([SENTENCE]);
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await comments(card.id))?.[0]?.where).toEqual({ field: 'attachment', file: 'plan.md', under: 'Plan', kind: 'paragraph' });
  const remark = (await comments(card.id))![0]!;
  expect(remark.quote).toBe(SENTENCE);
  // The context is the file's own words, not the card's.
  expect(remark.prefix).toBe('Plan\n');
  expect(remark.suffix).toBe(' Take a backup first.');
  await focus(page, card.title);
  await expect(page.locator('.focus-card .note.ok')).toContainText('Comment in the attached file "plan.md", under "Plan", on "');
});

test('a remark on a CSV cell of an attachment gives its row', async ({ page }) => {
  const card = await fileCard();
  await inbox.open(page);
  await focus(page, card.title);
  await addRemark(page, '.focus-card table.csv', 'harbor', 'Check this one.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await comments(card.id))?.[0]?.where).toEqual({ field: 'attachment', file: 'scores.csv', kind: 'table', row: 2, column: 'name' });
});

test('the file name row takes no remark, and neither does a selection from the card into a file', async ({ page }) => {
  const card = await fileCard();
  await inbox.open(page);
  await focus(page, card.title);
  await setSelection(page, '.focus-card .file-name', 'plan.md');
  await page.waitForTimeout(400);
  await expect(icon(page)).toHaveCount(0);
  // From the card's text into a file: one remark cannot quote two places.
  await page.evaluate(() => {
    const from = document.querySelector('.focus-card .card-text')!.firstChild!;
    const to = document.querySelector('.focus-card .file .markdown p')!.firstChild!;
    const range = document.createRange();
    range.setStart(from, 0);
    range.setEnd(to, 5);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
  });
  await page.waitForTimeout(400);
  await expect(icon(page)).toHaveCount(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('a remark on table cells, over two paragraphs and on a long paragraph keeps the same quotes as on a laptop', async ({ page }) => {
    const tables = await openCard(page, TWO_TABLES);
    await remarkOn(page, PRODUCTION, 'ReadyMigrateBilal', 'Two rows.', true);
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(() => sentPlaces(tables.id)).toEqual([TWO_ROWS]);
    const prose = await textCard(TWO_PARAGRAPHS);
    await inbox.open(page);
    await focus(page, prose.title);
    await remarkOn(page, '.focus-card .card-text', 'database.Then we migrate', 'Not in that order.', true);
    const long = await textCard(LONG);
    await inbox.open(page);
    await focus(page, long.title);
    await remarkOn(page, '.focus-card .card-text', LONG, 'All of it.', true);
    await expect.poll(() => underlined(page)).toEqual([LONG]);
  });

  test('the icon clears the selection handles and the form fits the screen', async ({ page }) => {
    const card = await textCard();
    await inbox.open(page);
    await focus(page, card.title);
    await setSelection(page, '.focus-card .card-text', 'keep a rollback');
    await expect(icon(page)).toBeVisible();
    const placed = (await icon(page).boundingBox())!;
    const line = await page.evaluate(() => {
      const r = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
      return { x: r.x, y: r.y, bottom: r.bottom };
    });
    // A thumb needs 44 pixels. The icon clears the line it belongs to by at least 16 pixels on whichever side it took,
    // and that side is the one the iPhone's edit menu leaves free: above the words when the selection sits high on the
    // screen, which is where this selection is, and below when it sits low.
    expect(placed.width).toBeGreaterThanOrEqual(44);
    expect(placed.height).toBeGreaterThanOrEqual(44);
    const above = placed.y + placed.height <= line.y - 16;
    const below = placed.y >= line.bottom + 16;
    expect(above || below).toBe(true);
    // The page follows the rule in web/remark-side.js: the roomier side takes the system menu, so the icon takes the
    // other one. Reading it here pins the page to the module rather than to a position that happens to look right.
    expect(above).toBe(line.y < 844 - line.bottom);
    expect(placed.y).toBeGreaterThanOrEqual(0);
    expect(placed.x).toBeGreaterThanOrEqual(0);
    expect(placed.x + placed.width).toBeLessThanOrEqual(390);
    await icon(page).tap();
    await expect(form(page)).toBeVisible();
    const box = (await form(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await form(page).getByRole('textbox').fill('Ask Ana first.');
    await form(page).getByRole('button', { name: 'Add comment' }).tap();
    await expect(marks(page)).toHaveCount(1);
    // A phone has no pointer to hover with: a tap on the words opens the editor, under their line and inside the screen.
    const at = await char(page, '.focus-card .card-text', 'rollback');
    await page.touchscreen.tap(at.x, at.y);
    const editing = page.getByRole('dialog', { name: 'Edit the comment on "keep a rollback"' });
    await expect(editing).toBeVisible();
    await expect(editing.getByRole('textbox')).toHaveValue('Ask Ana first.');
    const opened = (await editing.boundingBox())!;
    expect(opened.y).toBeGreaterThanOrEqual(at.bottom - 1);
    expect(opened.x).toBeGreaterThanOrEqual(0);
    expect(opened.x + opened.width).toBeLessThanOrEqual(390);
  });
});
