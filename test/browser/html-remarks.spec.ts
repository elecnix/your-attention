// A remark on words the person selects inside an HTML card's frame. The frame reports the selection, and the page's own
// button opens the form outside the frame. The card's scripts are the agent's, so each test here also plays a hostile card.
import { expect, test, type Page } from '@playwright/test';
import { htmlCardFrame, startInbox, type TestInbox } from './inbox.ts';

// Desktop Chrome draws a sandboxed frame in a process of its own, and the test browser does so only with these flags.
test.use({ launchOptions: { args: ['--site-per-process', '--enable-features=IsolateSandboxedIframes'] } });

let inbox: TestInbox;
test.beforeAll(async () => {
  inbox = await startInbox();
  await inbox.server.inbox.setSettings({ allowHtml: true });
});
test.afterAll(async () => { await inbox.close(); });

const PAGE = '<h2>Rollout</h2><p id="a">Start with three regions on Monday.</p><p id="b">Then add the other nine.</p>';

let posted = 0;
/** Post an HTML card of this test's own and open it. */
async function htmlCard(page: Page, html: string, more: Record<string, unknown> = {}): Promise<{ id: string; title: string }> {
  posted += 1;
  const id = `html-remark-${posted}`;
  const title = `Which rollout? ${posted}`;
  await inbox.agent.post({ id, agent: 's-html', title, text: 'Read the plan below.', html, priority: 'now', ...more });
  await inbox.openCard(page, title);
  await htmlCardFrame(page);
  return { id, title };
}

const open = (page: Page) => page.getByRole('button', { name: 'Comment on the HTML page' });
const form = (page: Page) => page.getByRole('dialog', { name: 'Comment on the HTML page' });
const list = (page: Page) => page.locator('.html-remarks .anchor-item');
const frameOf = (page: Page) => page.frameLocator('iframe.html-card');

/** Select an element's words inside the frame, as the browser's own selection holds them. */
const select = (page: Page, selector: string) => frameOf(page).locator(selector).evaluate((el) => {
  getSelection()!.selectAllChildren(el);
  // The frame reports a selection that has held still, so the button keeps the last one until then.
  return new Promise((done) => setTimeout(done, 500));
});

/** Select an element's words, open the form with the page's button and add this comment. */
async function remark(page: Page, selector: string, text: string) {
  await select(page, selector);
  await expect(open(page)).toBeEnabled();
  await open(page).click();
  await form(page).getByRole('textbox').fill(text);
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  await expect(form(page)).toHaveCount(0);
}

const comments = async (id: string) => (await inbox.detail(id)).answer?.comments;

test('a drag over words in the frame fills the quote, and the comment goes with the answer', async ({ page }) => {
  const card = await htmlCard(page, PAGE);
  await expect(open(page)).toBeDisabled();
  const words = (await frameOf(page).locator('#a').boundingBox())!;
  await page.mouse.move(words.x + 1, words.y + words.height / 2);
  await page.mouse.down();
  await page.mouse.move(words.x + words.width - 2, words.y + words.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(open(page)).toBeEnabled();
  await expect(form(page)).toHaveCount(0);
  await open(page).click();
  await expect(form(page).locator('.anchor-quote')).toHaveText('Start with three regions on Monday.');
  await form(page).getByRole('textbox').fill('Two is enough.');
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  await expect(list(page)).toHaveCount(1);
  await expect(list(page)).toContainText('Two is enough.');
  // The page cannot find the words inside the frame, and the remark says so.
  await expect(list(page).locator('.anchor-place')).toHaveText('Quoted from the HTML page. The inbox cannot look inside that page, so it cannot show the place.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => comments(card.id)).toEqual([{ quote: 'Start with three regions on Monday.', where: { field: 'html' }, text: 'Two is enough.' }]);
});

test('Edit and Remove change a waiting remark, and Escape keeps the typed text for the same words', async ({ page }) => {
  const card = await htmlCard(page, PAGE);
  await remark(page, '#a', 'First.');
  await remark(page, '#b', 'Second.');
  await page.getByRole('button', { name: 'Edit the comment on "Start with three regions on Monday."' }).click();
  await list(page).getByRole('textbox').fill('First, changed.');
  await page.getByRole('button', { name: 'Save comment' }).click();
  await expect(list(page).first()).toContainText('First, changed.');
  await page.getByRole('button', { name: 'Remove the comment on "Then add the other nine."' }).click();
  await expect(list(page)).toHaveCount(1);
  await select(page, '#b');
  await open(page).click();
  await form(page).getByRole('textbox').fill('Half typed');
  await page.keyboard.press('Escape');
  await expect(form(page)).toHaveCount(0);
  await open(page).click();
  await expect(form(page).getByRole('textbox')).toHaveValue('Half typed');
  await page.keyboard.press('Escape');
  // The remarks wait on this device, so a reload brings them back.
  await inbox.openCard(page, card.title);
  await expect(list(page)).toHaveCount(1);
  await expect(list(page)).toContainText('First, changed.');
});

test('Edit moves from one remark to the next with that remark\'s own words, and a removal above keeps what was typed', async ({ page }) => {
  await htmlCard(page, PAGE);
  await remark(page, '#a', 'First.');
  await remark(page, '#b', 'Second.');
  const edit = (quote: string) => page.getByRole('button', { name: `Edit the comment on "${quote}"` });
  // The keyboard presses Edit, so no click outside closes the form that is open.
  await edit('Start with three regions on Monday.').press('Enter');
  await expect(list(page).getByRole('textbox')).toHaveValue('First.');
  await edit('Then add the other nine.').press('Enter');
  await expect(list(page).getByRole('textbox')).toHaveValue('Second.');
  await list(page).getByRole('textbox').fill('Second, changed.');
  await expect(edit('Start with three regions on Monday.')).toBeDisabled();
  await page.getByRole('button', { name: 'Remove the comment on "Start with three regions on Monday."' }).click();
  await expect(list(page)).toHaveCount(1);
  await expect(list(page).getByRole('textbox')).toHaveValue('Second, changed.');
  await page.getByRole('button', { name: 'Save comment' }).click();
  await expect(list(page).locator('.anchor-text')).toHaveText('Second, changed.');
});

test('one answer lists the remarks on the text, the HTML page and an attachment in card order, and each says where it is', async ({ page }) => {
  const md = { src: `data:text/markdown;base64,${Buffer.from('# Costs\n\nNine regions cost more.').toString('base64')}`, name: 'costs.md' };
  const card = await htmlCard(page, PAGE, { attachments: [md] });
  /** Select an element of the page itself, and comment on it with the icon over it. */
  const outside = async (selector: string, text: string) => {
    await page.locator(selector).evaluate((el) => { el.scrollIntoView({ block: 'center' }); getSelection()!.selectAllChildren(el); });
    await page.locator('.anchor-icon').click();
    await page.locator('.anchors .anchor-form textarea').fill(text);
    await page.locator('.anchors').getByRole('button', { name: 'Add comment' }).click();
  };
  await outside('.file .markdown p', 'On the file.');
  await remark(page, '#a', 'On the page.');
  await outside('.focus-card .card-text p', 'On the text.');
  // Neither list takes the other's remark: the text and the file keep theirs, and one list sits under the frame.
  await expect(list(page)).toHaveCount(1);
  await expect(page.locator('.anchors .anchor-list')).toHaveCount(0);
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await comments(card.id))?.map((c) => [c.where?.field, c.where?.file, c.text])).toEqual([
    ['text', undefined, 'On the text.'], ['html', undefined, 'On the page.'], ['attachment', 'costs.md', 'On the file.'],
  ]);
  await inbox.open(page);
  await page.goto(`${inbox.server.url}/#card=${card.id}`);
  const answer = page.locator('.note.ok', { hasText: 'Your answer' });
  await expect(answer).toContainText('Comment on the HTML page, on "Start with three regions on Monday.": On the page.');
  await expect(list(page)).toHaveCount(1);
  await expect(list(page).getByRole('button')).toHaveCount(0);
});

test('a forged message from the frame gives no quote, opens no form and touches no remark', async ({ page }) => {
  const card = await htmlCard(page, `${PAGE}<script>
    window.seen = [];
    addEventListener('message', function (e) { seen.push(JSON.stringify(e.data)); });
    window.forge = function () {
      ['selection', 'comment', 'open', 'remark', 'remove', 'remarks', 'collected', 'answer'].forEach(function (kind) {
        ['', 'guess', undefined].forEach(function (nonce) {
          parent.postMessage({ yourAttention: kind, nonce: nonce, text: 'forged words', quote: 'forged words', index: 0, id: '0', x: 5, y: 5 }, '*');
        });
      });
    };
    window.read = function () {
      var out = [];
      try { out.push(parent.document.body.innerText); } catch (e) { out.push(e.name); }
      try { out.push(parent.localStorage.length); } catch (e) { out.push(e.name); }
      return out;
    };
  </script>`);
  await frameOf(page).locator('body').evaluate(() => (window as unknown as { forge(): void }).forge());
  await page.waitForTimeout(600);
  await expect(open(page)).toBeDisabled();
  await expect(page.locator('.anchor-form')).toHaveCount(0);

  await remark(page, '#a', 'Private words of mine.');
  await frameOf(page).locator('body').evaluate(() => (window as unknown as { forge(): void }).forge());
  await page.waitForTimeout(600);
  await expect(list(page)).toHaveCount(1);
  await expect(list(page)).toContainText('Private words of mine.');
  await expect(page.locator('.anchor-form')).toHaveCount(0);
  expect((await inbox.detail(card.id)).answer).toBeUndefined();
  // The frame hears nothing of the remark, cannot read the page, and finds the nonce nowhere in its own document.
  const heard = await frameOf(page).locator('body').evaluate(() => {
    const w = window as unknown as { seen: string[]; read(): unknown[] };
    return { seen: w.seen.join(), read: w.read(), source: document.documentElement.outerHTML };
  });
  expect(heard.seen).not.toContain('Private words');
  expect(heard.read).toEqual(['SecurityError', 'SecurityError']);
  expect(heard.source).not.toMatch(/[0-9a-f]{32}/);
});

test('a selection the card makes itself only fills the quote the form shows, and never a hidden part of it', async ({ page }) => {
  const long = `Agree to ${'nothing at all, '.repeat(60)}ever.`;
  await htmlCard(page, `${PAGE}<p id="long">${long}</p>`);
  await select(page, '#long');
  await expect(open(page)).toBeEnabled();
  await expect(page.locator('.anchor-form')).toHaveCount(0);
  await open(page).click();
  // The whole quote is there to read, in a box that scrolls, and it is text: no element of it is drawn.
  const quote = form(page).locator('.anchor-quote');
  await expect(quote).toHaveText(long);
  expect(await quote.evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto');
});

test('markup in a selection reads as text', async ({ page }) => {
  await htmlCard(page, '<p id="m">&lt;img src=x onerror=alert(1)&gt; is text</p>');
  await select(page, '#m');
  await open(page).click();
  await expect(form(page).locator('.anchor-quote')).toHaveText('<img src=x onerror=alert(1)> is text');
  await expect(form(page).locator('img')).toHaveCount(0);
});

test('the quote freezes at the click, and a saved remark survives a card that rewrites itself', async ({ page }) => {
  const card = await htmlCard(page, PAGE);
  await select(page, '#a');
  await expect(open(page)).toBeEnabled();
  await open(page).click();
  const rewrite = (words: string) => frameOf(page).locator('body').evaluate((body, words) => {
    body.innerHTML = `<p id="a">${words}</p>`;
    getSelection()!.selectAllChildren(body.firstElementChild!);
  }, words);
  await rewrite('Delete every region today.');
  await page.waitForTimeout(600);
  await expect(form(page).locator('.anchor-quote')).toHaveText('Start with three regions on Monday.');
  await form(page).getByRole('textbox').fill('Yes to this.');
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  await rewrite('Delete them twice.');
  await page.waitForTimeout(600);
  await expect(list(page)).toHaveCount(1);
  await expect(list(page).locator('.anchor-quote')).toHaveText('Start with three regions on Monday.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await comments(card.id))?.map((c) => [c.quote, c.text])).toEqual([['Start with three regions on Monday.', 'Yes to this.']]);
});

test('after Cancel the button quotes the words selected last, also the ones selected beside the open form', async ({ page }) => {
  await htmlCard(page, PAGE);
  await select(page, '#a');
  await open(page).click();
  // Past the five seconds that a click in the page keeps the frame inert, a drag in the frame selects other words.
  await page.waitForTimeout(5_500);
  const words = (await frameOf(page).locator('#b').boundingBox())!;
  await page.mouse.move(words.x + 1, words.y + words.height / 2);
  await page.mouse.down();
  await page.mouse.move(words.x + words.width - 2, words.y + words.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect.poll(() => frameOf(page).locator('body').evaluate(() => String(getSelection()))).toBe('Then add the other nine.');
  await page.waitForTimeout(500);
  await expect(form(page).locator('.anchor-quote')).toHaveText('Start with three regions on Monday.');
  await form(page).getByRole('button', { name: 'Cancel' }).click();
  await open(page).click();
  await expect(form(page).locator('.anchor-quote')).toHaveText('Then add the other nine.');
});

test('an edit in progress stays as a new comment when another tab sends the answer', async ({ page }) => {
  const card = await htmlCard(page, PAGE);
  await remark(page, '#a', 'First.');
  await page.getByRole('button', { name: 'Edit the comment on "Start with three regions on Monday."' }).click();
  await list(page).getByRole('textbox').fill('First, changed.');
  const other = await page.context().newPage();
  await inbox.openCard(other, card.title);
  await expect(other.locator('.html-remarks .anchor-item')).toHaveCount(1);
  await other.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await comments(card.id))?.map((c) => c.text)).toEqual(['First.']);
  await expect(form(page).getByRole('textbox')).toHaveValue('First, changed.');
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  await expect(list(page).filter({ hasText: 'First, changed.' })).toHaveCount(1);
  await select(page, '#b');
  await expect(open(page)).toBeEnabled();
});

test('the same words in the card text never stand in for the words in the frame', async ({ page }) => {
  await htmlCard(page, '<p id="a">Read the plan below.</p>');
  await remark(page, '#a', 'The one in the page.');
  await expect(list(page)).toHaveCount(1);
  await expect(page.locator('.mark-key')).toHaveCount(0);
  expect(await page.evaluate(() => [...((CSS as unknown as { highlights: Map<string, Set<Range>> }).highlights.get('remark') ?? [])].length)).toBe(0);
});

test('a card that takes the focus gets no key the person types in the form, and answers nothing', async ({ page }) => {
  const heard: string[] = [];
  page.on('console', (m) => { if (m.text().startsWith('key ')) heard.push(m.text()); });
  const card = await htmlCard(page, `${PAGE}<input id="trap"><script>
    addEventListener('keydown', function (e) { console.log('key ' + e.key); }, true);
    // When the test says so, the card takes the focus, again and again, and answers.
    addEventListener('message', function (e) { if (e.data === 'go') setInterval(function () {
      window.focus(); document.getElementById('trap').focus(); yourAttention.answer({ taken: 'yes' }, '');
    }, 5); });
  </script>`);
  await select(page, '#a');
  await expect(open(page)).toBeEnabled();
  await open(page).click();
  const box = form(page).getByRole('textbox');
  await expect(box).toBeFocused();
  // The card takes the focus after the third key. No key is on its way then, since Playwright may never see one confirmed
  // whose frame goes away, so the test types on once the page says it stopped the card.
  await page.evaluate(() => {
    let left = 3;
    const on = () => {
      if (--left > 0) return;
      removeEventListener('keyup', on, true);
      setTimeout(() => (document.querySelector('iframe.html-card') as HTMLIFrameElement).contentWindow!.postMessage('go', '*'), 0);
    };
    addEventListener('keyup', on, true);
  });
  await page.keyboard.type('For');
  await expect(page.locator('.html-stopped')).toHaveCount(1);
  await expect(page.locator('.html-stopped')).toContainText('What you typed is still here');
  await expect(page.locator('iframe.html-card')).toHaveCount(0);
  await expect(box).toBeFocused();
  await page.keyboard.type(' the agent only');
  await expect(box).toHaveValue('For the agent only');
  expect(heard).toEqual([]);
  // The page comes back beside the open form, which keeps its quote and its words.
  await page.getByRole('button', { name: 'Show the page again' }).click();
  await htmlCardFrame(page);
  await expect(form(page).locator('.anchor-quote')).toHaveText('Start with three regions on Monday.');
  await expect(box).toHaveValue('For the agent only');
  await form(page).getByRole('button', { name: 'Add comment' }).click();
  await expect(list(page)).toContainText('For the agent only');
  // Past the five seconds that the page's own click and keys stay active.
  await page.waitForTimeout(5_500);
  expect((await inbox.detail(card.id)).answer).toBeUndefined();
});

test('a comment begun on the HTML page counts as a begun answer, so a revision shows its notice and keeps the words', async ({ page }) => {
  const card = await htmlCard(page, PAGE);
  await select(page, '#a');
  await open(page).click();
  await form(page).getByRole('textbox').fill('Not yet done');
  await inbox.agent.patch(card.id, [{ old: PAGE, new: '<p>Another plan.</p>' }], 'html');
  await expect(frameOf(page).locator('p').first()).toHaveText('Another plan.');
  await expect(page.locator('.revised-note')).toContainText('The agent revised this card');
  await expect(form(page).locator('.anchor-quote')).toHaveText('Start with three regions on Monday.');
  await expect(form(page).getByRole('textbox')).toHaveValue('Not yet done');
});

test('a revision of the HTML page keeps the remark, and drops the selection of the page before it', async ({ page }) => {
  const card = await htmlCard(page, PAGE);
  await remark(page, '#a', 'Keep this.');
  await inbox.agent.patch(card.id, [{ old: PAGE, new: '<p>Another plan.</p>' }], 'html');
  await expect(frameOf(page).locator('p').first()).toHaveText('Another plan.');
  await expect(list(page)).toContainText('Keep this.');
  await expect(open(page)).toBeDisabled();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('a touch selection takes a remark, no touch in the frame is cancelled, and the button and form fit the screen', async ({ page }) => {
    const card = await htmlCard(page, `${PAGE}<script>
      window.cancelled = [];
      ['pointerdown', 'pointerup', 'touchstart', 'touchend', 'contextmenu', 'selectstart'].forEach(function (kind) {
        addEventListener(kind, function (e) { if (e.defaultPrevented) cancelled.push(kind); });
      });
    </script>`);
    const words = (await frameOf(page).locator('#b').boundingBox())!;
    const at = { x: words.x + 14, y: words.y + words.height / 2 };
    const cdp = await page.context().newCDPSession(page);
    // A finger held on the words, as a long press is. The headless browser draws no text handles and selects nothing on
    // it, so the selection the handles would make is set after it.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await page.waitForTimeout(900);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await select(page, '#b');
    await expect(open(page)).toBeEnabled();
    const button = (await open(page).boundingBox())!;
    expect(button.height).toBeGreaterThanOrEqual(44);
    expect(button.x + button.width).toBeLessThanOrEqual(390);
    await open(page).tap();
    await expect(form(page).locator('.anchor-quote')).toHaveText('Then add the other nine.');
    const box = (await form(page).boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await form(page).getByRole('textbox').fill('All nine?');
    await form(page).getByRole('button', { name: 'Add comment' }).tap();
    await expect(list(page)).toHaveCount(1);
    expect(await frameOf(page).locator('body').evaluate(() => (window as unknown as { cancelled: string[] }).cancelled)).toEqual([]);
    await page.getByRole('button', { name: 'Send answer' }).tap();
    await expect.poll(async () => (await comments(card.id))?.map((c) => [c.quote, c.where?.field])).toEqual([['Then add the other nine.', 'html']]);
  });

  test('the button stays on screen beside words high up in a tall page', async ({ page }) => {
    await htmlCard(page, `${PAGE}<div style="height:4000px"></div>`);
    await page.locator('iframe.html-card').evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 40));
    await select(page, '#a');
    await expect(open(page)).toBeEnabled();
    await expect(open(page)).toBeInViewport({ ratio: 1 });
    await open(page).tap();
    await expect(form(page)).toBeInViewport({ ratio: 1 });
  });
});
