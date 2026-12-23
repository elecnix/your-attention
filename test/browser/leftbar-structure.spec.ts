// The bar's structure: the card groups, Outbox and Sent, then Agents at the foot as one line per agent, the broom as the
// one clear control, a pinned agent's send icon beside its name, and one style for every select.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

const owner = () => ({ authorization: `Bearer ${inbox.server.ownerToken}`, 'content-type': 'application/json', 'x-your-attention': '1' });
const ownerPut = (path: string, body: unknown) => fetch(`${inbox.server.url}${path}`, { method: 'PUT', headers: owner(), body: JSON.stringify(body) });
const queue = (page: Page) => page.locator('nav.queue');
const agentsSection = (page: Page) => queue(page).locator('.all-agents');

/** Cards in every section: one waiting, one in the outbox, one read under Sent and one closed under Sent. */
async function seed() {
  await inbox.agent.post({ id: 'waits', agent: 's-one', title: 'Still waiting', priority: 'now' });
  await inbox.agent.post({ id: 'outbox', agent: 's-one', title: 'Answered, not read yet', priority: 'soon' });
  await inbox.agent.post({ id: 'read', agent: 's-one', title: 'Answered and read', priority: 'soon' });
  await inbox.agent.post({ id: 'gone', agent: 's-one', title: 'Retracted', priority: 'soon' });
  await inbox.server.inbox.answer('outbox', { values: {} });
  await inbox.server.inbox.answer('read', { values: {} });
  await inbox.agent.ack('read');
  await inbox.agent.close('gone', 'retracted', 'Not needed.');
}

test('the bar reads the card groups, Outbox, Sent and then Agents, with nothing below Agents (AC1)', async ({ page }) => {
  await seed();
  inbox.listen('s-one', { name: 'one' } as never);
  await inbox.open(page);
  await expect(agentsSection(page)).toBeVisible();
  const order = await queue(page).evaluate((nav) => [...nav.children].map((el) => {
    if (el.classList.contains('all-agents')) return 'agents';
    if (el.matches('h3')) return (el.textContent || '').trim().split(/\s+/)[0]!.replace(/^▸/, '');
    return null;
  }).filter(Boolean));
  expect(order.slice(-3)).toEqual(['Outbox', 'Sent', 'agents']);
  expect(await agentsSection(page).evaluate((el) => el.nextElementSibling)).toBeNull();
  // Agents starts open, and a fold is remembered on this device.
  const fold = agentsSection(page).locator('h2 .fold');
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  await fold.click();
  await page.reload();
  await expect(agentsSection(page).locator('h2 .fold')).toHaveAttribute('aria-expanded', 'false');
});

test('Outbox and Sent read one word each, and their tips say what they hold', async ({ page }) => {
  await seed();
  await inbox.open(page);
  const outbox = queue(page).locator('h3', { hasText: 'Outbox' });
  const sent = queue(page).locator('h3', { hasText: 'Sent' });
  await expect(outbox.locator('.fold-name')).toHaveText('Outbox');
  await expect(sent.locator('.fold-name')).toHaveText('Sent');
  await expect(outbox.locator('.fold')).toHaveAttribute('data-tip', 'Answered or sent, not read by the agent yet');
  await expect(sent.locator('.fold')).toHaveAttribute('data-tip', 'Newest first');
});

test('the broom is the one clear control: its tip counts what it clears, and the outbox stays (AC6)', async ({ page }) => {
  await seed();
  await inbox.open(page);
  await expect(queue(page).getByRole('button', { name: /answered or closed card/ })).toHaveCount(0);
  await expect(queue(page).locator('.clear-dealt')).toHaveCount(0);
  const broom = queue(page).locator('h3', { hasText: 'Sent' }).getByRole('button', { name: 'Clear 2 read or closed cards' });
  await expect(broom).toHaveAttribute('data-tip', 'Clear 2 read or closed cards');
  expect(await broom.getAttribute('title')).toBeNull();
  const body = page.waitForRequest((r) => r.url().endsWith('/v1/archive') && r.method() === 'POST');
  await broom.click();
  expect((await body).postDataJSON()).toEqual({ states: ['read', 'closed', 'held'] });
  await expect(queue(page).locator('.q', { hasText: 'Answered and read' })).toHaveCount(0);
  await expect(queue(page).locator('.q', { hasText: 'Retracted' })).toHaveCount(0);
  await expect(queue(page).locator('.q', { hasText: 'Answered, not read yet' })).toBeVisible();
});

test('each agent row is one line with a dot and icons (AC3)', async ({ page }) => {
  inbox.listen('claude:on', { name: 'docs-beta', herdrPane: 'w1:p2', herdrWorkspace: 'your-attention' } as never);
  await expect.poll(() => inbox.server.inbox.isOnline('claude:on')).toBe(true);
  await inbox.agent.post({ agent: 'pi:off', title: 'An offline agent asked', origin: { name: 'old-agent', herdrWorkspace: 'your-attention' } as never });
  await inbox.open(page);
  const search = agentsSection(page).getByRole('searchbox', { name: 'Search the agents' });
  await search.fill('a');
  const on = agentsSection(page).locator('.agent-row[data-agent="claude:on"]');
  const off = agentsSection(page).locator('.agent-row[data-agent="pi:off"]');
  await expect(on).toBeVisible();
  await expect(off).toBeVisible();
  for (const r of [on, off]) {
    const box = (await r.boundingBox())!;
    expect(box.height).toBeLessThanOrEqual(34);
  }
  await expect(agentsSection(page)).not.toContainText('Connected now');
  const dot = (r: typeof on) => r.locator('.agent-dot').evaluate((el) => { const s = getComputedStyle(el); return { bg: s.backgroundColor, border: s.borderTopColor, tip: el.getAttribute('data-tip') }; });
  const ok = await page.evaluate(() => { const p = document.createElement('i'); p.style.color = 'var(--ok)'; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; });
  const onDot = await dot(on);
  expect(onDot.bg).toBe(ok);
  expect(onDot.tip).toBe('Connected now');
  const offDot = await dot(off);
  expect(offDot.bg).toBe('rgba(0, 0, 0, 0)');
  // The icons: send, then the pane when herdr reported one, then the pin, each named in aria-label and data-tip.
  const names = await on.locator('.agent-actions > *').evaluateAll((els) => els.map((el) => [el.getAttribute('aria-label'), el.getAttribute('data-tip'), el.getAttribute('title')]));
  expect(names).toEqual([
    ['Send docs-beta a card', 'Send docs-beta a card', null],
    ["Open docs-beta's pane", "Open docs-beta's pane", null],
    ['Pin docs-beta', 'Pin docs-beta', null],
  ]);
  // The workspace heading sends with an icon at its right edge.
  const head = agentsSection(page).locator('.workspace-line', { has: page.locator('.workspace-name', { hasText: 'your-attention' }) }).locator('.workspace-send');
  await expect(head).toHaveAttribute('aria-label', 'Send docs-beta a card');
  await expect(head).toHaveAttribute('data-tip', 'Send docs-beta a card');
});

test('a pinned agent heading keeps its send icon beside the name, with or without the arrows (AC2)', async ({ page }) => {
  inbox.listen('claude:on', { name: 'docs-beta' } as never);
  await inbox.agent.post({ agent: 'claude:on', title: 'Pinned card', priority: 'now', origin: { name: 'docs-beta' } as never });
  await inbox.agent.post({ agent: 'claude:two', title: 'Second pin', priority: 'now', origin: { name: 'second' } as never });
  await ownerPut('/v1/settings', { pins: [{ agent: 'claude:on' }, { agent: 'claude:two' }] });
  await inbox.open(page);
  const heading = queue(page).locator('h3.pinned').first();
  const gap = async () => {
    const name = (await heading.locator('.fold-name').boundingBox())!;
    const send = (await heading.locator('.send-open').boundingBox())!;
    return send.x - (name.x + name.width);
  };
  await page.mouse.move(1000, 800);
  const still = await gap();
  await heading.hover();
  const hovered = await gap();
  expect(still).toBeGreaterThanOrEqual(0);
  expect(still).toBeLessThanOrEqual(8);
  expect(hovered).toBeCloseTo(still, 0);
});

test('Group by and the settings selects share one style (AC9)', async ({ page }) => {
  await inbox.agent.post({ agent: 's-one', title: 'A card', priority: 'now', tags: { topic: 'x' } });
  await inbox.open(page);
  // Each select takes the font of the row it sits in, so the two share its family and weight, and every box value.
  const look = (el: Element) => { const s = getComputedStyle(el); return { bg: s.backgroundColor, border: `${s.borderTopWidth} ${s.borderTopStyle} ${s.borderTopColor}`, radius: s.borderTopLeftRadius, height: s.height, font: `${s.fontFamily} ${s.fontWeight}` }; };
  const inherits = (el: Element) => getComputedStyle(el).fontSize === getComputedStyle(el.parentElement!).fontSize;
  const groupBy = queue(page).locator('.group-by select');
  const shown = await groupBy.evaluate(look);
  expect(await groupBy.evaluate(inherits)).toBe(true);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const selects = page.locator('.settings-pane select');
  await expect(selects).toHaveCount(2);
  for (const select of await selects.all()) {
    expect(await select.evaluate(look)).toEqual(shown);
    expect(await select.evaluate(inherits)).toBe(true);
  }
  expect(shown.radius).toBe('6px');
  expect(shown.height).toBe('26px');
});

test('a click on the blank part of a heading folds its group, beside a lead or not', async ({ page }) => {
  await seed();
  inbox.listen('claude:on', { name: 'docs-beta' } as never);
  await inbox.agent.post({ agent: 'claude:on', title: 'Pinned card', priority: 'now', origin: { name: 'docs-beta' } as never });
  await ownerPut('/v1/settings', { pins: [{ agent: 'claude:on' }] });
  await inbox.open(page);
  // The blank part runs from the end of the name, or of the lead after it, to the end of the heading's left part.
  const blank = (heading: ReturnType<Page['locator']>) => heading.evaluate((h) => {
    const left = h.querySelector('.fold-lead') ?? h;
    const parts = [h.querySelector('.fold-name'), ...[...left.children].filter((k) => !k.matches('.fold'))];
    const end = Math.max(...parts.map((k) => k!.getBoundingClientRect().right));
    const box = left.getBoundingClientRect();
    return { x: (end + box.right) / 2, y: box.top + box.height / 2, room: box.right - end };
  });
  const sent = queue(page).locator('h3.fold-heading').filter({ has: page.getByRole('button', { name: 'Sent' }) });
  for (const heading of [queue(page).locator('h3.pinned').first(), sent, agentsSection(page).locator('h2.fold-heading')]) {
    const fold = heading.locator('.fold');
    const before = await fold.getAttribute('aria-expanded');
    const at = await blank(heading);
    expect(at.room, 'the heading has a blank part to click').toBeGreaterThan(20);
    await page.mouse.click(at.x, at.y);
    await expect(fold).toHaveAttribute('aria-expanded', before === 'true' ? 'false' : 'true');
  }
});
