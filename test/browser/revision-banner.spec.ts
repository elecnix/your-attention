// A revision of a card the person has started to answer says so above Send, until they send or dismiss it, and the
// answer they began stays: a comment, a field, and a pick and comment the page stored before a reload. SPEC.md#late-answers.
import { expect, test, type Page } from '@playwright/test';
import { htmlCardFrame, startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

const approval = { pane: 'w6P:p2', text: 'Yes, push the tag.' };
const NOTICE = /^The agent revised this card at \d{1,2}:\d{2}( [AP]M)?\. Read it again: your approvals are off\.$/;
const PLAIN = /^The agent revised this card at \d{1,2}:\d{2}( [AP]M)?\. Read it again before you send\.$/;
const notice = (page: Page) => page.locator('.focus-card .revised-note > span');

async function openCard(page: Page, id: string, title: string, extra: Record<string, unknown> = {}) {
  await inbox.agent.post({ id, agent: `s-${id}`, title, priority: 'now', ...extra });
  await inbox.open(page);
  await page.locator('.q', { hasText: title }).click();
}

async function sent(id: string, send: () => Promise<void>) {
  const ev = inbox.listen(`s-${id}`);
  await send();
  await expect.poll(() => ev.events.find((e) => e.type === 'answer')?.type).toBe('answer');
  const a = ev.events.find((e) => e.type === 'answer');
  return a?.type === 'answer' ? a.answer : undefined;
}

test('a revision after you typed a comment says so above Send, keeps the comment, and goes once you send', async ({ page }) => {
  await openCard(page, 'rv-comment', 'Push the tag?', { approvals: [approval] });
  await page.locator('.focus-card textarea:not(.approval-text)').fill('Only after the release notes.');
  await expect(notice(page)).toHaveCount(0);
  await inbox.agent.post({ id: 'rv-comment', agent: 's-rv-comment', title: 'Push the tag?', text: 'The tag is v1.3.0 now.', approvals: [approval], priority: 'now' });
  await expect(page.locator('.focus-card')).toContainText('The tag is v1.3.0 now.');
  await expect(notice(page)).toHaveText(NOTICE);
  await expect(page.locator('.focus-card textarea:not(.approval-text)')).toHaveValue('Only after the release notes.');
  const answer = await sent('rv-comment', () => page.locator('.focus-card button', { hasText: 'Send answer' }).click());
  expect([answer?.comment, answer?.version]).toEqual(['Only after the release notes.', 2]);
  await expect(notice(page)).toHaveCount(0);
});

test('a revision after you typed in a field of the card keeps the field, and the notice names no approval', async ({ page }) => {
  const body = (label: string) => `root = Card([t, f])\nt = TextContent("${label}")\nf = Form("f", none, [fc])\nnone = Buttons([])\nfc = FormControl("Branch", Input("branch", "Branch"))`;
  await openCard(page, 'rv-field', 'Which branch?', { body: body('Name the branch.') });
  await page.locator('.focus-card input[name="branch"]').fill('release/1.3');
  await inbox.agent.post({ id: 'rv-field', agent: 's-rv-field', title: 'Which branch?', body: body('Name the branch to cut from.'), priority: 'now' });
  await expect(page.locator('.focus-card')).toContainText('Name the branch to cut from.');
  await expect(notice(page)).toHaveText(PLAIN);
  await expect(page.locator('.focus-card input[name="branch"]')).toHaveValue('release/1.3');
});

test('a pick and a comment the page stored before a revision come back after a reload, and send', async ({ page }) => {
  const options = [{ id: 'o1', label: 'From main' }, { id: 'o2', label: 'From release' }];
  await openCard(page, 'rv-stored', 'Cut from which branch?', { text: 'Pick one.', options });
  await page.locator('.focus-card').getByText('From release', { exact: true }).click();
  await page.locator('.focus-card textarea').fill('Cut it today.');
  await inbox.agent.post({ id: 'rv-stored', agent: 's-rv-stored', title: 'Cut from which branch?', text: 'Pick one, please.', options, priority: 'now' });
  await expect(page.locator('.focus-card')).toContainText('Pick one, please.');
  await page.reload();
  await page.locator('.q', { hasText: 'Cut from which branch?' }).click();
  await expect(page.locator('.focus-card textarea')).toHaveValue('Cut it today.');
  const answer = await sent('rv-stored', () => page.locator('.focus-card button', { hasText: 'Send answer' }).click());
  expect([answer?.values['choice'], answer?.comment, answer?.version]).toEqual(['o2', 'Cut it today.', 2]);
});

const blocked = (screen: string, title = 'build is waiting for you') => ({ kind: 'blocked' as const, title, text: 'Do you want to proceed?', deliver: 'none' as const,
  options: [{ id: 'o1', label: 'Yes' }, { id: 'o2', label: 'No' }], screen });

test('a revision after you picked on a card without a comment field shows the notice too', async ({ page }) => {
  await openCard(page, 'rv-blocked', 'build is waiting for you', blocked('Run npm run build?\n❯ 1. Yes\n  2. No'));
  await page.locator('.focus-card').getByText('No', { exact: true }).click();
  await inbox.agent.post({ id: 'rv-blocked', agent: 's-rv-blocked', priority: 'now', ...blocked('Run npm run build -- --watch?\n❯ 1. Yes\n  2. No') });
  await expect(page.locator('.focus-card')).toContainText('--watch');
  await expect(notice(page)).toHaveText(PLAIN);
});

test('a pick a revision removed does not come back after a reload, and the comment does', async ({ page }) => {
  const options = [{ id: 'o1', label: 'From main' }, { id: 'o2', label: 'From release' }];
  await openCard(page, 'rv-gone', 'Cut from where?', { text: 'Pick one.', options });
  await page.locator('.focus-card').getByText('From release', { exact: true }).click();
  await page.locator('.focus-card textarea').fill('Today.');
  await inbox.agent.post({ id: 'rv-gone', agent: 's-rv-gone', title: 'Cut from where?', text: 'Main only now.', options: [options[0]!], priority: 'now' });
  await expect(page.locator('.focus-card')).toContainText('Main only now.');
  await page.reload();
  await page.locator('.q', { hasText: 'Cut from where?' }).click();
  await expect(page.locator('.focus-card textarea')).toHaveValue('Today.');
  const answer = await sent('rv-gone', () => page.locator('.focus-card button', { hasText: 'Send answer' }).click());
  expect([answer?.values['choice'], answer?.comment, answer?.version]).toEqual([undefined, 'Today.', 2]);
});

test('the notice comes back after a reload, as the draft it guards does', async ({ page }) => {
  await openCard(page, 'rv-reload', 'Tag it now?', { approvals: [approval] });
  await page.locator('.focus-card textarea:not(.approval-text)').fill('Tag after lunch.');
  await inbox.agent.post({ id: 'rv-reload', agent: 's-rv-reload', title: 'Tag it now?', text: 'The tag moved to v1.4.0.', approvals: [approval], priority: 'now' });
  await expect(notice(page)).toHaveText(NOTICE);
  await page.reload();
  await page.locator('.q', { hasText: 'Tag it now?' }).click();
  await expect(notice(page)).toHaveText(NOTICE);
});

test('typing in the page of an HTML card marks it begun, so a revision shows the notice', async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: true });
  const html = (words: string) => `<p>${words}</p><label>Branch <input name="branch"></label>`;
  await openCard(page, 'rv-html', 'Which branch to cut?', { html: html('Name the branch.') });
  const frame = await htmlCardFrame(page);
  await frame.locator('input[name="branch"]').fill('release/1.4');
  await expect(notice(page)).toHaveCount(0);
  await inbox.agent.post({ id: 'rv-html', agent: 's-rv-html', title: 'Which branch to cut?', html: html('Name the branch to cut from.'), priority: 'now' });
  await expect(notice(page)).toHaveText(PLAIN);
  await inbox.server.inbox.setSettings({ allowHtml: false });
});

test('turning an approval back on after a revision drops the words that say your approvals are off', async ({ page }) => {
  await openCard(page, 'rv-repick', 'Push it?', { approvals: [approval] });
  await page.locator('.focus-card .approval-toggle').click();
  await inbox.agent.post({ id: 'rv-repick', agent: 's-rv-repick', title: 'Push it?', text: 'The branch moved.', approvals: [approval], priority: 'now' });
  await expect(notice(page)).toHaveText(NOTICE);
  await page.locator('.focus-card .approval-toggle').click();
  await expect(page.locator('.focus-card .approval-toggle')).toHaveAttribute('aria-pressed', 'true');
  await expect(notice(page)).toHaveText(PLAIN);
});

test('a revision that adds a filled field to an HTML card the person never touched shows no notice at the next revision', async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: true });
  const html = (fields: string) => `<p>Fill it in.</p>${fields}`;
  const branch = '<label>Branch <input name="branch"></label>';
  await openCard(page, 'rv-html-fresh', 'Which tag to cut?', { html: html(branch) });
  await htmlCardFrame(page);
  await inbox.agent.post({ id: 'rv-html-fresh', agent: 's-rv-html-fresh', title: 'Which tag to cut?', html: html(`${branch}<label>Tag <input name="tag" value="v1.4.0"></label>`), priority: 'now' });
  await expect(page.frameLocator('iframe.html-card').locator('input[name="tag"]')).toBeVisible();
  await page.frameLocator('iframe.html-card').locator('body').evaluate(() => new Promise((done) => setTimeout(done, 300)));
  await inbox.agent.post({ id: 'rv-html-fresh', agent: 's-rv-html-fresh', title: 'Which tag to cut?', html: html(`${branch}<label>Tag <input name="tag" value="v1.4.0" placeholder="v1.5.0"></label>`), priority: 'now' });
  await expect(page.frameLocator('iframe.html-card').locator('input[placeholder="v1.5.0"]')).toBeVisible();
  await page.frameLocator('iframe.html-card').locator('body').evaluate(() => new Promise((done) => setTimeout(done, 300)));
  await expect(notice(page)).toHaveCount(0);
  await inbox.server.inbox.setSettings({ allowHtml: false });
});

test('a page shown again after the HTML gate sets its own baseline, so a field its script fills is not the person\'s', async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: true });
  const html = (words: string) => `<p>${words}</p><input name="loaded"><script>document.querySelector('input').value = String(Math.random());</script>`;
  await openCard(page, 'rv-html-gate', 'Which build to ship?', { html: html('Pick the build.') });
  await htmlCardFrame(page);
  await page.getByRole('button', { name: 'Stop showing HTML cards' }).click();
  await page.getByRole('button', { name: 'Show this card' }).click();
  await htmlCardFrame(page);
  await page.frameLocator('iframe.html-card').locator('body').evaluate(() => new Promise((done) => setTimeout(done, 300)));
  await inbox.agent.post({ id: 'rv-html-gate', agent: 's-rv-html-gate', title: 'Which build to ship?', text: 'Same page, new title.', html: html('Pick the build.'), priority: 'now' });
  await expect(page.locator('.focus-card')).toContainText('Which build to ship?');
  await page.frameLocator('iframe.html-card').locator('body').evaluate(() => new Promise((done) => setTimeout(done, 300)));
  await expect(notice(page)).toHaveCount(0);
});

test('Dismiss hides the notice and keeps the comment, and the next revision shows it again', async ({ page }) => {
  await openCard(page, 'rv-dismiss', 'Deploy now?', { approvals: [approval] });
  await page.locator('.focus-card textarea:not(.approval-text)').fill('Yes, but watch the queue.');
  await inbox.agent.post({ id: 'rv-dismiss', agent: 's-rv-dismiss', title: 'Deploy now?', text: 'The queue is long.', approvals: [approval], priority: 'now' });
  await expect(notice(page)).toHaveText(NOTICE);
  await page.locator('.focus-card .revised-note button', { hasText: 'Dismiss' }).click();
  await expect(notice(page)).toHaveCount(0);
  await expect(page.locator('.focus-card textarea:not(.approval-text)')).toHaveValue('Yes, but watch the queue.');
  await inbox.agent.post({ id: 'rv-dismiss', agent: 's-rv-dismiss', title: 'Deploy now?', text: 'The queue is short now.', approvals: [approval], priority: 'now' });
  await expect(notice(page)).toHaveText(NOTICE);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('a tap on Dismiss hides the notice, and a tap on Send sends the comment you typed', async ({ page }) => {
    await openCard(page, 'rv-touch', 'Merge it?', { approvals: [approval] });
    await page.locator('.focus-card textarea:not(.approval-text)').fill('After the checks.');
    await inbox.agent.post({ id: 'rv-touch', agent: 's-rv-touch', title: 'Merge it?', text: 'Checks are running.', approvals: [approval], priority: 'now' });
    await expect(notice(page)).toHaveText(NOTICE);
    await page.locator('.focus-card .revised-note button', { hasText: 'Dismiss' }).tap();
    await expect(notice(page)).toHaveCount(0);
    await inbox.agent.post({ id: 'rv-touch', agent: 's-rv-touch', title: 'Merge it?', text: 'Checks passed.', approvals: [approval], priority: 'now' });
    await expect(notice(page)).toHaveText(NOTICE);
    const answer = await sent('rv-touch', () => page.locator('.focus-card button', { hasText: 'Send answer' }).tap());
    expect([answer?.comment, answer?.version]).toEqual(['After the checks.', 3]);
  });

  test('a tap on an option of a card without a comment field, then a revision, shows the notice', async ({ page }) => {
    await openCard(page, 'rv-blocked-touch', 'deploy is waiting for you', blocked('Deploy?\n❯ 1. Yes\n  2. No', 'deploy is waiting for you'));
    await page.locator('.focus-card').getByText('Yes', { exact: true }).tap();
    await inbox.agent.post({ id: 'rv-blocked-touch', agent: 's-rv-blocked-touch', priority: 'now', ...blocked('Deploy to staging?\n❯ 1. Yes\n  2. No', 'deploy is waiting for you') });
    await expect(page.locator('.focus-card')).toContainText('staging');
    await expect(notice(page)).toHaveText(PLAIN);
  });
});
