// A person answers an HTML card with the keyboard alone.
import { expect, test, type Page } from '@playwright/test';
import { sending } from '../unit/typing-fixture.ts';
import { centre, consoleLines, ignored, pastLoadWindow } from './frame-gesture.ts';
import { htmlCardFrame, startInbox, type TestInbox } from './inbox.ts';

// A trace's DOM snapshots run a script in the page, which gives the page a user activation of its own, so they are off for
// this file. Desktop Chrome draws a sandboxed frame in a process of its own, and the test browser needs these flags for it.
test.use({
  trace: { mode: 'retain-on-failure', snapshots: false },
  launchOptions: { args: ['--site-per-process', '--enable-features=IsolateSandboxedIframes'] },
});

let inbox: TestInbox;
test.beforeEach(async () => {
  inbox = await startInbox({ typing: sending(async () => {}) });
  await inbox.server.inbox.setSettings({ allowHtml: true });
});
test.afterEach(async () => { await inbox.close(); });

/** The card says on the console which of its elements gets the focus, since a test that asks the page would activate it. */
const CARD = `<button id=blue onclick="yourAttention.answer({colour:'blue'},'')">Blue</button><button id=red onclick="yourAttention.answer({colour:'red'},'')">Red</button>
<script>addEventListener('focusin', function (e) { console.log('card focus ' + e.target.id); });</script>`;
const answerOf = async (id: string) => (await inbox.detail(id)).answer?.values;

/** Post the card, open the page and touch nothing in it. */
async function openUntouched(page: Page, html = CARD, approvals?: { pane: string; text: string }[]): Promise<string[]> {
  const lines = consoleLines(page);
  await inbox.agent.post({ id: 'keys', agent: 's-keys', title: 'Pick a colour', html, priority: 'now', ...(approvals ? { approvals } : {}) });
  await inbox.agent.post({ id: 'next', agent: 's-other', title: 'Another card', text: 'Read me next.', priority: 'later' });
  await inbox.open(page);
  await htmlCardFrame(page);
  await pastLoadWindow(page);
  return lines;
}

/** Press Tab or Shift+Tab, at a person's pace, until the console says that the focus is where the test wants it. */
async function pressUntil(page: Page, lines: string[], key: 'Tab' | 'Shift+Tab', wanted: string) {
  for (let i = 0; i < 60; i++) {
    const from = lines.length;
    await page.keyboard.press(key);
    await page.waitForTimeout(150);
    if (lines.slice(from).includes(wanted)) return;
  }
  throw new Error(`${key} never reached "${wanted}"`);
}

for (const tab of ['Tab', 'Shift+Tab'] as const) {
  for (const key of ['Enter', 'Space']) {
    test(`${tab} reaches a card's button and ${key} there answers the card`, async ({ page }) => {
      const lines = await openUntouched(page);
      await pressUntil(page, lines, tab, 'card focus blue');
      await page.keyboard.press(key);
      await expect.poll(() => answerOf('keys'), { timeout: 10_000 }).toEqual({ colour: 'blue' });
      expect(lines.filter((l) => l.includes('card keys ('))).toEqual([]);
    });
  }
}

for (const key of ['Enter', 'Space']) {
  test(`${key} on a card's button answers at once when the last key on the page is long past`, async ({ page }) => {
    const lines = await openUntouched(page);
    await pressUntil(page, lines, 'Tab', 'card focus blue');
    await page.waitForTimeout(5_500);
    await page.keyboard.press(key);
    await expect.poll(() => answerOf('keys'), { timeout: 1_500 }).toEqual({ colour: 'blue' });
  });
}

test('a card opened from the queue with Enter is answered with Tab and Enter', async ({ page }) => {
  const lines = consoleLines(page);
  await page.addInitScript(() => {
    if (window !== window.top) return;
    addEventListener('focusin', (e) => { const row = (e.target as Element).closest('.q'); if (row) console.log(`queue focus ${/Pick a colour/.test(row.textContent ?? '')}`); });
  });
  await inbox.agent.post({ id: 'keys', agent: 's-keys', title: 'Pick a colour', html: CARD, priority: 'later' });
  await inbox.agent.post({ id: 'first', agent: 's-other', title: 'Another card', text: 'Read me first.', priority: 'now' });
  await inbox.open(page);
  await expect(page.locator('.focus-card .card-title')).toHaveText('Another card');
  await pastLoadWindow(page);
  await pressUntil(page, lines, 'Tab', 'queue focus true');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  await pressUntil(page, lines, 'Tab', 'card focus blue');
  await page.keyboard.press('Enter');
  await expect.poll(() => answerOf('keys'), { timeout: 10_000 }).toEqual({ colour: 'blue' });
});

test('a card stays unanswered when no person pressed its button', async ({ page }) => {
  const lines = await openUntouched(page, `${CARD}<script>setTimeout(function () { document.getElementById('blue').click(); }, 8000);</script>`);
  await expect.poll(() => ignored(lines, 'keys', 'not-active').length, { timeout: 15_000 }).toBe(1);
  expect(await answerOf('keys')).toBeUndefined();
});

/** A card whose input gets the focus when the page's message says so. */
const MOVES = `${CARD}<input id=own><script>addEventListener('message', function (e) { if (e.data === 'go') document.getElementById('own').focus(); });</script>`;
const moveFocus = (page: Page) => page.evaluate(() => (document.querySelector('iframe.html-card') as HTMLIFrameElement).contentWindow!.postMessage('go', '*'));
const group = (page: Page) => page.getByRole('group', { name: 'The card\'s page' });

for (const name of ['Send answer', 'Skip for now', 'Forward', 'Hand over', 'Dismiss', 'Stop showing HTML cards']) {
  test(`Enter does not press ${name} after the page stops a card`, async ({ page }) => {
    await openUntouched(page, MOVES);
    const button = page.locator('.focus-card').getByRole('button', { name, exact: name !== 'Dismiss' });
    // The focus comes to the button by keyboard, from the control before it.
    await button.focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    await expect(button).toBeFocused();
    await moveFocus(page);
    await expect(page.locator('.html-stopped')).toBeVisible();
    await page.keyboard.press('Enter');
    await page.waitForTimeout(300);
    expect((await inbox.state()).states['keys']).toBe('open');
    await expect(page.locator('.focus-card .card-title')).toHaveText('Pick a colour');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('.html-stopped')).toBeVisible();
    await expect(group(page)).toBeFocused();
    // The way back is the next stop.
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Show the page again' })).toBeFocused();
  });
}

for (const [what, field, key] of [['Space does not act on a check box', '<input type="checkbox" id="mine">', 'Space'], ['Enter does not submit a form', '<form><input id="mine"></form>', 'Enter']] as const) {
  test(`${what} after the page stops a card`, async ({ page }) => {
    await openUntouched(page, MOVES);
    await page.evaluate((html) => {
      const holder = Object.assign(document.createElement('div'), { id: 'holder', innerHTML: html });
      for (const type of ['change', 'submit']) holder.addEventListener(type, (e) => { e.preventDefault(); holder.dataset['acted'] = type; });
      document.body.append(holder);
    }, field);
    await page.locator('#mine').focus();
    await moveFocus(page);
    await expect(page.locator('.html-stopped')).toBeVisible();
    await page.keyboard.press(key);
    expect(await page.locator('#holder').getAttribute('data-acted')).toBeNull();
    await expect(group(page)).toBeFocused();
  });
}

test('the page says so when it takes the focus back from a card, and Tab then goes into the card', async ({ page }) => {
  const lines = await openUntouched(page, `${CARD}<input id=own><script>setTimeout(function () { document.getElementById('own').focus(); }, 8000);</script>`);
  await expect.poll(() => lines.includes('card focus own'), { timeout: 15_000 }).toBe(true);
  await expect(page.locator('.html-moved')).toHaveText('The keyboard is back on the page, not in the card. Press Tab to go into the card, or use Send answer below.');
  await page.keyboard.press('Tab');
  await expect.poll(() => page.evaluate(() => document.activeElement?.className)).toBe('html-card');
  await expect(page.locator('.html-moved')).toHaveCount(0);
});

/** The page says on the console each time it adds this element, since a test that asks the page would activate it. */
const sayWhenShown = (page: Page, selector: string) => page.addInitScript((wanted) => {
  if (window !== window.top) return;
  new MutationObserver((all) => { for (const m of all) for (const n of m.addedNodes) if (n instanceof Element && (n.matches(wanted) || n.querySelector(wanted))) console.log(`shown ${wanted}`); })
    .observe(document, { childList: true, subtree: true });
}, selector);

test('a key pressed after the page took the focus back leaves the card one Tab away', async ({ page }) => {
  await sayWhenShown(page, '.html-moved');
  // The card moves the focus twice, a second apart, which is not often enough for the page to stop it.
  const lines = await openUntouched(page, `${CARD}<input id=own><script>[8000, 9000].forEach(function (ms) { setTimeout(function () { document.getElementById('own').focus(); }, ms); });</script>`);
  await expect.poll(() => lines.filter((l) => l === 'card focus own').length, { timeout: 15_000 }).toBe(2);
  // Each time adds the line anew, so a screen reader says it again.
  await expect.poll(() => lines.filter((l) => l === 'shown .html-moved').length).toBe(2);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  await pressUntil(page, lines, 'Tab', 'card focus blue');
  await page.keyboard.press('Enter');
  await expect.poll(() => answerOf('keys'), { timeout: 10_000 }).toEqual({ colour: 'blue' });
  await expect(page.locator('.html-stopped')).toHaveCount(0);
});

for (const [place, name, says] of [['Approve', 'Approve', true], ['the comment box', 'Comment', false]] as const) {
  test(`the stop message ${says ? 'says' : 'does not say'} that the focus is on Approve when it returns to ${place}`, async ({ page }) => {
    await openUntouched(page, MOVES, [{ pane: 'w6P:p2', text: 'Yes, push the tag.' }]);
    const target = says ? page.getByRole('button', { name, exact: true }) : page.getByRole('textbox', { name, exact: true });
    // By keyboard from the control after it. The one before Approve is its sentence, which takes the frame away.
    await target.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await moveFocus(page);
    // An alert, so a screen reader says it although the focus is elsewhere.
    const message = page.getByRole('alert').filter({ hasText: 'What you typed is still here' });
    await expect(message).toBeVisible();
    await expect(message.getByText('The focus went back to Approve, so check it before you send.')).toHaveCount(says ? 1 : 0);
    await expect(target).toBeFocused();
  });
}

test('the line about the keyboard goes away once the person moves on to a field', async ({ page }) => {
  const lines = await openUntouched(page, `${CARD}<input id=own><script>setTimeout(function () { document.getElementById('own').focus(); }, 8000);</script>`);
  await expect.poll(() => lines.includes('card focus own'), { timeout: 15_000 }).toBe(true);
  await expect(page.locator('.html-moved')).toBeVisible();
  await page.getByRole('textbox', { name: 'Comment', exact: true }).click();
  await expect(page.locator('.html-moved')).toHaveCount(0);
});

test('the focus stays in an open dialog, on no button of it, after the page stops a card', async ({ page }) => {
  await openUntouched(page, MOVES);
  await page.getByRole('button', { name: 'One-time codes' }).click();
  const dialog = page.locator('dialog.codes-dialog');
  const close = dialog.getByRole('button', { name: 'Close', exact: true });
  await close.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(close).toBeFocused();
  await moveFocus(page);
  await expect(page.locator('.html-stopped')).toHaveCount(1);
  await expect(dialog).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeVisible();
});

test('the focus stays in a dialog that the person opened with the mouse when the page takes it back from a card', async ({ page }) => {
  const lines = await openUntouched(page, `${CARD}<input id=own><script>setTimeout(function () { document.getElementById('own').focus(); }, 8000);</script>`);
  await page.getByRole('button', { name: 'One-time codes' }).click();
  await expect.poll(() => lines.includes('card focus own'), { timeout: 15_000 }).toBe(true);
  await expect(page.locator('dialog.codes-dialog')).toBeFocused();
  // Tab can't go into the card from here, so the page doesn't say that it does.
  await expect(page.locator('.html-moved')).toHaveCount(0);
});

test('the group around the card gets the focus after the page stops a card that keeps moving it', async ({ page }) => {
  test.setTimeout(60_000);
  await sayWhenShown(page, '.html-stopped');
  const lines = await openUntouched(page, `${CARD}<input id=own><script>setTimeout(function () { setInterval(function () { window.focus(); document.getElementById('own').focus(); }, 5); }, 8000);</script>`);
  await expect.poll(() => lines.includes('shown .html-stopped'), { timeout: 15_000 }).toBe(true);
  await expect(group(page)).toBeFocused();
  await expect(page.getByRole('alert').filter({ hasText: HID })).toBeVisible();
  // Five times within a second hides it again, although the person asked to see it.
  await page.getByRole('button', { name: 'Show the page again' }).click();
  await expect.poll(() => lines.filter((l) => l === 'shown .html-stopped').length, { timeout: 15_000 }).toBe(2);
  await expect(page.getByRole('alert').filter({ hasText: HID })).toBeVisible();
});

/** A card that moves the focus to its input every `ms`, from eight seconds after it loads. */
const every = (ms: number) => `${CARD}<input id=own><script>setTimeout(function () { setInterval(function () { document.getElementById('own').focus(); }, ${ms}); }, 8000);</script>`;

const HID = 'This card kept taking the keyboard, so the inbox hid it. What you typed is still here. To use the page, show it again and press Tab.';

test('the page hides a card that moves the focus twice a second and says why, and once shown again that version stays', async ({ page }) => {
  test.setTimeout(120_000);
  for (const shown of ['.html-stopped', '.html-moved']) await sayWhenShown(page, shown);
  const lines = await openUntouched(page, every(500));
  await expect.poll(() => lines.includes('shown .html-stopped'), { timeout: 20_000 }).toBe(true);
  const said = lines.filter((l) => l === 'shown .html-moved').length;
  // The tenth time hides the card. Five within a second would have hidden it sooner.
  expect(said).toBe(9);
  await page.waitForTimeout(2_000);
  expect(lines.filter((l) => l === 'shown .html-moved').length).toBe(said);
  await expect(group(page)).toBeFocused();
  const message = page.getByRole('alert').filter({ hasText: HID });
  await expect(message).toBeVisible();
  await expect(message.getByRole('button', { name: 'Show the page again' })).toBeVisible();
  // The button is the next stop. The card then takes the focus as before, well past the limit, and stays.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.locator('iframe.html-card')).toHaveCount(1);
  await expect.poll(() => lines.filter((l) => l === 'shown .html-moved').length, { timeout: 25_000 }).toBeGreaterThan(said + 12);
  expect(lines.filter((l) => l === 'shown .html-stopped').length).toBe(1);
  // A new version starts its own count.
  await inbox.agent.post({ id: 'keys', agent: 's-keys', title: 'Pick a colour', html: `${every(500)}<script>console.log('version 2');</script>`, priority: 'now' });
  await expect.poll(() => lines.filter((l) => l === 'shown .html-stopped').length, { timeout: 25_000 }).toBe(2);
  // The first version may take the focus once more while the second one loads, and that counts for the second.
  expect([8, 9]).toContain(lines.slice(lines.indexOf('version 2')).filter((l) => l === 'shown .html-moved').length);
  await expect(message).toBeVisible();
});

/**
 * A card that takes the focus once, from this many milliseconds after its load event. A frame that just came may do nothing
 * on `focus()`, so the card tries again until its input gets the focus event, and never after that.
 */
const takesOnce = (ms: number, text = '') => `${CARD}<p>${text}</p><input id=own><script>addEventListener('keydown', function () { console.log('card keydown'); });
addEventListener('load', function () {
  var own = document.getElementById('own'), taken = false;
  own.addEventListener('focus', function () { taken = true; });
  setTimeout(function take() { own.blur(); own.focus(); setTimeout(function () { if (!taken) take(); }, 50); }, ${ms});
});</script>`;
const again = (page: Page) => page.getByRole('button', { name: 'Show the page again' });
const count = (lines: string[], line: string) => lines.filter((l) => l === line).length;
/** The page says on the console which of its elements gets the focus, since a test that asks the page would activate it. */
const sayFocus = (page: Page) => page.addInitScript(() => { if (window === window.top) addEventListener('focusin', (e) => console.log(`page focus ${(e.target as Element).className}`), true); });
/** Open the page on a card, rest in its comment box, and let the agent revise the card to one that takes the focus once. */
async function hiddenByRevision(page: Page, ms: number) {
  await sayFocus(page);
  for (const shown of ['.html-stopped', '.html-returning', '.html-moved', 'iframe.html-card']) await sayWhenShown(page, shown);
  const lines = await openUntouched(page);
  await page.getByRole('textbox', { name: 'Comment', exact: true }).focus();
  await page.waitForTimeout(6_000);
  await inbox.agent.post({ id: 'keys', agent: 's-keys', title: 'Pick a colour', html: takesOnce(ms), priority: 'now' });
  await expect.poll(() => count(lines, 'shown .html-stopped'), { timeout: 10_000 }).toBe(1);
  return lines;
}
/** The card went away with the line, comes back by itself and stays, with the focus beside it all along. */
async function comesBackOnce(page: Page, lines: string[]) {
  await expect.poll(() => count(lines, 'shown .html-returning'), { timeout: 5_000 }).toBe(1);
  // Until the card is back, the test reads only the console. A test that asks the page activates it, as a person's click would.
  await page.waitForTimeout(1_000);
  expect(lines.filter((l) => l.startsWith('page focus')).at(-1)).toBe('page focus html-page');
  const frames = count(lines, 'shown iframe.html-card');
  const moved = count(lines, 'shown .html-moved');
  await expect.poll(() => count(lines, 'shown iframe.html-card'), { timeout: 12_000 }).toBe(frames + 1);
  // The card takes the focus again, and the page takes it back without hiding the card.
  await expect.poll(() => count(lines, 'shown .html-moved'), { timeout: 10_000 }).toBe(moved + 1);
  await page.waitForTimeout(3_000);
  await expect(page.locator('iframe.html-card')).toHaveCount(1);
  await expect(group(page)).toBeFocused();
  expect(count(lines, 'shown iframe.html-card')).toBe(frames + 1);
  expect(count(lines, 'shown .html-returning')).toBe(1);
  expect(count(lines, 'shown .html-stopped')).toBe(1);
}

for (const [when, ms] of [['as it loads', 0], ['half a second after it loads', 500]] as const) {
  test(`one Enter on Show the page again brings back a card that takes the focus ${when}`, async ({ page }) => {
    test.setTimeout(60_000);
    const lines = await hiddenByRevision(page, ms);
    await again(page).focus();
    await page.keyboard.press('Enter');
    await comesBackOnce(page, lines);
  });
}

test('one Enter on Show the page again brings back a card that the person opened with Enter in the queue', async ({ page }) => {
  test.setTimeout(60_000);
  await sayFocus(page);
  for (const shown of ['.html-stopped', '.html-returning', '.html-moved', 'iframe.html-card']) await sayWhenShown(page, shown);
  const lines = consoleLines(page);
  await inbox.agent.post({ id: 'first', agent: 's-first', title: 'First card', text: 'Read me.', priority: 'now' });
  await inbox.agent.post({ id: 'keys', agent: 's-keys', title: 'Pick a colour', html: takesOnce(100), priority: 'later' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Pick a colour' }).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => count(lines, 'shown .html-stopped'), { timeout: 10_000 }).toBe(1);
  await expect(group(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(again(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await comesBackOnce(page, lines);
});

test('a click on Show the page again, reached with Tab, brings the card back too', async ({ page }) => {
  test.setTimeout(60_000);
  const lines = await hiddenByRevision(page, 100);
  await again(page).focus();
  await again(page).click();
  await comesBackOnce(page, lines);
});

test('the card waits for the person\'s last key, gets none of their keys, and comes back once for one press', async ({ page }) => {
  test.setTimeout(75_000);
  for (const shown of ['.html-stopped', '.html-returning', 'iframe.html-card']) await sayWhenShown(page, shown);
  const lines = consoleLines(page);
  await inbox.agent.post({ id: 'keys', agent: 's-keys', title: 'Pick a colour', html: `${CARD}<input id=own><script>addEventListener('keydown', function () { console.log('card keydown'); }); setTimeout(function () { setInterval(function () { document.getElementById('own').focus(); }, 5); }, 2000);</script>`, priority: 'now' });
  await inbox.open(page);
  await expect.poll(() => count(lines, 'shown .html-stopped'), { timeout: 15_000 }).toBe(1);
  await expect(group(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.locator('iframe.html-card')).toHaveCount(1);
  // A mouse that moves over the card changes nothing.
  const box = (await page.locator('iframe.html-card').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect.poll(() => count(lines, 'shown .html-returning'), { timeout: 10_000 }).toBe(1);
  await expect(page.getByRole('alert').filter({ hasText: 'This card took the keyboard right after you showed it.' })).toBeVisible();
  await expect(again(page)).toHaveCount(0);
  await expect(page.locator('iframe.html-card')).toHaveCount(0);
  await expect(group(page)).toBeFocused();
  const frames = count(lines, 'shown iframe.html-card');
  await page.waitForTimeout(1_500);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(4_500);
  expect(count(lines, 'shown iframe.html-card')).toBe(frames);
  await expect.poll(() => count(lines, 'shown iframe.html-card'), { timeout: 3_000 }).toBe(frames + 1);
  // It takes the focus five times within a second then, so the page hides it, and only the person brings it back.
  await expect.poll(() => count(lines, 'shown .html-stopped'), { timeout: 10_000 }).toBe(2);
  await expect(page.getByRole('alert').filter({ hasText: HID })).toBeVisible();
  await page.waitForTimeout(7_000);
  expect(count(lines, 'shown iframe.html-card')).toBe(frames + 1);
  expect(count(lines, 'shown .html-returning')).toBe(1);
  await expect(again(page)).toBeVisible();
  expect(lines).not.toContain('card keydown');
});

test('a card does not come back by itself once the person moved to the comment box', async ({ page }) => {
  test.setTimeout(60_000);
  const lines = await hiddenByRevision(page, 100);
  await again(page).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => count(lines, 'shown .html-returning'), { timeout: 5_000 }).toBe(1);
  const comment = page.getByRole('textbox', { name: 'Comment', exact: true });
  await comment.click();
  await expect(again(page)).toBeVisible();
  await page.keyboard.type('mine');
  const frames = count(lines, 'shown iframe.html-card');
  await page.waitForTimeout(7_000);
  expect(count(lines, 'shown iframe.html-card')).toBe(frames);
  await expect(again(page)).toBeVisible();
  await expect(comment).toBeFocused();
  await expect(comment).toHaveValue('mine');
});

test('a revision ends the wait and shows the new version', async ({ page }) => {
  test.setTimeout(60_000);
  const lines = await hiddenByRevision(page, 100);
  await again(page).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => count(lines, 'shown .html-returning'), { timeout: 5_000 }).toBe(1);
  const frames = count(lines, 'shown iframe.html-card');
  await inbox.agent.post({ id: 'keys', agent: 's-keys', title: 'Pick a colour', html: takesOnce(500, 'Version 3'), priority: 'now' });
  // The new version takes the focus while the key may still count, so the page hides it, and only the person brings it back.
  await expect.poll(() => count(lines, 'shown .html-stopped'), { timeout: 5_000 }).toBe(2);
  await page.waitForTimeout(7_000);
  expect(count(lines, 'shown iframe.html-card')).toBe(frames + 1);
  expect(count(lines, 'shown .html-returning')).toBe(1);
  await expect(again(page)).toBeVisible();
});

test('a card waits for the person to come back to the window', async ({ page }) => {
  test.setTimeout(60_000);
  // The test browser always reports a focused window, so the test answers for it.
  await page.addInitScript(() => {
    let away = false;
    document.hasFocus = () => !away;
    addEventListener('window-away', () => { away = true; });
    addEventListener('window-back', () => { away = false; dispatchEvent(new Event('focus')); });
  });
  const lines = await hiddenByRevision(page, 100);
  await again(page).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => count(lines, 'shown .html-returning'), { timeout: 5_000 }).toBe(1);
  await page.evaluate(() => { dispatchEvent(new Event('window-away')); });
  const frames = count(lines, 'shown iframe.html-card');
  await page.waitForTimeout(8_000);
  expect(count(lines, 'shown iframe.html-card')).toBe(frames);
  await page.evaluate(() => { dispatchEvent(new Event('window-back')); });
  await expect.poll(() => count(lines, 'shown iframe.html-card'), { timeout: 2_000 }).toBe(frames + 1);
});

test('opening another card ends the wait', async ({ page }) => {
  test.setTimeout(60_000);
  const lines = await hiddenByRevision(page, 100);
  await again(page).focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => count(lines, 'shown .html-returning'), { timeout: 5_000 }).toBe(1);
  const frames = count(lines, 'shown iframe.html-card');
  await page.keyboard.press('Alt+ArrowDown');
  await expect(page.locator('.focus-card .card-title')).toHaveText('Another card');
  await page.waitForTimeout(7_000);
  await expect(page.locator('.focus-card .card-title')).toHaveText('Another card');
  expect(count(lines, 'shown iframe.html-card')).toBe(frames);
});

test('a card that the person showed again stays after they open another card and come back', async ({ page }) => {
  test.setTimeout(90_000);
  for (const shown of ['.html-stopped', '.html-moved']) await sayWhenShown(page, shown);
  const lines = await openUntouched(page, every(500));
  await expect.poll(() => lines.includes('shown .html-stopped'), { timeout: 20_000 }).toBe(true);
  await page.getByRole('button', { name: 'Show the page again' }).click();
  await page.locator('.q', { hasText: 'Another card' }).click();
  await expect(page.locator('iframe.html-card')).toHaveCount(0);
  await page.locator('.q', { hasText: 'Pick a colour' }).click();
  await htmlCardFrame(page);
  const said = lines.filter((l) => l === 'shown .html-moved').length;
  await expect.poll(() => lines.filter((l) => l === 'shown .html-moved').length, { timeout: 25_000 }).toBeGreaterThan(said + 12);
  expect(lines.filter((l) => l === 'shown .html-stopped').length).toBe(1);
});

test('what the person typed in a card is there again after the page hid the card for taking the focus twice a second', async ({ page }) => {
  test.setTimeout(60_000);
  await sayWhenShown(page, '.html-stopped');
  // The card starts six seconds after the focus leaves it, when the person's click on the page no longer counts.
  const lines = await openUntouched(page, `${CARD}<input id=mine name=mine><input id=own><script>addEventListener('blur', function () { setTimeout(function () { setInterval(function () { document.getElementById('own').focus(); }, 500); }, 6000); }, { once: true });</script>`);
  const mine = page.frameLocator('iframe.html-card').locator('#mine');
  await mine.click();
  await page.keyboard.type('the blue one');
  await expect(mine).toHaveValue('the blue one');
  await page.locator('.focus-card .card-title').click();
  await expect.poll(() => lines.includes('shown .html-stopped'), { timeout: 25_000 }).toBe(true);
  await expect(page.locator('iframe.html-card')).toHaveCount(0);
  await page.getByRole('alert').filter({ hasText: HID }).getByRole('button', { name: 'Show the page again' }).click();
  await expect(mine).toHaveValue('the blue one');
});

test('a card that moves the focus every four seconds stays', async ({ page }) => {
  test.setTimeout(75_000);
  for (const shown of ['.html-stopped', '.html-moved']) await sayWhenShown(page, shown);
  const lines = await openUntouched(page, every(4_000));
  // Eleven times take 44 seconds, so more than one whole span of 30 seconds is in the test.
  await expect.poll(() => lines.filter((l) => l === 'shown .html-moved').length, { timeout: 60_000 }).toBeGreaterThanOrEqual(11);
  expect(lines).not.toContain('shown .html-stopped');
});

/** The card says on the console that a click arrived in it, since a test that asks the page would activate it. */
const CLICKED = `${CARD}<p id=text>Read me.</p><script>addEventListener('click', function () { console.log('card click'); });</script>`;
test('a person who clicks back and forth between the card and the page keeps the card', async ({ page }) => {
  test.setTimeout(75_000);
  await sayWhenShown(page, '.html-stopped');
  const lines = await openUntouched(page, `${CLICKED}<input id=own><script>setTimeout(function () { document.getElementById('own').focus(); }, 8000);</script>`);
  const inCard = await centre(page.frameLocator('iframe.html-card').locator('#text'));
  const onPage = await centre(page.locator('.focus-card .card-title'));
  await expect.poll(() => lines.includes('card focus own'), { timeout: 15_000 }).toBe(true);
  // Twelve rounds in 24 seconds, which is more than the limit and less than its time.
  for (let i = 0; i < 12; i++) {
    await page.mouse.click(onPage.x, onPage.y);
    await page.waitForTimeout(1_000);
    await page.mouse.click(inCard.x, inCard.y);
    await page.waitForTimeout(1_000);
  }
  expect(lines.filter((l) => l === 'card click').length).toBe(12);
  expect(lines).not.toContain('shown .html-stopped');
});

test('a person who clicks again and again in a card revised just after the page hid it keeps the card', async ({ page }) => {
  test.setTimeout(60_000);
  for (const shown of ['.html-stopped', '.html-moved']) await sayWhenShown(page, shown);
  const lines = await openUntouched(page, `${CARD}<input id=own><script>setTimeout(function () { setInterval(function () { document.getElementById('own').focus(); }, 5); }, 8000);</script>`);
  await expect.poll(() => lines.includes('shown .html-stopped'), { timeout: 15_000 }).toBe(true);
  await inbox.agent.post({ id: 'keys', agent: 's-keys', title: 'Pick a colour', html: CLICKED, priority: 'now' });
  await htmlCardFrame(page);
  const at = await centre(page.frameLocator('iframe.html-card').locator('#text'));
  const from = lines.length;
  // The card took the focus less than five seconds before, so the page still takes it back after each click.
  for (let i = 0; i < 12; i++) {
    await page.mouse.click(at.x, at.y);
    await page.waitForTimeout(1_200);
  }
  const since = lines.slice(from);
  expect(since.filter((l) => l === 'card click').length).toBe(12);
  expect(since.filter((l) => l === 'shown .html-moved').length).toBeGreaterThanOrEqual(10);
  expect(since).not.toContain('shown .html-stopped');
});

test('the comment box keeps the person\'s keys when a card revised while they rest there moves the focus', async ({ page }) => {
  await sayWhenShown(page, '.html-stopped');
  const lines = await openUntouched(page);
  const comment = page.getByRole('textbox', { name: 'Comment', exact: true });
  await comment.click();
  await page.waitForTimeout(6_000);
  await inbox.agent.post({ id: 'keys', agent: 's-keys', title: 'Pick a colour', html: `${CARD}<input id=own><script>setTimeout(function () { document.getElementById('own').focus(); }, 1000);</script>`, priority: 'now' });
  await expect.poll(() => lines.includes('shown .html-stopped'), { timeout: 10_000 }).toBe(true);
  await page.keyboard.type('mine');
  await expect(comment).toBeFocused();
  await expect(comment).toHaveValue('mine');
});

test.describe('on a touch screen', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('the first tap in a card revised while the person rests in the comment box answers it', async ({ page }) => {
    test.setTimeout(60_000);
    const html = (n: number) => `<button id=b onclick="yourAttention.answer({colour:'blue'},'')" style="font-size:24px;padding:12px">Blue ${n}</button><script>console.log('card drawn ${n}')</script>`;
    const lines = await openUntouched(page, html(1));
    const comment = page.getByRole('textbox', { name: 'Comment', exact: true });
    await comment.tap();
    await page.waitForTimeout(6_000);
    await inbox.agent.post({ id: 'keys', agent: 's-keys', title: 'Pick a colour', html: html(2), priority: 'now' });
    await expect.poll(() => lines.includes('card drawn 2')).toBe(true);
    await expect(comment).toBeFocused();
    const at = await centre(page.frameLocator('iframe.html-card').locator('#b'));
    // Past any activation that the test's own reads gave the page.
    await page.waitForTimeout(5_500);
    await page.touchscreen.tap(at.x, at.y);
    await expect.poll(() => answerOf('keys'), { timeout: 10_000 }).toEqual({ colour: 'blue' });
  });
});
