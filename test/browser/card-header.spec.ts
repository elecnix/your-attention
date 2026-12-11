// The open card's header, in three rows: the card's state with one group of icons for what the person can do with the
// card, then who sent it, then the card's own tags. Open session, Forward and Hand over are icons beside the focus toggle,
// each with a name, a tooltip on hover and on focus, and a target a thumb can hit on a phone.
import { devices, expect, test, type Locator, type Page } from '@playwright/test';
import { herdrStandIn } from './herdr.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
// A stand-in for herdr that records each command it gets, so a click on Open session shows the pane it focused.
let herdr: ReturnType<typeof herdrStandIn>;
const focused = (): string[] => herdr.focused();
test.beforeAll(() => { herdr = herdrStandIn(); });
test.beforeEach(async () => {
  herdr.reset();
  inbox = await startInbox();
});
test.afterEach(async () => { await inbox.close(); });

const ORIGIN = { harness: 'claude-code', session: 's-full', name: 'main-9c', handle: 'cc-keen-serval-92', host: 'hawthorne', cwd: '/home/someone/Source/your-attention/feat-518-card-header', herdrPane: 'w3:p2', herdrWorkspace: 'DevEx', herdrTab: 'ya-518' };

/** The card of the owner's screenshot: an agent with a stated `from`, a herdr pane, tags, and every action. */
async function postFull(over: Record<string, unknown> = {}) {
  await inbox.agent.post({ id: 'full', agent: 'claude:s-full', title: 'Which header layout?', from: 'ya-design, the design owner', tags: { repo: 'your-attention', issue: '518' }, origin: ORIGIN, options: [{ id: 'a', label: 'Three rows' }], ...over });
}

const head = (page: Page) => page.locator('.focus-card .card-head');
const actions = (page: Page) => head(page).locator('.card-actions');
const names = (group: Locator) => group.getByRole('button').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));

test('the header draws three rows, and the three actions are icons in one group with the focus toggle', async ({ page }) => {
  await postFull();
  await inbox.openCard(page, 'Which header layout?');
  const rows = head(page).locator(':scope > .head-row');
  await expect(rows).toHaveCount(3);
  // Each row sits under the one before it, and none holds only a button.
  const tops = await rows.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().top));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));
  expect(new Set(tops).size).toBe(3);
  for (const row of await rows.all()) expect(await row.evaluate((e) => [...e.querySelectorAll(':scope > *')].every((c) => c.tagName === 'BUTTON'))).toBe(false);
  // The group sits in the first row, in this order, with the focus toggle last.
  expect(await names(actions(page))).toEqual(['Open session', 'Forward to another agent', 'Hand over to another agent', 'Turn on focus mode']);
  await expect(rows.first().locator('.card-actions')).toHaveCount(1);
  // No text button for them remains in the header.
  await expect(head(page).locator('.btn')).toHaveCount(0);
  // Row 2 leads with the Agent chip, then the stated from; row 3 holds only the card's own tags.
  await expect(rows.nth(1).locator('.tag.agent')).toHaveText('Agent: cc-keen-serval-92');
  await expect(rows.nth(1).locator('.from')).toHaveText('From ya-design, the design owner');
  await expect(rows.nth(1).locator('.origin .item')).toHaveText(['main-9c', 'claude-code', 'hawthorne', ORIGIN.cwd, 'herdr: workspace DevEx › tab ya-518']);
  await expect(rows.nth(2).locator('.tag')).toHaveText(['repo: your-attention', 'issue: 518']);
  await expect(rows.nth(2).locator('.tag.agent')).toHaveCount(0);
  // The handle shows once in the whole header.
  expect(((await head(page).innerText()).match(/cc-keen-serval-92/g) || []).length).toBe(1);
});

test('a card with no stated from makes up no From line, and one with no tags has no third row', async ({ page }) => {
  await inbox.agent.post({ id: 'plain', agent: 'claude:s-plain', title: 'Restart the worker?', origin: ORIGIN });
  await inbox.openCard(page, 'Restart the worker?');
  await expect(head(page).locator(':scope > .head-row')).toHaveCount(2);
  await expect(head(page).locator('.from')).toHaveCount(0);
  await expect(head(page).locator('.tag.agent')).toHaveText('Agent: cc-keen-serval-92');
  await expect(head(page).locator('.origin .herdr-place')).toHaveText('herdr: workspace DevEx › tab ya-518');
  expect(((await head(page).innerText()).match(/cc-keen-serval-92/g) || []).length).toBe(1);
});

test('each icon names its action, shows a tooltip on hover and on keyboard focus, and draws a focus ring', async ({ page }) => {
  await postFull();
  await inbox.openCard(page, 'Which header layout?');
  for (const name of ['Open session', 'Forward to another agent', 'Hand over to another agent']) {
    const button = actions(page).getByRole('button', { name, exact: true });
    await expect(button).toHaveAttribute('data-tip', name);
    // The stylesheet gives the bubble its content only on hover and on keyboard focus, so `none` means no bubble.
    const tip = () => button.evaluate((e) => getComputedStyle(e, '::after').content);
    expect(await tip()).toBe('none');
    await button.hover();
    await expect.poll(tip).toContain(name);
    await page.mouse.move(0, 0);
    await expect.poll(tip).toBe('none');
    await button.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(button).toBeFocused();
    await expect.poll(tip).toContain(name);
    // The ring is the outline :focus-visible draws, at least 2 pixels wide.
    expect(await button.evaluate((e) => getComputedStyle(e).outlineStyle)).toBe('solid');
    expect(await button.evaluate((e) => parseFloat(getComputedStyle(e).outlineWidth))).toBeGreaterThanOrEqual(2);
  }
});

test("the focus toggle shows the page's own tooltip, like the icons beside it", async ({ page }) => {
  await postFull();
  await inbox.openCard(page, 'Which header layout?');
  // The three action icons above carry `data-tip`, and the page draws that as its bubble. The focus toggle sits in the
  // same group and must speak the same way; a `title` alone draws the browser's own tooltip instead.
  const button = actions(page).getByRole('button', { name: 'Turn on focus mode' });
  await expect(button).toHaveAttribute('data-tip', /Turn on focus mode/);
  const tip = () => button.evaluate((e) => getComputedStyle(e, '::after').content);
  expect(await tip()).toBe('none');
  await button.hover();
  await expect.poll(tip).toContain('Turn on focus mode');
  await page.mouse.move(0, 0);
  await expect.poll(tip).toBe('none');
});

test('the icons open each dialog and the session, by pointer and by keyboard', async ({ page }) => {
  await postFull();
  await inbox.openCard(page, 'Which header layout?');
  for (const [name, dialog] of [['Forward to another agent', 'Forward this card'], ['Hand over to another agent', 'Hand over this card']] as const) {
    await actions(page).getByRole('button', { name }).click();
    await expect(page.getByRole('dialog', { name: dialog })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: dialog })).toHaveCount(0);
    await actions(page).getByRole('button', { name }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: dialog })).toBeVisible();
    await page.keyboard.press('Escape');
  }
  await actions(page).getByRole('button', { name: 'Open session' }).click();
  await expect.poll(focused).toEqual(['agent focus w3:p2']);
  await actions(page).getByRole('button', { name: 'Open session' }).focus();
  await page.keyboard.press('Enter');
  await expect.poll(focused).toEqual(['agent focus w3:p2', 'agent focus w3:p2']);
});

test('a blocked card offers a forward alone, since its own session takes the answer', async ({ page }) => {
  await inbox.agent.post({ id: 'blocked', agent: 'claude:s-blocked', kind: 'blocked', deliver: 'none', title: 'api-tests is waiting for you', screen: 'Allow?\n❯ 1. Yes', origin: ORIGIN });
  await inbox.openCard(page, 'api-tests is waiting for you');
  expect(await names(actions(page))).toEqual(['Forward to another agent', 'Turn on focus mode']);
});

test('a long folder keeps its end, with the whole path in a tooltip and on a tap', async ({ page }) => {
  // A phone's width, where the folder starts a line of its own, at the edge the quiet line clips.
  await page.setViewportSize({ width: 393, height: 852 });
  await postFull();
  await inbox.openCard(page, 'Which header layout?');
  const cwd = head(page).locator('.origin .cwd');
  await expect(cwd).toHaveAttribute('title', ORIGIN.cwd);
  await expect(cwd.locator('.cwd-tail')).toHaveText('/your-attention/feat-518-card-header');
  await expect(cwd).toHaveAttribute('aria-expanded', 'false');
  // Its focus ring draws whole: the quiet line clips what lies outside it, so the ring keeps inside the line's box.
  await cwd.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(cwd).toBeFocused();
  const ring = await cwd.evaluate((e) => {
    const s = getComputedStyle(e);
    const r = e.getBoundingClientRect();
    const line = e.closest('.origin')!.getBoundingClientRect();
    const out = Math.max(0, parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset));
    return { style: s.outlineStyle, left: r.left - out - line.left, right: line.right - (r.right + out) };
  });
  expect(ring.style).toBe('solid');
  expect(ring.left).toBeGreaterThanOrEqual(-0.5);
  expect(ring.right).toBeGreaterThanOrEqual(-0.5);
  await cwd.click();
  await expect(cwd).toHaveAttribute('aria-expanded', 'true');
  await expect(cwd).toHaveText(ORIGIN.cwd);
});

test('a cleared card names its agent by its handle, though the state no longer lists it', async ({ page }) => {
  await postFull();
  await inbox.agent.close('full', 'resolved', 'Three rows.');
  inbox.server.inbox.archive({ token: 'test', role: 'owner' } as never);
  await inbox.agent.post({ id: 'next', agent: 'claude:s-next', title: 'Read the cleared card', text: 'See [[full]].' });
  await inbox.openCard(page, 'Read the cleared card');
  await page.locator('.focus-card .card-text a.cleared-link', { hasText: 'Which header layout?' }).click();
  await expect(page.locator('.focus-card h2.card-title')).toHaveText('Which header layout?');
  await expect(head(page).locator('.tag.agent')).toHaveText('Agent: cc-keen-serval-92');
  // A cleared card is no longer the person's to move, and its session still opens.
  expect(await names(actions(page))).toEqual(['Open session', 'Turn on focus mode']);
  expect(((await head(page).innerText()).match(/cc-keen-serval-92/g) || []).length).toBe(1);
});

/** The quiet line's items, grouped by the line they draw on, each with the left edge of its separator dot. A dot whose
 * edge lies left of the line's box is clipped, so the person never sees it. */
async function quietLines(page: Page) {
  return head(page).locator('.origin').evaluate((origin) => {
    const left = origin.getBoundingClientRect().left;
    const right = origin.getBoundingClientRect().right;
    const items = [...origin.querySelectorAll('.item')].map((e) => {
      const r = e.getBoundingClientRect();
      const dot = getComputedStyle(e, '::before');
      return { top: Math.round(r.top), dot: r.left + parseFloat(dot.left), dotRight: r.left + parseFloat(dot.left) + parseFloat(dot.width || '0'), text: (e as HTMLElement).innerText };
    });
    const lines: (typeof items)[] = [];
    for (const it of items) { const line = lines.find((l) => Math.abs(l[0]!.top - it.top) < 4); if (line) line.push(it); else lines.push([it]); }
    return { left, right, lines };
  });
}

for (const width of [360, 520, 1280]) {
  test(`at ${width} pixels no line of the quiet line starts or ends with a separator`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await postFull();
    await inbox.openCard(page, 'Which header layout?');
    const { left, right, lines } = await quietLines(page);
    // The dot of a part that starts a line lies left of the line's box, which the line clips, so the person never sees it.
    expect(await head(page).locator('.origin').evaluate((e) => getComputedStyle(e).overflowX)).toMatch(/^(clip|hidden)$/);
    for (const line of lines) {
      // The first item of each line has its dot clipped, and every other dot sits inside the line, between two items.
      expect(line[0]!.dotRight, `line starting with ${line[0]!.text}`).toBeLessThanOrEqual(left);
      for (const it of line.slice(1)) {
        expect(it.dot).toBeGreaterThanOrEqual(left);
        expect(it.dot).toBeLessThan(right);
      }
    }
  });
}

test('the herdr place shares the line of the item before it when it fits', async ({ page }) => {
  await inbox.agent.post({ id: 'short', agent: 'claude:s-short', title: 'Short origin', origin: { harness: 'pi', handle: 'ripe-snake-11', host: 'laptop', cwd: '/src/app', herdrPane: 'w1:p1', herdrWorkspace: 'app', herdrTab: 'fixes' } });
  await inbox.openCard(page, 'Short origin');
  const { lines } = await quietLines(page);
  expect(lines.map((l) => l.map((i) => i.text))).toEqual([['pi', 'laptop', '/src/app', 'herdr: workspace app › tab fixes']]);
});

test.describe('on a phone', () => {
  const { defaultBrowserType: _webkit, ...iphone } = devices['iPhone 15'];
  test.use(iphone);

  test('the priority and the icons share the first line, the pill and the age the next, every icon is 44 pixels, and nothing scrolls sideways', async ({ page }) => {
    await postFull({ status: 'waiting on the design review of the header' });
    await inbox.openCard(page, 'Which header layout?');
    const row = head(page).locator(':scope > .head-row').first();
    for (const box of await actions(page).getByRole('button').evaluateAll((els) => els.map((e) => e.getBoundingClientRect()))) {
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    // What the person reads first is how urgent the card is: the priority and the triage dot keep the first line, at the
    // left of the icons. The presence pill wraps under them, with the age at the end of its line.
    const box = async (sel: string) => (await row.locator(sel).boundingBox())!;
    const [group, prio, dot, pill, age] = [await actions(page).boundingBox(), await box('.prio'), await box('.triage-dot'), await box('.pill'), await box('.age')];
    const mid = (b: { y: number; height: number }) => b.y + b.height / 2;
    expect(Math.abs(mid(prio) - mid(group!))).toBeLessThan(group!.height / 2);
    expect(Math.abs(mid(dot) - mid(group!))).toBeLessThan(group!.height / 2);
    expect(prio.x).toBeLessThan(group!.x);
    expect(dot.x + dot.width).toBeLessThanOrEqual(group!.x);
    expect(pill.y).toBeGreaterThanOrEqual(group!.y + group!.height - 1);
    expect(age.y).toBeGreaterThanOrEqual(group!.y + group!.height - 1);
    expect(age.x).toBeGreaterThan(pill.x);
    // The age shares the pill's line, however many lines the pill's words take.
    expect(mid(age)).toBeGreaterThan(pill.y);
    expect(mid(age)).toBeLessThan(pill.y + pill.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });

  test('a card with no pill keeps its age on the first line', async ({ page }) => {
    await postFull();
    await inbox.agent.close('full', 'resolved', 'Three rows.');
    inbox.server.inbox.archive({ token: 'test', role: 'owner' } as never);
    await inbox.agent.post({ id: 'next', agent: 'claude:s-next', title: 'Read the cleared card', text: 'See [[full]].' });
    await inbox.openCard(page, 'Read the cleared card');
    await page.locator('.focus-card .card-text a.cleared-link', { hasText: 'Which header layout?' }).click();
    await expect(page.locator('.focus-card h2.card-title')).toHaveText('Which header layout?');
    const row = head(page).locator(':scope > .head-row').first();
    const [group, age] = [(await actions(page).boundingBox())!, (await row.locator('.age').boundingBox())!];
    expect(Math.abs(age.y + age.height / 2 - (group.y + group.height / 2))).toBeLessThan(group.height / 2);
  });
});
