// An HTML card's frame acts for the person only after a click, a tap or a key press inside the card.
import { expect, test, type Page } from '@playwright/test';
import { sending } from '../unit/typing-fixture.ts';
import { startInbox, type TestInbox, htmlCardFrame } from './inbox.ts';

let inbox: TestInbox;
const typed: [string, string][] = [];
test.beforeEach(async () => {
  typed.length = 0;
  inbox = await startInbox({ typing: sending(async (pane, text) => { typed.push([pane, text]); }) });
  await inbox.server.inbox.setSettings({ allowHtml: true });
});
test.afterEach(async () => { await inbox.close(); });

const WAITING = 'Waiting for your click to finish, so an agent cannot answer as you.';

/** The page's console lines, as they arrive. */
function consoleLines(page: Page): string[] {
  const lines: string[] = [];
  page.on('console', (m) => lines.push(m.text()));
  return lines;
}

/** The lines that say the page ignored a message of this card's frame, for this reason. */
const ignored = (lines: string[], id: string, why: string) => lines.filter((l) => l.includes(`card ${id} (${why})`) && l.includes('no user activation'));

/** Open the page with no gesture at all. Playwright's own checks on the page, such as a locator's wait, give the page a
 * user activation that no event shows, so a test that proves an answer is ignored reads only the console and the inbox. */
const openUntouched = (page: Page) => page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);

/** Let the activation of the page's load run out, so the next click inside the card is the only gesture that counts. */
const afterLoad = (page: Page) => page.waitForTimeout(5_500);

test('ignores an answer message sent without a user activation', async ({ page }) => {
  const lines = consoleLines(page);
  const html = "<p>Colour</p><script>yourAttention.answer({colour:'cerulean'},'teal note');setTimeout(function(){yourAttention.answer({colour:'vermilion'},'')},6500)</script>";
  await inbox.agent.post({ id: 'no-gesture', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
  await openUntouched(page);
  await expect.poll(() => ignored(lines, 'no-gesture', 'no-focus').length).toBe(1);
  await expect.poll(() => ignored(lines, 'no-gesture', 'not-active').length, { timeout: 10_000 }).toBe(1);
  expect((await inbox.state()).answers['no-gesture']).toBeUndefined();
  // The line names the card and the reason, never what the frame sent.
  expect(lines.filter((l) => /cerulean|vermilion|teal note/.test(l))).toEqual([]);
});

test('ignores an answer message sent while only the page itself holds a user activation', async ({ page }) => {
  const lines = consoleLines(page);
  const html = "<input id=i><script>yourAttention.answer({colour:'blue'},'');"
    + "setTimeout(function(){document.getElementById('i').focus();yourAttention.answer({colour:'red'},'')},500)</script>";
  await inbox.agent.post({ id: 'page-gesture', agent: 's-gesture', title: 'Pick a shade', html, priority: 'now' });
  await inbox.agent.post({ id: 'first', agent: 's-gesture-2', title: 'Another card', text: 'Read me first.', priority: 'now' });
  await openUntouched(page);
  // The person's click on the queue activates the page, and the card's frame loads within that activation.
  await page.locator('.q', { hasText: 'Pick a shade' }).click();
  await expect.poll(() => ignored(lines, 'page-gesture', 'page-activation').length, { timeout: 15_000 }).toBe(1);
  expect(ignored(lines, 'page-gesture', 'no-focus')).toHaveLength(1);
  expect((await inbox.state()).answers['page-gesture']).toBeUndefined();
});

test('ignores an answer message from a frame that is not the card', async ({ page }) => {
  await inbox.agent.post({ id: 'other-frame', agent: 's-gesture', title: 'Pick a size', html: '<p>Size</p>', priority: 'now' });
  await inbox.open(page);
  await htmlCardFrame(page);
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.id = 'stranger';
    f.setAttribute('sandbox', 'allow-scripts');
    f.srcdoc = "<button id=b onclick=\"parent.postMessage({yourAttention:'answer',values:{size:'large'},comment:''},'*')\">Large</button>";
    document.body.append(f);
  });
  const stranger = page.frameLocator('#stranger');
  await stranger.locator('body').evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await stranger.locator('#b').click();
  await page.waitForTimeout(6_000);
  expect((await inbox.state()).answers['other-frame']).toBeUndefined();
});

test('ignores an answer message after a click in another frame on the page', async ({ page }) => {
  const lines = consoleLines(page);
  // The card takes the focus and answers again and again once the page's load is long past, with no click of its own.
  const html = "<input id=i><script>setInterval(function(){if(performance.now()<6500)return;"
    + "document.getElementById('i').focus();yourAttention.answer({size:'large'},'')},300)</script>";
  await inbox.agent.post({ id: 'stranger-click', agent: 's-gesture', title: 'Pick a size', html, priority: 'now' });
  await inbox.open(page);
  await htmlCardFrame(page);
  await afterLoad(page);
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.id = 'stranger';
    f.srcdoc = '<button id=b>Somewhere else</button>';
    document.body.append(f);
  });
  const stranger = page.frameLocator('#stranger');
  await stranger.locator('body').evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  await page.waitForTimeout(5_500);
  await stranger.locator('#b').click();
  await expect.poll(() => ignored(lines, 'stranger-click', 'other-frame').length, { timeout: 5_000 }).toBeGreaterThan(0);
  await page.waitForTimeout(1_000);
  expect((await inbox.state()).answers['stranger-click']).toBeUndefined();
});

test('ignores a session link message sent without a user activation', async ({ page }) => {
  const lines = consoleLines(page);
  const focus: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/v1/focus')) focus.push(r.url()); });
  const html = "<p>Pane</p><script>parent.postMessage({yourAttention:'session',href:'https://herdr.invalid/v1/pane/w1:p1'},'*')</script>";
  await inbox.agent.post({ id: 'no-gesture-link', agent: 's-gesture', title: 'Look at a pane', html, priority: 'now' });
  await openUntouched(page);
  await expect.poll(() => ignored(lines, 'no-gesture-link', 'no-focus').length).toBe(1);
  expect(focus).toEqual([]);
});

test('sends an answer message at once after a click inside the card, when the page has no gesture of its own', async ({ page }) => {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    new MutationObserver(() => { if (document.querySelector('.html-checking')) document.documentElement.dataset['held'] = 'yes'; })
      .observe(document, { childList: true, subtree: true });
  });
  const html = "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'from the card')\">Blue</button>";
  await inbox.agent.post({ id: 'clicked', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
  await inbox.open(page);
  const frame = await htmlCardFrame(page);
  await afterLoad(page);
  await frame.locator('#b').click();
  await expect.poll(async () => (await inbox.state()).answers['clicked'], { timeout: 1_500 }).toEqual(expect.objectContaining({ values: { colour: 'blue' }, comment: 'from the card' }));
  expect(await page.evaluate(() => document.documentElement.dataset['held'] ?? 'no')).toBe('no');
});

test('holds a message from the card only for what remains of the page\'s own activation, and shows why', async ({ page }) => {
  const focus: number[] = [];
  page.on('request', (r) => { if (r.url().includes('/v1/focus')) focus.push(Date.now()); });
  const html = '<p><a id=go href="https://herdr.invalid/v1/pane/w1:p1">the pane</a></p>';
  await inbox.agent.post({ id: 'held', agent: 's-gesture', title: 'Look at a pane', html, priority: 'now' });
  await inbox.open(page);
  const frame = await htmlCardFrame(page);
  await afterLoad(page);
  const gesture = Date.now();
  await page.locator('.html-answer textarea').click();
  await page.waitForTimeout(1_000);
  await frame.locator('#go').click();
  await expect(page.locator('.html-checking')).toHaveText(WAITING);
  await page.waitForTimeout(1_000);
  await frame.locator('#go').click();
  await expect.poll(() => focus.length, { timeout: 8_000 }).toBe(2);
  await expect(page.locator('.html-checking')).toHaveCount(0);
  // Both go when the page's own activation ends, five seconds after its gesture: neither waits a window of its own.
  for (const at of focus) expect(at - gesture).toBeGreaterThan(4_500);
  for (const at of focus) expect(at - gesture).toBeLessThan(5_900);
});

test('sends an answer message from a click inside the card that follows the person typing a comment', async ({ page }) => {
  const html = "<button id=b onclick=\"yourAttention.answer({colour:'green'},'')\">Green</button>";
  await inbox.agent.post({ id: 'typed', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
  await inbox.open(page);
  await page.locator('.html-answer textarea').fill('Green, please.');
  await page.locator('.html-answer textarea').press('End');
  await (await htmlCardFrame(page)).locator('#b').click();
  await expect(page.locator('.html-checking')).toHaveText(WAITING);
  await expect.poll(async () => (await inbox.state()).answers['typed'], { timeout: 15_000 }).toEqual(expect.objectContaining({ values: { colour: 'green' }, comment: 'Green, please.' }));
  await expect(page.locator('.html-checking')).toHaveCount(0);
});

test('a revision of the card clears the waiting line of a message it held', async ({ page }) => {
  const html = "<button id=b onclick=\"yourAttention.answer({colour:'green'},'')\">Green</button>";
  await inbox.agent.post({ id: 'revised', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
  await inbox.open(page);
  const frame = await htmlCardFrame(page);
  await afterLoad(page);
  await page.locator('.html-answer textarea').click();
  await frame.locator('#b').click();
  await expect(page.locator('.html-checking')).toHaveText(WAITING);
  await inbox.agent.post({ id: 'revised', agent: 's-gesture', title: 'Pick a colour', html: '<p>Second version</p>', priority: 'now' });
  await expect(page.frameLocator('iframe.html-card').locator('p')).toHaveText('Second version');
  await expect(page.locator('.html-checking')).toHaveCount(0, { timeout: 2_000 });
  await page.waitForTimeout(5_000);
  await expect(page.locator('.html-checking')).toHaveCount(0);
  expect((await inbox.state()).answers['revised']).toBeUndefined();
});

// This test guards a property the page already had: the page's own toggle decides each approval. It fixes no fault.
test('an answer from the card approves nothing, after a click inside the card too', async ({ page }) => {
  const html = '<input name=approval_0 value="Yes, from the card.">'
    + "<button id=b onclick=\"yourAttention.answer({approval_0:true,approval_1:'Yes, from the card.'},'')\">Approve</button>";
  const approvals = [{ pane: 'w6P:p2', text: 'Yes, push the tag.' }];
  await inbox.agent.post({ id: 'frame-approval', agent: 's-gesture', title: 'Push the tag?', html, approvals, priority: 'now' });
  await inbox.agent.post({ id: 'form-approval', agent: 's-gesture-2', title: 'Push the branch?', html, approvals, priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Push the tag?' }).click();
  await (await htmlCardFrame(page)).locator('#b').click();
  await expect.poll(async () => (await inbox.state()).answers['frame-approval']?.values, { timeout: 15_000 }).toEqual({ approval_0: false, approval_1: 'Yes, from the card.' });
  // Send answer collects the card's form, and the page's own toggle decides each approval.
  await page.locator('.q', { hasText: 'Push the branch?' }).click();
  await htmlCardFrame(page);
  await page.locator('.html-answer').getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.state()).answers['form-approval']?.values).toEqual({ approval_0: false });
  expect(typed).toEqual([]);
  expect((await inbox.detail('frame-approval')).answer?.approvalResults ?? []).toEqual(expect.not.arrayContaining([expect.objectContaining({ approvedAt: expect.anything() })]));
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('sends an answer message that follows a tap inside the card', async ({ page }) => {
    const html = "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'')\" style=\"font-size:24px;padding:12px\">Blue</button>";
    await inbox.agent.post({ id: 'tapped', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
    await inbox.open(page);
    const frame = await htmlCardFrame(page);
    await afterLoad(page);
    await frame.locator('#b').tap();
    await expect.poll(async () => (await inbox.state()).answers['tapped']?.values, { timeout: 1_500 }).toEqual({ colour: 'blue' });
  });
});
