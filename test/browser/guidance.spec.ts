// The card that asks the person to approve new card guidance: the proposal as a diff against the current guidance,
// and the comment that goes with the answer to the agent that proposed the text.
import { expect, test } from '@playwright/test';
import type { Storage } from '../../src/core/storage.ts';
import { herdrStandIn } from './herdr.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
// A stand-in for herdr that records each command it gets, so a click on a row's chip shows the pane it focused.
let herdr: ReturnType<typeof herdrStandIn>;
const focused = (): string[] => herdr.focused();
test.beforeAll(() => { herdr = herdrStandIn(); });
test.beforeEach(async () => {
  herdr.reset();
  inbox = await startInbox();
});
test.afterEach(async () => { await inbox.close(); });

/** Store the guidance the way an older inbox did, with the widget catalog inside its text. Call it before the first read. */
function seedStoredGuidance(text: string, version: number): void {
  const store = (inbox.server.inbox as unknown as { store: Storage }).store;
  store.put('meta', 'guidance', { text, version, at: 0 });
}

/** The current guidance with one word changed on its first line of three words or more, and one line added at the end. */
async function proposal(): Promise<{ edited: string; word: string; added: string; text: string; same: number }> {
  const lines = (await inbox.agent.guidance()).text.split('\n');
  const at = lines.findIndex((l) => l.split(' ').length >= 3);
  if (at < 0) throw new Error('these tests edit a word in a guidance line of three words or more, and the default guidance has none');
  const words = lines[at]!.split(' ');
  words[1] = 'Xyzzy';
  const edited = words.join(' ');
  const added = 'Attach a screenshot to every UI card.';
  const next = [...lines];
  next[at] = edited;
  return { edited, word: 'Xyzzy', added, text: [...next, added].join('\n'), same: lines.length - 1 };
}

test('a guidance card shows one added line, one changed line with its word marked, and hides the unchanged lines', async ({ page }) => {
  const p = await proposal();
  await inbox.agent.proposeGuidance(p.text, { message: 'Adds a rule the last four cards needed.', agent: 's-guide' });
  await inbox.open(page);
  await expect(page.locator('.card-title')).toHaveText('Send new card guidance to agents?');
  const diff = page.locator('.guidance-diff');
  await expect(diff.locator('.del')).toHaveCount(1);
  await expect(diff.locator('.add')).toHaveCount(2);
  await expect(diff.locator('.add mark')).toHaveText([p.word]);
  await expect(diff.locator('.del mark')).toHaveCount(1);
  await expect(diff.locator('.add').nth(0)).toContainText(p.edited);
  await expect(diff.locator('.add').nth(1)).toHaveText(`+ ${p.added}`);
  await expect(diff.locator('.same')).toHaveCount(0);
  await page.getByRole('button', { name: /Show the full text/ }).click();
  await expect(diff.locator('.same')).toHaveCount(p.same);
});

test('a stored text that carried the widget catalog approves an added paragraph with nothing removed', async ({ page }) => {
  // The person reported an approval card that listed the whole widget catalog as lines to delete. The catalog is not
  // guidance, so the card compares the two texts alone and shows the paragraph the proposal adds.
  const catalog = inbox.server.inbox.widgetCatalog();
  const text = 'Lead with the goal.';
  seedStoredGuidance(`${text}\n\n${catalog}`, 9);
  await inbox.agent.proposeGuidance(`${text}\n\nSay which files changed.`, { message: 'Adds the rule the last four cards needed.', agent: 's-guide' });
  await inbox.open(page);
  await expect(page.locator('.card-title')).toHaveText('Send new card guidance to agents?');
  const diff = page.locator('.guidance-diff');
  await expect(diff.locator('.del')).toHaveCount(0);
  await expect(diff.locator('.add').last()).toContainText('Say which files changed.');
});

test('a comment and Reject go to the agent that proposed the guidance', async ({ page }) => {
  const heard = inbox.listen('s-guide');
  const p = await proposal();
  const card = await inbox.agent.proposeGuidance(p.text, { message: 'Adds a rule the last four cards needed.', agent: 's-guide' });
  await inbox.open(page);
  await expect(page.locator('.card-title')).toHaveText('Send new card guidance to agents?');
  await page.getByLabel('Comment').fill('Name the widget instead of the screenshot.');
  await page.getByRole('button', { name: 'Reject' }).click();
  await expect.poll(() => heard.events.find((e) => e.type === 'answer')).toBeTruthy();
  const ev = heard.events.find((e) => e.type === 'answer');
  expect(ev?.type === 'answer' && ev.card.id).toBe(card.id);
  expect(ev?.type === 'answer' && ev.answer.values['choice']).toBe('reject');
  expect(ev?.type === 'answer' && ev.answer.comment).toBe('Name the widget instead of the screenshot.');
  expect((await inbox.agent.guidance()).text).not.toContain(p.added);
});

test('a guidance answer that fails keeps the comment and says why', async ({ page }) => {
  const p = await proposal();
  await inbox.agent.proposeGuidance(p.text, { message: 'Adds a rule the last four cards needed.', agent: 's-guide' });
  await inbox.open(page);
  await page.route('**/v1/cards/*/answer', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'the inbox is restarting' }) }));
  await page.getByLabel('Comment').fill('Keep this comment.');
  await page.getByRole('button', { name: 'Reject' }).click();
  await expect(page.locator('.broadcast .note.warn')).toContainText('the inbox is restarting');
  await expect(page.getByLabel('Comment')).toHaveValue('Keep this comment.');
  await expect(page.locator('.card-title')).toHaveText('Send new card guidance to agents?');
});

test('a proposal that matches the current guidance says so', async ({ page }) => {
  await inbox.agent.proposeGuidance((await inbox.agent.guidance()).text, { message: 'Adds a rule the last four cards needed.', agent: 's-guide' });
  await inbox.open(page);
  await expect(page.locator('.guidance-diff')).toContainText('The proposal matches the current guidance.');
});

test('the card lists only the agents online now, all ticked, out of many that connected once', async ({ page }) => {
  const gone = Array.from({ length: 30 }, (_, i) => inbox.listen(`s-gone-${i}`));
  const presence = async () => ((await inbox.state()) as unknown as { presence: Record<string, { online: boolean }> }).presence;
  await expect.poll(async () => Object.keys(await presence()).filter((a) => a.startsWith('s-gone-')).length).toBe(30);
  for (const g of gone) g.stop();
  await expect.poll(async () => Object.entries(await presence()).filter(([a, p]) => a.startsWith('s-gone-') && p.online).length, { timeout: 10_000 }).toBe(0);
  const online = ['s-on-1', 's-on-2', 's-on-3'].map((a) => inbox.listen(a));
  await expect.poll(async () => Object.entries(await presence()).filter(([a, p]) => a.startsWith('s-on-') && p.online).length).toBe(3);
  const card = await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule the last four cards needed.', agent: 's-on-1' });
  const stored = (await inbox.state()).cards.find((c) => c.id === card.id);
  expect(stored?.broadcast?.agents).toBeUndefined();
  expect(JSON.stringify(stored)).not.toContain('s-gone-');
  await inbox.open(page);
  const agents = page.locator('.broadcast .agents');
  await expect(agents.locator('legend')).toHaveText('Send to 3 online agents');
  await expect(agents.locator('.agent input[type=checkbox]')).toHaveCount(3);
  await expect(agents.locator('.agent input[type=checkbox]:checked')).toHaveCount(3);
  await expect(agents).toContainText("Offline agents aren't listed, unless you unticked one. With all agents ticked, an offline agent gets the update with its next message.");
  await expect(agents).not.toContainText('s-gone-');
  // The proposing agent's message says why, above the diff.
  await expect(page.locator('.broadcast .broadcast-message')).toHaveText('Adds a rule the last four cards needed.');
  online[2]!.stop();
  await expect(agents.locator('legend')).toHaveText('Send to 2 online agents', { timeout: 10_000 });
  await page.getByRole('button', { name: 'Approve and send' }).click();
  // Every listed agent stayed ticked, so the answer names none and covers everyone the inbox knows.
  await expect.poll(async () => (await inbox.state()).answers[card.id]).toBeTruthy();
  expect((await inbox.state()).answers[card.id]?.values['agents']).toBeUndefined();
});

test('unticking one agent sends the ticked ones, so an offline agent is not queued for', async ({ page }) => {
  const live = ['s-t-1', 's-t-2'].map((a) => inbox.listen(a));
  const presence = async () => ((await inbox.state()) as unknown as { presence: Record<string, { online: boolean }> }).presence;
  await expect.poll(async () => Object.entries(await presence()).filter(([a, p]) => a.startsWith('s-t-') && p.online).length).toBe(2);
  const card = await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule.', agent: 's-t-1' });
  await inbox.open(page);
  await page.locator('.broadcast .agent', { hasText: 's-t-2' }).locator('input[type=checkbox]').uncheck();
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await expect.poll(async () => (await inbox.state()).answers[card.id]?.values['agents']).toEqual(['s-t-1']);
  live.forEach((l) => l.stop());
});

test('an agent unticked and then offline stays listed, unticked and marked offline, and the answer excludes it', async ({ page }) => {
  const live = ['s-u-1', 's-u-2'].map((a) => inbox.listen(a));
  const presence = async () => ((await inbox.state()) as unknown as { presence: Record<string, { online: boolean }> }).presence;
  await expect.poll(async () => Object.entries(await presence()).filter(([a, p]) => a.startsWith('s-u-') && p.online).length).toBe(2);
  const card = await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule.', agent: 's-u-1' });
  await inbox.open(page);
  const row = page.locator('.broadcast .agent', { hasText: 's-u-2' });
  await row.locator('input[type=checkbox]').uncheck();
  live[1]!.stop();
  await expect.poll(async () => (await presence())['s-u-2']?.online).toBe(false);
  await expect(row).toContainText('(offline)');
  await expect(row.locator('input[type=checkbox]')).not.toBeChecked();
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await expect.poll(async () => (await inbox.state()).answers[card.id]?.values['agents']).toEqual(['s-u-1']);
  live[0]!.stop();
});

test('unticking every agent, then taking one offline, keeps its row listed as offline', async ({ page }) => {
  const live = ['s-v-1', 's-v-2'].map((a) => inbox.listen(a));
  const presence = async () => ((await inbox.state()) as unknown as { presence: Record<string, { online: boolean }> }).presence;
  await expect.poll(async () => Object.entries(await presence()).filter(([a, p]) => a.startsWith('s-v-') && p.online).length).toBe(2);
  const card = await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule.', agent: 's-v-1' });
  await inbox.open(page);
  await page.locator('.broadcast .agent', { hasText: 's-v-1' }).locator('input[type=checkbox]').uncheck();
  await page.locator('.broadcast .agent', { hasText: 's-v-2' }).locator('input[type=checkbox]').uncheck();
  live[1]!.stop();
  await expect.poll(async () => (await presence())['s-v-2']?.online).toBe(false);
  const row = page.locator('.broadcast .agent', { hasText: 's-v-2' });
  await expect(row).toContainText('(offline)');
  await expect(row.locator('input[type=checkbox]')).not.toBeChecked();
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await expect.poll(async () => (await inbox.state()).answers[card.id]?.values['agents']).toEqual([]);
  live[0]!.stop();
});

test('a re-ticked offline agent is still listed and named in the answer after the next render', async ({ page }) => {
  const live = ['s-r-a', 's-r-b', 's-r-c'].map((a) => inbox.listen(a));
  const presence = async () => ((await inbox.state()) as unknown as { presence: Record<string, { online: boolean }> }).presence;
  await expect.poll(async () => Object.entries(await presence()).filter(([a, p]) => a.startsWith('s-r-') && p.online).length).toBe(3);
  const card = await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule.', agent: 's-r-c' });
  await inbox.open(page);
  const row = (a: string) => page.locator('.broadcast .agent', { hasText: a });
  await row('s-r-a').locator('input[type=checkbox]').uncheck();
  await row('s-r-b').locator('input[type=checkbox]').uncheck();
  live[0]!.stop();
  await expect(row('s-r-a')).toContainText('(offline)');
  await row('s-r-a').locator('input[type=checkbox]').check();
  await page.getByLabel('Wake idle sessions to send this now').check();
  await expect(row('s-r-a')).toContainText('(offline)');
  await expect(row('s-r-a').locator('input[type=checkbox]')).toBeChecked();
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await expect.poll(async () => ((await inbox.state()).answers[card.id]?.values['agents'] as string[] | undefined)?.slice().sort()).toEqual(['s-r-a', 's-r-c']);
  live[1]!.stop();
  live[2]!.stop();
});

test('one checkbox sets whether the update wakes idle sessions: unchecked by default, and its label says what unchecked means', async ({ page }) => {
  inbox.listen('s-wake');
  const presence = async () => ((await inbox.state()) as unknown as { presence: Record<string, { online: boolean }> }).presence;
  await expect.poll(async () => presence().then((p) => p['s-wake']?.online)).toBe(true);
  const first = await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule.', agent: 's-wake' });
  await inbox.open(page);
  const wake = page.getByLabel('Wake idle sessions to send this now');
  await expect(wake).not.toBeChecked();
  await expect(page.locator('.broadcast')).toContainText("Unticked, each agent gets the update with its next answer or card. Ticked, every agent you picked gets it now.");
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await expect.poll(async () => (await inbox.state()).answers[first.id]?.values['wake']).toBe(false);
  const second = await inbox.agent.proposeGuidance('Always attach two screenshots.', { message: 'Adds a stronger rule.', agent: 's-wake' });
  await inbox.open(page);
  await page.getByLabel('Wake idle sessions to send this now').check();
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await expect.poll(async () => (await inbox.state()).answers[second.id]?.values['wake']).toBe(true);
});

test('one toggle unticks every agent, a newcomer joins unticked, and the toggle shows a partial pick', async ({ page }) => {
  const presence = async () => ((await inbox.state()) as unknown as { presence: Record<string, { online: boolean }> }).presence;
  ['s-a', 's-b', 's-c'].map((a) => inbox.listen(a));
  await expect.poll(async () => Object.entries(await presence()).filter(([a, p]) => /^s-[abc]$/.test(a) && p.online).length).toBe(3);
  const card = await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule the last four cards needed.', agent: 's-a' });
  await inbox.open(page);
  const agents = page.locator('.broadcast .agents');
  const all = agents.getByRole('checkbox', { name: 'All agents' });
  await expect(all).toBeChecked();
  // The box heads the list, heavier than the agent rows under it.
  expect(Number(await agents.locator('.all').evaluate((e) => getComputedStyle(e).fontWeight))).toBeGreaterThanOrEqual(600);
  await all.uncheck();
  await expect(agents.locator('.agent input[type=checkbox]:checked')).toHaveCount(0);
  // An agent that comes online after the person unticked them all joins unticked too.
  inbox.listen('s-d');
  await expect(agents.locator('.agent input[type=checkbox]')).toHaveCount(4, { timeout: 10_000 });
  await expect(agents.locator('.agent input[type=checkbox]:checked')).toHaveCount(0);
  await agents.locator('.agent', { hasText: 's-b' }).locator('input').check();
  expect(await all.evaluate((e) => (e as HTMLInputElement).indeterminate)).toBe(true);
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await expect.poll(async () => (await inbox.state()).answers[card.id]?.values['agents']).toEqual(['s-b']);
});

test('unticking every agent by hand also makes a newcomer join unticked', async ({ page }) => {
  const presence = async () => ((await inbox.state()) as unknown as { presence: Record<string, { online: boolean }> }).presence;
  ['s-x', 's-y'].map((a) => inbox.listen(a));
  await expect.poll(async () => Object.entries(await presence()).filter(([a, p]) => /^s-[xy]$/.test(a) && p.online).length).toBe(2);
  const card = await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule the last four cards needed.', agent: 's-x' });
  await inbox.open(page);
  const agents = page.locator('.broadcast .agents');
  await agents.locator('.agent', { hasText: 's-x' }).locator('input').uncheck();
  await agents.locator('.agent', { hasText: 's-y' }).locator('input').uncheck();
  inbox.listen('s-z');
  await expect(agents.locator('.agent input[type=checkbox]')).toHaveCount(3, { timeout: 10_000 });
  await expect(agents.locator('.agent input[type=checkbox]:checked')).toHaveCount(0);
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await expect.poll(async () => (await inbox.state()).answers[card.id]?.values['agents']).toEqual([]);
});

/** How many agents with that prefix the inbox holds online now. */
async function onlineCount(prefix: string): Promise<number> {
  const presence = ((await inbox.state()) as unknown as { presence: Record<string, { online: boolean }> }).presence;
  return Object.entries(presence).filter(([a, p]) => a.startsWith(prefix) && p.online).length;
}

test('a row shows the name its connection reported, for a session with no card in the state', async ({ page }) => {
  inbox.listen('claude:no-card', { harness: 'claude-code', session: 'no-card', name: 'Rename the retry flag' });
  await expect.poll(() => onlineCount('claude:no-card')).toBe(1);
  await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule the last four cards needed.', agent: 's-guide' });
  await inbox.open(page);
  const row = page.locator('.broadcast .agents .agent');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Rename the retry flag');
  // Nothing of that session is in the state but its presence row, so the name can only come from the connection.
  expect((await inbox.state()).cards.filter((c) => c.agent === 'claude:no-card')).toEqual([]);
});

test('a row for a session in a herdr pane shows the chip, and the chip opens that pane', async ({ page }) => {
  inbox.listen('claude:pane', { harness: 'claude-code', session: 'pane', name: 'Ship the release', herdrPane: 'w7:p2' });
  await expect.poll(() => onlineCount('claude:pane')).toBe(1);
  await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule the last four cards needed.', agent: 's-guide' });
  await inbox.open(page);
  const row = page.locator('.broadcast .agents .agent');
  await expect(row).toContainText('Ship the release');
  const chip = row.locator('a.session-link');
  await expect(chip).toHaveAttribute('href', 'https://herdr.invalid/v1/pane/w7:p2');
  // The chip sits beside the box rather than inside its label, so a click opens the pane and leaves the tick alone.
  await row.locator('input[type=checkbox]').uncheck();
  await chip.click();
  // herdr focuses a pane through its agent, as a session link to a pane does.
  await expect.poll(focused).toEqual(['agent focus w7:p2']);
  await expect(row.locator('input[type=checkbox]')).not.toBeChecked();
});

test("a row falls back to the newest card's name, and then to the agent id", async ({ page }) => {
  inbox.listen('claude:with-card');
  inbox.listen('claude:bare');
  await expect.poll(() => onlineCount('claude:')).toBe(2);
  await inbox.agent.post({ id: 'older', agent: 'claude:with-card', title: 'An earlier card', origin: { name: 'The older name' } });
  await inbox.agent.post({ id: 'newer', agent: 'claude:with-card', title: 'A later card', origin: { name: 'The newest name' } });
  await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule the last four cards needed.', agent: 's-guide' });
  await inbox.open(page);
  const agents = page.locator('.broadcast .agents');
  await expect(agents.locator('.agent', { hasText: 'The newest name' })).toHaveCount(1);
  await expect(agents).not.toContainText('The older name');
  // The session that reported no name and posted no card shows its id, as it always did.
  await expect(agents.locator('.agent', { hasText: 'claude:bare' })).toHaveCount(1);
  await expect(agents.locator('.agent a.session-link')).toHaveCount(0);
});

test('a guidance card names the agent that proposed it and its session, and opens that session in herdr', async ({ page }) => {
  // The person read "Agent: system" on a proposal, with nothing to say which session sent it.
  const origin = { harness: 'claude-code', session: 'fix', name: 'Fix the guidance', host: 'laptop', cwd: '/src/app', herdrPane: 'w4:p1', herdrWorkspace: 'app', herdrTab: 'fixes' };
  const first = (await inbox.agent.guidance()).text.split('\n')[0]!;
  await inbox.agent.proposeGuidance([{ old: first, new: `${first}\nAttach a screenshot to every UI card.` }], { message: 'Adds the screenshot rule.', agent: 's-guide', origin });
  await inbox.open(page);
  await expect(page.locator('.card-title')).toHaveText('Send new card guidance to agents?');
  await expect(page.locator('.tag.agent')).toHaveText('Agent: Fix the guidance');
  // The card names the session once: the chip carries its name, and the quiet line under it says where that session
  // runs. Exact strings, because the chip already named the session: a repeat on this line is the defect.
  await expect(page.locator('.focus-card .from')).toHaveCount(0);
  const where = page.locator('.focus-card .origin');
  await expect(where.locator('.item')).toHaveText(['claude-code', 'laptop', '/src/app', 'herdr: workspace app › tab fixes']);
  await page.locator('.focus-card .card-actions').getByRole('button', { name: 'Open session' }).click();
  await expect.poll(focused).toEqual(['agent focus w4:p1']);
  // The edit shows as one added line, with the rest of the guidance unchanged.
  const diff = page.locator('.guidance-diff');
  await expect(diff.locator('.del')).toHaveCount(0);
  await expect(diff.locator('.add')).toHaveText(['+ Attach a screenshot to every UI card.']);
  await expect(page.locator('.broadcast .note').first()).toContainText('The agent proposes one edit.');
});

test('an edit whose passage another approval removed says so, and approving it changes nothing', async ({ page }) => {
  const first = (await inbox.agent.guidance()).text.split('\n')[0]!;
  const a = await inbox.agent.proposeGuidance([{ old: first, new: 'Lead with the goal.' }], { message: 'Shorter.', agent: 's-a' });
  const b = await inbox.agent.proposeGuidance([{ old: first, new: 'Lead with the question.' }], { message: 'Clearer.', agent: 's-b' });
  await inbox.server.inbox.answer(a.id, { values: { choice: 'approve' } });
  const version = (await inbox.agent.guidance()).version;
  await inbox.open(page);
  await expect(page.locator('.card-title')).toHaveText('Send new card guidance to agents?');
  await expect(page.locator('.broadcast .note.warn')).toContainText('This proposal no longer applies');
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await expect.poll(async () => (await inbox.state()).cards.find((c) => c.id === b.id)?.closed?.outcome).toMatch(/^Not applied: edit 1/);
  expect((await inbox.agent.guidance()).version).toBe(version);
});

test('the card labels each agent with its session name and its handle', async ({ page }) => {
  const live = inbox.listen('claude:s-mate', { harness: 'claude-code', session: 's-mate', name: 'First Mate', handle: 'cc-rustic-lark-57' });
  await expect.poll(() => inbox.server.inbox.isOnline('claude:s-mate')).toBe(true);
  await inbox.agent.proposeGuidance('Always attach a screenshot.', { message: 'Adds a rule.', agent: 'claude:s-mate' });
  await inbox.open(page);
  await expect(page.locator('.broadcast .agents .agent label').filter({ hasText: 'First Mate (cc-rustic-lark-57)' })).toHaveCount(1);
  live.stop();
});

test('a release card lists only the changed passages, and approving applies them', async ({ page }) => {
  const current = (await inbox.agent.guidance()).text;
  const before = 'Write each card so the person can answer it without opening the session.';
  const lines = current.split('\n').filter((l) => !l.startsWith("The page draws the card's title"));
  seedStoredGuidance(lines.join('\n'), 11);
  // What a restart does on a release with a changed default.
  (inbox.server.inbox as unknown as { proposeReleaseGuidance(): void }).proposeReleaseGuidance();
  await inbox.open(page);
  const release = page.locator('.broadcast .release');
  await expect(release).toHaveCount(1);
  await expect(release.locator('h4')).toHaveText('Version 11');
  await expect(release.locator('.passage-old')).toHaveText(before);
  // The new text reads in the card's own text colour, at full size.
  await expect(release.locator('.passage-new')).toHaveCSS('color', await page.locator('.card-title').evaluate((el) => getComputedStyle(el).color));
  await expect(release.locator('.passage-new')).toContainText("The page draws the card's title above its text");
  await expect(page.locator('.broadcast')).not.toContainText(lines[0]!);
  await expect(page.locator('.guidance-diff')).toHaveCount(0);
  await page.getByRole('button', { name: 'Approve and send' }).click();
  await expect.poll(async () => (await inbox.agent.guidance()).text).toBe(current);
});
