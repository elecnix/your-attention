// The two ways a card goes to another agent from the page, each a button of the answer row. Forward sends a copy with the
// person's note, and the card stays with its own agent, which keeps the answer: nothing about it moves. Hand over moves the card itself, so its answer goes
// to the agent the person picks and the agent that had it hears that it moved. The page then moves on to the next card, as
// it does after an answer, and never comes back to the card it left. Neither dialog closes on a click inside it. Each test
// starts its own inbox, because what the page shows after a hand-over depends on what else waits, and on nothing else.
import { expect, test } from '@playwright/test';
import type { AgentEvent } from '../../src/core/types.ts';
import { sending } from '../unit/typing-fixture.ts';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
// The inbox types approvals into a stand-in pane, so a card may ask for one, which keeps its answers on the card.
test.beforeEach(async () => { inbox = await startInbox({ typing: { ...sending(async () => {}), describe: async () => ({}) } }); });
test.afterEach(async () => { await inbox.close(); });

// Set SHOTS to a folder to keep a picture of the card and of each dialog, for the pull request.
const shot = (page: import('@playwright/test').Page, name: string) => process.env['SHOTS'] ? page.locator('.focus-card').screenshot({ path: `${process.env['SHOTS']}/${name}.png` }) : undefined;
const dialogShot = (page: import('@playwright/test').Page, name: string) => process.env['SHOTS'] ? page.getByRole('dialog').screenshot({ path: `${process.env['SHOTS']}/${name}.png` }) : undefined;
// The whole window, for the part of the page the hand-over changes: the card on screen, and the card it left in the list.
const pageShot = (page: import('@playwright/test').Page, name: string) => process.env['SHOTS'] ? page.screenshot({ path: `${process.env['SHOTS']}/${name}.png` }) : undefined;

/** The person opens one card from the queue, and the dialog of the action it offers, which every test here starts from.
 * `onCard` runs while the card is open and its dialog is not, for a test that keeps a picture of the card. The page draws
 * one row per card and the actions belong to the card on screen, so each names one element: a second match is a fault of
 * the page, and it fails here rather than being hidden behind `.first()`. */
async function openAction(page: import('@playwright/test').Page, title: string, action: 'Forward' | 'Hand over', onCard?: () => unknown) {
  await inbox.open(page);
  const row = page.locator('.q', { hasText: title });
  await expect(row).toHaveCount(1);
  await row.click();
  await onCard?.();
  const open = page.locator('.focus-card').getByRole('button', { name: action, exact: true });
  await expect(open).toHaveCount(1);
  await open.click();
  const dialog = page.getByRole('dialog', { name: action === 'Forward' ? 'Forward this card' : 'Hand over this card' });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** The agent that holds a card now, as the inbox has it. */
const holder = async (id: string) => (await inbox.state()).cards.find((c) => c.id === id)?.agent;
/** A card's state, as the inbox derives it. */
const stateOf = async (id: string) => (await inbox.state()).states[id];

/** The card on screen, by its title, and the address the page wrote for it. */
const onScreen = (page: import('@playwright/test').Page) => page.locator('.focus-card .card-title');
const address = (page: import('@playwright/test').Page) => new URL(page.url()).hash;

/** The close a session posts once it has the card, which is the route `/v1/cards/<id>/close`. The test holds no pairing for
 * the session that took the card, so it posts that route with the owner's credential. */
async function closeCard(id: string, outcome = 'Handled by its new owner.'): Promise<void> {
  const res = await fetch(`${inbox.server.url}/v1/cards/${encodeURIComponent(id)}/close`, {
    method: 'POST',
    headers: { authorization: `Bearer ${inbox.server.ownerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'resolved', outcome }),
  });
  expect(res.ok).toBe(true);
}

/** The session that has a card in these tests, and the one the person hands it to, as each stream is told. */
const KID = { name: 'fix-login', harness: 'claude', host: 'laptop' };
const LEAD = { name: 'release lead', harness: 'claude', host: 'laptop' };

type Page = import('@playwright/test').Page;
type Dialog = ReturnType<Page['getByRole']>;

/** An approval on a card. Once the person turns it on, no answer goes with the card, since only the agent that asked can
 * use it, so a hand-over's note starts from the typed comment. */
const APPROVALS = [{ pane: 'w6P:p2', text: 'Yes, push the tag v1.2.0.', label: 'Push the tag' }];
const holdBack = (page: Page) => page.locator('.focus-card').getByRole('button', { name: 'Approve', exact: true }).click();

/** The hand-over dialog, opened from the card on screen, its note asserted to show `note` before anything goes, and sent
 * to the release lead. `fill` writes a note the dialog does not start with, for a card with no typed comment, and asserts
 * that it is the note the person then sees. `before` runs with the dialog open, for a test that changes the note or keeps
 * a picture. */
async function sendHandOver(page: Page, note: string, opts: { fill?: string; before?: (dialog: Dialog) => Promise<void> | void } = {}): Promise<void> {
  await page.locator('.focus-card').getByRole('button', { name: 'Hand over', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Hand over this card' });
  if (opts.fill !== undefined) await dialog.getByLabel('Note for the receiving agent').fill(opts.fill);
  await expect(dialog.getByLabel('Note for the receiving agent')).toHaveValue(note);
  await opts.before?.(dialog);
  await dialog.getByRole('radio', { name: /release lead/ }).check();
  await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
  await expect(dialog).not.toBeVisible();
}

/** One card, posted for its agent, opened by the person, and handed over to the release lead. `comment` is typed in the
 * answer box of a card whose approval keeps the answer back, so it is the note the dialog must show; without one the
 * dialog's note is filled with `note`. `extra`
 * posts a second card that waits, so the view has somewhere to move on to. */
async function handOverCard(page: Page, opts: { id: string; title?: string; comment?: string; note: string; extra?: { id: string; title: string; options?: { label: string }[] }; before?: (dialog: Dialog) => Promise<void> | void }): Promise<{ kid: { events: AgentEvent[]; stop: () => void }; lead: { events: AgentEvent[]; stop: () => void } }> {
  const { id, title = 'Which lockfile wins?', comment, note, extra, before } = opts;
  const origin = { name: 'fix-login', harness: 'claude', host: 'laptop' };
  await inbox.agent.post({ id, agent: 'claude:kid', title, priority: 'now', origin, ...(comment === undefined ? {} : { approvals: APPROVALS }) });
  if (extra) await inbox.agent.post({ id: extra.id, agent: 'claude:kid', title: extra.title, ...(extra.options ? { options: extra.options } : {}) });
  const kid = inbox.listen('claude:kid', KID);
  const lead = inbox.listen('claude:lead', LEAD);
  // A case that fails inside here never reaches its own finally, so the helper closes what it opened before it rethrows.
  try {
    await inbox.open(page);
    await page.locator('.q', { hasText: title }).click();
    if (comment !== undefined) {
      await holdBack(page);
      await page.locator('.focus-card textarea').last().fill(comment);
    }
    await sendHandOver(page, note, { ...(comment === undefined ? { fill: note } : {}), before });
  } catch (err) {
    kid.stop();
    lead.stop();
    throw err;
  }
  return { kid, lead };
}

/** The first event of one type a stream receives, once it receives one: the notice of a change of hands, or the copy
 * the person forwarded. Each test reads the stream of the agent it is about, so the one helper serves both. */
async function eventOn<T extends AgentEvent['type']>(stream: { events: AgentEvent[] }, type: T) {
  await expect.poll(() => stream.events.find((e) => e.type === type)?.type).toBe(type);
  return stream.events.find((e): e is Extract<AgentEvent, { type: T }> => e.type === type)!;
}

test('forwards a copy with the note, and leaves the card, its answer and its agent where they were', async ({ page }) => {
  await inbox.agent.post({
    id: 'fwd-card', agent: 'claude:kid', title: 'Which schema for the sessions table?',
    text: 'Two migrations are ready, and one drops the table the other fills.',
    recommendation: 'Take the additive one first.',
    options: [{ id: 'add', label: 'Add the column', description: 'Keep the old rows.' }, { id: 'drop', label: 'Drop and rebuild' }],
    origin: { name: 'fix-login', harness: 'claude', host: 'laptop' },
  });
  // A session connected now, which the picker offers before anything is typed, and the session that has the card,
  // whose own stream says whether the inbox told it anything.
  const lead = inbox.listen('claude:lead', { name: 'release lead', harness: 'claude', host: 'laptop' });
  const kid = inbox.listen('claude:kid', { name: 'fix-login', harness: 'claude', host: 'laptop' });
  try {
    const dialog = await openAction(page, 'Which schema for the sessions table?', 'Forward', () => shot(page, 'forward-before'));
    // The dialog says what a forward does, and promises that nothing about the card changes.
    await expect(dialog.locator('p.muted').first()).toContainText('A copy goes to the agent you pick, with your note.');
    await expect(dialog.locator('p.muted').first()).toContainText('The card stays with fix-login');
    const note = dialog.getByLabel('Note for the receiving agent');
    await note.fill('The release lead asked the same thing, and needs the reasoning.');
    const row = dialog.getByRole('radio', { name: /release lead/ });
    await expect(row).toBeVisible();
    await expect(dialog.locator('.forward-agent', { hasText: 'release lead' })).toContainText('Claude Code · laptop');
    await row.check();
    await dialogShot(page, 'forward-dialog');
    await dialog.getByRole('button', { name: 'Forward', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    // The card says what went and where the card itself stays.
    const focus = page.locator('.focus-card');
    await page.locator('.q', { hasText: 'Which schema for the sessions table?' }).click();
    await expect(focus.locator('h2.card-title')).toHaveText('Which schema for the sessions table?');
    await expect(focus.locator('.forward-sent')).toContainText('Sent a copy to release lead, with your note');
    await expect(focus.locator('.forward-sent')).toContainText('The card stays with fix-login, which still gets its answer.');
    await shot(page, 'forward-after');
    // Nothing moved: the card keeps its agent, its state and its own record, and the page draws no line about a move.
    expect(await holder('fwd-card')).toBe('claude:kid');
    expect(await stateOf('fwd-card')).toBe('open');
    expect((await inbox.detail('fwd-card')).card.reassignedFrom).toBeUndefined();
    await expect(focus.locator('.note.reassigned')).toHaveCount(0);
    // The agent the person picked reads the copy: the card's title, its question, the note, and the card it carries.
    const copy = await eventOn(lead, 'card');
    expect(copy.card.title).toBe('Forwarded: Which schema for the sessions table?');
    expect(copy.card.text).toContain('Two migrations are ready, and one drops the table the other fills.');
    expect(copy.card.text).toContain('Take the additive one first.');
    expect(copy.card.text).toContain('The release lead asked the same thing, and needs the reasoning.');
    expect(copy.card.text).toContain('[[fwd-card]]');
    expect(copy.forwardOf).toEqual({ id: 'fwd-card', agent: 'claude:kid', title: 'Which schema for the sessions table?' });
    // The session that holds the card heard nothing, because the card did not move. Its own stream is the one that
    // would carry the notice, so the check reads that one.
    expect(kid.events.filter((e) => e.type === 'reassigned' || e.type === 'handed-over')).toHaveLength(0);
    expect(lead.events.filter((e) => e.type === 'reassigned' || e.type === 'handed-over')).toHaveLength(0);
  } finally {
    kid.stop();
    lead.stop();
  }
});

test('hands the card itself over, and the agent that had it hears that it moved', async ({ page }) => {
  const { kid, lead } = await handOverCard(page, {
    id: 'ho-card', note: 'Take this one, it is yours now.',
    before: async (dialog) => {
      await expect(dialog.locator('p.muted').first()).toContainText('The card moves to the agent you pick, and its answer goes there now.');
      await dialogShot(page, 'hand-over-dialog');
    },
  });
  try {
    // The card left, and the page keeps it with the cards the person is done with rather than with the ones that wait.
    await expect(page.locator('.focus-card.done')).toContainText('Nothing needs you');
    await expect(onScreen(page)).toHaveCount(0);
    await expect(page.locator('.q.dim .t-title')).toHaveText('Which lockfile wins?');
    await shot(page, 'hand-over-after');
    await expect.poll(() => holder('ho-card')).toBe('claude:lead');
    // The card keeps who had it and who has it, with the note the person wrote beside the move, for when they open it again.
    await page.locator('.q', { hasText: 'Which lockfile wins?' }).click();
    const focus = page.locator('.focus-card');
    await expect(focus.locator('.note.reassigned')).toContainText('Handed over from fix-login to release lead by you');
    await expect(focus.locator('.hand-over-note-text')).toContainText('Take this one, it is yours now.');
    // The agent that took the card hears where it came from, and the note with it.
    expect((await eventOn(lead, 'reassigned')).card.reassignedFrom?.at(-1)?.note).toBe('Take this one, it is yours now.');
    // The agent that lost it hears that it moved, under the name of the notice the protocol carries.
    await expect.poll(() => kid.events.find((e) => e.type === 'handed-over')?.type).toBe('handed-over');
  } finally {
    kid.stop();
    lead.stop();
  }
});

test('carries a comment typed in the answer box with the hand-over, and clears it', async ({ page }) => {
  const { kid, lead } = await handOverCard(page, { id: 'comment-card', comment: 'Keep the lockfile from the nightly branch.', note: 'Keep the lockfile from the nightly branch.', extra: { id: 'comment-next', title: 'A card that waits' }, before: async () => { await dialogShot(page, 'hand-over-with-typed-comment'); } });
  try {
    // The move carries the comment on the inbox's own record, and the receiving agent's event carries it too.
    await expect.poll(async () => (await inbox.detail('comment-card')).card.reassignedFrom?.at(-1)?.note).toBe('Keep the lockfile from the nightly branch.');
    expect((await eventOn(lead, 'reassigned')).card.reassignedFrom?.at(-1)?.note).toBe('Keep the lockfile from the nightly branch.');
    // The box is empty afterwards, so nothing looks unsent.
    await page.locator('.q.dim', { hasText: 'Which lockfile wins?' }).click();
    await expect(page.locator('.focus-card textarea').first()).toHaveValue('');
  } finally {
    kid.stop();
    lead.stop();
  }
});

test('carries the draft on screen when a revision left an older draft behind', async ({ page }) => {
  await inbox.agent.post({ id: 'old-card', agent: 'claude:kid', title: 'Which lockfile wins?', priority: 'now', approvals: APPROVALS, origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const lead = inbox.listen('claude:lead', { name: 'release lead', harness: 'claude', host: 'laptop' });
  try {
    await inbox.open(page);
    await page.locator('.q', { hasText: 'Which lockfile wins?' }).click();
    // A comment typed on version 1, and then a revision the person reads with its own comment typed on version 2.
    await page.locator('.focus-card textarea').first().fill('An older note about the first version.');
    await inbox.agent.post({ id: 'old-card', agent: 'claude:kid', title: 'Which lockfile wins?', text: 'Now with the two candidates spelled out.', approvals: APPROVALS });
    await expect(page.locator('.focus-card')).toContainText('Now with the two candidates spelled out.');
    await page.locator('.focus-card textarea').first().fill('Keep the lockfile from the nightly branch.');
    await holdBack(page);
    // Both drafts are on this device, so the hand-over has a choice to make, and the one on screen is the newer.
    const drafts = await page.evaluate(() => Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith('draft:old-card:'))));
    expect(drafts['draft:old-card:1']).toContain('An older note about the first version.');
    expect(drafts['draft:old-card:2']).toContain('Keep the lockfile from the nightly branch.');
    // The note holds the draft the person is looking at, and not the older one the revision left behind.
    await sendHandOver(page, 'Keep the lockfile from the nightly branch.');
    await expect.poll(async () => (await inbox.detail('old-card')).card.reassignedFrom?.at(-1)?.note).toBe('Keep the lockfile from the nightly branch.');
    expect((await eventOn(lead, 'reassigned')).card.reassignedFrom?.at(-1)?.note).toBe('Keep the lockfile from the nightly branch.');
  } finally {
    lead.stop();
  }
});

test('speaks for the note on screen: the cut line goes when the note is emptied or shortened', async ({ page }) => {
  // The answer box takes more than a hand-over note does, so a 2500-character comment fills the note with its first 2000,
  // and the line under the field speaks for that text alone.
  const long = 'K'.repeat(2500);
  const { kid, lead } = await handOverCard(page, {
    id: 'long-card', comment: long, note: long.slice(0, 2000), extra: { id: 'long-next', title: 'A card that waits' },
    before: async (dialog) => {
      // Reading one: unedited, so the note is the shortened text and the line says what goes and what stays.
      await expect(dialog.getByLabel('Note for the receiving agent')).toHaveValue('K'.repeat(2000));
      await expect(dialog.locator('.forward-shortened')).toHaveText('Only the first 2000 characters go with the card. The rest stays in your answer box.');
      // Reading two: emptied, so no line claims anything, and the dialog's note holds nothing to send.
      await dialog.getByLabel('Note for the receiving agent').fill('');
      await expect(dialog.locator('.forward-shortened')).toHaveCount(0);
      // Reading three: shortened to 500, which is the person's own text and not the cut one.
      await dialog.getByLabel('Note for the receiving agent').fill('K'.repeat(500));
      await expect(dialog.locator('.forward-shortened')).toHaveCount(0);
    },
  });
  try {
    // The move carried those 500 characters, as the dialog showed them.
    await expect.poll(() => holder('long-card')).toBe('claude:lead');
    expect((await inbox.detail('long-card')).card.reassignedFrom?.at(-1)?.note).toHaveLength(500);
    expect((await eventOn(lead, 'reassigned')).card.reassignedFrom?.at(-1)?.note).toHaveLength(500);
    // The comment never travelled whole, so every word of it stays in the box.
    await page.locator('.q.dim', { hasText: 'Which lockfile wins?' }).click();
    expect(await page.locator('.focus-card textarea').first().inputValue()).toBe(long);
  } finally {
    kid.stop();
    lead.stop();
  }
});

test('carries no note at all when the note is emptied, and keeps the comment', async ({ page }) => {
  const long = 'K'.repeat(2500);
  const { kid, lead } = await handOverCard(page, {
    id: 'empty-card', comment: long, note: long.slice(0, 2000), extra: { id: 'empty-next', title: 'A card that waits' },
    before: async (dialog) => {
      await dialog.getByLabel('Note for the receiving agent').fill('');
      await expect(dialog.locator('.forward-shortened')).toHaveCount(0);
    },
  });
  try {
    // An emptied note sends nothing with the move, and the comment stays where the person left it.
    await expect.poll(() => holder('empty-card')).toBe('claude:lead');
    expect((await inbox.detail('empty-card')).card.reassignedFrom?.at(-1)?.note).toBeUndefined();
    await page.locator('.q.dim', { hasText: 'Which lockfile wins?' }).click();
    expect(await page.locator('.focus-card textarea').first().inputValue()).toBe(long);
  } finally {
    kid.stop();
    lead.stop();
  }
});

test('carries the comment in the box on screen when a revision turned the card into its own HTML', async ({ page }) => {
  await inbox.agent.post({ id: 'flip-card', agent: 'claude:kid', title: 'Which lockfile wins?', priority: 'now', approvals: APPROVALS, origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  await inbox.agent.post({ id: 'flip-next', agent: 'claude:kid', title: 'A card that waits' });
  const kid = inbox.listen('claude:kid', KID);
  const lead = inbox.listen('claude:lead', LEAD);
  try {
    await inbox.open(page);
    await page.locator('.q', { hasText: 'Which lockfile wins?' }).click();
    // The person types on the drawn body, and a revision then brings the card's own HTML, whose page draws its own box.
    await page.locator('.focus-card textarea').first().fill('An older note about the drawn body.');
    await inbox.agent.post({ id: 'flip-card', agent: 'claude:kid', title: 'Which lockfile wins?', html: '<p>Pick a lockfile.</p>', approvals: APPROVALS });
    await page.getByRole('button', { name: 'Show this card' }).click();
    const box = page.locator('.focus-card textarea').last();
    await box.fill('Keep the lockfile from the nightly branch.');
    expect(await page.evaluate(() => localStorage.getItem('draft:flip-card:1'))).toContain('An older note about the drawn body.');
    await holdBack(page);
    // The note holds the words in the box on screen, not the drawn body's earlier draft.
    await sendHandOver(page, 'Keep the lockfile from the nightly branch.');
    await expect.poll(async () => (await inbox.detail('flip-card')).card.reassignedFrom?.at(-1)?.note).toBe('Keep the lockfile from the nightly branch.');
    expect((await eventOn(lead, 'reassigned')).card.reassignedFrom?.at(-1)?.note).toBe('Keep the lockfile from the nightly branch.');
    // The draft nobody could see still has its words, and the box that sent its comment is empty.
    expect(await page.evaluate(() => localStorage.getItem('draft:flip-card:1'))).toContain('An older note about the drawn body.');
    expect(await page.evaluate(() => localStorage.getItem('draft:flip-card:comment'))).toBeNull();
  } finally {
    kid.stop();
    lead.stop();
  }
});

test('forgets only the box the note came from, and keeps words typed in the other', async ({ page }) => {
  await inbox.agent.post({ id: 'two-box', agent: 'claude:kid', title: 'Which lockfile wins?', priority: 'now', approvals: APPROVALS, origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  await inbox.agent.post({ id: 'two-next', agent: 'claude:kid', title: 'A card that waits' });
  const kid = inbox.listen('claude:kid', KID);
  const lead = inbox.listen('claude:lead', LEAD);
  try {
    await inbox.open(page);
    await page.locator('.q', { hasText: 'Which lockfile wins?' }).click();
    // A card that was an HTML card keeps its comment in `draft:<id>:comment`, and the drawn form keeps the note's words in
    // the version draft: the hand-over sends the version draft's words and must leave the other box alone.
    await page.evaluate(() => localStorage.setItem('draft:two-box:comment', 'Words typed in the HTML box, never sent.'));
    await page.locator('.focus-card textarea').first().fill('Keep the lockfile from the nightly branch.');
    await holdBack(page);
    await sendHandOver(page, 'Keep the lockfile from the nightly branch.');
    await expect.poll(async () => (await inbox.detail('two-box')).card.reassignedFrom?.at(-1)?.note).toBe('Keep the lockfile from the nightly branch.');
    // The box that held the note is empty, and the other box still has what the person typed in it.
    const kept = await page.evaluate(() => localStorage.getItem('draft:two-box:comment'));
    expect(kept).toBe('Words typed in the HTML box, never sent.');
    const form = await page.evaluate(() => localStorage.getItem('draft:two-box:1'));
    expect(form).not.toContain('Keep the lockfile from the nightly branch.');
  } finally {
    kid.stop();
    lead.stop();
  }
});

test('forgets only the comment once it travelled, and keeps the option the person picked', async ({ page }) => {
  await inbox.agent.post({ id: 'pick-card', agent: 'claude:kid', title: 'Which lockfile wins?', priority: 'now', options: [{ label: 'The nightly one' }, { label: 'The one on main' }], approvals: APPROVALS, origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  await inbox.agent.post({ id: 'pick-next', agent: 'claude:kid', title: 'A card that waits' });
  const lead = inbox.listen('claude:lead', LEAD);
  try {
    await inbox.open(page);
    await page.locator('.q', { hasText: 'Which lockfile wins?' }).click();
    // The person picks an option, then types the comment the hand-over carries.
    await page.getByText('The nightly one', { exact: true }).click();
    await page.locator('.focus-card textarea').first().fill('Keep the lockfile from the nightly branch.');
    await holdBack(page);
    const before = await page.evaluate(() => localStorage.getItem('draft:pick-card:1'));
    expect(before).toContain('The nightly one');
    await sendHandOver(page, 'Keep the lockfile from the nightly branch.');
    // Only the comment went: its own key is gone, and the version draft still holds the pick.
    const after = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('draft:pick-card:')));
    expect(after).not.toContain('draft:pick-card:comment');
    const kept = await page.evaluate(() => localStorage.getItem('draft:pick-card:1'));
    expect(kept).toContain('The nightly one');
    expect(kept).not.toContain('Keep the lockfile from the nightly branch.');
    // The card that reopens shows the pick and an empty box, so an answer now carries the pick as it always did.
    await page.locator('.q.dim', { hasText: 'Which lockfile wins?' }).click();
    await expect(page.locator('.focus-card textarea').first()).toHaveValue('');
    // The pick the draft kept is the one the card draws as chosen.
    await expect(page.locator('.focus-card')).toContainText('Your answer');
    await expect(page.getByText('The nightly one', { exact: true })).toHaveCount(1);
  } finally {
    lead.stop();
  }
});

test('leaves the typed comment where it is when the person empties the note', async ({ page }) => {
  const { kid, lead } = await handOverCard(page, {
    id: 'keep-card', comment: 'Keep the lockfile from the nightly branch.', note: 'Keep the lockfile from the nightly branch.',
    extra: { id: 'keep-next', title: 'A card that waits' },
    before: (dialog) => dialog.getByLabel('Note for the receiving agent').fill('').then(() => undefined),
  });
  try {
    await expect.poll(async () => (await inbox.detail('keep-card')).card.reassignedFrom?.at(-1)?.note).toBeUndefined();
    // The comment never travelled, so it stays in the box: the person chose to say nothing with the move.
    await page.locator('.q.dim', { hasText: 'Which lockfile wins?' }).click();
    await expect(page.locator('.focus-card textarea').first()).toHaveValue('Keep the lockfile from the nightly branch.');
  } finally {
    kid.stop();
    lead.stop();
  }
});

test('moves on to the next card after a hand-over, and never comes back to the card it left', async ({ page }) => {
  await inbox.agent.post({ id: 'mo-first', agent: 'claude:kid', title: 'Which lockfile wins?', priority: 'now', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  await inbox.agent.post({ id: 'mo-next', agent: 'claude:kid', title: 'Which port for the relay?', options: [{ label: 'The default one' }] });
  const lead = inbox.listen('claude:lead', { name: 'release lead', harness: 'claude', host: 'laptop' });
  try {
    const dialog = await openAction(page, 'Which lockfile wins?', 'Hand over');
    await dialog.getByRole('radio', { name: /release lead/ }).check();
    await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    // The page moves on to the card that waits, exactly as it does after an answer, and the address follows it.
    await expect(onScreen(page)).toHaveText('Which port for the relay?');
    expect(address(page)).toBe('#card=mo-next');
    await expect(page.locator('.q.dim .t-title')).toHaveText('Which lockfile wins?');
    await pageShot(page, 'hand-over-moved-on');
    // Answering the card that waited leaves nothing needing the person: the card the hand-over left behind is not next.
    await page.getByText('The default one', { exact: true }).click();
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect(page.locator('.focus-card.done')).toContainText('Nothing needs you');
    await expect(onScreen(page)).toHaveCount(0);
    // The card the person handed over is still in the inbox, open, with the agent that took it.
    await expect.poll(() => holder('mo-first')).toBe('claude:lead');
    expect(await stateOf('mo-first')).toBe('open');
  } finally {
    lead.stop();
  }
});

test('finds a card the person handed over when they search for its title', async ({ page }) => {
  await inbox.agent.post({ id: 'find-moved', agent: 'claude:kid', title: 'Which lockfile wins?', priority: 'now', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const lead = inbox.listen('claude:lead', { name: 'release lead', harness: 'claude', host: 'laptop' });
  try {
    const dialog = await openAction(page, 'Which lockfile wins?', 'Hand over');
    await dialog.getByRole('radio', { name: /release lead/ }).check();
    await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    // The list draws it in Sent, so the search above the list has to find it.
    await page.getByLabel('Search cards').fill('Which lockfile wins?');
    await expect(page.locator('.search-count')).toHaveText('1 card matches');
    await expect(page.locator('.q.dim .t-title')).toHaveText('Which lockfile wins?');
    // The agent the card has now is part of what a search reads, so its name finds the card too.
    await page.getByLabel('Search cards').fill('claude:lead');
    await expect(page.locator('.search-count')).toHaveText('1 card matches');
  } finally {
    lead.stop();
  }
});

test('names the agent of the newer hand-over when a state read from between two of them lands after both', async ({ page }) => {
  await inbox.agent.post({ id: 'twice-card', agent: 'claude:kid', title: 'Which lockfile wins?', priority: 'now', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const one = inbox.listen('claude:one', { name: 'release lead one', harness: 'claude', host: 'laptop' });
  const two = inbox.listen('claude:two', { name: 'release lead two', harness: 'claude', host: 'laptop' });
  try {
    await inbox.open(page);
    await page.locator('.q', { hasText: 'Which lockfile wins?' }).click();
    await page.locator('.focus-card').getByRole('button', { name: 'Hand over', exact: true }).click();
    let dialog = page.getByRole('dialog', { name: 'Hand over this card' });
    await dialog.getByRole('radio', { name: /release lead one/ }).check();
    await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    // The next read of the state is held, and it answers with the card after this first hand-over only. Every read after
    // it waits too, so the reply from between the two moves is the last one the page hears.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let releaseLater: () => void = () => {};
    const later = new Promise<void>((resolve) => { releaseLater = resolve; });
    let reads = 0;
    await page.route('**/v1/state', async (route) => {
      if (++reads > 1) { await later; await route.fallback(); return; }
      const between = await route.fetch();
      await held;
      await route.fulfill({ response: between });
    });
    // A card that arrives starts that read.
    await inbox.agent.post({ id: 'twice-other', agent: 'claude:kid', title: 'A card that arrives meanwhile' });
    await expect.poll(() => reads).toBeGreaterThanOrEqual(1);
    // The second hand-over, from the row the card left in Sent.
    await page.locator('.q.dim', { hasText: 'Which lockfile wins?' }).click();
    await page.locator('.focus-card').getByRole('button', { name: 'Hand over', exact: true }).click();
    dialog = page.getByRole('dialog', { name: 'Hand over this card' });
    await dialog.getByRole('radio', { name: /release lead two/ }).check();
    await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    // The read from between the two lands now, and the row must still name the agent the person chose last.
    release();
    await expect(page.locator('.q.dim .ico')).toHaveAttribute('aria-label', 'Handed over to release lead two');
    await expect(page.locator('.q.dim .t-title')).toHaveText('Which lockfile wins?');
    await expect(page.locator('.q:not(.dim)', { hasText: 'Which lockfile wins?' })).toHaveCount(0);
    // The reads that carry the second move do not change that either.
    releaseLater();
    await expect(page.locator('.q.dim .ico')).toHaveAttribute('aria-label', 'Handed over to release lead two');
  } finally {
    one.stop();
    two.stop();
  }
});

test('draws a hand-over of an orphaned card in Sent, with no raised hand and no level', async ({ page }) => {
  // The card's agent left more than an hour ago, so the state says `orphaned` and the card waits on the person.
  inbox.putPresence({ agent: 'claude:kid', online: false, lastSeen: Date.now() - 61 * 60 * 1000, origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  await inbox.agent.post({ id: 'orphan-card', agent: 'claude:kid', title: 'Which lockfile wins?', priority: 'now', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const lead = inbox.listen('claude:lead', { name: 'release lead', harness: 'claude', host: 'laptop' });
  try {
    await inbox.open(page);
    await expect(page.locator('.q .ico')).toHaveAttribute('aria-label', 'not connected');
    // Every read of the state after the hand-over waits, so only the page's own fold can put the card right.
    let release: () => void = () => {};
    const later = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/v1/state', async (route) => { await later; await route.fallback(); });
    await page.locator('.q', { hasText: 'Which lockfile wins?' }).click();
    await page.locator('.focus-card').getByRole('button', { name: 'Hand over', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Hand over this card' });
    await dialog.getByRole('radio', { name: /release lead/ }).check();
    await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(page.locator('.q.dim .ico')).toHaveAttribute('aria-label', 'Handed over to release lead');
    await expect(page.locator('.q.dim .t-title')).toHaveText('Which lockfile wins?');
    await expect(page.locator('.q.dim .prio')).toHaveCount(0);
    release();
  } finally {
    lead.stop();
  }
});

test('keeps the card out of the waiting list when a state read answers from before the hand-over', async ({ page }) => {
  await inbox.agent.post({ id: 'race-first', agent: 'claude:kid', title: 'Which lockfile wins?', priority: 'now', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const lead = inbox.listen('claude:lead', { name: 'release lead', harness: 'claude', host: 'laptop' });
  try {
    // One read of the state is held, and it answers with the cards as they stand now, before the hand-over. Every read
    // after it waits too, so nothing corrects the stale reply before the test looks.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let releaseLater: () => void = () => {};
    const later = new Promise<void>((resolve) => { releaseLater = resolve; });
    let reads = 0;
    await page.route('**/v1/state', async (route) => {
      const nth = ++reads;
      if (nth > 2) { await later; await route.fallback(); return; }
      if (nth < 2) { await route.fallback(); return; }
      const before = await route.fetch();
      await held;
      await route.fulfill({ response: before });
    });
    await inbox.open(page);
    await page.locator('.q', { hasText: 'Which lockfile wins?' }).click();
    // A card that arrives starts the read the handler holds above.
    await inbox.agent.post({ id: 'race-other', agent: 'claude:kid', title: 'A card that arrives meanwhile' });
    await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
    await page.locator('.focus-card').getByRole('button', { name: 'Hand over', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Hand over this card' });
    await dialog.getByRole('radio', { name: /release lead/ }).check();
    await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    // The held reply lands after the move, and the card the person gave away must stay where it went.
    release();
    await expect(page.locator('.q.dim .t-title')).toHaveText('Which lockfile wins?');
    releaseLater();
  } finally {
    lead.stop();
  }
});

test('stays where the person left it when the card it handed over is closed by its new owner', async ({ page }) => {
  await inbox.agent.post({ id: 'nc-first', agent: 'claude:kid', title: 'Which lockfile wins?', priority: 'now', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  await inbox.agent.post({ id: 'nc-next', agent: 'claude:kid', title: 'Which port for the relay?', options: [{ label: 'The default one' }] });
  const lead = inbox.listen('claude:lead', { name: 'release lead', harness: 'claude', host: 'laptop' });
  try {
    const dialog = await openAction(page, 'Which lockfile wins?', 'Hand over');
    await dialog.getByRole('radio', { name: /release lead/ }).check();
    await dialog.getByRole('button', { name: 'Hand over', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(onScreen(page)).toHaveText('Which port for the relay?');
    // Its new owner closes it, once the inbox has given that session the card.
    await expect.poll(() => holder('nc-first')).toBe('claude:lead');
    await closeCard('nc-first');
    await expect.poll(() => stateOf('nc-first')).toBe('closed');
    // The view stays on the card that waits: a close does not bring the card the person handed over back.
    await expect(onScreen(page)).toHaveText('Which port for the relay?');
    expect(address(page)).toBe('#card=nc-next');
    // It stays where a closed card lives, in Sent, and answering the card that waited still says nothing needs you.
    await expect(page.locator('.q.dim .t-title')).toHaveText('Which lockfile wins?');
    await pageShot(page, 'hand-over-closed-by-its-owner');
    await page.getByText('The default one', { exact: true }).click();
    await page.getByRole('button', { name: 'Send answer' }).click();
    await expect(page.locator('.focus-card.done')).toContainText('Nothing needs you');
    await expect(onScreen(page)).toHaveCount(0);
  } finally {
    lead.stop();
  }
});

test('forwards an answered card without touching its answer, which stays with the agent that has it', async ({ page }) => {
  await inbox.agent.post({ id: 'fwd-answered', agent: 'claude:kid', title: 'Retry the flaky job?', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const saved = await fetch(`${inbox.server.url}/v1/cards/fwd-answered/answer`, {
    method: 'POST',
    headers: { authorization: `Bearer ${inbox.server.ownerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ comment: 'Yes, once.' }),
  });
  expect(saved.ok).toBe(true);
  const taker = inbox.listen('claude:answer-taker', { name: 'answer taker', harness: 'claude', host: 'laptop' });
  try {
    // The answered card waits in the outbox, with its receipt, and it still takes the forward action.
    const dialog = await openAction(page, 'Retry the flaky job?', 'Forward');
    const focus = page.locator('.focus-card');
    await expect(focus.locator('.receipt')).toBeVisible();
    await dialog.getByRole('radio', { name: /answer taker/ }).check();
    await dialog.getByRole('button', { name: 'Forward', exact: true }).click();
    await page.locator('.q', { hasText: 'Retry the flaky job?' }).click();
    await expect(focus.locator('.forward-sent')).toContainText('Sent a copy to answer taker');
    // The answer stays where it was.
    expect(await holder('fwd-answered')).toBe('claude:kid');
    expect(await stateOf('fwd-answered')).toBe('answered');
    // The copy itself reaches that agent, and the check that the answer did not follow it gives a delivery that would
    // trail the copy time to arrive: an assertion that sampled the stream at once would pass before it could.
    expect((await eventOn(taker, 'card')).forwardOf?.id).toBe('fwd-answered');
    await page.waitForTimeout(300);
    expect(taker.events.filter((e) => e.type === 'answer')).toHaveLength(0);
  } finally {
    taker.stop();
  }
});

test('offers the agents a card reaches now, and finds an offline one by its name', async ({ page }) => {
  await inbox.agent.post({ id: 'fwd-mine', agent: 'claude:kid', title: 'Which port for the relay?', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  // A session that left an hour ago still has a name in the inbox, and a card it posted.
  inbox.putPresence({ agent: 'pi:nightly', online: false, lastSeen: Date.now() - 60 * 60 * 1000, origin: { name: 'nightly build', harness: 'pi', host: 'builder' } });
  await inbox.agent.post({ id: 'fwd-nightly', agent: 'pi:nightly', title: 'Bump the lockfile?', origin: { name: 'nightly build', harness: 'pi', host: 'builder' } });
  const dialog = await openAction(page, 'Which port for the relay?', 'Forward');
  // Nothing is connected in this inbox, so the list names nobody until the person types a name.
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await expect(dialog).toContainText('No agent is connected now. Type a name to find one that is offline.');
  await dialog.getByLabel('Search the agents').fill('nightly');
  const offline = dialog.getByRole('radio', { name: /nightly build/ });
  await expect(offline).toBeVisible();
  await expect(dialog.locator('.forward-agent', { hasText: 'nightly build' })).toContainText('pi · builder');
  await expect(dialog.locator('.forward-agent', { hasText: 'nightly build' })).toContainText('Last seen 1 h ago');
  await offline.check();
  await dialog.getByRole('button', { name: 'Forward', exact: true }).click();
  // A card sent to an agent that is offline waits for its session, and its own agent keeps it meanwhile.
  await expect(dialog).not.toBeVisible();
  await page.locator('.q', { hasText: 'Which port for the relay?' }).click();
  await expect(page.locator('.focus-card').locator('.forward-sent')).toContainText('Sent a copy to nightly build');
  expect(await holder('fwd-mine')).toBe('claude:kid');
});

test('keeps the picker on the keyboard, and opens with the cursor in the note', async ({ page }) => {
  await inbox.agent.post({ id: 'fwd-noted', agent: 'claude:kid', title: 'Which branch for the hotfix?', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const notes = inbox.listen('pi:notes', { name: 'note taker', harness: 'pi', host: 'builder' });
  try {
    const dialog = await openAction(page, 'Which branch for the hotfix?', 'Forward');
    const note = dialog.getByLabel('Note for the receiving agent');
    await expect(note).toBeVisible();
    await expect(note).toBeFocused();
    // The form caps the note at the length the inbox takes.
    await expect(note).toHaveAttribute('maxlength', '2000');
    await note.fill('Take the lockfile from the nightly branch, not the one on main.');
    // Tab leaves the note for the search, the search leaves one row, and the arrow keys and Space pick it.
    await page.keyboard.press('Tab');
    await expect(dialog.getByLabel('Search the agents')).toBeFocused();
    await page.keyboard.type('note taker');
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('radio', { name: /note taker/ })).toBeFocused();
    await page.keyboard.press('Space');
    await expect(dialog.getByRole('radio', { name: /note taker/ })).toBeChecked();
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('button', { name: 'Forward', exact: true })).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog).not.toBeVisible();
    // The agent the person forwarded to reads the note in the copy it receives, without asking for it.
    expect((await eventOn(notes, 'card')).card.text).toContain('Take the lockfile from the nightly branch, not the one on main.');
  } finally {
    notes.stop();
  }
});

test('keeps the note field at 16 pixels on a phone, so iOS never zooms into the card while the person types', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await inbox.agent.post({ id: 'fwd-phone', agent: 'claude:kid', title: 'Which name for the branch?', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const dialog = await openAction(page, 'Which name for the branch?', 'Forward');
  const size = await dialog.getByLabel('Note for the receiving agent').evaluate((el) => getComputedStyle(el).fontSize);
  expect(size).toBe('16px');
});

/** The padding of the dialog itself, just inside its top edge: the click lands on the dialog element rather than on
 * one of its children, and it is a point inside the box the person reads. The position is measured when the click
 * happens, so a dialog that moved while the test ran still gets a click inside it. */
const dialogPadding = { x: 20, y: 4 };

test('stays open on a click inside it, and closes only on the backdrop, Escape or Cancel', async ({ page }) => {
  await inbox.agent.post({ id: 'fwd-keep', agent: 'claude:kid', title: 'Which branch for the revert?', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const dialog = await openAction(page, 'Which branch for the revert?', 'Forward');
  // A click on the dialog's own words reads them, and changes nothing.
  await dialog.getByText('A copy goes to the agent you pick, with your note.').click();
  await expect(dialog).toBeVisible();
  // A click on the dialog's own padding is a click inside the dialog too: the person missed a button by a few pixels,
  // which is no reason to dismiss the note they were typing.
  await dialog.click({ position: dialogPadding });
  await expect(dialog).toBeVisible();
  // The backdrop outside it is one way out, and Cancel is another. Escape is the third, and the page's own shortcut
  // for leaving the card takes that key, so this test leaves it to the keyboard test of the page.
  await page.mouse.click(5, 5);
  await expect(dialog).not.toBeVisible();
  await page.locator('.focus-card').getByRole('button', { name: 'Forward', exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).not.toBeVisible();
});

test('keeps the picker open on a key press after a press that started on the backdrop', async ({ page }) => {
  await inbox.agent.post({ id: 'fwd-keys', agent: 'claude:kid', title: 'Which tag for the release?', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const taker = inbox.listen('claude:keyboard', { name: 'keyboard taker', harness: 'claude', host: 'laptop' });
  try {
    const dialog = await openAction(page, 'Which tag for the release?', 'Forward');
    // A press that starts on the backdrop and ends inside the dialog closes nothing. The click the keyboard makes next
    // reports no position at all, and that is no backdrop either.
    const box = await dialog.boundingBox();
    if (!box) throw new Error('the dialog has no box');
    await page.mouse.move(5, 5);
    await page.mouse.down();
    await page.mouse.move(box.x + 30, box.y + 30);
    await page.mouse.up();
    await expect(dialog).toBeVisible();
    // A radio picked with the keyboard closes nothing: a dialog that closed here would lose the note and the pick.
    await dialog.getByRole('radio', { name: /keyboard taker/ }).focus();
    await page.keyboard.press('Space');
    await expect(dialog.getByRole('radio', { name: /keyboard taker/ })).toBeChecked();
    await expect(dialog).toBeVisible();
    // Enter on the button forwards, and the copy reaches the agent the person picked.
    await dialog.getByRole('button', { name: 'Forward', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(dialog).not.toBeVisible();
    await page.locator('.q', { hasText: 'Which tag for the release?' }).click();
    await expect(page.locator('.focus-card').locator('.forward-sent')).toContainText('Sent a copy to keyboard taker');
    expect((await eventOn(taker, 'card')).forwardOf?.id).toBe('fwd-keys');
  } finally {
    taker.stop();
  }
});
