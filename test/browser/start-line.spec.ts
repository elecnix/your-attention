// The line under a card's presence pill says what happens to the answer of a session with no connection, from the
// card's start request (docs/spawners.md, "The line on the card" and "Failure"). Each moment and each failure is a story,
// and a real inbox shows the command and the steps of a spawner as they come. Run `npm run storybook:build` first.
import { expect, test, type Page } from '@playwright/test';
import { spawnerSocket } from '../../src/core/spawners.ts';
import { startInbox, type TestInbox } from './inbox.ts';
import { serveStories } from './stories-server.ts';

let storybook: Awaited<ReturnType<typeof serveStories>> | undefined;
let base = '';
// Unset when the stories or the inbox failed to start: the teardown then skips it, so the run reports that cause.
let inbox: TestInbox;

test.beforeAll(async () => {
  storybook = await serveStories();
  base = storybook.base;
  inbox = await startInbox();
});
test.afterAll(async () => { storybook?.close(); await inbox?.close(); });

const story = (page: Page, name: string) => page.goto(`${base}/iframe.html?id=page--${name}&viewMode=story`);
// The page writes the time in the browser's locale, as 14:02 or 02:02 PM.
const T = '\\d\\d:\\d\\d(?: [AP]M)?';

/** Each story, and the line its card shows. The clock reads the time the page draws in its own locale. */
const LINES: [string, RegExp, boolean][] = [
  ['start-before-answer', /^This session has no connection to the inbox\. When you answer, the spawner on hawthorne starts it again, and your answer goes to it\.$/, true],
  ['start-on-command', /^This session has no connection to the inbox\. Press Start this session and the spawner on hawthorne starts it again\. Otherwise your answer waits until the session reconnects\.$/, true],
  ['start-off', /^This session has no connection to the inbox, so your answer waits until it reconnects\.$/, false],
  ['start-no-harness', /^This session has no connection to the inbox\. The spawner on hawthorne can't start pi sessions, so your answer waits until the session reconnects\.$/, false],
  ['start-no-spawner', /^This session has no connection to the inbox\. No spawner on hawthorne connects to this inbox, so your answer waits until the session reconnects\.$/, false],
  ['start-no-spawner-after-answer', /^No spawner on hawthorne connects to this inbox, so nothing can start this session\. Your answer waits for it to reconnect\.$/, false],
  ['start-waits-for-spawner', new RegExp(`^The inbox has stored your answer\\. The spawner on hawthorne has been offline since ${T}, so the start waits for it\\.$`), false],
  ['start-asked', new RegExp(`^Asked the spawner on hawthorne to start this session at ${T}\\.$`), false],
  ['start-accepted', new RegExp(`^The spawner on hawthorne accepted the start at ${T}, and is starting this session\\.$`), false],
  ['start-queued', /^The spawner on hawthorne queued the start: 2nd in line, because the machine is busy\.$/, false],
  ['start-started', new RegExp(`^Started again on hawthorne at ${T}, in w1:p3\\. Waiting for it to connect\\.$`), false],
  ['start-connected', new RegExp(`^Started again on hawthorne at ${T}, after your answer\\.$`), false],
  ['start-refused', /^The spawner on hawthorne cannot start this session, because its transcript is no longer on that machine\. Hand the card over to another agent\.$/, true],
  ['start-failed', /^The spawner on hawthorne could not start this session: the harness exited with code 1\.$/, true],
  ['start-unacknowledged', new RegExp(`^The spawner on hawthorne took the request at ${T} and has not answered\\. It may have stopped\\. The request goes again when it reconnects\\.$`), true],
  ['start-stalled', new RegExp(`^The spawner on hawthorne began starting this session at ${T} and has not reported since, so it may have stopped part way\\.$`), true],
  ['start-unconnected', new RegExp(`^Started on hawthorne at ${T}, but the session has not connected to this inbox\\. The inbox has stored your answer\\.$`), true],
  ['start-queued-expired', new RegExp(`^The spawner on hawthorne queued the start at ${T} and has not started it in 24 hours, so the request expired\\. The inbox has stored your answer\\.$`), true],
  ['start-expired', new RegExp(`^The spawner on hawthorne has not connected since ${T}, so the start expired after 24 hours\\. The inbox has stored your answer\\.$`), true],
];

for (const [name, text, offer] of LINES) {
  test(`the story ${name} shows its line${offer ? ', and Start this session' : ''}`, async ({ page }) => {
    await story(page, name);
    // A card the person answered sits in the outbox, so the person opens it from there to read its line.
    await page.locator('.q', { hasText: 'Deploy now?' }).click();
    await expect(page.locator('.focus-card .card-title')).toHaveText('Deploy now?');
    const line = page.locator('.focus-card .start-line');
    await expect(line.locator('span').first()).toHaveText(text);
    await expect(line.getByRole('button', { name: 'Start this session' })).toHaveCount(offer ? 1 : 0);
    // A failure describes the start, never the session.
    await expect(line).not.toContainText(/session (has )?(ended|stopped|gone)/);
  });
}

test('a consultation shows In consultation, and no line', async ({ page }) => {
  await story(page, 'consultation');
  await expect(page.locator('.focus-card .pill.consult')).toHaveText('In consultation');
  await expect(page.locator('.focus-card .start-line')).toHaveCount(0);
});

class FakeWs {
  sent: Record<string, unknown>[] = [];
  send(text: string) { this.sent.push(JSON.parse(text) as Record<string, unknown>); }
  close() {}
}

/** A spawner for hawthorne on the test's inbox, with the frames the inbox sent it. */
async function dialSpawner(id: string, host = 'hawthorne') {
  const box = inbox.server.inbox;
  const { token } = await box.createToken(id, 'spawner', { hosts: [host] });
  const ws = new FakeWs();
  const conn = spawnerSocket(box, id, ws, { token: token.id, role: token.role });
  await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: host, hosts: [host], harnesses: ['claude'], capabilities: ['resume'] }));
  return { ws, conn };
}

test('Start this session asks the spawner, and the line follows each step until the session connects', async ({ page }) => {
  const { ws, conn } = await dialSpawner('sp-browser');
  await inbox.agent.post({ id: 'resume-me', agent: 'claude:resume-me', title: 'Ship the fix?', origin: { harness: 'claude', session: 'resume-me', host: 'hawthorne', name: 'ship' } });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Ship the fix?' }).click();
  const line = page.locator('.focus-card .start-line');
  await expect(line.locator('span').first()).toHaveText('This session has no connection to the inbox. When you answer, the spawner on hawthorne starts it again, and your answer goes to it.');

  await line.getByRole('button', { name: 'Start this session' }).click();
  await expect.poll(() => ws.sent.filter((f) => f['type'] === 'start').length).toBe(1);
  const id = String(ws.sent.find((f) => f['type'] === 'start')?.['id']);
  await expect(line.locator('span').first()).toHaveText(new RegExp(`^Asked the spawner on hawthorne to start this session at ${T}\\.$`));
  await expect(line.getByRole('button', { name: 'Start this session' })).toHaveCount(0);

  await conn.message(JSON.stringify({ type: 'start-queued', id, position: 1, reason: 'machine busy' }));
  await expect(line.locator('span').first()).toHaveText('The spawner on hawthorne queued the start: 1st in line, because the machine is busy.');
  await conn.message(JSON.stringify({ type: 'start-accepted', id }));
  await conn.message(JSON.stringify({ type: 'start-started', id, host: 'hawthorne', place: 'tmux:ya-resume-me' }));
  await expect(line.locator('span').first()).toHaveText(new RegExp(`^Started again on hawthorne at ${T}, in tmux:ya-resume-me\\. Waiting for it to connect\\.$`));

  const session = inbox.listen('claude:resume-me');
  await expect(page.locator('.focus-card .pill.on')).toHaveText('Agent listening');
  await expect(line).toHaveText(new RegExp(`^Started again on hawthorne at ${T}, after you pressed Start this session\\.$`));
  session.stop();
});

test('the resume setting off says the answer waits, and takes the command away', async ({ page }) => {
  const { conn } = await dialSpawner('sp-setting');
  await inbox.agent.post({ id: 'never', agent: 'claude:never', title: 'Rotate the key?', origin: { harness: 'claude', session: 'never', host: 'hawthorne' } });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Rotate the key?' }).click();
  const line = page.locator('.focus-card .start-line');
  await expect(line.getByRole('button', { name: 'Start this session' })).toHaveCount(1);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByLabel('Start a session with no connection').selectOption('off');
  await expect.poll(() => inbox.server.inbox.settings().resume).toBe('off');
  await page.reload();
  await page.locator('.q', { hasText: 'Rotate the key?' }).click();
  await expect(page.locator('.focus-card .start-line span').first()).toHaveText('This session has no connection to the inbox, so your answer waits until it reconnects.');
  await expect(page.getByRole('button', { name: 'Start this session' })).toHaveCount(0);
  inbox.server.inbox.setSettings({ resume: 'answer' });
  conn.close();
});

test('a card every spawner refused as no such agent says so and offers no start, until a spawner pairs for its host', async ({ page }) => {
  const { ws, conn } = await dialSpawner('sp-gone', 'gone-host');
  await inbox.agent.post({ id: 'gone-card', agent: 'claude:gone-card', title: 'Merge the branch?', origin: { harness: 'claude', session: 'gone-card', host: 'gone-host', name: 'merge' } });
  await inbox.open(page);
  await page.locator('.q', { hasText: 'Merge the branch?' }).click();
  const line = page.locator('.focus-card .start-line');
  // The answer asks the spawner to start the session, and the spawner refuses.
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(() => ws.sent.filter((f) => f['type'] === 'start').length).toBe(1);
  const id = String(ws.sent.find((f) => f['type'] === 'start')?.['id']);
  await conn.message(JSON.stringify({ type: 'start-refused', id, reason: 'no such agent', detail: '' }));
  // A card the person answered sits in the outbox, so the person opens it from there.
  await page.locator('.q', { hasText: 'Merge the branch?' }).click();
  await expect(line.locator('span').first()).toHaveText('This session has no connection to the inbox, and no machine that serves it has a record of it. The inbox has stored your answer. Hand the card over to another agent to act on it.');
  await expect(line.getByRole('button', { name: 'Start this session' })).toHaveCount(0);

  await dialSpawner('sp-gone-2', 'gone-host');
  // The page reads the start view when it fetches the card, so a reload reads it again with the new spawner.
  await page.reload();
  await page.locator('.q', { hasText: 'Merge the branch?' }).click();
  await expect(line.getByRole('button', { name: 'Start this session' })).toHaveCount(1);
});
