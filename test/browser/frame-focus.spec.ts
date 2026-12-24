// The page's own fields keep the keyboard while an HTML card shows.
import { expect, test, type Page } from '@playwright/test';
import { sending } from '../unit/typing-fixture.ts';
import { htmlCardFrame, startInbox, type TestInbox } from './inbox.ts';

// Desktop Chrome draws a sandboxed frame in a process of its own, and the test browser does so only with these flags.
test.use({ launchOptions: { args: ['--site-per-process', '--enable-features=IsolateSandboxedIframes'] } });

let inbox: TestInbox;
const typed: string[] = [];
test.beforeEach(async () => {
  typed.length = 0;
  inbox = await startInbox({ typing: sending(async (_pane, text) => { typed.push(text); }) });
  await inbox.server.inbox.setSettings({ allowHtml: true });
});
test.afterEach(async () => { await inbox.close(); });

const approvals = [{ pane: 'w6P:p2', text: 'Yes, push the tag.' }];
const BUTTON = "<button id=b style='width:200px;height:60px' onclick=\"yourAttention.answer({colour:'blue'},'')\">Blue</button>";
/** A card that takes the focus `when` ms after it loads, or when the page tells it to: once, or again and again
 *  with an answer each time. */
const taker = (when: number | 'go', again = false) => `${BUTTON}<input id=own name=own><script>
  addEventListener('keydown', function (e) { console.log('key ' + e.key); }, true);
  function take() { window.focus(); document.getElementById('own').focus(); ${again ? "yourAttention.answer({ own: 'yes' }, '');" : ''} }
  function start() { ${again ? 'setInterval(take, 5)' : 'take()'} }
  ${when === 'go' ? "addEventListener('message', function (e) { if (e.data === 'go') start(); })" : `setTimeout(start, ${when})`};</script>`;
const frames = (page: Page) => page.locator('iframe.html-card');
const comment = (page: Page) => page.locator('.html-answer label textarea');
const keysInCard = (page: Page) => { const keys: string[] = []; page.on('console', (m) => { if (m.text().startsWith('key ')) keys.push(m.text().slice(4)); }); return keys; };
async function show(page: Page, id: string, html: string, more: object = {}) {
  await inbox.agent.post({ id, agent: 's-focus', title: 'Pick a colour', html, priority: 'now', ...more });
  await inbox.openCard(page, 'Pick a colour');
  await htmlCardFrame(page);
}
/**
 * Tell the card to take the focus once the `n`th `type` event from now is over. A key press or a click still on its way
 * when the page removes the frame may never be confirmed to Playwright, and its call then hangs until the test times out.
 * So no test presses a key or clicks while the card takes the focus: each waits for the page to say it stopped the card.
 */
const takeAfter = (page: Page, type: 'keyup' | 'click', n: number) => page.evaluate(([event, count]) => {
  let left = count;
  const on = () => {
    if (--left > 0) return;
    removeEventListener(event, on, true);
    setTimeout(() => (document.querySelector('iframe.html-card') as HTMLIFrameElement).contentWindow!.postMessage('go', '*'), 0);
  };
  addEventListener(event, on, true);
}, [type, n] as const);
const stopped = async (page: Page) => {
  await expect(page.locator('.html-stopped')).toBeVisible();
  await expect(frames(page)).toHaveCount(0);
};
/** Write a comment, with a few real keys before and after the card takes the focus. The box keeps every one of them. */
async function typeOver(page: Page) {
  await comment(page).fill('The blue one matches the door, so take it. ');
  await takeAfter(page, 'keyup', 3);
  await page.keyboard.type('Not');
  await stopped(page);
  await expect(comment(page)).toBeFocused();
  await page.keyboard.type(' yet');
  await expect(comment(page)).toHaveValue('The blue one matches the door, so take it. Not yet');
  // An answer the page held would go within five seconds of the last key.
  await page.waitForTimeout(5_500);
}
const answerOf = async (id: string) => (await inbox.detail(id)).answer;

test('the comment box keeps what the person types when a card takes the focus', async ({ page }) => {
  const keys = keysInCard(page);
  await show(page, 'comment', taker('go', true));
  await typeOver(page);
  expect(keys).toEqual([]);
  await expect(page.locator('.html-stopped')).toContainText('What you typed is still here');
  expect(await answerOf('comment')).toBeUndefined();
});

test('a card stays unanswered while the person types a long comment', async ({ page }) => {
  await show(page, 'typing-on', taker('go', true));
  await typeOver(page);
  expect(await answerOf('typing-on')).toBeUndefined();
});

test('a reopened card with Approve on stays unanswered while the person types a comment', async ({ page }) => {
  await inbox.agent.post({ id: 'other', agent: 's-other', title: 'Another card', text: 'Read me.', priority: 'later' });
  await show(page, 'reopened', taker('go', true), { approvals });
  await page.locator('.approval-toggle').click();
  await page.locator('.q', { hasText: 'Another card' }).click();
  await expect(frames(page)).toHaveCount(0);
  await page.locator('.q', { hasText: 'Pick a colour' }).click();
  await htmlCardFrame(page);
  await expect(page.locator('.approval-toggle')).toHaveAttribute('aria-pressed', 'true');
  await typeOver(page);
  expect(await answerOf('reopened')).toBeUndefined();
  expect(typed).toEqual([]);
});

test('a card stays unanswered while the person presses keys outside every field', async ({ page }) => {
  test.setTimeout(45_000);
  await inbox.agent.post({ id: 'other', agent: 's-other', title: 'Another card', text: 'Read me.', priority: 'later' });
  await show(page, 'no-field', taker(7_500, true), { approvals });
  await page.locator('.approval-toggle').click();
  await page.locator('.q', { hasText: 'Another card' }).click();
  await expect(frames(page)).toHaveCount(0);
  await page.evaluate(() => {
    const seen = new MutationObserver(() => { if (document.querySelector('.html-stopped')) { seen.disconnect(); console.log('page stopped the card'); } });
    seen.observe(document, { childList: true, subtree: true });
  });
  const announced = page.waitForEvent('console', { predicate: (m) => m.text() === 'page stopped the card', timeout: 20_000 });
  await page.locator('.q', { hasText: 'Pick a colour' }).click();
  await htmlCardFrame(page);
  await expect(page.locator('.approval-toggle')).toHaveAttribute('aria-pressed', 'true');
  // The page is idle past every activation of its own when the card takes the focus. It says on the console that it stopped
  // the card, since a call into the page would activate it. The person then presses keys.
  await announced;
  await stopped(page);
  await page.keyboard.type('xxx');
  await page.waitForTimeout(5_500);
  expect(await answerOf('no-field')).toBeUndefined();
  expect(typed).toEqual([]);
});

test('the page sends an approval with its own Send answer, on a reopened card too', async ({ page }) => {
  await inbox.agent.post({ id: 'other', agent: 's-other', title: 'Another card', text: 'Read me.', priority: 'later' });
  await show(page, 'clicked', BUTTON, { approvals });
  await page.locator('.approval-toggle').click();
  await page.locator('.q', { hasText: 'Another card' }).click();
  await expect(frames(page)).toHaveCount(0);
  await page.locator('.q', { hasText: 'Pick a colour' }).click();
  await (await htmlCardFrame(page)).locator('#b').click();
  await expect.poll(async () => (await answerOf('clicked'))?.values, { timeout: 10_000 }).toEqual({ colour: 'blue', approval_0: false });
  expect(typed).toEqual([]);
});

test('a card leaves the screen while the person edits an approval sentence, and comes back with its fields', async ({ page }) => {
  const keys = keysInCard(page);
  await show(page, 'sentence', taker('go'), { approvals });
  await page.frameLocator('iframe.html-card').locator('#own').fill('kept');
  // The first click after the card had the focus goes to the page, as any click on the page does.
  await page.locator('.approval-text').click();
  await expect(frames(page)).toHaveCount(0);
  await page.keyboard.type(' Now.');
  await expect(page.locator('.approval-text')).toHaveValue(/ Now\./);
  expect(keys).toEqual([]);
  await page.locator('.card-title').first().click();
  await expect(page.frameLocator('iframe.html-card').locator('#own')).toHaveValue('kept');
  await page.locator('.approval-text').click();
  await expect(frames(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await answerOf('sentence'))?.values).toEqual({ own: 'kept', approval_0: false });
});

test('a card leaves the screen while the person types in the one-time codes dialog', async ({ page }) => {
  await show(page, 'codes', BUTTON);
  await page.getByRole('button', { name: 'One-time codes' }).click();
  await page.evaluate(() => { const i = document.createElement('input'); i.autocomplete = 'one-time-code'; document.querySelector('.codes-dialog')!.append(i); i.focus(); });
  await expect(frames(page)).toHaveCount(0);
});

test('a click in the card answers after the card took the focus once', async ({ page }) => {
  await show(page, 'once', taker(6_500));
  await page.waitForTimeout(7_500);
  await page.frameLocator('iframe.html-card').locator('#b').click();
  await expect.poll(async () => (await answerOf('once'))?.values, { timeout: 10_000 }).toMatchObject({ colour: 'blue' });
});

test('a click in the card answers after the page stopped it and the person showed it again', async ({ page }) => {
  await show(page, 'again', taker('go'));
  await takeAfter(page, 'click', 1);
  await comment(page).click();
  await stopped(page);
  await page.getByRole('button', { name: 'Show the page again' }).click();
  await (await htmlCardFrame(page)).locator('#b').click();
  await expect.poll(async () => (await answerOf('again'))?.values, { timeout: 12_000 }).toMatchObject({ colour: 'blue' });
});

test('Space and Enter reach the page\'s own buttons, not the card', async ({ page }) => {
  const keys = keysInCard(page);
  await show(page, 'buttons', taker('go'), { approvals });
  await comment(page).focus();
  // Shift+Tab twice, and each sends a keyup for Tab and one for Shift.
  await takeAfter(page, 'keyup', 4);
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('.approval').getByRole('link', { name: 'Open pane' })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await stopped(page);
  await expect(page.locator('.approval-toggle')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.locator('.approval-toggle')).toHaveAttribute('aria-pressed', 'true');
  expect(keys).toEqual([]);
});

test('a field reached with Tab keeps the keyboard too', async ({ page }) => {
  const keys = keysInCard(page);
  await show(page, 'tabbed', taker('go'), { approvals });
  await page.locator('.approval').getByRole('link', { name: 'Open pane' }).focus();
  await takeAfter(page, 'keyup', 1);
  await page.keyboard.press('Tab');
  await stopped(page);
  await expect(comment(page)).toBeFocused();
  await page.keyboard.type('mine');
  await expect(comment(page)).toHaveValue('mine');
  expect(keys).toEqual([]);
});

test('Tab still moves the focus from the page into the card', async ({ page }) => {
  await show(page, 'tab-in', BUTTON);
  await page.locator('.html-off').focus();
  await page.keyboard.press('Shift+Tab');
  await expect.poll(() => page.evaluate(() => document.activeElement?.className)).toBe('html-card');
  // A person's next key comes well after Tab, so its activation outlasts the one of Tab.
  await page.waitForTimeout(300);
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await answerOf('tab-in'))?.values, { timeout: 10_000 }).toEqual({ colour: 'blue' });
});

for (const key of ['Enter', 'Space']) {
  test(`${key} on Show the page again brings the card back and leaves the focus beside it`, async ({ page }) => {
    await show(page, 'by-key', taker('go'), { approvals });
    await takeAfter(page, 'click', 1);
    await comment(page).click();
    await stopped(page);
    await expect(comment(page)).toBeFocused();
    // From the comment box, Shift+Tab goes back over the approval and the link under the card to the button.
    const again = page.getByRole('button', { name: 'Show the page again' });
    const focused = () => again.evaluate((el) => el === document.activeElement);
    let steps = 0;
    while (!(await focused()) && steps++ < 8) await page.keyboard.press('Shift+Tab');
    expect(steps).toBeLessThan(6);
    expect(await again.evaluate((el) => { const s = getComputedStyle(el); return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0; })).toBe(true);
    await page.keyboard.press(key);
    await expect(frames(page)).toHaveCount(1);
    await expect(page.getByRole('group', { name: 'The card\'s page' })).toBeFocused();
    await htmlCardFrame(page);
    await page.keyboard.press('Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.className)).toBe('html-card');
  });
}

test('an answer sent while the card is away carries the values the card set itself', async ({ page }) => {
  await show(page, 'defaults', `<input name="env" value="staging"><input type="checkbox" name="checks" value="lint" checked>
    <input name="size" value="1"><button id="more" onclick="document.getElementsByName('size')[0].value='2'">More</button>`, { approvals });
  await page.frameLocator('iframe.html-card').locator('#more').click();
  // The card reports its form just after the click, well before a person reaches another field.
  await page.waitForTimeout(200);
  await page.locator('.approval-text').focus();
  await expect(frames(page)).toHaveCount(0);
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await answerOf('defaults'))?.values).toEqual({ env: 'staging', checks: ['lint'], size: '2', approval_0: false });
});

test('a revision that leaves the HTML alone keeps what the person filled in the card', async ({ page }) => {
  await show(page, 'retitled', '<input name="env" value="staging"><input name="note">', { approvals });
  await page.frameLocator('iframe.html-card').locator('[name=note]').fill('mine');
  await inbox.agent.patch('retitled', [{ old: 'Pick a colour', new: 'Pick one colour' }], 'title');
  await expect(page.locator('.card-title').first()).toHaveText('Pick one colour');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await answerOf('retitled'))?.values).toEqual({ env: 'staging', note: 'mine', approval_0: false });
});

test('a card the person is in keeps the focus when the window loses it', async ({ page }) => {
  await show(page, 'window', '<input id="own">');
  await page.frameLocator('iframe.html-card').locator('#own').click();
  // Headless Chromium never moves between windows, so the page sends itself the events that two such moves may send. It
  // does so once no call of the test keeps the page active.
  await page.evaluate(() => { setTimeout(() => { for (const type of ['blur', 'focus', 'blur']) window.dispatchEvent(new Event(type)); }, 6_000); });
  await page.waitForTimeout(6_500);
  expect(await page.evaluate(() => document.activeElement?.className)).toBe('html-card');
});

test('a field that had the focus before the card came gets it back', async ({ page }) => {
  await inbox.open(page);
  await page.locator('.search-field').first().click();
  await inbox.agent.post({ id: 'later', agent: 's-focus', title: 'Pick a colour', html: taker(2_000), priority: 'now' });
  await expect(frames(page)).toHaveCount(1);
  await expect(page.locator('.search-field').first()).toBeFocused();
  await expect(page.locator('.html-stopped')).toBeVisible({ timeout: 8_000 });
  await expect(page.locator('.search-field').first()).toBeFocused();
});

test('Tab moves the focus into a card that is slow to take it', async ({ page }) => {
  await show(page, 'slow', `${BUTTON}<script>setInterval(function () { var end = performance.now() + 150; while (performance.now() < end); }, 160);</script>`);
  for (let i = 0; i < 4; i++) {
    await page.locator('.html-off').focus();
    await page.keyboard.press('Shift+Tab');
    await expect.poll(() => page.evaluate(() => document.activeElement?.className)).toBe('html-card');
    // The card stays usable once the person is in it, past the time that Tab gets to arrive.
    await page.waitForTimeout(700);
    expect(await frames(page).evaluate((f) => (f as HTMLIFrameElement).inert)).toBe(false);
    expect(await page.frameLocator('iframe.html-card').locator('#b').evaluate((b) => b === document.activeElement)).toBe(true);
  }
  await expect(page.locator('.html-stopped')).toHaveCount(0);
});
