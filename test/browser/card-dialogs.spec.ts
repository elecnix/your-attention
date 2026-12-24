// A card's content reads as one block: the inbox puts its own parts in the header. The triage mark is a button that opens
// the triage history and each pushback, a second icon opens what changed, and the presence pill of a card with no session
// gives a short label, with the whole sentence on hover and on a tap.
import { devices, expect, test, type Page } from '@playwright/test';
import type { HookEvent } from '../../src/core/hooks.ts';
import type { Storage } from '../../src/core/storage.ts';
import type { Card } from '../../src/core/types.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

// Set SHOTS to a folder to keep pictures of the card and of each dialog, for the pull request.
const shot = (page: Page, name: string) => process.env['SHOTS'] ? page.screenshot({ path: `${process.env['SHOTS']}/${name}.png`, fullPage: true }) : undefined;

const TITLE = 'Ship the new export?';
const KEPT = 'Not connected: no session is coming back for this card, so the answer is kept for whichever session takes the card';
const BODY = [
  'root = Card([why, form])',
  'why = TextContent("The body explains the two ways to ship.")',
  'form = Form("ship", none, [when])',
  'none = Buttons([])',
  'when = FormControl("When should it ship?", RadioGroup("when", [RadioItem("Today", "", "today"), RadioItem("Friday", "", "friday")]))',
].join('\n');

/** The card of the issue: text, an attachment, an earlier version, a pushback from triage and a body with a question. */
async function postFull() {
  const core = inbox.server.inbox;
  const calls: Extract<HookEvent, { hook: 'card.created' }>[] = [];
  const ext = await core.createToken('triage', 'extension');
  const caller = { token: ext.token.id, role: 'extension' as const };
  const stop = core.connectExtension(caller, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as never));
  const card = {
    id: 'ship', agent: 'claude:s-ship', title: TITLE, priority: 'now' as const, body: BODY,
    attachments: [{ src: `data:text/markdown;base64,${Buffer.from('# Plan\n\nExport in two passes.').toString('base64')}`, name: 'plan.md' }],
  };
  await inbox.agent.post({ ...card, text: 'The old export fails at midnight.' });
  core.hookVerdict(caller, calls.at(-1)!.id, 'return', 'The card states no goal.');
  await inbox.agent.triageFeedback('ship', { verdict: 'partly', comment: 'The goal is in the title.' });
  await inbox.agent.post({ ...card, text: 'Goal: an export by 6:00. The old export fails at midnight.' });
  core.hookVerdict(caller, calls.at(-1)!.id, 'pass', '');
  stop();
}

const focus = (page: Page) => page.locator('.focus-card');
const head = (page: Page) => focus(page).locator('.card-head');
const triageMark = (page: Page) => head(page).locator('.triage-mark');
const changesMark = (page: Page) => head(page).locator('.changes-mark');

for (const [size, viewport] of [['laptop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`at ${size} width in dark mode, the body follows the attachments with nothing of the inbox between them`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize(viewport);
    await postFull();
    await inbox.openCard(page, TITLE);
    await expect(focus(page).getByText('The body explains the two ways to ship.')).toBeVisible();
    await shot(page, `card-${size}`);
    // Every element drawn between the attachments and the body, by its class: none takes any room on the page.
    const between = await focus(page).evaluate((card) => {
      const kids = [...card.children];
      const from = kids.findIndex((e) => e.classList.contains('attachments'));
      const to = kids.findIndex((e) => e.textContent!.includes('The body explains the two ways to ship.'));
      return { from, to, drawn: kids.slice(from + 1, to).filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.className) };
    });
    expect(between.from).toBeGreaterThanOrEqual(0);
    expect(between.to).toBeGreaterThan(between.from);
    expect(between.drawn).toEqual([]);
    await expect(focus(page).locator('.changes')).toHaveCount(0);
    await expect(focus(page)).not.toContainText('What changed');
    await expect(focus(page)).not.toContainText('Triage pushback');
    // Both marks sit in the header's first row, the change icon after the triage mark, and nothing scrolls sideways.
    const [mark, changes] = [(await triageMark(page).boundingBox())!, (await changesMark(page).boundingBox())!];
    expect(changes.x).toBeGreaterThanOrEqual(mark.x + mark.width);
    expect(Math.abs(changes.y - mark.y)).toBeLessThan(mark.height / 2);
    for (const b of [mark, changes]) expect(Math.min(b.width, b.height)).toBeGreaterThanOrEqual(size === 'phone' ? 32 : 24);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

const DIALOGS = [
  { mark: triageMark, name: 'Triage history', shows: 'The card states no goal.', shot: 'dialog-triage' },
  { mark: changesMark, name: 'What changed', shows: 'Goal: an export by 6:00.', shot: 'dialog-changes' },
];

for (const d of DIALOGS) {
  test(`the ${d.name} dialog opens from its mark, and closes with Escape, its button and the backdrop`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await postFull();
    await inbox.openCard(page, TITLE);
    const dialog = page.getByRole('dialog', { name: d.name });
    const mark = d.mark(page);
    await expect(mark).toHaveAttribute('aria-haspopup', 'dialog');
    await mark.click();
    await expect(dialog).toContainText(d.shows);
    await shot(page, d.shot);
    // A click inside keeps it open.
    await dialog.getByRole('heading', { name: d.name }).click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(mark).toBeFocused();
    await mark.press('Enter');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(mark).toBeFocused();
    await mark.click();
    await expect(dialog).toBeVisible();
    await page.mouse.click(5, 5);
    await expect(dialog).toHaveCount(0);
    await expect(mark).toBeFocused();
  });
}

const ESCAPE = { key: 'Escape', code: 27 };
const ENTER = { key: 'Enter', code: 13, text: '\r' };

/** Press a key, then Enter, with nothing between them: both reach the page before it draws its next frame, as they do
 * for a person who presses them quickly on a busy page. */
async function pressThenEnter(page: Page, first: { key: string; code: number; text?: string }) {
  const cdp = await page.context().newCDPSession(page);
  const press = ({ key, code, text }: typeof first) => [
    cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code: key, windowsVirtualKeyCode: code, ...(text ? { text } : {}) }),
    cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code }),
  ];
  await Promise.all([...press(first), ...press(ENTER)]);
  await cdp.detach();
}

// One dialog of a card mark and one of the top bar, since every dialog of the page shares one frame.
const REOPENED = [
  { name: 'Triage history', opener: triageMark },
  { name: 'Devices signed in to this inbox', opener: (page: Page) => page.getByRole('button', { name: 'Devices signed in to this inbox' }) },
];

for (const d of REOPENED) {
  test(`Enter pressed right after Escape opens the ${d.name} dialog again, and it stays open`, async ({ page }) => {
    await postFull();
    await inbox.openCard(page, TITLE);
    const dialog = page.getByRole('dialog', { name: d.name });
    await d.opener(page).click();
    await expect(dialog).toBeVisible();
    // The first dialog's `close` event comes after the dialog has gone. Listen on that element, which hears it even
    // once it has left the document, to look at the page after the late event.
    await dialog.evaluate((el) => {
      el.addEventListener('close', () => { (window as { lateClose?: boolean }).lateClose = true; });
    });
    await pressThenEnter(page, ESCAPE);
    await expect.poll(() => page.evaluate(() => (window as { lateClose?: boolean }).lateClose)).toBe(true);
    await expect(dialog).toBeVisible();
  });
}

// The two dialogs with a Cancel button that closes the element itself, pressed from the keyboard.
const CANCELLED = [
  { name: /^Send a card to /, opener: (page: Page) => focus(page).locator('.agent-message').first() },
  { name: 'Forward this card', opener: (page: Page) => focus(page).getByRole('button', { name: 'Forward', exact: true }) },
];

for (const d of CANCELLED) {
  test(`Enter pressed twice on Cancel opens the ${d.name} dialog again, and it stays open`, async ({ page }) => {
    await postFull();
    await inbox.openCard(page, TITLE);
    const dialog = page.getByRole('dialog', { name: d.name });
    await d.opener(page).click();
    await dialog.getByRole('button', { name: 'Cancel' }).focus();
    await dialog.evaluate((el) => {
      el.addEventListener('close', () => { (window as { lateClose?: boolean }).lateClose = true; });
    });
    await pressThenEnter(page, ENTER);
    await expect.poll(() => page.evaluate(() => (window as { lateClose?: boolean }).lateClose)).toBe(true);
    await expect(dialog).toBeVisible();
  });
}

test('a cancel from inside a dialog, such as a closed file picker, leaves the dialog open', async ({ page }) => {
  await postFull();
  await inbox.openCard(page, TITLE);
  await triageMark(page).click();
  const dialog = page.getByRole('dialog', { name: 'Triage history' });
  await dialog.getByRole('button', { name: 'Close' }).dispatchEvent('cancel', { bubbles: true, cancelable: true });
  await expect(dialog).toBeVisible();
});

test('the triage mark counts the pushbacks and says what a click opens, and the change icon names the two versions', async ({ page }) => {
  await postFull();
  await inbox.openCard(page, TITLE);
  await expect(triageMark(page).locator('.mark-count')).toHaveText('1');
  await expect(triageMark(page)).toHaveAttribute('title', /^Triaged by triage in .*\nClick to open the triage history$/s);
  await expect(changesMark(page)).toHaveAttribute('data-tip', 'What changed from version 1 to version 2');
  await triageMark(page).click();
  const dialog = page.getByRole('dialog', { name: 'Triage history' });
  await expect(dialog.locator('.feedback.partly .field')).toContainText('The agent partly agrees');
  await expect(dialog.locator('.feedback .comment')).toHaveText('The goal is in the title.');
});

test('a card with no earlier version and no pushback has no change icon and no count', async ({ page }) => {
  await inbox.agent.post({ id: 'plain', agent: 'claude:s-plain', title: 'Restart the worker?' });
  await inbox.openCard(page, 'Restart the worker?');
  await expect(changesMark(page)).toHaveCount(0);
  await expect(triageMark(page).locator('.mark-count')).toHaveCount(0);
  await triageMark(page).click();
  await expect(page.getByRole('dialog', { name: 'Triage history' })).toContainText('Triage has not pushed back on this card.');
});

/** A card whose session has been away for two hours, so it reads `orphaned`. */
async function postOrphaned() {
  await inbox.agent.post({ id: 'gone', agent: 'claude:quiet', title: 'Merge the release?' });
  const store = (inbox.server.inbox as unknown as { store: Storage }).store;
  const old = Date.now() - 2 * 60 * 60 * 1000;
  store.put('cards', 'gone', { ...store.get<Card>('cards', 'gone')!, createdAt: old, updatedAt: old });
}

test('the pill of an orphaned card gives a short label, with the sentence on hover and on a click', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await postOrphaned();
  await inbox.openCard(page, 'Merge the release?');
  const pill = head(page).locator('.pill.off');
  await expect(pill).toBeVisible();
  await shot(page, 'pill-laptop');
  await expect(pill).toHaveText('Not connected');
  await expect(pill).toHaveAttribute('title', KEPT);
  await expect(head(page).locator('.presence-why')).toHaveCount(0);
  await pill.click();
  await expect(head(page).locator('.presence-why')).toHaveText(KEPT);
  await expect(pill).toHaveAttribute('aria-expanded', 'true');
  await pill.click();
  await expect(head(page).locator('.presence-why')).toHaveCount(0);
});

test('a card whose agent retired with no living ancestor says No agent left', async ({ page }) => {
  await inbox.agent.post({ id: 'left', agent: 'claude:alone', title: 'Rotate the staging key?', origin: { name: 'key-rotation', harness: 'claude-code' } });
  inbox.server.inbox.reassign({ token: 'test', role: 'owner' } as never, 'left', { to: null, why: 'key-rotation retired' });
  await inbox.openCard(page, 'Rotate the staging key?');
  const pill = head(page).locator('.pill.off');
  await expect(pill).toHaveText('No agent left');
  await expect(pill).toHaveAttribute('title', /^No agent left: key-rotation retired, and no agent above it is alive\./);
});

// The content block holds what the agent wrote, and the answer area below it holds everything the person fills in.
const APPROVAL = { pane: 'w7:p3', text: 'Yes, push the tag v1.2.0.', label: 'Push the tag' };

/** The order, from the top of the card pane, of the parts found by these selectors. */
async function tops(page: Page, ...selectors: string[]) {
  const ys: number[] = [];
  for (const s of selectors) ys.push((await focus(page).locator(s).first().boundingBox())!.y);
  return ys;
}

for (const [size, viewport] of [['laptop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`at ${size} width in dark mode, the approvals sit after the body and before the comment`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.setViewportSize(viewport);
    await inbox.agent.post({
      id: 'approve', agent: 'claude:s-approve', title: TITLE, priority: 'now', body: BODY, approvals: [APPROVAL],
      text: 'The tag is ready.', attachments: [{ src: `data:text/markdown;base64,${Buffer.from('Export in two passes.').toString('base64')}`, name: 'plan.md' }],
    });
    await inbox.openCard(page, TITLE);
    await expect(focus(page).locator('.approval')).toBeVisible();
    await shot(page, `approvals-${size}`);
    const ys = await tops(page, '.attachments', 'text=The body explains', 'text=Friday', '.approval', 'textarea[placeholder="Anything to add?"]');
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
    await expect(focus(page).locator('.approval')).toHaveCount(1);
    await focus(page).getByRole('button', { name: 'Approve', exact: true }).click();
    await expect(focus(page).getByRole('button', { name: 'Approved' })).toHaveAttribute('aria-pressed', 'true');
    await focus(page).getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(async () => (await inbox.state()).answers['approve']?.values['approval_0']).toBe(true);
  });
}

test('on a card with options, and one with its own HTML, the approvals sit just before the comment', async ({ page }) => {
  await inbox.agent.post({ id: 'opts', agent: 'claude:s-opts', title: 'Push the release tag?', priority: 'now', options: [{ id: 'a', label: 'Push now' }], approvals: [APPROVAL] });
  await inbox.agent.post({ id: 'page', agent: 'claude:s-page', title: 'Read the page', priority: 'now', html: '<p>A page of its own.</p>', approvals: [APPROVAL] });
  await inbox.openCard(page, 'Push the release tag?');
  await expect(focus(page).locator('.approval')).toHaveCount(1);
  let ys = await tops(page, 'text=Push now', '.approval', 'textarea[placeholder="Anything to add?"]');
  expect(ys).toEqual([...ys].sort((a, b) => a - b));
  await page.locator('.q', { hasText: 'Read the page' }).click();
  await expect(focus(page).locator('.html-answer .approval')).toHaveCount(1);
  ys = await tops(page, 'iframe.html-card, .html-gate', '.approval', '.html-answer textarea');
  expect(ys).toEqual([...ys].sort((a, b) => a - b));
});

test('a consultation pill gives a short label, keeps its dash, with its sentence on hover', async ({ page }) => {
  await inbox.agent.post({ id: 'asked', agent: 'claude:s-ask', title: 'Ship it?' });
  inbox.putPresence({ agent: 'claude:s-ask', online: false, lastSeen: Date.now(), consulting: true });
  await inbox.openCard(page, 'Ship it?');
  const pill = head(page).locator('.pill.consult');
  await expect(pill).toHaveText('In consultation');
  await expect(pill).toHaveCSS('border-top-style', 'dashed');
  await expect(pill).toHaveAttribute('title', 'Open as a consultation, which never takes the answer: it waits until this session reconnects');
});

test.describe('on a phone', () => {
  const { defaultBrowserType: _webkit, ...iphone } = devices['iPhone 15'];
  test.use({ ...iphone, viewport: { width: 390, height: 844 }, colorScheme: 'dark' });

  test('a tap on the pill shows the whole sentence under the header row', async ({ page }) => {
    await postOrphaned();
    await inbox.openCard(page, 'Merge the release?');
    const pill = head(page).locator('.pill.off');
    await expect(pill).toBeVisible();
    await shot(page, 'pill-phone');
    await expect(pill).toHaveText('Not connected');
    await pill.tap();
    const why = head(page).locator('.presence-why');
    await expect(why).toHaveText(KEPT);
    expect((await why.boundingBox())!.y).toBeGreaterThanOrEqual((await pill.boundingBox())!.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot(page, 'pill-phone-tapped');
  });
});
