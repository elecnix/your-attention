import { expect, test, type Page } from '@playwright/test';
import type { AgentEvent, Card } from '../../src/core/types.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

// The shape of a real decision card: a table, then a flowchart with decisions and labelled edges.
const FLOW = [
  'flowchart TD',
  '  A[Caller sends DELETE] --> B{Has the scope?}',
  '  B -- no --> X[403]',
  '  B -- yes --> C{Gate mode}',
  '  C -- off --> P[Passes]',
  '  C -- enforce --> D{Staff token?}',
  '  D -- no --> X',
  '  D -- yes --> P',
].join('\n');
const TEXT = `## The gate\n\n| Mode | Effect |\n| --- | --- |\n| \`off\` | Every request passes. |\n\n\`\`\`mermaid\n${FLOW}\n\`\`\`\n\n## The choice\n\nPick one.`;

const nodeFill = (page: Page) => page.locator('.card-text .diagram svg .node rect').first().evaluate((el) => getComputedStyle(el).fill);

for (const scheme of ['light', 'dark'] as const) {
  test(`a mermaid block in card text draws as a diagram in the ${scheme} theme`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: scheme });
    await inbox.agent.post({ id: `flow-${scheme}`, agent: `s-flow-${scheme}`, title: `Gate flow ${scheme}`, text: TEXT, priority: 'now' });
    await inbox.open(page);
    await page.locator('.q', { hasText: `Gate flow ${scheme}` }).click();
    const svg = page.locator('.card-text .diagram svg');
    await expect(svg).toHaveCount(1);
    await expect(svg).toContainText('Caller sends DELETE');
    await expect(svg).toContainText('Staff token?');
    // The source never shows as text: no code block, and no "flowchart TD" anywhere on the card.
    await expect(page.locator('.card-text pre')).toHaveCount(0);
    await expect(page.locator('.focus-card, .card-text').first()).not.toContainText('flowchart TD');
    await expect(page.locator('.card-text table td').first()).toHaveText('off');
    // Nodes take the page's info colors: --info-bg is #e3eafb in light and #1c2645 in dark.
    expect(await nodeFill(page)).toBe(scheme === 'light' ? 'rgb(227, 234, 251)' : 'rgb(28, 38, 69)');
  });
}

test('a diagram draws again in the new colors when the theme changes', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await inbox.agent.post({ id: 'flow-switch', agent: 's-flow-switch', title: 'Theme switch', text: `\`\`\`mermaid\n${FLOW}\n\`\`\``, priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Theme switch' }).click();
  await expect.poll(() => nodeFill(page)).toBe('rgb(227, 234, 251)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect.poll(() => nodeFill(page)).toBe('rgb(28, 38, 69)');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await expect.poll(() => nodeFill(page)).toBe('rgb(227, 234, 251)');
});

test('a diagram that could not draw shows its source, and draws once the renderer loads', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.route('**/vendor/mermaid.min.js*', (r) => r.abort());
  await inbox.agent.post({ id: 'flow-retry', agent: 's-flow-retry', title: 'Renderer retry', text: `\`\`\`mermaid\n${FLOW}\n\`\`\``, priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Renderer retry' }).click();
  await expect(page.locator('.card-text pre.diagram-source')).toContainText('Caller sends DELETE');
  await page.unroute('**/vendor/mermaid.min.js*');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('.card-text .diagram svg')).toHaveCount(1);
  await expect(page.locator('.card-text pre')).toHaveCount(0);
});

// A renderer the page cannot use is not the card's fault, so the person keeps the card and the agent hears nothing. The page
// sends a fault 300 ms after a diagram does not draw, so waiting past that shows it sent none.
async function keptOnSource(page: Page, id: string, title: string): Promise<{ events: AgentEvent[] }> {
  const faults: string[] = [];
  await page.route(/\/v1\/cards\/[^/]+\/draw-fault$/, (r) => { faults.push(r.request().postData() ?? ''); return r.fulfill({ json: {} }); });
  const heard = inbox.listen(`s-${id}`);
  await inbox.agent.post({ id, agent: `s-${id}`, title, text: `\`\`\`mermaid\n${FLOW}\n\`\`\``, priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: title }).click();
  await expect(page.locator('.card-text pre.diagram-source')).toContainText('Caller sends DELETE');
  await page.waitForTimeout(600);
  expect(faults).toEqual([]);
  await expect(page.locator('.closed-line')).toHaveCount(0);
  expect(inbox.server.inbox['store'].get<Card>('cards', id)?.closed).toBeUndefined();
  return heard;
}

// Safari before 16.4 cannot parse the bundle, and the script element still fires load, as the HTML standard says.
test('a renderer that loads without defining mermaid draws the source, and the card stays open', async ({ page }) => {
  await page.route('**/vendor/mermaid.min.js*', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: 'const = ;' }));
  const heard = await keptOnSource(page, 'flow-no-global', 'Renderer with no global');
  expect(heard.events.filter((e) => e.type === 'returned')).toEqual([]);
});

// Safari 16.4 through 17.3 parses the bundle, and a few of its diagram parsers call Object.groupBy, which those browsers
// lack. The stub throws what such a parser throws, so the page shows the source and reports nothing.
test('a renderer that throws without Object.groupBy draws the source, and the card stays open', async ({ page }) => {
  await page.addInitScript(() => { Reflect.deleteProperty(Object, 'groupBy'); });
  await page.route('**/vendor/mermaid.min.js*', (r) => r.fulfill({ status: 200, contentType: 'text/javascript', body: `window.mermaid = { initialize() {}, render() { throw new TypeError('Object.groupBy is not a function'); } };` }));
  const heard = await keptOnSource(page, 'flow-no-groupby', 'Renderer without Object.groupBy');
  expect(heard.events.filter((e) => e.type === 'returned')).toEqual([]);
});

// GHSA-238p-pmpm-9mq7 is about KaTeX, which mermaid compiles into the one bundle the page serves, so a label written as
// $$...$$ goes through that copy. The version guard is in test/unit/diagrams.test.ts, which reads the version inlined in
// the bundle; this test shows the page's math path still draws after the upgrade, which a bundle without KaTeX breaks.
test('a label with math draws through the KaTeX inside the served mermaid bundle', async ({ page }) => {
  await inbox.agent.post({ id: 'math-label', agent: 's-math', title: 'Math label', text: '```mermaid\nflowchart LR\n  A["Energy $$E = mc^2$$"] --> B[Done]\n```', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Math label' }).click();
  const math = page.locator('.card-text .diagram svg .katex');
  await expect(math).toHaveCount(1);
  await expect(math).toContainText('E');
  await expect(math.locator('math')).toHaveCount(1);
});

test('a Mermaid statement and the mermaid widget draw in a card body, with its string read as the inbox read it', async ({ page }) => {
  const body = [
    'root = Card([intro, seq, flow])',
    'intro = TextContent("Two diagrams.")',
    'seq = Mermaid("sequenceDiagram\\n  Agent->>Inbox: Caf\\u00e9 \\"order\\"\\n  Inbox-->>Agent: 201")',
    `flow = widget mermaid ${JSON.stringify({ source: 'flowchart LR\n  Post --> Check --> Show' })}`,
  ].join('\n');
  await inbox.agent.post({ id: 'body-diagrams', agent: 's-body', title: 'Body diagrams', body, priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Body diagrams' }).click();
  await expect(page.locator('.diagram svg')).toHaveCount(2);
  await expect(page.locator('.diagram svg').first()).toContainText('Café "order"');
  await expect(page.locator('.diagram svg').nth(1)).toContainText('Check');
  await expect(page.getByText('sequenceDiagram')).toHaveCount(0);
});

test('the page reads a body\'s strings and comments as the inbox did', async ({ page }) => {
  const body = [
    'root = Card([t, d])',
    "t = TextContent('A 5\" screen.')",
    "d = Mermaid('flowchart LR\\n  A[\"it\\'s single\"] --> B')",
    '// e = Mermaid("never drawn")',
  ].join('\n');
  await inbox.agent.post({ id: 'quotes', agent: 's-quotes', title: 'Quoted diagram', body, priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Quoted diagram' }).click();
  await expect(page.locator('.diagram svg')).toHaveCount(1);
  await expect(page.locator('.diagram svg')).toContainText("it's single");
});

test('the inbox refuses a diagram mermaid cannot parse, so the page never shows it', async ({ page }) => {
  await expect(inbox.agent.post({ id: 'bad-flow', agent: 's-bad', title: 'Broken diagram', text: '```mermaid\nflowchart TD\n  A -. text .->|label| B\n```', priority: 'now' }))
    .rejects.toThrow(/400 The Mermaid diagram in text, the diagram on line 1 does not parse/);
  await inbox.open(page);
  await expect(page.locator('.q', { hasText: 'Broken diagram' })).toHaveCount(0);
});
