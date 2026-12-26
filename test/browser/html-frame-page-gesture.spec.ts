// What the page does with a card's message when no click inside the card explains it: the reason it gives depends on whether
// the page itself holds a user activation, so each test here creates that condition on purpose.
import { expect, test, type Page } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';
import { centre, consoleLines, ignored, pastLoadWindow, REFUSED } from './frame-gesture.ts';

// A trace's DOM snapshots run a script in the page, which gives the page a user activation of its own. A test would then no
// longer measure the activation it sets up, or the lack of one, so the snapshots are off. The trace keeps its actions, console lines and
// screenshots, but not its requests. The setting holds for a whole file, so these tests have a file of their own.
test.use({ trace: { mode: 'retain-on-failure', snapshots: false } });

let inbox: TestInbox;
test.beforeEach(async () => {
  inbox = await startInbox();
  await inbox.server.inbox.setSettings({ allowHtml: true });
});
test.afterEach(async () => { await inbox.close(); });

const LINK = "parent.postMessage({yourAttention:'session',href:'https://herdr.invalid/v1/pane/w1:p1'},'*')";

/** The requests the page makes to open a session link. */
function focusRequests(page: Page): string[] {
  const focus: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/v1/focus')) focus.push(r.url()); });
  return focus;
}

/** Open the page with no gesture at all. Playwright's own checks on the page, such as a locator's wait, give the page a
 * user activation that no event shows, so a test that expects `not-active` reads only the console and requests until the
 * page refuses the message. */
const openUntouched = (page: Page) => page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);

/** Show another card first, then click this one in the queue: the click activates the page, and loads this card's frame,
 * which does not take the focus. */
async function clickThePageTo(page: Page, id: string, html: string) {
  await inbox.agent.post({ id, agent: 's-gesture', title: 'Pick a shade', html, priority: 'later' });
  await inbox.agent.post({ id: 'first', agent: 's-gesture-2', title: 'Another card', text: 'Read me first.', priority: 'now' });
  await openUntouched(page);
  await expect(page.locator('.focus-card .card-title')).toHaveText('Another card');
  const at = await centre(page.locator('.q', { hasText: 'Pick a shade' }));
  await page.mouse.click(at.x, at.y);
}

test('ignores an answer message sent without a user activation', async ({ page }) => {
  const lines = consoleLines(page);
  const focus = focusRequests(page);
  const html = "<p>Colour</p><script>yourAttention.answer({colour:'cerulean'},'teal note');setTimeout(function(){yourAttention.answer({colour:'vermilion'},'')},6500)</script>";
  await inbox.agent.post({ id: 'no-gesture', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
  await openUntouched(page);
  // Both messages: the one sent at load, and the one sent once the load is long past.
  await expect.poll(() => ignored(lines, 'no-gesture', 'not-active').length, { timeout: 15_000 }).toBe(2);
  expect((await inbox.state()).answers['no-gesture']).toBeUndefined();
  expect(focus).toEqual([]);
  // The line names the card and the reason, never what the frame sent.
  expect(lines.filter((l) => /cerulean|vermilion|teal note/.test(l))).toEqual([]);
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
});

test('ignores a session link message sent without a user activation', async ({ page }) => {
  const lines = consoleLines(page);
  const focus = focusRequests(page);
  await inbox.agent.post({ id: 'no-gesture-link', agent: 's-gesture', title: 'Look at a pane', html: `<p>Pane</p><script>${LINK}</script>`, priority: 'now' });
  await openUntouched(page);
  await expect.poll(() => ignored(lines, 'no-gesture-link', 'not-active').length).toBe(1);
  expect((await inbox.state()).answers['no-gesture-link']).toBeUndefined();
  expect(focus).toEqual([]);
});

test('ignores an answer message from a card without the focus, after a click on the page', async ({ page }) => {
  const lines = consoleLines(page);
  const focus = focusRequests(page);
  await clickThePageTo(page, 'unfocused', "<p>Colour</p><script>yourAttention.answer({colour:'cerulean'},'teal note')</script>");
  await expect.poll(() => ignored(lines, 'unfocused', 'no-focus').length).toBe(1);
  expect((await inbox.state()).answers['unfocused']).toBeUndefined();
  expect(focus).toEqual([]);
  expect(lines.filter((l) => /cerulean|teal note/.test(l))).toEqual([]);
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
});

test('ignores a session link message from a card without the focus, after a click on the page', async ({ page }) => {
  const lines = consoleLines(page);
  const focus = focusRequests(page);
  await clickThePageTo(page, 'unfocused-link', `<p>Pane</p><script>${LINK}</script>`);
  await expect.poll(() => ignored(lines, 'unfocused-link', 'no-focus').length).toBe(1);
  expect((await inbox.state()).answers['unfocused-link']).toBeUndefined();
  expect(focus).toEqual([]);
});

test('ignores an answer message sent while only the page itself holds a user activation', async ({ page }) => {
  const lines = consoleLines(page);
  // The card answers as soon as it can, and again with its own field focused once the page's 'fill' message says the frame
  // has loaded. Neither waits on a clock.
  const html = "<input id=i><script>yourAttention.answer({colour:'blue'},'');"
    + "addEventListener('message',function(e){if(e.data&&e.data.yourAttention==='fill'){document.getElementById('i').focus();yourAttention.answer({colour:'red'},'')}})</script>";
  await inbox.agent.post({ id: 'page-gesture', agent: 's-gesture', title: 'Pick a shade', html, priority: 'later' });
  await inbox.agent.post({ id: 'first', agent: 's-gesture-2', title: 'Another card', text: 'Read me first.', priority: 'now' });
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);
  // The page shows the other card, so the person's click on the queue is what loads this card's frame.
  await expect(page.locator('.focus-card .card-title')).toHaveText('Another card');
  // The load counts as a gesture too, so the click comes after it, where only the click explains the refusal.
  await pastLoadWindow(page);
  const at = await centre(page.locator('.q', { hasText: 'Pick a shade' }));
  // A raw click, so nothing else runs in the page after it.
  await page.mouse.click(at.x, at.y);
  await expect.poll(() => ignored(lines, 'page-gesture', 'page-activation').length, { timeout: 15_000 }).toBe(1);
  expect(ignored(lines, 'page-gesture', 'no-focus')).toHaveLength(1);
  expect((await inbox.state()).answers['page-gesture']).toBeUndefined();
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
});
