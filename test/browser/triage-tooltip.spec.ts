// The triage badge in a card's header says, in its tooltip, how long the run took. The span reaches the page from the
// card's own record, so a card read later says the same number, and a run that timed out says so with the time it
// actually took rather than the wait the inbox set.
import { expect, test, type Page } from '@playwright/test';
import type { HookEvent } from '../../src/core/hooks.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

type CardCall = Extract<HookEvent, { hook: 'card.created' }>;

/** Connect an extension that checks each new card, under one name, and keep the calls it gets. */
async function checkingExtension(name: string, timeoutMs: number) {
  const core = inbox.server.inbox;
  const calls: CardCall[] = [];
  const ext = await core.createToken(name, 'extension');
  const stop = core.connectExtension({ token: ext.token.id, role: 'extension' }, { name, hooks: ['card.created'], timeoutMs }, (e) => calls.push(e as CardCall));
  const caller = { token: ext.token.id, role: 'extension' as const };
  return { core, calls, caller, stop };
}

/** Post one card, answer its hook call with one verdict, and read the badge's tooltip and accessible name from the page
 * the person opens. The extension is named for the card, so a sentence can say which one decided. */
async function badgeOf(page: Page, card: { id: string; agent: string; title: string; text: string }, verdict: 'pass' | 'return', reason: string, advice = '') {
  const name = `triage-${card.id}`;
  const { core, calls, caller, stop } = await checkingExtension(name, 60_000);
  await inbox.agent.post(card);
  await expect.poll(() => calls.length).toBe(1);
  core.hookVerdict(caller, calls.at(-1)!.id, verdict, reason, advice);
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&card=${card.id}`);
  const dot = page.locator('.triage-mark');
  const title = await dot.getAttribute('title');
  const label = await dot.getAttribute('aria-label');
  stop();
  return { title, label };
}

test('the badge says how long a pass with advice took', async ({ page }) => {
  const { title, label } = await badgeOf(page, { id: 'tooltip-advice', agent: 's-tooltip-advice', title: 'Ship the cache fix?', text: 'The old cache misses on every read.' }, 'pass', 'Every check that ran passed the card.', 'Name the file the change touches.');
  expect(title).toMatch(/^Triaged by triage-tooltip-advice in \d+ s: it passed this card with advice \(Name the file the change touches\)\nClick to open the triage history$/);
  // The accessible name says what a click opens and has the same sentence, so a screen reader reads the duration too.
  expect(label).toMatch(/^Triage history(, 1 pushback)?\. Triaged by triage-tooltip-advice in \d+ s: it passed this card with advice/);
});

test('the badge says a run timed out after the span that run took', async ({ page }) => {
  const { stop } = await checkingExtension('triage-tooltip-slow', 1_000);
  const { id } = await inbox.agent.post({ id: 'tooltip-late', agent: 's-tooltip-late', title: 'Redeploy the router?', text: 'The last deploy left one peer behind.' });
  // The platform alarm resolves the deadline about a second after it, and the card goes through under fail-open.
  await expect.poll(async () => (await inbox.detail(id)).card.triage?.timedOut, { timeout: 15_000 }).toBe(true);
  await page.goto(`${inbox.server.url}/#token=${inbox.server.ownerToken}&card=${id}`);
  const dot = page.locator('.focus-card .triage-mark');
  await expect(dot).toHaveAttribute('title', /^Triage did not check this card: triage-tooltip-slow timed out after \d+ s, so the card went through\nClick to open the triage history$/);
  // The note under the card keeps the sentence the inbox wrote, which names the wait it set rather than the span.
  await expect(page.locator('.focus-card .note', { hasText: 'Triage did not check this card' })).toHaveText(/did not answer within \d+ s, so the card went through\.$/);
  stop();
});

test('the badge says how long a return took', async ({ page }) => {
  const { title } = await badgeOf(page, { id: 'tooltip-return', agent: 's-tooltip-return', title: 'Swap the queue for a stack?', text: 'The queue holds a card twice.' }, 'return', 'Say what you recommend.');
  expect(title).toMatch(/^Triaged by triage-tooltip-return in \d+ s: it sent this card back to its agent \(Say what you recommend\)\nClick to open the triage history$/);
});

test('the card names a check that did not run, and says no more than that', async ({ page }) => {
  await badgeOf(page, { id: 'tooltip-partial', agent: 's-tooltip-partial', title: 'Rotate the export key?', text: 'The export key is a year old.' }, 'pass', 'Every check that ran passed the card. Vale failed to run, so triage checked this card without it.');
  await expect(page.locator('.focus-card .note', { hasText: 'Vale' })).toHaveText('Vale failed to run, so triage checked this card without it.');
});
