// A card body is a sequence: prose and widgets sit in the order `root = Card([...])` places them, and a body's prose
// draws the Markdown a card's text draws, so a card link, a diagram and a file chip work in the middle of a card.
// A card that keeps its prose in `text` still draws that text above its body, as it always has.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

const FLOW = 'flowchart LR\n  A --> B';
const body = (linked: string) => [
  'root = Card([intro, risks, mid, pick, outro])',
  `intro = TextContent(${JSON.stringify(`The intro names [[${linked}]].`)})`,
  'risks = Table([Col("Risk", ["Duplicate uploads"]), Col("Likelihood", ["low"])])',
  `mid = TextContent(${JSON.stringify(`The middle prose.\n\n\`\`\`mermaid\n${FLOW}\n\`\`\`\n\n| Step | Owner |\n|---|---|\n| bridge | agent |`)})`,
  'pick = Form("pick", none, [merge])',
  'none = Buttons([])',
  'merge = FormControl("Merge #12?", RadioGroup("merge12", [RadioItem("Merge it", "", "yes"), RadioItem("Wait", "", "no")]))',
  'outro = TextContent("The last prose, after the form.")',
].join('\n');

/** The vertical position of the top of an element, which says what the page draws first. */
async function top(locator: Locator): Promise<number> {
  const box = await locator.boundingBox();
  expect(box, 'the element has a box').not.toBeNull();
  return box!.y;
}

test('a body draws its prose and its widgets in the order it places them', async ({ page }) => {
  await inbox.agent.post({ id: 'seq', agent: 's-seq', title: 'Prose and widgets together', priority: 'now', body: body('free') });
  await inbox.agent.post({ id: 'free', agent: 's-seq', title: 'Pick the database', text: 'SQLite or Postgres.', priority: 'later' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Prose and widgets together' }).click();
  const para = (words: string) => page.locator('.card-body p', { hasText: words }).first();
  const [intro, middle, last, rows, field] = [
    await top(para('The intro names')),
    await top(para('The middle prose.')),
    await top(para('The last prose')),
    await top(page.locator('.card-body table').first()),
    await top(page.locator('.card-body [role=form]').first()),
  ];
  expect(intro).toBeLessThan(rows);
  expect(rows).toBeLessThan(middle);
  expect(middle).toBeLessThan(field);
  expect(field).toBeLessThan(last);
});

test('a body draws a card link as the card text does, with the title of the card it names', async ({ page }) => {
  await inbox.agent.post({ id: 'named', agent: 's-named', title: 'Pick the database', text: 'SQLite or Postgres.', priority: 'later' });
  await inbox.agent.post({ id: 'links', agent: 's-named', title: 'Follow the link', priority: 'now', body: body('named') });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Follow the link' }).click();
  const link = page.locator('.card-body a.card-link');
  await expect(link).toHaveCount(1);
  await expect(link).toHaveText('Pick the database');
  // The card it names opens in place, as a link in the card's text does.
  await link.click();
  await expect(page.locator('.focus-card h2.card-title')).toHaveText('Pick the database');
});

test('a body keeps the size each prose statement asks for', async ({ page }) => {
  await inbox.agent.post({ id: 'sized', agent: 's-sized', title: 'Two sizes of prose', priority: 'now', body: 'root = Card([small, plain])\nsmall = TextContent("The small prose.", "small")\nplain = TextContent("The default prose.")' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Two sizes of prose' }).click();
  const size = async (words: string) => page.locator('.card-body p', { hasText: words }).first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  const [small, plain] = [await size('The small prose.'), await size('The default prose.')];
  // The small token is 14/16 of the default one, as OpenUI's own TextContent draws it.
  expect(small).toBeCloseTo((plain * 14) / 16, 1);
});

test('a body draws a mermaid fence as a diagram, as the card text does', async ({ page }) => {
  await inbox.agent.post({ id: 'drawn', agent: 's-drawn', title: 'A diagram in the middle', priority: 'now', body: body('drawn') });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'A diagram in the middle' }).click();
  const svg = page.locator('.card-body .diagram svg');
  await expect(svg).toHaveCount(1);
  await expect(svg).toContainText('A');
  // The source never shows as text, and the Markdown around it still draws.
  await expect(page.locator('.card-body pre, .card-body .code-block')).toHaveCount(0);
  await expect(page.locator('.card-body')).not.toContainText('flowchart LR');
  await expect(page.locator('.card-body .card-text table td').first()).toHaveText('bridge');
});

// The markup of this card's body, captured before a body's prose used the page's own renderer. Every card a person may
// have seen keeps its shape, and a body of tables and fields is exactly what it was.
test('a card that only uses text then body draws as it did before', async ({ page }) => {
  await inbox.agent.post({
    id: 'legacy', agent: 's-legacy', title: 'Legacy card', text: 'The lede, with **bold**.',
    body: 'root = Card([t, f])\nt = Table([Col("Risk", ["Duplicate uploads"]), Col("Likelihood", ["low"])])\nf = Form("f", none, [fc])\nnone = Buttons([])\nfc = FormControl("Merge?", RadioGroup("merge", [RadioItem("Yes", "", "yes"), RadioItem("No", "", "no")]))',
  });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Legacy card' }).click();
  const lede = page.locator('.focus-card > .card-text');
  await expect(lede).toHaveText('The lede, with bold.');
  // Radix numbers the radio buttons it mounts across the page, so those ids differ between runs and say nothing about
  // the card. Skip for now names its key in a tooltip, which reaches the body as an attribute, and the page wraps that
  // button to write it, while the wrapper draws no box. Forward, Hand over and Dismiss's tooltip belong to the page's
  // answer row on every card. None of that says anything about the card. Everything else is compared as it is drawn.
  const settled = (html: string) => html.trim()
    .replace(/_r_\d+_/g, '_r_N_')
    .replace(/ aria-keyshortcuts="[^"]*"/g, '')
    .replace(/(<button class="openui-button-base[^"]*") data-tip="[^"]*"/g, '$1')
    .replace(/<span class="skip-tip-box">([\s\S]*?)<\/span>/g, '$1')
    .replace(/<span class="outward-box">[\s\S]*?<\/span>/g, '')
    .replace(/ (?:title|data-tip)="Dismiss without telling the agent"/g, '');
  const drawn = await page.locator('.card-body').innerHTML();
  const before = fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'legacy-body.html'), 'utf8');
  expect(settled(drawn)).toBe(settled(before));
  expect(await top(lede)).toBeLessThan(await top(page.locator('.card-body')));
});
