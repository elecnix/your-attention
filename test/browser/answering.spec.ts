import { expect, test } from '@playwright/test';
import type { Storage } from '../../src/core/storage.ts';
import type { Card, NewCard } from '../../src/core/types.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import { startInbox, type TestInbox, htmlCardFrame } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

/** Post a card whose body places the secret widget, as card_post does: the key pair stays in `secrets`. */
async function askSecret(secrets: SecretRequests, card: Omit<NewCard, 'body'> & { name: string }): Promise<string> {
  const { name, ...rest } = card;
  const sealing = await secrets.prepare(`root = Card([key])\nkey = widget secret ${JSON.stringify({ name })}`);
  const posted = await inbox.agent.post({ ...rest, body: sealing.body });
  sealing.keep(posted.id);
  return posted.id;
}

test('the person picks an option, adds a comment, and the agent receives both at once', async ({ page }) => {
  const heard = inbox.listen('s-answer');
  await inbox.agent.post({ id: 'pick', agent: 's-answer', title: 'Which storage?', text: 'SQLite or Postgres.', recommendation: 'SQLite.', options: [{ id: 'o1', label: 'SQLite' }, { id: 'o2', label: 'Postgres' }], priority: 'now' });
  await inbox.open(page);
  await expect(page.locator('.card-title')).toHaveText('Which storage?');
  await expect(page.locator('.pill.small.on')).toHaveText('Agent listening');
  // No triage extension is connected here, so the header badge says so, in grey, at dot size.
  await expect(page.locator('.triage-dot')).toHaveClass(/tone-none/);
  await expect(page.locator('.triage-mark')).toHaveAttribute('title', /^Not triaged/);
  const dot = await page.locator('.triage-dot').boundingBox();
  expect(dot?.width).toBeLessThanOrEqual(18);
  expect(dot?.height).toBeLessThanOrEqual(18);
  await page.getByText('SQLite', { exact: true }).click();
  await page.locator('textarea').fill('One file is enough.');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => heard.events.find((e) => e.type === 'answer')).toBeTruthy();
  const ev = heard.events.find((e) => e.type === 'answer');
  expect(ev?.type === 'answer' && ev.answer.values).toEqual({ choice: 'o1' });
  expect(ev?.type === 'answer' && ev.answer.comment).toBe('One file is enough.');
  await expect(page.locator('.queue')).toContainText('Outbox');
});

const store = () => (inbox.server.inbox as unknown as { store: Storage }).store;

/** Drop the ids the inbox derives at post, as a card stored before that change has none. */
function stripOptionIds(id: string): void {
  const card = store().get<Card>('cards', id)!;
  store().put('cards', id, { ...card, options: card.options?.map(({ label, description, recommended }) => ({ label, description, recommended })) });
}

/** A card whose options carry no ids: what each case picks, what the inbox stores, and the line the card shows. */
const LABEL_ONLY = [
  { id: 'labels', title: 'Ship the release?', text: 'The build is green.', recommendation: 'Go ahead.', options: [{ label: 'Leave it' }, { label: 'Go ahead' }], picks: ['Leave it'], stored: { choice: 'leave-it' }, banner: 'Leave it' },
  { id: 'recommended', title: 'Which branch?', text: 'Two branches are ready.', recommendation: 'Go ahead. The build passed.', options: [{ label: 'Stop here' }, { label: 'Go ahead', recommended: true }], picks: ['Go ahead'], stored: { choice: 'go-ahead' }, banner: 'Go ahead', tagged: true },
  { id: 'many', title: 'Which checks?', text: 'Pick any.', multiple: true, options: [{ label: 'Lint' }, { label: 'Tests' }, { label: 'Docs' }], picks: ['Lint', 'Docs'], stored: { choice: ['lint', 'docs'] }, banner: 'Lint, Docs' },
  { id: 'stored', title: 'Keep going?', options: [{ label: 'Stop' }, { label: 'Keep going' }], picks: ['Stop'], stored: { choice: 'Stop' }, banner: 'Stop', stripIds: true },
];

for (const { picks, stored, banner, tagged, stripIds, ...card } of LABEL_ONLY) {
  test(`a card whose options carry only a label keeps the pick: ${card.id}`, async ({ page }) => {
    const heard = inbox.listen(`s-${card.id}`);
    await inbox.agent.post({ ...card, agent: `s-${card.id}`, priority: 'now' });
    if (stripIds) stripOptionIds(card.id);
    await inbox.open(page);
    await expect(page.locator('.card-title')).toHaveText(card.title);
    // Exact, because the agent chip's `Agent: s-recommended` also contains the word.
    if (tagged) await expect(page.getByText('Recommended', { exact: true })).toBeVisible();
    for (const label of picks) await page.getByText(label, { exact: true }).click();
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect.poll(async () => (await inbox.state()).answers[card.id]?.values).toEqual(stored);
    const ev = heard.events.find((e) => e.type === 'answer');
    expect(ev?.type === 'answer' && ev.answer.values).toEqual(stored);
    await page.goto(`${inbox.server.url}/#card=${card.id}`);
    // The page reads a card's address when it loads, so opening the card again means loading it again.
    await page.reload();
    await expect(page.locator('.note.ok')).toContainText(`Your answer: ${banner}`);
  });
}

test('a card stored without ids keeps its label answer, and a patch of it is refused', async ({ page }) => {
  await inbox.agent.post({ id: 'patched', agent: 's-patched', title: 'Ship the release?', text: 'The build is green.', options: [{ label: 'Leave it' }, { label: 'Go ahead' }], priority: 'now' });
  stripOptionIds('patched');
  await inbox.open(page);
  await page.getByText('Go ahead', { exact: true }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.state()).answers['patched']?.values).toEqual({ choice: 'Go ahead' });
  // Open the card by its address, so the page shows it whatever the queue focuses. The page reads the address when it
  // loads, so a card it already drew needs the load again.
  await page.goto(`${inbox.server.url}/#card=patched`);
  await page.reload();
  await expect(page.locator('.focus-card .card-title')).toHaveText('Ship the release?');
  await expect(page.locator('.note.ok')).toContainText('Your answer: Go ahead');
  // The inbox refuses the patch, so the card and the answer on it stay as the person left them.
  await expect(inbox.agent.patch('patched', [{ old: 'build is', new: 'build is still' }])).rejects.toThrow(/follows: "patched"/);
  const kept = (await inbox.state()).cards.find((c) => c.id === 'patched');
  expect(kept?.text).toBe('The build is green.');
  expect(kept?.options?.map((o) => o.id)).toEqual([undefined, undefined]);
  await expect(page.locator('.note.ok')).toContainText('Your answer: Go ahead');
});

test('an empty answer is allowed', async ({ page }) => {
  await inbox.agent.post({ id: 'empty', agent: 's-empty', title: 'Anything to add?' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Anything to add?' }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await inbox.state()).answers['empty']?.comment).toBe('');
});

test('a new card joins the queue while the card on screen stays put', async ({ page }) => {
  await inbox.agent.post({ id: 'first', agent: 's-live', title: 'The card I am reading', priority: 'soon' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'The card I am reading' }).click();
  await inbox.agent.post({ id: 'urgent', agent: 's-live', title: 'An urgent card arrives', priority: 'now' });
  await expect(page.locator('.q', { hasText: 'An urgent card arrives' })).toBeVisible();
  await expect(page.locator('.q', { hasText: 'An urgent card arrives' }).locator('.new')).toHaveText('new');
  await expect(page.locator('.card-title')).toHaveText('The card I am reading');
});

test('a card the agent closes while you read it collapses to its outcome', async ({ page }) => {
  await inbox.agent.post({ id: 'closing', agent: 's-close', title: 'Still needed?', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Still needed?' }).click();
  await inbox.agent.close('closing', 'self-answered', 'Found it in the README.');
  await expect(page.locator('.closed-line')).toContainText('Found it in the README.');
  await expect(page.locator('.closed-line .tag')).toHaveText('Answered by agent');
  await expect(page.locator('.collapse')).toHaveCSS('opacity', '0');
  await page.getByRole('button', { name: 'Show card' }).click();
  await expect(page.locator('.collapse')).toHaveCSS('opacity', '1');
  await expect(page.locator('.collapse .card-title')).toHaveText('Still needed?');
  await page.getByRole('button', { name: 'Hide card' }).click();
  await expect(page.locator('.collapse')).toHaveCSS('opacity', '0');
});

test('a secret is sealed in the browser, never saved in a draft, and only the asking session opens it', async ({ page }) => {
  const secrets = new SecretRequests();
  await askSecret(secrets, { agent: 's-secret', name: 'DEMO_TOKEN', title: 'Need the demo token', priority: 'now' });
  const heard = inbox.listen('s-secret');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Need the demo token' }).click();
  await page.getByLabel('DEMO_TOKEN').fill('typed-in-the-browser');
  await page.locator('textarea').fill('The staging token.');
  const saved = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
  expect(saved).not.toContain('typed-in-the-browser');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => heard.events.find((e) => e.type === 'answer')).toBeTruthy();
  const ev = heard.events.find((e) => e.type === 'answer');
  if (ev?.type !== 'answer') throw new Error('no answer');
  expect(JSON.stringify(ev.answer)).not.toContain('typed-in-the-browser');
  expect(ev.answer.comment).toBe('The staging token.');
  expect(await secrets.receive(ev.card, ev.answer)).toMatch(/DEMO_TOKEN is available to this session/);
});

test('a dismissed card shows its secret field empty when reopened, since the value it showed is gone', async ({ page }) => {
  await askSecret(new SecretRequests(), { agent: 's-secret-dismiss', name: 'DISMISS_TOKEN', title: 'Token to drop', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Token to drop' }).click();
  await page.getByLabel('DISMISS_TOKEN').fill('typed-then-dismissed');
  await page.locator('.focus-card .openui-buttons .ib-titled').getByRole('button', { name: 'Dismiss without telling the agent' }).click();
  await page.locator('nav.queue .q.dim', { hasText: 'Token to drop' }).click();
  await expect(page.locator('.closed-line .tag')).toHaveText('Dismissed');
  const show = page.getByRole('button', { name: 'Show card' });
  if (await show.isVisible()) await show.click();
  await expect(page.getByLabel('DISMISS_TOKEN')).toHaveValue('');
});

test('a secret that cannot be sealed sends nothing, and the field says why', async ({ page }) => {
  // The inbox takes this key, an RSA key in form, but its modulus is no number Web Crypto imports.
  const bad = JSON.stringify(JSON.stringify({ kty: 'RSA', n: 'x', e: 'AQAB' }));
  await inbox.agent.post({ agent: 's-secret-bad', title: 'Key with a bad public key', priority: 'now', body: `root = Card([k])\nk = Form("k", kb, [kf])\nkb = Buttons([])\nkf = FormControl("BAD_KEY", SecretInput("BAD_KEY", ${bad}))` });
  const heard = inbox.listen('s-secret-bad');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Key with a bad public key' }).click();
  await page.getByLabel('BAD_KEY').fill('never-sent');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.getByRole('alert')).toContainText('BAD_KEY could not be sealed');
  await page.waitForTimeout(500);
  expect(heard.events.filter((e) => e.type === 'answer')).toEqual([]);
});

test('a secret typed in a field that a revision renamed is neither sealed nor sent', async ({ page }) => {
  const secrets = new SecretRequests();
  const id = await askSecret(secrets, { agent: 's-secret-rename', name: 'TOKEN', title: 'Token that gets renamed', priority: 'now' });
  const heard = inbox.listen('s-secret-rename');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Token that gets renamed' }).click();
  await page.getByLabel('TOKEN', { exact: true }).fill('typed-under-the-old-name');
  const sealing = await secrets.prepare('root = Card([key])\nkey = widget secret {"name": "TOKEN2"}');
  await inbox.agent.post({ id, agent: 's-secret-rename', title: 'Token that gets renamed', priority: 'now', body: sealing.body });
  sealing.keep(id);
  await expect(page.getByLabel('TOKEN2', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => heard.events.find((e) => e.type === 'answer')).toBeTruthy();
  const ev = heard.events.find((e) => e.type === 'answer');
  if (ev?.type !== 'answer') throw new Error('no answer');
  expect(Object.keys(ev.answer.values)).toEqual([]);
});

test('a card that delivers to no session says so in place of a secret field', async ({ page }) => {
  await askSecret(new SecretRequests(), { agent: 's-secret-nowhere', name: 'NOWHERE_TOKEN', title: 'Token for a card that only shows state', priority: 'now', deliver: 'none' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Token for a card that only shows state' }).click();
  // No stream takes this card's answer, so the field says why before the person types, and draws no input.
  await expect(page.locator('.note', { hasText: 'This card sends its answer to no session, so the inbox takes no value for this field.' })).toBeVisible();
  await expect(page.getByLabel('NOWHERE_TOKEN')).toHaveCount(0);
});

test('a closed card says no session would receive a value, and draws no secret field', async ({ page }) => {
  const id = await askSecret(new SecretRequests(), { agent: 's-secret-closed', name: 'CLOSED_TOKEN', title: 'Token for a card taken back', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Token for a card taken back' }).click();
  // The agent closes the card before the person seals anything: the close took its request back.
  await inbox.agent.close(id, 'self-answered', 'Found another way.');
  const show = page.getByRole('button', { name: 'Show card' });
  if (await show.isVisible()) await show.click();
  await expect(page.getByText('This card is closed, so the inbox takes no value for this field. Ask the agent to post the card again.')).toBeVisible();
  await expect(page.getByLabel('CLOSED_TOKEN')).toHaveCount(0);
});

test('a value typed before the agent closed the card is not sent with the answer', async ({ page }) => {
  const secrets = new SecretRequests();
  const sealing = await secrets.prepare('root = Card([key])\nkey = widget secret {"name": "LATE_TOKEN"}');
  const posted = await inbox.agent.post({ agent: 's-late-secret', title: 'Token before a close', body: sealing.body });
  sealing.keep(posted.id);
  const heard = inbox.listen('s-late-secret');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Token before a close' }).click();
  await page.getByLabel('LATE_TOKEN').fill('typed-then-closed');
  // The close takes the request back, so the value typed a moment before it goes nowhere.
  await inbox.agent.close(posted.id, 'self-answered', 'Not needed after all.');
  const show = page.getByRole('button', { name: 'Show card' });
  if (await show.isVisible()) await show.click();
  await expect(page.getByText('This card is closed, so the inbox takes no value for this field. Ask the agent to post the card again.')).toBeVisible();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => heard.events.find((e) => e.type === 'answer')).toBeTruthy();
  const ev = heard.events.find((e) => e.type === 'answer');
  if (ev?.type !== 'answer') throw new Error('no answer');
  expect(Object.keys(ev.answer.values)).toEqual([]);
});

test('a secret field sits beside the other questions of a card', async ({ page }) => {
  const secrets = new SecretRequests();
  const sealing = await secrets.prepare([
    'root = Card([intro, key, pick])',
    'intro = TextContent("This agent deploys the preview.")',
    'key = widget secret {"name": "PREVIEW_TOKEN"}',
    'pick = Form("pick", none, [where])',
    'none = Buttons([])',
    'where = FormControl("Where?", RadioGroup("where", [RadioItem("Staging", "", "staging"), RadioItem("Production", "", "prod")]))',
  ].join('\n'));
  const posted = await inbox.agent.post({ agent: 's-secret-mixed', title: 'Deploy the preview', priority: 'now', body: sealing.body });
  sealing.keep(posted.id);
  const heard = inbox.listen('s-secret-mixed');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Deploy the preview' }).click();
  await page.getByLabel('PREVIEW_TOKEN').fill('preview-token-not-real');
  await page.getByText('Staging', { exact: true }).click();
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => heard.events.find((e) => e.type === 'answer')).toBeTruthy();
  const ev = heard.events.find((e) => e.type === 'answer');
  if (ev?.type !== 'answer') throw new Error('no answer');
  expect(ev.answer.values['where']).toBe('staging');
  expect(JSON.stringify(ev.answer)).not.toContain('preview-token-not-real');
  expect(await secrets.receive(ev.card, ev.answer)).toMatch(/PREVIEW_TOKEN is available to this session/);
});

test('an HTML card stays hidden until the owner allows it, then answers from its sandbox', async ({ page }) => {
  await inbox.agent.post({ id: 'html', agent: 's-html', title: 'Pick a colour', html: "<button id=b onclick=\"yourAttention.answer({colour:'blue'},'from the frame')\">Blue</button>", priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Pick a colour' }).click();
  // The switch lives on the HTML card, not in the bar.
  await expect(page.getByLabel('Allow HTML cards')).toHaveCount(0);
  await expect(page.locator('.note.warn')).toContainText('own HTML and scripts');
  await expect(page.locator('.note.warn')).toContainText('can open a page in a new tab');
  await page.getByRole('button', { name: 'Always show HTML cards' }).click();
  expect(await page.locator('iframe.html-card').getAttribute('srcdoc')).toContain("default-src 'none'");
  const frame = await htmlCardFrame(page);
  await frame.locator('#b').click();
  // A click inside the card within five seconds of one on the page waits for the page's own activation to end.
  await expect(page.locator('.html-checking')).toHaveText('Waiting for your click to finish, so an agent cannot answer as you.');
  await expect.poll(async () => (await inbox.state()).answers['html']?.values, { timeout: 10_000 }).toEqual({ colour: 'blue' });
  await expect(page.locator('.html-checking')).toHaveCount(0);
});

test('a link in an HTML card opens in a new tab', async ({ page, context }) => {
  await context.route('https://example.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Linked page</title>' }));
  await inbox.agent.post({ id: 'html-link', agent: 's-html-link', title: 'Read the linked page', html: '<a id=l href="https://example.com/pr/12">Pull request 12</a>', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Read the linked page' }).click();
  // An earlier test may have turned HTML cards on for the whole inbox.
  const show = page.getByRole('button', { name: 'Show this card' });
  if (await show.isVisible()) await show.click();
  const opened = context.waitForEvent('page');
  await (await htmlCardFrame(page)).locator('#l').click();
  const tab = await opened;
  await tab.waitForLoadState();
  expect(tab.url()).toBe('https://example.com/pr/12');
  expect(await tab.evaluate(() => window.opener)).toBeNull();
});

test('an HTML card shows once on request, and the owner can stop showing them from the card', async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: false });
  await inbox.agent.post({ id: 'html-once', agent: 's-html-once', title: 'Pick a shape', html: '<p id=p>Square</p>', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Pick a shape' }).click();
  await page.getByRole('button', { name: 'Show this card' }).click();
  await expect(page.frameLocator('iframe.html-card').locator('#p')).toHaveText('Square');
  expect((await inbox.state() as unknown as { settings: { allowHtml: boolean } }).settings.allowHtml).toBe(false);
  await page.getByRole('button', { name: 'Always show HTML cards' }).click();
  await expect.poll(async () => (await inbox.state() as unknown as { settings: { allowHtml: boolean } }).settings.allowHtml).toBe(true);
  await page.getByRole('button', { name: 'Stop showing HTML cards' }).click();
  await expect(page.locator('.note.warn')).toContainText('own HTML and scripts');
});

test('an HTML card ends with the page comment box: Send answer collects the frame form, and the frame button keeps the comment', async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: true });
  const html = '<label><input type=radio name=size value=small> Small</label><label><input type=radio name=size value=large> Large</label>'
    + '<label><input type=checkbox name=extras value=tests> Tests</label><input name=ticket>'
    + "<button id=own onclick=\"yourAttention.answer({size:'small'},'')\">Send from the card</button>";
  await inbox.agent.post({ id: 'html-footer', agent: 's-html-footer', title: 'Footer on an HTML card', html, priority: 'now' });
  await inbox.agent.post({ id: 'html-footer-2', agent: 's-html-footer', title: 'Second HTML card', html, priority: 'now' });
  const heard = inbox.listen('s-html-footer');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Footer on an HTML card' }).click();
  const frame = await htmlCardFrame(page);
  await frame.locator('input[value=large]').check();
  await frame.locator('input[value=tests]').check();
  await frame.locator('input[name=ticket]').fill('T-9');
  await page.locator('.html-answer textarea').fill('Large, with tests.');
  await page.locator('.html-answer').getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => heard.events.filter((e) => e.type === 'answer').length).toBe(1);
  const first = heard.events.find((e) => e.type === 'answer');
  expect(first?.type === 'answer' && [first.answer.values, first.answer.comment]).toEqual([{ size: 'large', extras: ['tests'], ticket: 'T-9' }, 'Large, with tests.']);
  await page.locator('.q', { hasText: 'Second HTML card' }).click();
  await page.locator('.html-answer textarea').fill('Sent from inside.');
  await (await htmlCardFrame(page)).locator('#own').click();
  await expect.poll(() => heard.events.filter((e) => e.type === 'answer').length, { timeout: 10_000 }).toBe(2);
  const second = heard.events.filter((e) => e.type === 'answer')[1];
  expect(second?.type === 'answer' && [second.answer.values, second.answer.comment]).toEqual([{ size: 'small' }, 'Sent from inside.']);
});

test('a revision of the HTML card you are commenting on keeps your comment and its focus', async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: true });
  await inbox.agent.post({ id: 'html-rev', agent: 's-html-rev', title: 'Revised HTML card', html: '<p>First version</p>', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Revised HTML card' }).click();
  const box = page.locator('.html-answer textarea');
  await box.click();
  await page.keyboard.type('half of my');
  await inbox.agent.post({ id: 'html-rev', agent: 's-html-rev', title: 'Revised HTML card', html: '<p>Second version</p>', priority: 'now' });
  await expect(page.frameLocator('iframe.html-card').locator('p')).toHaveText('Second version');
  await page.keyboard.type(' comment');
  await expect(box).toHaveValue('half of my comment');
});

test('an HTML card takes the app font, text size and weights, whatever its own styles say', async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: true });
  const html = '<style>body{font:12px Arial;color:#ff0000}.why{font-size:10px}b{font-weight:900}</style>'
    + '<p id=p>Plain é → <b id=b>bold</b></p><div class=why id=why>Small print</div><code id=code>npm test</code>';
  await inbox.agent.post({ id: 'html-theme', agent: 's-html-theme', title: 'Styled by its agent', html, priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Styled by its agent' }).click();
  const app = await page.locator('.focus-card .card-title').evaluate(() => {
    const s = getComputedStyle(document.body);
    const muted = document.createElement('div');
    muted.style.color = 'var(--body-text)';
    document.body.append(muted);
    const color = getComputedStyle(muted).color;
    muted.remove();
    return { family: s.fontFamily, size: s.fontSize, color, ink: s.color };
  });
  const frame = page.frameLocator('iframe.html-card');
  const style = (sel: string) => frame.locator(sel).evaluate((el) => { const s = getComputedStyle(el); return { family: s.fontFamily, size: s.fontSize, weight: s.fontWeight, color: s.color }; });
  const p = await style('#p');
  expect(p.family).toBe(app.family);
  expect(p.size).toBe(app.size);
  expect(p.color).toBe(app.color);
  expect((await style('#why')).size).toBe(app.size);
  expect((await style('#b')).weight).toBe('200');
  // The frame reaches no network, so it holds the font: the faces it uses have loaded, arrows included.
  await expect.poll(() => frame.locator('body').evaluate(() => document.fonts.check('200 16px "IBM Plex Sans"', 'é→') && [...document.fonts].some((f) => f.status === 'loaded'))).toBe(true);
  expect((await style('#b')).color).toBe(app.ink);
  expect((await style('#code')).family).toMatch(/^"JetBrains Mono"/);
  await expect.poll(() => frame.locator('body').evaluate(() => [...document.fonts].some((f) => f.family.includes('JetBrains Mono') && f.status === 'loaded'))).toBe(true);
});

test('an HTML card holds the code font only when it has code, and a symbols file only when it uses a symbol', async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: true });
  const cards = {
    'No symbol, déjà vu': ['<p>déjà vu</p>', 1],
    'A symbol as an entity': ['<p>&rarr;</p>', 2],
    'A symbol as a CSS escape': ['<style>p::after{content:"\\002192"}</style><p>Next</p>', 2],
    'A symbol as a script escape': ['<p></p><script>document.querySelector("p").textContent="\\u2192a"</script>', 2],
    'A symbol as a long script escape': ['<p></p><script>document.querySelector("p").textContent="\\u{2264}"</script>', 2],
    'Code with no symbol': ['<p>Run <code>npm test</code></p>', 2],
    'Code with a symbol': ['<pre>a → b</pre>', 4],
    'Code a script makes': ['<p></p><script>document.querySelector("p").append(document.createElement("code"))</script>', 2],
    'The word code alone': ['<p>The code &lt;code&gt; is a tag</p>', 1],
  } as const;
  for (const [title, [html]] of Object.entries(cards)) await inbox.agent.post({ agent: 's-symbols', title, html, priority: 'now' });
  await inbox.open(page);
  for (const [title, [, faces]] of Object.entries(cards)) {
    await page.locator('.q', { hasText: title }).filter({ hasText: new RegExp(`${title}(?! )`) }).first().click();
    await expect(page.locator('.focus-card .card-title')).toHaveText(title);
    await expect.poll(() => page.frameLocator('iframe.html-card').locator('body').evaluate(() => [...document.fonts].filter((f) => !f.family.includes('Fallback')).length), title).toBe(faces);
  }
});

test('an HTML card holds the symbols file only when it uses a symbol, however the card writes it', async ({ page }) => {
  await inbox.server.inbox.setSettings({ allowHtml: true });
  const cards = {
    'No symbol, déjà vu': ['<p>déjà vu</p>', 1],
    'A symbol as an entity': ['<p>&rarr;</p>', 2],
    'A symbol as a CSS escape': ['<style>p::after{content:"\\002192"}</style><p>Next</p>', 2],
    'A symbol as a script escape': ['<p></p><script>document.querySelector("p").textContent="\\u2192a"</script>', 2],
    'A symbol as a long script escape': ['<p></p><script>document.querySelector("p").textContent="\\u{2264}"</script>', 2],
  } as const;
  for (const [title, [html]] of Object.entries(cards)) await inbox.agent.post({ agent: 's-symbols', title, html, priority: 'now' });
  await inbox.open(page);
  for (const [title, [, faces]] of Object.entries(cards)) {
    await page.locator('.q', { hasText: title }).filter({ hasText: new RegExp(`${title}(?! )`) }).first().click();
    await expect(page.locator('.focus-card .card-title')).toHaveText(title);
    await expect.poll(() => page.frameLocator('iframe.html-card').locator('body').evaluate(() => document.fonts.size), title).toBe(faces);
  }
});

test('Command or Control with Enter in the comment box sends the answer, and Shift with Enter adds a line', async ({ page }) => {
  await inbox.agent.post({ id: 'enter-send', agent: 's-enter', title: 'Send with the keyboard', priority: 'now' });
  const ev = inbox.listen('s-enter');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Send with the keyboard' }).click();
  const box = page.locator('.focus-card textarea').last();
  await box.fill('first line');
  await box.press('Shift+Enter');
  await box.pressSequentially('second line');
  expect(ev.events.find((e) => e.type === 'answer')).toBeUndefined();
  await box.press(process.platform === 'darwin' ? 'Meta+Enter' : 'Control+Enter');
  await expect.poll(() => ev.events.find((e) => e.type === 'answer')?.type).toBe('answer');
  const a = ev.events.find((e) => e.type === 'answer');
  expect(a?.type === 'answer' && a.answer.comment).toBe('first line\nsecond line');
});

test('an option shows its explanation inside its box, and a click on the explanation picks it', async ({ page }) => {
  await inbox.agent.post({ id: 'opt-detail', agent: 's-opt', title: 'Close both?', priority: 'now',
    options: [{ id: 'o1', label: 'Close both', description: 'I close **#2671** and cancel the ticket.' }, { id: 'o2', label: 'Keep #2671', description: 'It stays a draft.' }] });
  const ev = inbox.listen('s-opt');
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Close both?' }).click();
  const box = page.locator('.focus-card .openui-option-card', { hasText: 'Close both' });
  await expect(box.locator('strong', { hasText: '#2671' })).toBeVisible();
  await box.getByText('cancel the ticket', { exact: false }).click();
  await expect(box).toHaveAttribute('aria-checked', 'true');
  await page.locator('.focus-card').getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => ev.events.find((e) => e.type === 'answer')?.type).toBe('answer');
  const a = ev.events.find((e) => e.type === 'answer');
  expect(a?.type === 'answer' && a.answer.values['choice']).toBe('o1');
});

test('a secret request reads its text as Markdown, as every other card does', async ({ page }) => {
  await askSecret(new SecretRequests(), { agent: 's-secret-md', name: 'API_KEY', title: 'Paste the key', priority: 'now',
    text: 'Use the **production** key.\n\nWith it, I will:\n1. Create the secret.\n2. Set `KEY_ARN`.' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Paste the key' }).click();
  const card = page.locator('.focus-card');
  await expect(card.locator('strong', { hasText: 'production' })).toBeVisible();
  await expect(card.locator('ol li')).toHaveCount(2);
  await expect(card.locator('code', { hasText: 'KEY_ARN' })).toBeVisible();
  await expect(card.locator('h2', { hasText: 'Paste the key' })).toHaveCount(1);
});

test('a secret field shows a key icon at its left, before the typed value', async ({ page }) => {
  await askSecret(new SecretRequests(), { agent: 's-key-icon', name: 'KEY_ICON_TOKEN', title: 'Key icon secret', priority: 'now' });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Key icon secret' }).click();
  const icon = page.locator('.secret .secret-field svg.key-icon');
  await expect(icon).toBeVisible();
  const input = page.locator('.secret .secret-field input[type=password]');
  const [i, f, pad] = await Promise.all([
    icon.evaluate((el) => el.getBoundingClientRect().toJSON()),
    input.evaluate((el) => el.getBoundingClientRect().toJSON()),
    input.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft)),
  ]);
  // The icon sits inside the field's left edge, and the typed value starts after it.
  expect(i.left).toBeGreaterThanOrEqual(f.left);
  expect(i.right).toBeLessThanOrEqual(f.left + pad);
  expect(i.top).toBeGreaterThanOrEqual(f.top);
  expect(i.bottom).toBeLessThanOrEqual(f.bottom);
  // A click on the icon lands on the field under it.
  await page.mouse.click((i.left + i.right) / 2, (i.top + i.bottom) / 2);
  await expect(input).toBeFocused();
});
