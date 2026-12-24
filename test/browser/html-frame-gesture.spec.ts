// An HTML card's frame acts for the person only after a click, a tap or a key press inside the card.
import { expect, test, type Locator, type Page } from '@playwright/test';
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

const PDF = { src: `data:application/pdf;base64,${Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64')}`, name: 'doc.pdf' };
const REFUSED = 'The page could not confirm that this came from your click in the card. Click again, or use Send answer below.';
const WAITING = 'Waiting for your click to finish, so an agent cannot answer as you.';

/** The page's console lines, as they arrive. */
function consoleLines(page: Page): string[] {
  const lines: string[] = [];
  page.on('console', (m) => lines.push(m.text()));
  return lines;
}

/** The lines that say the page ignored a message of this card's frame, for this reason. */
const ignored = (lines: string[], id: string, why: string) => lines.filter((l) => l.includes('no user activation') && (l.match(new RegExp(`card ${id} \\(([^)]*)\\)`))?.[1] ?? '').split(', ').includes(why));

/** Open the page with no gesture at all. Playwright's own checks on the page, such as a locator's wait, give the page a
 * user activation that no event shows, so a test that proves an answer is ignored reads only the console and the inbox. */
const openUntouched = (page: Page) => page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`);

/** Let the activation of the page's load run out, so the next click inside the card is the only gesture that counts. */
const afterLoad = (page: Page) => page.waitForTimeout(5_500);
// The page refuses a click in the card within a quarter second of its load, by design (see SPEC.md, the html field), so
// a test that clicks at machine speed waits out that quarter second first.
const pastLoadWindow = (page: Page) => page.waitForFunction(() => {
  const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  return !!nav && nav.loadEventEnd > 0 && performance.now() - nav.loadEventEnd > 300;
});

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
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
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
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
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


/** Where to click inside an element, measured before a test stops touching the page. Playwright's own checks give the
 * page a user activation that no event shows, so between the clicks a test reads only the console, requests and inbox. */
async function centre(locator: Locator): Promise<{ x: number; y: number }> {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  if (!box) throw new Error('nothing to click');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Click in the card within five seconds of using a field of the page: the click gives the focus back to the page. */
async function leaveField(page: Page) {
  await page.waitForTimeout(100);
  const at = await centre(page.locator('iframe.html-card'));
  await page.mouse.click(at.x, at.y);
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
}

/** Click twice at a point, as a person does: the second click moves no focus, so the page sees no event for it. */
async function clickTwice(page: Page, at: { x: number; y: number }) {
  for (let i = 0; i < 2; i++) { await page.mouse.click(at.x, at.y); await page.waitForTimeout(300); }
}

test('ignores an answer and a session link from the card after clicks in a PDF attachment and in another frame', async ({ page }) => {
  // Tall enough that the card and its PDF both show, so no click scrolls the page under the next one.
  await page.setViewportSize({ width: 1280, height: 2000 });
  const lines = consoleLines(page);
  const focus: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/v1/focus')) focus.push(r.url()); });
  test.setTimeout(60_000);
  // Once the load is long past, the card takes the focus and sends, twenty times over ten seconds, with no click of its own.
  const html = "<input id=i><script>var n=0,t=setInterval(function(){if(performance.now()<6500)return;if(++n>20)return clearInterval(t);"
    + "document.getElementById('i').focus();yourAttention.answer({size:'large'},'');"
    + "parent.postMessage({yourAttention:'session',href:'https://herdr.invalid/v1/pane/w1:p1'},'*')},500)</script>";
  await inbox.agent.post({ id: 'pdf-click', agent: 's-gesture', title: 'Pick a size', html, attachments: [PDF], priority: 'now' });
  await inbox.open(page);
  await htmlCardFrame(page);
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.id = 'second';
    f.setAttribute('sandbox', 'allow-scripts');
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:300px;height:120px';
    f.srcdoc = '<button style="width:100%;height:100px">Another frame</button>';
    document.body.append(f);
  });
  const pdf = await centre(page.locator('iframe.pdf'));
  const second = await centre(page.locator('#second'));
  await page.waitForTimeout(6_500);
  await clickTwice(page, pdf);
  await expect.poll(() => ignored(lines, 'pdf-click', 'other-frame').length, { timeout: 8_000 }).toBeGreaterThan(1);
  const before = ignored(lines, 'pdf-click', 'other-frame').length;
  await clickTwice(page, second);
  await expect.poll(() => ignored(lines, 'pdf-click', 'other-frame').length, { timeout: 8_000 }).toBeGreaterThan(before + 1);
  // The last message was sent ten seconds after the load passed, and its wait ends five seconds after that at most.
  await expect.poll(() => lines.filter((l) => l.includes('card pdf-click (')).length, { timeout: 20_000 }).toBe(40);
  expect((await inbox.state()).answers['pdf-click']).toBeUndefined();
  expect(focus).toEqual([]);
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
  await expect(page.locator('.html-checking')).toHaveCount(0);
});

test('sends an answer message at once after a click inside the card, beside a PDF attachment', async ({ page }) => {
  const html = "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'')\">Blue</button>";
  await inbox.agent.post({ id: 'pdf-good', agent: 's-gesture', title: 'Pick a colour', html, attachments: [PDF], priority: 'now' });
  await inbox.open(page);
  await expect(page.locator('iframe.pdf')).toHaveCount(1);
  const frame = await htmlCardFrame(page);
  await afterLoad(page);
  await frame.locator('#b').click();
  await expect.poll(async () => (await inbox.state()).answers['pdf-good']?.values, { timeout: 1_500 }).toEqual({ colour: 'blue' });
});

test('a card button clicked right after the PDF attachment says to use Send answer, which still sends', async ({ page }) => {
  // Tall enough that the card and its PDF both show, so no click scrolls the page under the next one.
  await page.setViewportSize({ width: 1280, height: 2000 });
  const lines = consoleLines(page);
  const html = "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'')\">Blue</button><input name=colour value=red>";
  await inbox.agent.post({ id: 'pdf-then-card', agent: 's-gesture', title: 'Pick a colour', html, attachments: [PDF], priority: 'now' });
  await inbox.open(page);
  const button = await centre((await htmlCardFrame(page)).locator('#b'));
  const pdf = await centre(page.locator('iframe.pdf'));
  await afterLoad(page);
  await clickTwice(page, pdf);
  await page.mouse.click(button.x, button.y);
  await expect.poll(() => ignored(lines, 'pdf-then-card', 'other-frame').length, { timeout: 8_000 }).toBe(1);
  expect((await inbox.state()).answers['pdf-then-card']).toBeUndefined();
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
  await expect(page.locator('.html-checking')).toHaveCount(0);
  await page.locator('.html-answer').getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.state()).answers['pdf-then-card']?.values).toEqual({ colour: 'red' });
});

test('a held answer ends with the refusal line when the person clicks into the PDF attachment meanwhile', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 2000 });
  const lines = consoleLines(page);
  const html = "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'')\">Blue</button>";
  await inbox.agent.post({ id: 'held-pdf', agent: 's-gesture', title: 'Pick a colour', html, attachments: [PDF], priority: 'now' });
  await inbox.open(page);
  const button = await centre((await htmlCardFrame(page)).locator('#b'));
  const pdf = await centre(page.locator('iframe.pdf'));
  const box = await centre(page.locator('.html-answer textarea'));
  await afterLoad(page);
  // A click on the page's comment box, then the card's button within its activation: the answer waits.
  await page.mouse.click(box.x, box.y);
  await page.waitForTimeout(300);
  await page.mouse.click(button.x, button.y);
  await page.waitForTimeout(300);
  await page.mouse.click(button.x, button.y);
  await page.waitForTimeout(1_000);
  await page.mouse.click(pdf.x, pdf.y);
  await expect.poll(() => ignored(lines, 'held-pdf', 'other-frame').length, { timeout: 6_000 }).toBe(1);
  expect(ignored(lines, 'held-pdf', 'refused-after-wait')).toHaveLength(1);
  expect((await inbox.state()).answers['held-pdf']).toBeUndefined();
  await expect(page.locator('.html-checking')).toHaveCount(0);
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
  // The PDF keeps the focus, and the wait does not start again: no second decision comes, and the waiting line stays away.
  await page.waitForTimeout(6_000);
  expect(lines.filter((l) => l.includes('card held-pdf ('))).toHaveLength(1);
  await expect(page.locator('.html-checking')).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.className)).toBe('pdf');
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

test('sends an answer message at once after a click inside the card that follows Escape and Shift in the comment box', async ({ page }) => {
  await page.addInitScript(() => {
    if (window !== window.top) return;
    new MutationObserver(() => { if (document.querySelector('.html-checking')) document.documentElement.dataset['held'] = 'yes'; })
      .observe(document, { childList: true, subtree: true });
  });
  const html = "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'')\">Blue</button>";
  await inbox.agent.post({ id: 'escaped', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
  await inbox.open(page);
  const frame = await htmlCardFrame(page);
  const box = page.locator('.html-answer textarea');
  await box.fill('Blue.');
  await afterLoad(page);
  // Neither key grants a user activation in Chromium, so the page has none of its own to pass for the card's. A key that
  // does, such as End, still holds the answer: the test of a typed comment shows it.
  await box.press('Escape');
  await box.press('Shift');
  await frame.locator('#b').click();
  await expect.poll(async () => (await inbox.state()).answers['escaped'], { timeout: 1_500 }).toEqual(expect.objectContaining({ values: { colour: 'blue' }, comment: 'Blue.' }));
  expect(await page.evaluate(() => document.documentElement.dataset['held'] ?? 'no')).toBe('no');
});

test('holds an answer message from a click inside the card that follows a key the person pressed in the comment box', async ({ page }) => {
  const html = "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'')\">Blue</button>";
  await inbox.agent.post({ id: 'keyed', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
  await inbox.open(page);
  const frame = await htmlCardFrame(page);
  const box = page.locator('.html-answer textarea');
  await box.fill('Blue.');
  await afterLoad(page);
  // End grants the page a user activation, so the card's answer waits until it ends.
  await box.press('End');
  await leaveField(page);
  await frame.locator('#b').click();
  await expect(page.locator('.html-checking')).toHaveText(WAITING);
  await expect.poll(async () => (await inbox.state()).answers['keyed'], { timeout: 10_000 }).toEqual(expect.objectContaining({ values: { colour: 'blue' }, comment: 'Blue.' }));
});

test('sends an answer message at once from a revised card, after the loads of its frame, an image and a PDF', async ({ page }) => {
  await inbox.agent.post({ id: 'reloaded', agent: 's-gesture', title: 'Pick a colour', html: '<p>First version</p>', priority: 'now' });
  await inbox.open(page);
  await htmlCardFrame(page);
  await afterLoad(page);
  // The revision loads the card's frame again, and a new image and PDF on the page: none of those loads is a gesture.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const html = "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'')\">Blue</button>";
  await inbox.agent.post({ id: 'reloaded', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now', attachments: [{ src: `data:image/png;base64,${png}`, name: 'dot.png' }, PDF] });
  await expect(page.locator('iframe.pdf')).toHaveCount(1);
  await expect(page.locator('.focus-card img').first()).toBeVisible();
  const frame = await htmlCardFrame(page);
  await expect(frame.locator('#b')).toBeVisible();
  await frame.locator('#b').click();
  await expect.poll(async () => (await inbox.state()).answers['reloaded']?.values, { timeout: 1_500 }).toEqual({ colour: 'blue' });
});

test('takes an answer message sent just after a click inside the card, a second after the page loaded', async ({ page }) => {
  const lines = consoleLines(page);
  await page.addInitScript(() => {
    if (window !== window.top) return;
    new MutationObserver(() => { if (document.querySelector('.html-checking')) document.documentElement.dataset['held'] = 'yes'; })
      .observe(document, { childList: true, subtree: true });
  });
  const html = "<button id=b style='display:block;width:240px;height:80px' onclick=\"setTimeout(function(){yourAttention.answer({colour:'blue'},'')},100)\">Blue</button>";
  await inbox.agent.post({ id: 'early', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
  await openUntouched(page);
  const loaded = Date.now();
  // The frame has painted once it reports its height. Chromium drops a click on a sandboxed frame before its first paint.
  await expect.poll(async () => (await page.locator('iframe.html-card').boundingBox())?.height ?? 0).toBeGreaterThan(60);
  const card = await page.locator('iframe.html-card').boundingBox();
  if (!card) throw new Error('no card frame');
  await page.waitForTimeout(Math.max(0, 1_000 - (Date.now() - loaded)));
  await page.mouse.click(card.x + 40, card.y + 30);
  await expect.poll(async () => (await inbox.state()).answers['early']?.values, { timeout: 8_000 }).toEqual({ colour: 'blue' });
  // The answer came within the load's window, so it waited, and the wait ended in the answer: no line for it.
  expect(await page.evaluate(() => document.documentElement.dataset['held'] ?? 'no')).toBe('yes');
  expect(lines.filter((l) => l.includes('card early ('))).toEqual([]);
});

// The refusal here is deliberate and safe, so keep it. The page counts its own load as a gesture a quarter second late,
// because a navigation may activate the page with no event, and a click in the card inside that quarter second cannot be
// told from such an activation. The person reads the refusal line and clicks again, and the second click answers.
test('refuses, by design, a click inside the card within a quarter second of the page\'s load, and takes the next click', async ({ page }) => {
  const lines = consoleLines(page);
  const html = "<button id=b style='display:block;width:240px;height:80px' onclick=\"yourAttention.answer({colour:'blue'},'')\">Blue</button>";
  await inbox.agent.post({ id: 'early-click', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
  // An image the test holds back keeps the page's load from firing until the card's frame is drawn, so the click lands
  // just after the load, whatever this machine's speed.
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`${inbox.server.url}/`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('</body>', '<img src="/held-back.png" alt=""></body>') });
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  await page.route('**/held-back.png', async (route) => { await held; await route.fulfill({ contentType: 'image/png', body: png }); });
  await page.addInitScript(() => {
    if (window !== window.top) return;
    addEventListener('load', () => console.log('page loaded'), true);
    new MutationObserver(() => { if (document.querySelector('.html-checking')) document.documentElement.dataset['held'] = 'yes'; })
      .observe(document, { childList: true, subtree: true });
  });
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}`, { waitUntil: 'commit' });
  await expect.poll(async () => (await page.locator('iframe.html-card').boundingBox())?.height ?? 0).toBeGreaterThan(60);
  const card = await page.locator('iframe.html-card').boundingBox();
  if (!card) throw new Error('no card frame');
  expect(lines).not.toContain('page loaded');
  const loaded = page.waitForEvent('console', (m) => m.text() === 'page loaded');
  release();
  await loaded;
  // The click lands 100 ms after the load: past the 20 ms the page adds to an activation's five seconds, and inside the
  // quarter second. It has to, or this test proves nothing.
  const since = Date.now();
  await page.waitForTimeout(100);
  await page.mouse.click(card.x + 40, card.y + 30);
  expect(Date.now() - since).toBeLessThan(200);
  // Until the wait ends, the test reads only the console and the inbox: a Playwright call into the page would give the
  // page an activation of its own.
  await expect.poll(() => ignored(lines, 'early-click', 'refused-after-wait').length, { timeout: 8_000 }).toBe(1);
  expect(ignored(lines, 'early-click', 'page-activation')).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.dataset['held'] ?? 'no')).toBe('yes');
  await expect(page.locator('.html-refused')).toHaveText(REFUSED);
  expect((await inbox.state()).answers['early-click']).toBeUndefined();
  await page.mouse.click(card.x + 40, card.y + 30);
  await expect.poll(async () => (await inbox.state()).answers['early-click']?.values, { timeout: 1_500 }).toEqual({ colour: 'blue' });
});

test('holds a message from the card only for what remains of the page\'s own activation, and shows why', async ({ page }) => {
  const focus: number[] = [];
  page.on('request', (r) => { if (r.url().includes('/v1/focus')) focus.push(Date.now()); });
  const html = '<p><a id=go href="https://herdr.invalid/v1/pane/w1:p1">the pane</a></p>';
  await inbox.agent.post({ id: 'held', agent: 's-gesture', title: 'Look at a pane', html, priority: 'now' });
  await inbox.open(page);
  const frame = await htmlCardFrame(page);
  await afterLoad(page);
  await page.locator('.html-answer textarea').click();
  // The page's last gesture is the click that leaves the field, which comes just after this.
  const gesture = Date.now();
  await leaveField(page);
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
  await pastLoadWindow(page);
  await page.locator('.html-answer textarea').fill('Green, please.');
  await page.locator('.html-answer textarea').press('End');
  await leaveField(page);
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
  await leaveField(page);
  await frame.locator('#b').click();
  await expect(page.locator('.html-checking')).toHaveText(WAITING);
  await inbox.agent.post({ id: 'revised', agent: 's-gesture', title: 'Pick a colour', html: '<p>Second version</p>', priority: 'now' });
  await expect(page.frameLocator('iframe.html-card').locator('p')).toHaveText('Second version');
  await expect(page.locator('.html-checking')).toHaveCount(0, { timeout: 2_000 });
  await page.waitForTimeout(5_000);
  await expect(page.locator('.html-checking')).toHaveCount(0);
  await expect(page.locator('.html-refused')).toHaveCount(0);
  expect((await inbox.state()).answers['revised']).toBeUndefined();
});

test('samples the focus only while an HTML card shows and the page is visible', async ({ page }) => {
  // Count the page's 100 ms timers, which only the focus sampling uses, and time each of their callbacks.
  await page.addInitScript(() => {
    if (window !== window.top) return;
    const w = window as unknown as { sampling: { live: Set<number>; ticks: number; ms: number } };
    w.sampling = { live: new Set(), ticks: 0, ms: 0 };
    const set = window.setInterval.bind(window);
    const clear = window.clearInterval.bind(window);
    window.setInterval = ((fn: () => void, delay?: number) => {
      if (delay !== 100) return set(fn, delay);
      const id = set(() => { const t = performance.now(); fn(); w.sampling.ms += performance.now() - t; w.sampling.ticks++; }, delay);
      w.sampling.live.add(id);
      return id;
    }) as typeof window.setInterval;
    window.clearInterval = ((id?: number) => { if (id !== undefined) w.sampling.live.delete(id); clear(id); }) as typeof window.clearInterval;
  });
  const read = () => page.evaluate(() => { const s = (window as unknown as { sampling: { live: Set<number>; ticks: number; ms: number } }).sampling; return { live: s.live.size, ticks: s.ticks, ms: s.ms }; });
  await inbox.agent.post({ id: 'sampled', agent: 's-gesture', title: 'Pick a colour', html: '<p>Colour</p>', priority: 'now' });
  await inbox.agent.post({ id: 'plain', agent: 's-gesture-2', title: 'A plain card', text: 'No frame here.', priority: 'later' });
  await inbox.open(page);
  await htmlCardFrame(page);
  expect((await read()).live).toBe(1);
  const start = await read();
  await page.waitForTimeout(5_000);
  const shown = await read();
  const ticks = shown.ticks - start.ticks;
  console.log(`sampling while shown: ${ticks} callbacks in 5 s, ${((shown.ms - start.ms) / ticks).toFixed(4)} ms each`);
  expect(ticks).toBeGreaterThan(40);
  expect(ticks).toBeLessThan(60);
  // Headless Chromium never hides a page, so the test sets the visibility as a background tab has it, and says so.
  const visibility = (state: 'hidden' | 'visible') => page.evaluate((v) => {
    Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await visibility('hidden');
  const hidden = await read();
  await page.waitForTimeout(3_000);
  const after = await read();
  console.log(`sampling while hidden: ${after.ticks - hidden.ticks} callbacks in 3 s`);
  expect(after).toEqual({ ...hidden, live: 0 });
  await visibility('visible');
  expect((await read()).live).toBe(1);
  // A card without a frame stops the sampling.
  await page.locator('.q', { hasText: 'A plain card' }).click();
  await expect(page.locator('iframe.html-card')).toHaveCount(0);
  expect((await read()).live).toBe(0);
});

// This test guards a property the page already had: the page's own toggle decides each approval. It fixes no fault.
test('an answer from the card approves nothing, after a click inside the card too', async ({ page }) => {
  const html = '<input name=approval_0 value="Yes, from the card.">'
    + "<button id=b onclick=\"yourAttention.answer({approval_0:true,approval_1:'Yes, from the card.'},'')\">Approve</button>";
  const approvals = [{ pane: 'w6P:p2', text: 'Yes, push the tag.' }];
  await inbox.agent.post({ id: 'frame-approval', agent: 's-gesture', title: 'Push the tag?', html, approvals, priority: 'now' });
  await inbox.agent.post({ id: 'form-approval', agent: 's-gesture-2', title: 'Push the branch?', html, approvals, priority: 'now' });
  await inbox.open(page);
  await pastLoadWindow(page);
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

  test('holds an answer message from a tap inside the card that follows a tap on the page', async ({ page }) => {
    const html = "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'')\" style=\"font-size:24px;padding:12px\">Blue</button>";
    await inbox.agent.post({ id: 'page-tap', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
    await inbox.open(page);
    const frame = await htmlCardFrame(page);
    await afterLoad(page);
    // A tap grants the page a user activation, so the card's answer waits until it ends.
    await page.locator('.html-answer textarea').tap();
    await leaveField(page);
    await frame.locator('#b').tap();
    await expect(page.locator('.html-checking')).toHaveText(WAITING);
    await expect.poll(async () => (await inbox.state()).answers['page-tap']?.values, { timeout: 10_000 }).toEqual({ colour: 'blue' });
  });

  test('sends an answer message at once from a tap inside the card that follows a swipe that scrolls the page', async ({ page }) => {
    await page.addInitScript(() => {
      if (window !== window.top) return;
      new MutationObserver(() => { if (document.querySelector('.html-checking')) document.documentElement.dataset['held'] = 'yes'; })
        .observe(document, { childList: true, subtree: true });
    });
    const html = "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'')\" style=\"font-size:24px;padding:12px\">Blue</button><div style='height:1500px'></div>";
    await inbox.agent.post({ id: 'swiped', agent: 's-gesture', title: 'Pick a colour', html, priority: 'now' });
    await inbox.open(page);
    const frame = await htmlCardFrame(page);
    const title = await centre(page.locator('h2', { hasText: 'Pick a colour' }));
    await afterLoad(page);
    // A swipe that scrolls grants no user activation, although the page sees its pointerdown.
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x: title.x, y }] });
    await touch('touchStart', title.y);
    for (let d = 10; d <= 60; d += 10) await touch('touchMove', title.y - d);
    // The finger rests before it lifts, and the tap comes a second later, so no fling of the scroll takes the tap. Both
    // stay well inside the five seconds that a recorded gesture would hold the answer for.
    await page.waitForTimeout(300);
    await touch('touchEnd', title.y - 60);
    await page.waitForTimeout(1_000);
    await frame.locator('#b').tap();
    await expect.poll(async () => (await inbox.state()).answers['swiped']?.values, { timeout: 1_500 }).toEqual({ colour: 'blue' });
    expect(await page.evaluate(() => document.documentElement.dataset['held'] ?? 'no')).toBe('no');
  });
});
