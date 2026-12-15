// Group by last modified: the waiting cards fall into Last hour, Today, This week and Earlier, newest first, on the
// person's own local calendar. The choice follows the inbox's settings like every other Group by choice.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const ZONE = 'America/Toronto';

/** The latest Wednesday at 15:00 in Toronto, at or before `now`. The server stamps and purges cards by its own clock,
 * which removes a card 30 days after its moment, so the page's clock stays within a week of the server's and the
 * oldest card here, ten days back, stays in the inbox on any date the suite runs. */
function lastWednesdayAfternoon(now: number): number {
  const parts = (at: number) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
    .formatToParts(at).map((p) => [p.type, p.value]));
  for (let back = 0; back <= 7; back += 1) {
    const day = parts(now - back * DAY);
    if (day.weekday !== 'Wed') continue;
    // 15:00 on that date as if Toronto were UTC, moved by Toronto's offset at that moment, which follows daylight time.
    const wall = Date.UTC(Number(day.year), Number(day.month) - 1, Number(day.day), 15);
    const seen = parts(wall);
    const offset = Date.UTC(Number(seen.year), Number(seen.month) - 1, Number(seen.day), Number(seen.hour), Number(seen.minute)) - wall;
    const at = wall - offset;
    if (at <= now) return at;
  }
  throw new Error('no Wednesday afternoon in the last eight days');
}

// A Wednesday at 15:00 in Toronto, in a locale whose week starts on Sunday. Keep this clock relative to the real date
// and never pin it to a fixed day: the server purges by its own clock, so a fixed day fails 30 days after it is written.
test.use({ timezoneId: ZONE, locale: 'en-US', colorScheme: 'dark' });
const NOW = lastWednesdayAfternoon(Date.now());

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

/** Each group heading's name in the DOM's own words: the fold button uppercases them for the screen, and its triangle is
 * drawn before the name. */
const headings = async (page: Page) => (await page.locator('.queue h3 .fold-name').allInnerTexts()).map((t) => t.toLowerCase());
const groupBy = (page: Page, value: string) => page.locator('.group-by select').selectOption(value);
const titles = (page: Page) => page.locator('.queue .q .t-title').allInnerTexts();
const post = (id: string, title: string, priority = 'soon') => inbox.agent.post({ id, agent: 's-recency', title, priority });

/** One card per group, each at a moment inside its group. */
async function fourCards() {
  await post('re-hour', 'Twenty minutes ago', 'later');
  await post('re-today', 'Three hours ago');
  await post('re-week', 'Monday morning');
  await post('re-earlier', 'Last week');
  inbox.backdate('re-hour', NOW - 20 * MIN);
  inbox.backdate('re-today', NOW - 3 * 60 * MIN);
  inbox.backdate('re-week', NOW - 2 * DAY);
  inbox.backdate('re-earlier', NOW - 10 * DAY);
}

test('the four groups come in order, newest first inside each, and the choice reaches the next page', async ({ page }) => {
  await page.clock.install({ time: NOW });
  await fourCards();
  await inbox.open(page);
  await expect(page.locator('.group-by select')).toHaveValue('none');
  await groupBy(page, 'recency');

  // The groups keep their order, though the cards arrived in another.
  expect((await headings(page)).slice(0, 4)).toEqual(['last hour', 'today', 'this week', 'earlier']);
  // Newest first inside a group, whatever the priority: the card from twenty minutes ago leads the lowest level.
  expect(await titles(page)).toEqual(['Twenty minutes ago', 'Three hours ago', 'Monday morning', 'Last week']);
  // A heading is quiet and bright: the ink of the page, at the small uppercase size the other headings use.
  const heading = page.locator('.queue h3', { hasText: 'Today' });
  const ink = await heading.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--ink)';
    el.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  expect(ink).not.toBe('');
  await expect(heading).toHaveCSS('color', ink);
  await expect(heading).toHaveCSS('text-transform', 'uppercase');
  await expect(heading).toHaveJSProperty('tagName', 'H3');

  // A card that arrives takes the top of its group. Both cards here are stamped by the server as they arrive, so their
  // order holds whatever date the machine runs on, and neither is backdated behind the page.
  await post('re-arrived', 'First of two arrivals', 'now');
  await expect.poll(async () => (await titles(page)).includes('First of two arrivals')).toBe(true);
  await post('re-later', 'Second of two arrivals', 'now');
  // The second arrival is above the first, in whichever group the page's clock puts them both.
  const order = async () => { const all = await titles(page); return [all.indexOf('Second of two arrivals'), all.indexOf('First of two arrivals')]; };
  await expect.poll(async () => (await order()).every((i) => i >= 0)).toBe(true);
  const [later = -1, earlier = -1] = await order();
  expect(later).toBeGreaterThanOrEqual(0);
  expect(later).toBeLessThan(earlier);
  // The four groups stay in order under the arrivals, and no fifth heading appears for them.
  expect((await headings(page)).slice(0, 4)).toEqual(['last hour', 'today', 'this week', 'earlier']);

  // The inbox keeps the choice, so this page and the next one group the same way.
  await expect.poll(() => inbox.server.inbox.settings().groupBy).toBe('recency');
  await page.reload();
  await page.locator('.bar .pill.on').waitFor();
  await expect(page.locator('.group-by select')).toHaveValue('recency');
  expect((await headings(page)).slice(0, 4)).toEqual(['last hour', 'today', 'this week', 'earlier']);
  // Another client sees it too, and the inbox refuses a value it cannot use.
  await inbox.server.inbox.setSettings({ groupBy: 'priority' });
  await expect(page.locator('.group-by select')).toHaveValue('priority');
  const refused = await fetch(`${inbox.server.url}/v1/settings`, { method: 'PUT', headers: { authorization: `Bearer ${inbox.server.ownerToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ groupBy: 'week' }) });
  expect(refused.status).toBe(400);
});

test('a group with no card has no heading', async ({ page }) => {
  await page.clock.install({ time: NOW });
  await post('re-week', 'Monday morning');
  inbox.backdate('re-week', NOW - 2 * DAY);
  await inbox.open(page);
  await groupBy(page, 'recency');
  // The whole list of headings, so a heading for the empty Earlier group fails here too.
  expect(await headings(page)).toEqual(['this week', 'outbox: not read by the agent yet', 'sent, newest first']);
  expect(await titles(page)).toEqual(['Monday morning']);
});

test('a card crosses into Today as the hour passes, and the list keeps the person\'s place', async ({ page }) => {
  await page.clock.install({ time: NOW });
  // A card at fifty minutes, one at ten, and forty cards between them, so the list is longer than the column.
  await post('re-cross', 'Fifty minutes ago');
  await post('re-still', 'Ten minutes ago');
  for (let i = 0; i < 40; i += 1) await post(`re-fill-${i}`, `Filler card ${String(i).padStart(2, '0')}`);
  inbox.backdate('re-cross', NOW - 50 * MIN);
  inbox.backdate('re-still', NOW - 10 * MIN);
  for (let i = 0; i < 40; i += 1) inbox.backdate(`re-fill-${i}`, NOW - (20 * MIN + i * MIN));
  await inbox.open(page);
  await groupBy(page, 'recency');
  // Every card is under an hour old, so the list opens with Last hour alone.
  expect((await headings(page)).slice(0, 1)).toEqual(['last hour']);

  // The person scrolls down to a card that stays in Last hour, and reads from there.
  const anchor = page.locator('.queue .q', { hasText: 'Filler card 19' });
  await anchor.scrollIntoViewIfNeeded();
  const before = await anchor.evaluate((el) => el.getBoundingClientRect().top);
  // The clock passes the hour: the card at fifty minutes is now seventy, so it belongs to Today.
  await page.clock.fastForward(20 * MIN);
  await expect.poll(async () => (await headings(page)).slice(0, 2)).toEqual(['last hour', 'today']);
  expect((await titles(page)).slice(0, 2)).toEqual(['Ten minutes ago', 'Filler card 00']);
  const after = await anchor.evaluate((el) => el.getBoundingClientRect().top);
  // The card the person was reading stays where it was, within a row, so the list does not jump under them.
  expect(Math.abs(after - before)).toBeLessThan(8);
  expect(await page.locator('.queue').evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});
