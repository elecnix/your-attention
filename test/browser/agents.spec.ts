// The Agents section at the foot of the queue: the agents an inbox knows, open by default, with the search, and the
// dot, the send, the pane and the pin each one-line row carries. Expanded with an empty search it lists the agents online now, and the search reads every
// agent, offline ones included. The panel that hid the list behind a dialog is gone, so these tests read the column.
import { expect, test, type Locator, type Page } from '@playwright/test';
import { cardEvents } from '../unit/fixture.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeEach(async () => { inbox = await startInbox(); });
test.afterEach(async () => { await inbox.close(); });

/** The section's heading, its fold, the rows it holds and the field that filters them. */
const section = (page: Page) => page.locator('.queue .all-agents');
const fold = (page: Page) => section(page).locator('h2 .fold');
const rows = (page: Page) => section(page).locator('.agent-row');
const row = (page: Page, name: string) => rows(page).filter({ hasText: name });
const search = (page: Page) => section(page).getByRole('searchbox', { name: 'Search the agents' });
const message = (page: Page) => section(page).getByRole('textbox', { name: 'Message', exact: true });
/** The dot of a row, whose tip says what presence reports: connected now, or when the inbox last saw the agent. */
const dot = (page: Page, name: string) => row(page, name).locator('.agent-dot');

/** The section, which opens by default on a device that never folded it. */
async function expand(page: Page): Promise<Locator> {
  await inbox.open(page);
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
  return section(page);
}

test('says Agents on its line, opens on the agents that are online now, and finds an offline one through the search', async ({ page }) => {
  // Many agents, few of them connected: a card from each session names it, and two sessions hold a connection open.
  await inbox.agent.post({ agent: 'claude:s1', title: 'Deploy the preview?', origin: { harness: 'claude-code', name: 'storage', cwd: '/home/nicolas/Source/acme/api' } });
  await inbox.agent.post({ agent: 'pi:away', title: 'Which region first?', origin: { harness: 'pi', name: 'release' } });
  await inbox.agent.post({ agent: 'cli:nightly', title: 'The nightly finished.', origin: { harness: 'cli', name: 'nightly' } });
  const live = inbox.listen('claude:s1');
  const stream = inbox.listen('pi:solo');
  await expect.poll(() => inbox.server.inbox.isOnline('claude:s1')).toBe(true);
  await expect.poll(() => inbox.server.inbox.isOnline('pi:solo')).toBe(true);
  await inbox.open(page);

  // Open by default, below the cards: the column shows the section's name and its rows.
  await expect(fold(page)).toBeVisible();
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(section(page)).toContainText('Agents');
  await expect(section(page)).not.toContainText('All agents');
  await expect(page.locator('.queue .q', { hasText: 'Deploy the preview?' })).toBeVisible();

  // Only the connected sessions, each exactly once: the cards of the agents away leave no row.
  await expect(rows(page)).toHaveCount(2);
  const ids = await rows(page).evaluateAll((els) => els.map((el) => el.getAttribute('data-agent')));
  expect(ids.sort()).toEqual(['claude:s1', 'pi:solo']);
  await expect(dot(page, 'storage')).toHaveAttribute('data-tip', /Connected now/);
  await expect(rows(page).filter({ hasText: 'release' })).toHaveCount(0);

  // The search reads every agent the inbox knows, so an offline session is still findable, and its row reads offline.
  await search(page).fill('release');
  await expect(rows(page)).toHaveCount(1);
  await expect(dot(page, 'release')).toHaveAttribute('data-tip', /Never connected/);
  await expect(row(page, 'release')).toHaveClass(/offline/);
  // An offline row's name takes the muted color of its dot's ring, so the results say which rows a card waits for.
  const colors = await row(page, 'release').evaluate((el) => [
    getComputedStyle(el.querySelector('.agent-name') as Element).color,
    getComputedStyle(el.querySelector('.agent-dot') as Element).borderTopColor,
  ]);
  expect(colors[0]).toBe(colors[1]);

  // Emptying the field puts the connected agents back.
  await search(page).fill('');
  await expect(rows(page)).toHaveCount(2);

  // The folded line keeps a count of the agents online now.
  await fold(page).click();
  await expect(fold(page)).toContainText('Agents (2)');
  live.stop();
  stream.stop();
});

test('filters the rows from the field in its header, reads an offline agent through it, and puts the online rows back when the field empties', async ({ page }) => {
  await inbox.agent.post({ agent: 'claude:s1', title: 'Deploy the preview?', origin: { harness: 'claude-code', name: 'storage', cwd: '/home/nicolas/Source/acme/api' } });
  await inbox.agent.post({ agent: 'pi:away', title: 'Which region first?', origin: { harness: 'pi', name: 'release' } });
  const live = inbox.listen('claude:s1');
  await expect.poll(() => inbox.server.inbox.isOnline('claude:s1')).toBe(true);
  await expand(page);

  // A fragment from the middle of a session name leaves that one agent.
  await search(page).fill('tora');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('storage');

  // The search reaches an agent that is not online, which an empty field leaves out.
  await search(page).fill('release');
  await expect(rows(page)).toHaveCount(1);
  await expect(dot(page, 'release')).toHaveAttribute('data-tip', /Never connected/);

  // A word that names no agent says so, rather than an empty column.
  await search(page).fill('kubernetes');
  await expect(rows(page)).toHaveCount(0);
  await expect(section(page)).toContainText('No agent matches this search.');

  await search(page).fill('');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('storage');
  await expect(section(page)).not.toContainText('No agent matches this search.');
  live.stop();
});

test('sends a card from a row, and says whether a connection took it', async ({ page }) => {
  await inbox.agent.post({ agent: 'claude:s1', title: 'Deploy the preview?', origin: { harness: 'claude-code', name: 'storage' } });
  const stream = inbox.listen('claude:s1');
  await expect.poll(() => inbox.server.inbox.isOnline('claude:s1')).toBe(true);
  await expand(page);

  await row(page, 'storage').getByRole('button', { name: 'Send storage a card' }).click();
  await message(page).fill('Please rebase on main before you deploy.');
  await row(page, 'storage').getByRole('button', { name: 'Send', exact: true }).click();
  await expect(row(page, 'storage')).toContainText('Sent to storage');

  // The card the person wrote arrives on that agent's stream, and nowhere else.
  await expect.poll(() => cardEvents(stream.events).length).toBe(1);
  expect(cardEvents(stream.events)[0]?.card.title).toBe('Please rebase on main before you deploy.');
  expect(cardEvents(stream.events)[0]?.card.agent).toBe('claude:s1');
  // The field empties for the next message, and Cancel folds it away.
  await expect(message(page)).toHaveValue('');
  await row(page, 'storage').getByRole('button', { name: 'Cancel' }).click();
  await expect(message(page)).toHaveCount(0);
});

test('keeps the row and its draft when the agent goes offline while the person writes', async ({ page }) => {
  const stream = inbox.listen('pi:solo');
  await expect.poll(() => inbox.server.inbox.isOnline('pi:solo')).toBe(true);
  await expand(page);

  await row(page, 'pi:solo').getByRole('button', { name: 'Send pi:solo a card' }).click();
  await message(page).fill('Rebase on main before you deploy.');
  // The session ends while the message waits in the field: its row leaves the online list, but the draft stays.
  stream.stop();
  await expect(dot(page, 'pi:solo')).toHaveAttribute('data-tip', /Last seen/);
  await expect(message(page)).toHaveValue('Rebase on main before you deploy.');
  // A search that names another agent does not take the open row away either.
  await search(page).fill('storage');
  await expect(rows(page)).toHaveCount(1);
  await expect(dot(page, 'pi:solo')).toHaveAttribute('data-tip', /Last seen/);
  await search(page).fill('');
  // The kept row still sends, and the card waits for the session as any send to an offline agent does.
  await row(page, 'pi:solo').getByRole('button', { name: 'Send', exact: true }).click();
  await expect(row(page, 'pi:solo')).toContainText('Waiting for pi:solo: it is offline');
});

test('keeps a message typed while a send is in flight, and sends it to the agent the row names', async ({ page }) => {
  const stream = inbox.listen('pi:solo');
  await expect.poll(() => inbox.server.inbox.isOnline('pi:solo')).toBe(true);
  await expand(page);

  await row(page, 'pi:solo').getByRole('button', { name: 'Send pi:solo a card' }).click();
  // Hold the send open, which is the moment the person starts a second thought in the same field.
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  await page.route('**/v1/send', async (route) => { await held; await route.continue(); });
  await message(page).fill('Rebase on main before you deploy.');
  await row(page, 'pi:solo').getByRole('button', { name: 'Send', exact: true }).click();
  // The reply lands: the message it carried went, and a second one typed meanwhile stays in the field.
  await message(page).fill('Then run the release.');
  release();
  await expect(row(page, 'pi:solo')).toContainText('Sent to pi:solo');
  await expect(message(page)).toHaveValue('Then run the release.');
  await expect.poll(() => cardEvents(stream.events).length).toBe(1);
});

test('says a card waits for an agent that is offline, hands it over when the session connects, and shows that agent offline after it goes', async ({ page }) => {
  await inbox.agent.post({ agent: 'pi:away', title: 'Which region first?', origin: { harness: 'pi', name: 'release', cwd: '/home/nicolas/Source/acme/release' } });
  await expand(page);

  // An agent that is not online waits for the search, which reads every agent the inbox knows.
  await expect(rows(page)).toHaveCount(0);
  await search(page).fill('release');
  await expect(dot(page, 'release')).toHaveAttribute('data-tip', /Never connected/);
  await row(page, 'release').getByRole('button', { name: 'Send release a card' }).click();
  await message(page).fill('Ping me when the run is done.');
  await row(page, 'release').getByRole('button', { name: 'Send', exact: true }).click();
  await expect(row(page, 'release')).toContainText('Waiting for release: it is offline');

  // The session connects later, and the card that waited arrives then.
  const stream = inbox.listen('pi:away');
  await expect.poll(() => cardEvents(stream.events).length).toBe(1);
  expect(cardEvents(stream.events)[0]?.card.title).toBe('Ping me when the run is done.');

  // When it goes, the row reads it as offline with when the inbox last saw it, and never as connected.
  stream.stop();
  await expect(dot(page, 'release')).toHaveAttribute('data-tip', /Last seen/);
  await expect(dot(page, 'release')).not.toHaveAttribute('data-tip', 'Connected now');
});

test('pins an agent from its row, top of the queue, and unpins it there', async ({ page }) => {
  await inbox.agent.post({ id: 'ap-beta', agent: 's-beta', title: 'Ship the beta fix?', priority: 'now', origin: { name: 'Beta session' } });
  await inbox.agent.post({ id: 'ap-alpha', agent: 's-alpha', title: 'Ship the alpha fix?', priority: 'later', origin: { name: 'Alpha session' } });
  await expand(page);
  // Neither session holds a connection, so the pin comes from a search result, which reads every agent.
  await search(page).fill('session');
  await expect(rows(page)).toHaveCount(2);

  // The alpha card reads below the beta card until its agent is pinned.
  await expect(page.locator('.queue .q .t-title').first()).toHaveText('Ship the beta fix?');
  const pin = row(page, 'Alpha session').getByRole('button', { name: 'Pin Alpha session' });
  await expect(pin).toHaveAttribute('aria-pressed', 'false');
  await pin.click();

  // The pin puts that agent's cards in a group of its own above the rest, and its row reads pinned.
  await expect(row(page, 'Alpha session').getByRole('button', { name: 'Unpin Alpha session' })).toHaveAttribute('aria-pressed', 'true');
  const pinned = page.locator('.queue h3', { hasText: 'Alpha session' });
  await expect(pinned).toBeVisible();
  await expect(page.locator('.queue .q .t-title').first()).toHaveText('Ship the alpha fix?');

  // A second click takes the pin away, and the queue is what it was.
  await row(page, 'Alpha session').getByRole('button', { name: 'Unpin Alpha session' }).click();
  await expect(page.locator('.queue h3', { hasText: 'Alpha session' })).toHaveCount(0);
  await expect(page.locator('.queue .q .t-title').first()).toHaveText('Ship the beta fix?');
});

test('opens the pane presence reports for an agent, and offers no pane where presence carries none', async ({ page }) => {
  // Presence is the only place a pane comes from, so a card with an origin is not enough.
  await inbox.agent.post({ agent: 'pi:away', title: 'Which region first?', origin: { harness: 'pi', name: 'release' } });
  const stream = inbox.listen('pi:w7p2', { harness: 'pi', name: 'release agent', herdrPane: 'w7:p2' });
  await expect.poll(() => inbox.server.inbox.isOnline('pi:w7p2')).toBe(true);
  await expand(page);

  const pane = row(page, 'release agent').getByRole('link', { name: "Open release agent's pane" });
  await expect(pane).toHaveAttribute('href', 'https://herdr.invalid/v1/pane/w7:p2');
  // The agent that never connected is reachable only through the search, and its row offers no pane.
  await search(page).fill('pi:away');
  const away = section(page).locator('.agent-row[data-agent="pi:away"]');
  await expect(away).toHaveCount(1);
  await expect(away.getByRole('link', { name: /pane/ })).toHaveCount(0);
  stream.stop();
});

test('says there is nobody to send to when no agent has connected, and offers no field for a message', async ({ page }) => {
  await expand(page);

  await expect(section(page)).toContainText('Nobody to send to: no agent has connected to this inbox yet.');
  await expect(rows(page)).toHaveCount(0);
  await expect(search(page)).toBeDisabled();
  await expect(message(page)).toHaveCount(0);
});

test('tells two sessions of one name apart with the id, and leaves the id off a name no other row has', async ({ page }) => {
  // Two agents of one project report the same session name, which is what a fleet looks like. The id is the only thing
  // that tells those two rows apart, so only they carry it.
  const one = inbox.listen('pi:release-a', { harness: 'pi', name: 'release' });
  const two = inbox.listen('pi:release-b', { harness: 'pi', name: 'release' });
  const three = inbox.listen('pi:docs', { harness: 'pi', name: 'docs' });
  await expect.poll(() => inbox.server.inbox.isOnline('pi:release-b')).toBe(true);
  await expand(page);

  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).filter({ hasText: 'release' })).toHaveCount(2);
  await expect(rows(page).filter({ hasText: 'pi:release-a' })).toHaveCount(1);
  await expect(rows(page).filter({ hasText: 'pi:release-b' })).toHaveCount(1);
  // The name no other row shares leaves the id to its tooltip.
  await expect(row(page, 'docs')).not.toContainText('pi:docs');
  await expect(row(page, 'docs').locator('.agent-name')).toHaveAttribute('title', 'pi:docs');
  one.stop();
  two.stop();
  three.stop();
});

test('finds through the search an agent whose row the state leaves out, and keeps a shown card\'s own agent in it', async ({ page }) => {
  // A session that left three days ago keeps its presence row on the server, and no card names it: GET /v1/state leaves
  // that row out, so only the inbox's own search finds it.
  await inbox.putPresence({
    agent: 'claude:gone', online: false, lastSeen: Date.now() - 3 * 24 * 60 * 60_000, leftAt: Date.now() - 3 * 24 * 60 * 60_000,
    origin: { harness: 'claude-code', name: 'storage', herdrPane: 'w12:p3' },
  });
  // A session gone as long, whose card is still on show: the state sends its row, so the card and its row agree.
  await inbox.putPresence({
    agent: 'claude:asks', online: false, lastSeen: Date.now() - 4 * 24 * 60 * 60_000, leftAt: Date.now() - 4 * 24 * 60 * 60_000,
    origin: { harness: 'claude-code', name: 'release', herdrPane: 'w12:p4' },
  });
  await inbox.agent.post({ id: 'dp-card', agent: 'claude:asks', title: 'Which region goes first?', origin: { harness: 'claude-code', name: 'release' } });
  // What the page reads carries the row of the card's agent alone.
  const state = await page.request.get(`${inbox.server.url}/v1/state`, { headers: { authorization: `Bearer ${inbox.server.ownerToken}` } });
  const presence = ((await state.json()) as { presence: Record<string, unknown> }).presence;
  expect(Object.keys(presence).sort()).toEqual(['claude:asks']);
  await expand(page);

  // The search reads the whole inbox, so the session that left is still there to write to, by its name and by its pane.
  await search(page).fill('stor');
  await expect(dot(page, 'storage')).toHaveAttribute('data-tip', /Last seen/);
  await expect(row(page, 'storage')).toHaveClass(/offline/);
  await expect(row(page, 'storage').getByRole('link', { name: "Open storage's pane" })).toBeVisible();
  await search(page).fill('w12:p3');
  await expect(row(page, 'storage')).toHaveCount(1);
  // The card's agent reads offline from the row the state keeps, and a card still sends to it.
  await search(page).fill('release');
  await expect(dot(page, 'release')).toHaveAttribute('data-tip', /Last seen/);
  await expect(dot(page, 'release')).not.toHaveAttribute('data-tip', 'Connected now');
});

test('searches an inbox whose every row is gone for days, where the state sends no agent at all', async ({ page }) => {
  // No card on show and every connection closed long ago: the state carries no agent, and the rows live on the server.
  const gone = Date.now() - 3 * 24 * 60 * 60_000;
  await inbox.putPresence({ agent: 'claude:gone', online: false, lastSeen: gone, leftAt: gone, origin: { harness: 'claude-code', name: 'storage' } });
  await expand(page);

  // The section says nobody has connected only when the inbox has no row at all, so the field still searches these.
  await expect(section(page)).not.toContainText('Nobody to send to');
  await expect(search(page)).toBeEnabled();
  await expect(rows(page)).toHaveCount(0);
  await expect(section(page)).toContainText('No agent is online now. The search finds one that is offline.');
  await search(page).fill('stor');
  await expect(dot(page, 'storage')).toHaveAttribute('data-tip', /Last seen/);
});

/** The headings of the section's groups, in the order they draw. */
const workspaces = (page: Page) => section(page).locator('.agent-workspace');
/** The headings' labels as the page writes them: the style sets them in capitals, and the label a person searches by is
 * the one the workspace has. */
const workspaceNames = (page: Page) => section(page).locator('.agent-workspace .workspace-name').evaluateAll((els) => els.map((el) => el.textContent || ''));

test('groups the agents by the workspace they run in, alphabetically at both levels, and indents each agent under its workspace', async ({ page }) => {
  // Three workspaces, one of them on two machines, and a session that reported none: the person reads one heading per
  // workspace and the agents inside it by name, so the list reads the same however presence moves.
  const sessions: [string, string, string | undefined, string][] = [
    ['pi:alpha', 'alpha', 'main', 'hawthorne'],
    ['pi:beta', 'beta', 'main', 'hawthorne'],
    ['pi:zulu', 'zulu', 'main', 'studio'],
    ['pi:charlie', 'charlie', 'api', 'laptop'],
    ['pi:delta', 'delta', 'api', 'laptop'],
    ['pi:echo', 'echo', 'release', 'laptop'],
    ['cli:xray', 'xray', undefined, 'laptop'],
  ];
  const streams = sessions.map(([agent, name, herdrWorkspace, host]) => inbox.listen(agent, { harness: agent.slice(0, agent.indexOf(':')), name, host, ...(herdrWorkspace ? { herdrWorkspace } : {}) }));
  await expand(page);

  await expect.poll(() => workspaceNames(page)).toEqual(['api', 'main on hawthorne', 'main on studio', 'No herdr workspace', 'release']);
  const groups = workspaces(page);
  await expect(groups.first().locator('.agent-name')).toHaveText(['charlie', 'delta']);
  await expect(groups.nth(1).locator('.agent-name')).toHaveText(['alpha', 'beta']);
  await expect(groups.nth(2).locator('.agent-name')).toHaveText(['zulu']);
  await expect(groups.nth(3).locator('.agent-name')).toHaveText(['xray']);
  await expect(groups.nth(4).locator('.agent-name')).toHaveText(['echo']);
  // Each agent is indented under its workspace, so the heading reads as the group its rows belong to.
  const [heading, agent] = await Promise.all([groups.first().locator('.workspace-name').boundingBox(), groups.first().locator('.agent-name').first().boundingBox()]);
  expect(agent!.x).toBeGreaterThan(heading!.x + 8);
  // A person finds a workspace by its name, as they find an agent by its name.
  await search(page).fill('hawthorne');
  await expect.poll(() => workspaceNames(page)).toEqual(['main on hawthorne']);
  for (const s of streams) s.stop();
});

test('sends one card to every agent of a workspace online now, and names each one it went to', async ({ page }) => {
  const alpha = inbox.listen('pi:alpha', { harness: 'pi', name: 'alpha', host: 'laptop', herdrWorkspace: 'api' });
  const delta = inbox.listen('pi:delta', { harness: 'pi', name: 'delta', host: 'laptop', herdrWorkspace: 'api' });
  const echo = inbox.listen('pi:echo', { harness: 'pi', name: 'echo', host: 'laptop', herdrWorkspace: 'release' });
  await expand(page);

  const api = workspaces(page).filter({ hasText: 'api' }).first();
  await api.getByRole('button', { name: 'Send to all 2 agents in api' }).click();
  await expect(api.getByRole('button', { name: 'Send to all 2 agents in api' })).toHaveAttribute('data-tip', 'Send to all 2 agents in api');
  // The field names every agent the choice resolved to before the person sends, so the message says whom it reaches.
  await expect(api.locator('.workspace-recipients')).toHaveText('Goes to alpha, delta.');
  await api.getByRole('textbox', { name: 'Message to api' }).fill('Rebase on main before you deploy.');
  await api.getByRole('button', { name: 'Send', exact: true }).click();
  // The confirmation names each agent, and the cards went one per agent, never to the workspace next door.
  await expect(api.locator('.agent-result')).toHaveText('Sent to 2 agents in api: alpha, delta. Their cards are on their streams now.');
  await expect.poll(() => cardEvents(alpha.events).length).toBe(1);
  await expect.poll(() => cardEvents(delta.events).length).toBe(1);
  expect(cardEvents(alpha.events)[0]?.card.title).toBe('Rebase on main before you deploy.');
  expect(cardEvents(echo.events).length).toBe(0);
  for (const s of [alpha, delta, echo]) s.stop();
});

test('offers no workspace send to the group of agents that reported no workspace', async ({ page }) => {
  // That group is no place: its rows share only the lack of a workspace, so a message to all of them reads as a mistake,
  // and each agent's own Send is the way to reach it.
  const streams = [inbox.listen('pi:loose', { harness: 'pi', name: 'loose', host: 'laptop' }), inbox.listen('pi:also', { harness: 'pi', name: 'also', host: 'laptop' })];
  await expand(page);
  await expect.poll(() => workspaceNames(page)).toEqual(['No herdr workspace']);
  const unnamed = workspaces(page).first();
  await expect(unnamed.locator('.agent-name')).toHaveText(['also', 'loose']);
  await expect(unnamed.locator('.workspace-send')).toHaveCount(0);
  await expect(unnamed.getByRole('button', { name: 'Send loose a card' })).toBeVisible();
  for (const s of streams) s.stop();
});

test('offers no workspace send for a workspace whose agents are all offline, which a search shows', async ({ page }) => {
  await inbox.agent.post({ agent: 'pi:gone', title: 'Which region first?', origin: { harness: 'pi', name: 'gone', host: 'laptop', herdrWorkspace: 'archive' } });
  await expand(page);
  await search(page).fill('gone');
  await expect.poll(() => workspaceNames(page)).toEqual(['archive']);
  const archive = workspaces(page).first();
  // Its row is there to read and to write to one agent, and one message to the workspace as a whole is off: nobody in it
  // takes a card now.
  await expect(archive.locator('.agent-row')).toHaveCount(1);
  await expect(archive.locator('.workspace-send')).toHaveCount(0);
  await expect(archive.getByRole('button', { name: 'Send gone a card' })).toBeVisible();
});

test('labels a session with its name and its handle, and a name that is its folder with the handle alone', async ({ page }) => {
  const mate = inbox.listen('claude:mate', { harness: 'claude-code', session: 'mate', name: 'First Mate', handle: 'cc-rustic-lark-57' });
  const folder = inbox.listen('claude:plain', { harness: 'claude-code', session: 'plain', name: 'main-9c', handle: 'cc-calm-otter-12' });
  await inbox.agent.post({ agent: 'claude:plain', title: 'Ready?', origin: { harness: 'claude-code', session: 'plain', name: 'main-9c', handle: 'cc-calm-otter-12', cwd: '/home/nicolas/Source/acme/main' } });
  await expect.poll(() => inbox.server.inbox.isOnline('claude:mate')).toBe(true);
  await expect.poll(() => inbox.server.inbox.isOnline('claude:plain')).toBe(true);
  await expand(page);
  await expect(row(page, 'First Mate').locator('.agent-name')).toHaveText('First Mate (cc-rustic-lark-57)');
  await expect(rows(page).filter({ hasText: 'cc-calm-otter-12' }).locator('.agent-name')).toHaveText('cc-calm-otter-12');
  mate.stop();
  folder.stop();
});
