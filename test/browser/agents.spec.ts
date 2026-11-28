// The All agents section of the queue: every agent the inbox knows, folded away by default, with the search, the send
// and the pin each row carries. The panel that hid the list behind a dialog is gone, so these tests read the column.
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

/** The section, opened, since every test that reads a row clicks its fold first. */
async function expand(page: Page): Promise<Locator> {
  await inbox.open(page);
  await fold(page).click();
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'true');
  return section(page);
}

test('starts folded, one line of the column, and lists every agent once when the person opens it', async ({ page }) => {
  // A card from that session is where the inbox learns the name it reports and where it runs.
  await inbox.agent.post({ agent: 'claude:s1', title: 'Deploy the preview?', origin: { harness: 'claude-code', name: 'storage', cwd: '/home/nicolas/Source/acme/api' } });
  // Another card reports a session that holds no connection, so the list has a second name beside the live one.
  await inbox.agent.post({ agent: 'pi:away', title: 'Which region first?', origin: { harness: 'pi', name: 'release' } });
  // Two sessions hold a stream open, as the integration does while the session runs, and one posts no card of its own.
  const live = inbox.listen('claude:s1');
  const stream = inbox.listen('pi:solo');
  await expect.poll(() => inbox.server.inbox.isOnline('claude:s1')).toBe(true);
  await expect.poll(() => inbox.server.inbox.isOnline('pi:solo')).toBe(true);
  await inbox.open(page);

  // Folded by default: the column shows the section's heading and none of its rows.
  await expect(fold(page)).toBeVisible();
  await expect(fold(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(section(page)).toContainText('All agents');
  await expect(rows(page)).toHaveCount(0);
  // The card in the queue still reads above the section's own line.
  await expect(page.locator('.queue .q', { hasText: 'Deploy the preview?' })).toBeVisible();

  await fold(page).click();
  // Every agent the inbox knows, each exactly once: the session with a card and a connection, the one with a card
  // alone, and the one with a connection alone.
  await expect(rows(page)).toHaveCount(3);
  const ids = await rows(page).evaluateAll((els) => els.map((el) => el.getAttribute('data-agent')));
  expect(new Set(ids).size).toBe(3);
  expect(ids.sort()).toEqual(['claude:s1', 'pi:away', 'pi:solo']);
  // The connected one reads as connected, and the one that never connected says so.
  await expect(row(page, 'storage')).toContainText('Connected now');
  await expect(row(page, 'release')).toContainText('Never connected');
  // The folded line keeps the count, so the column answers how many agents run without opening the list.
  await fold(page).click();
  await expect(fold(page)).toContainText('All agents (3)');
  live.stop();
  stream.stop();
});

test('filters the rows from the field in its header, and puts every agent back when the field empties', async ({ page }) => {
  await inbox.agent.post({ agent: 'claude:s1', title: 'Deploy the preview?', origin: { harness: 'claude-code', name: 'storage', cwd: '/home/nicolas/Source/acme/api' } });
  await inbox.agent.post({ agent: 'pi:away', title: 'Which region first?', origin: { harness: 'pi', name: 'release' } });
  await expand(page);

  // A fragment from the middle of a session name leaves that one agent.
  await search(page).fill('tora');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('storage');

  // A word that names no agent says so, rather than an empty column.
  await search(page).fill('kubernetes');
  await expect(rows(page)).toHaveCount(0);
  await expect(section(page)).toContainText('No agent matches this search.');

  await search(page).fill('');
  await expect(rows(page)).toHaveCount(2);
  await expect(section(page)).not.toContainText('No agent matches this search.');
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

  await expect(row(page, 'release')).toContainText('Never connected');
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
  await expect(row(page, 'release')).toContainText('Last seen');
  await expect(row(page, 'release')).not.toContainText('Connected now');
});

test('pins an agent from its row, top of the queue, and unpins it there', async ({ page }) => {
  await inbox.agent.post({ id: 'ap-beta', agent: 's-beta', title: 'Ship the beta fix?', priority: 'now', origin: { name: 'Beta session' } });
  await inbox.agent.post({ id: 'ap-alpha', agent: 's-alpha', title: 'Ship the alpha fix?', priority: 'later', origin: { name: 'Alpha session' } });
  await expand(page);

  // The alpha card reads below the beta card until its agent is pinned.
  await expect(page.locator('.queue .q .t-title').first()).toHaveText('Ship the beta fix?');
  const pin = row(page, 'Alpha session').getByRole('button', { name: 'Pin agent Alpha session to the top' });
  await expect(pin).toHaveAttribute('aria-pressed', 'false');
  await pin.click();

  // The pin puts that agent's cards in a group of its own above the rest, and its row reads pinned.
  await expect(row(page, 'Alpha session').getByRole('button', { name: 'Unpin agent Alpha session' })).toHaveAttribute('aria-pressed', 'true');
  const pinned = page.locator('.queue h3', { hasText: 'Alpha session' });
  await expect(pinned).toBeVisible();
  await expect(page.locator('.queue .q .t-title').first()).toHaveText('Ship the alpha fix?');

  // A second click takes the pin away, and the queue is what it was.
  await row(page, 'Alpha session').getByRole('button', { name: 'Unpin agent Alpha session' }).click();
  await expect(page.locator('.queue h3', { hasText: 'Alpha session' })).toHaveCount(0);
  await expect(page.locator('.queue .q .t-title').first()).toHaveText('Ship the beta fix?');
});

test('opens the pane presence reports for an agent, and offers no pane where presence carries none', async ({ page }) => {
  // Presence is the only place a pane comes from, so a card with an origin is not enough.
  await inbox.agent.post({ agent: 'pi:away', title: 'Which region first?', origin: { harness: 'pi', name: 'release' } });
  const stream = inbox.listen('pi:w7p2', { harness: 'pi', name: 'release agent', herdrPane: 'w7:p2' });
  await expect.poll(() => inbox.server.inbox.isOnline('pi:w7p2')).toBe(true);
  await expand(page);

  const pane = row(page, 'release agent').getByRole('link', { name: 'Open pane' });
  await expect(pane).toHaveAttribute('href', 'https://herdr.invalid/v1/pane/w7:p2');
  await expect(rows(page).locator('[data-agent="pi:away"]').getByRole('link', { name: 'Open pane' })).toHaveCount(0);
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
