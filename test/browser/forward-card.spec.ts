// The person forwards a card to an agent they pick: the page offers it on every card it draws, the dialog lists the
// agents a card reaches now with the harness and the machine presence reported, a search finds one that is offline,
// and the card then says who had it and who took it.
import { expect, test } from '@playwright/test';
import { startInbox, type TestInbox } from './inbox.ts';

let inbox: TestInbox;
test.beforeAll(async () => { inbox = await startInbox(); });
test.afterAll(async () => { await inbox.close(); });

// Set SHOTS to a folder to keep a picture of the card and of the dialog, for the pull request.
const shot = (page: import('@playwright/test').Page, name: string) => process.env['SHOTS'] ? page.locator('.focus-card').screenshot({ path: `${process.env['SHOTS']}/${name}.png` }) : undefined;
const dialogShot = (page: import('@playwright/test').Page, name: string) => process.env['SHOTS'] ? page.getByRole('dialog').screenshot({ path: `${process.env['SHOTS']}/${name}.png` }) : undefined;

test('forwards a waiting card to the agent the person picks, and says on the card where it went', async ({ page }) => {
  await inbox.agent.post({
    id: 'fwd-card', agent: 'claude:kid', title: 'Which schema for the sessions table?',
    text: 'Two migrations are ready, and one drops the table the other fills.',
    recommendation: 'Take the additive one first.',
    options: [{ id: 'add', label: 'Add the column', description: 'Keep the old rows.' }, { id: 'drop', label: 'Drop and rebuild' }],
    origin: { name: 'fix-login', harness: 'claude', host: 'laptop' },
  });
  // A session connected now, which the picker offers before anything is typed.
  const lead = inbox.listen('claude:lead', { name: 'release lead', harness: 'claude', host: 'laptop' });
  await inbox.agent.post({ id: 'fwd-lead', agent: 'claude:lead', title: 'Ship the release notes?', origin: { name: 'release lead', harness: 'claude', host: 'laptop' } });
  try {
    await inbox.open(page);
    await page.locator('.q', { hasText: 'Which schema for the sessions table?' }).click();
    await shot(page, 'forward-before');
    await page.getByRole('button', { name: 'Forward to another agent' }).click();
    const dialog = page.getByRole('dialog', { name: 'Forward this card' });
    await expect(dialog).toBeVisible();
    // The connected agent is a row, with the harness and the machine its connection reported.
    const row = dialog.getByRole('radio', { name: /release lead/ });
    await expect(row).toBeVisible();
    await expect(dialog.locator('.forward-agent', { hasText: 'release lead' })).toContainText('Claude Code · laptop');
    await dialogShot(page, 'forward-dialog');
    await row.check();
    await dialog.getByRole('button', { name: 'Forward', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    // The card keeps its question, and says who had it and who took it.
    const focus = page.locator('.focus-card');
    await expect(focus.locator('h2.card-title')).toHaveText('Which schema for the sessions table?');
    await expect(focus.locator('.note.reassigned')).toContainText('Forwarded from fix-login to release lead by you');
    await expect(focus.locator('.forward-sent')).toContainText('Forwarded to release lead');
    await shot(page, 'forward-after');
    await expect.poll(async () => (await inbox.state()).cards.find((c) => c.id === 'fwd-card')?.agent).toBe('claude:lead');
    // The agent that took the card hears the move on its own stream.
    await expect.poll(() => lead.events.find((e) => e.type === 'reassigned')?.type).toBe('reassigned');
    const arrival = lead.events.find((e) => e.type === 'reassigned');
    expect(arrival && arrival.type === 'reassigned' && arrival.by).toBe('person');
  } finally {
    lead.stop();
  }
});

test('forwards a card the person already answered, and hands the answer to the agent that took it', async ({ page }) => {
  await inbox.agent.post({ id: 'fwd-answered', agent: 'claude:kid', title: 'Retry the flaky job?', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  const saved = await fetch(`${inbox.server.url}/v1/cards/fwd-answered/answer`, {
    method: 'POST',
    headers: { authorization: `Bearer ${inbox.server.ownerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ comment: 'Yes, once.' }),
  });
  expect(saved.ok).toBe(true);
  // A name of its own, because the earlier test's agent keeps its row for a moment after its stream closes, and two
  // rows with one name would both answer the search for it.
  const lead = inbox.listen('claude:lead-answered', { name: 'answer taker', harness: 'claude', host: 'laptop' });
  try {
    await inbox.open(page);
    // The answered card waits in the outbox, with its receipt, and it still takes the forward action.
    await page.locator('.q', { hasText: 'Retry the flaky job?' }).first().click();
    const focus = page.locator('.focus-card');
    await expect(focus.locator('.receipt')).toBeVisible();
    await focus.getByRole('button', { name: 'Forward to another agent' }).click();
    const dialog = page.getByRole('dialog', { name: 'Forward this card' });
    await dialog.getByRole('radio', { name: /answer taker/ }).check();
    await dialog.getByRole('button', { name: 'Forward', exact: true }).click();
    await expect(focus.locator('.note.reassigned')).toContainText('Forwarded from fix-login to answer taker by you');
    // The answer the person already sent waits for the agent that took the card, and its stream receives it there.
    await expect.poll(async () => (await inbox.state()).states['fwd-answered']).toBe('delivered');
    await expect.poll(() => lead.events.find((e) => e.type === 'answer')?.type).toBe('answer');
    const answer = lead.events.find((e) => e.type === 'answer');
    expect(answer && answer.type === 'answer' && answer.answer.comment).toBe('Yes, once.');
  } finally {
    lead.stop();
  }
});

test('offers the agents a card reaches now, and finds an offline one by its name', async ({ page }) => {
  await inbox.agent.post({ id: 'fwd-mine', agent: 'claude:kid', title: 'Which port for the relay?', origin: { name: 'fix-login', harness: 'claude', host: 'laptop' } });
  // A session that left an hour ago still has a name in the inbox, and a card it posted.
  inbox.putPresence({ agent: 'pi:nightly', online: false, lastSeen: Date.now() - 60 * 60 * 1000, origin: { name: 'nightly build', harness: 'pi', host: 'builder' } });
  await inbox.agent.post({ id: 'fwd-nightly', agent: 'pi:nightly', title: 'Bump the lockfile?', origin: { name: 'nightly build', harness: 'pi', host: 'builder' } });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Which port for the relay?' }).click();
  await page.getByRole('button', { name: 'Forward to another agent' }).click();
  const dialog = page.getByRole('dialog', { name: 'Forward this card' });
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
  const focus = page.locator('.focus-card');
  await expect(focus.locator('.note.reassigned')).toContainText('Forwarded from fix-login to nightly build by you');
  await expect.poll(async () => (await inbox.state()).cards.find((c) => c.id === 'fwd-mine')?.agent).toBe('pi:nightly');
});
