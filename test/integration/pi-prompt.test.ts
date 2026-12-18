// The pi extension turns each prompt span a session waits on into one blocked card, and types an answer from the card
// into that session's own pane.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yourAttention from '../../src/integrations/pi/extension.ts';
import type { Card } from '../../src/core/types.ts';
import { setHome } from '../home-env.ts';
import { start, until, type Harness } from './harness.ts';

let h: Harness;
const savedPane = process.env['HERDR_PANE_ID'];
const savedBin = process.env['HERDR_BIN_PATH'];
let restoreHome = (): void => {};
before(async () => { h = await start(); restoreHome = setHome(h.home); });
after(async () => {
  // The last session's stream keeps retrying a closed inbox, so it is shut down before the inbox goes.
  await handlers.get('session_shutdown')?.({}, ctx);
  await h.stop();
  restoreHome();
  if (savedPane === undefined) delete process.env['HERDR_PANE_ID']; else process.env['HERDR_PANE_ID'] = savedPane;
  if (savedBin === undefined) delete process.env['HERDR_BIN_PATH']; else process.env['HERDR_BIN_PATH'] = savedBin;
});

type Handler = (event: unknown, ctx: unknown) => unknown;
const handlers = new Map<string, Handler>();
const tools = new Map<string, unknown>();
const sent: string[] = [];
// Each test runs its own session, so one test's cards stay out of the next one's queue.
let session = '';
const ctx = { isIdle: () => true, sessionManager: { getSessionId: () => session, getCwd: () => '/repo', getSessionName: () => 'card inbox' } };
const pi = {
  on: (name: string, fn: Handler) => { handlers.set(name, fn); },
  registerTool: (t: { name: string }) => { tools.set(t.name, t); },
  sendUserMessage: (text: string) => { sent.push(text); },
  sendMessage: () => {},
};

const PROMPT_SCREEN = [
  '╭──────────────────────────────────────╮',
  '│ Pick a database                      │',
  '│ ❯ SQLite                             │',
  '│   Postgres                           │',
  '╰──────────────────────────────────────╯',
].join('\n');

/** A herdr that logs each command, reads its screen from a file the test writes, and writes what it is told when a key
 * goes out, the way a prompt redraws on the answer it took. An empty screen stands for a prompt that closed. */
function fakeHerdr(afterKey = ''): { bin: string; screen(screen: string): void; calls(): string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-pi-prompt-'));
  const screen = path.join(dir, 'screen');
  const log = path.join(dir, 'calls');
  fs.writeFileSync(screen, PROMPT_SCREEN);
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(dir, 'herdr'), `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$1 $2" in
  'pane current') printf '%s' '{"result":{"pane":{"pane_id":"w7:p1","tab_id":"w7:t1","workspace_id":"w7"}}}' ;;
  'tab get') printf '%s' '{"result":{"tab":{"tab_id":"w7:t1","label":"prompt test"}}}' ;;
  'workspace get') printf '%s' '{"result":{"workspace":{"workspace_id":"w7","label":"Tests"}}}' ;;
  'pane read') cat '${screen}' ;;
  'agent send-keys') printf '%s' '${afterKey}' > '${screen}' ;;
esac
exit 0
`, { mode: 0o755 });
  return {
    bin: path.join(dir, 'herdr'),
    screen: (text: string) => fs.writeFileSync(screen, text),
    calls: () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean),
  };
}

/** A session started under the environment a test gives it, with its handlers in the maps above. */
async function connect(name: string, env: { pane?: string; herdr: string }): Promise<void> {
  session = name;
  if (env.pane === undefined) delete process.env['HERDR_PANE_ID']; else process.env['HERDR_PANE_ID'] = env.pane;
  process.env['HERDR_BIN_PATH'] = env.herdr;
  handlers.clear();
  tools.clear();
  sent.length = 0;
  yourAttention(pi as never);
  await handlers.get('session_start')?.({}, ctx);
  await until(async () => ((await h.stored()) as { presence: Record<string, { online: boolean }> }).presence[`pi:${session}`]?.online);
}

const startPrompt = (kind: string, title?: string): Promise<unknown> =>
  Promise.resolve(handlers.get('ui_prompt_start')?.({ type: 'ui_prompt_start', reason: 'ui_prompt', kind, ...(title ? { title } : {}) }, ctx));
const endPrompt = (): Promise<unknown> => Promise.resolve(handlers.get('ui_prompt_end')?.({ type: 'ui_prompt_end', reason: 'ui_prompt' }, ctx));

const cards = async (): Promise<Card[]> => ((await h.stored()) as { cards: Card[] }).cards.filter((c) => c.agent === `pi:${session}`);
const oneCard = async (): Promise<Card> => until(async () => {
  const all = await cards();
  return all.length === 1 ? all[0] : undefined;
});
const closed = async (id: string): Promise<Card['closed']> => until(async () => (await cards()).find((c) => c.id === id)?.closed);

describe('a prompt a pi session waits on', () => {
  let herdr: ReturnType<typeof fakeHerdr>;
  beforeEach(async () => {
    await handlers.get('session_shutdown')?.({}, ctx);
    herdr = fakeHerdr();
  });

  // The fake herdr is a shell script, so these two exercise the wiring on a POSIX host only; the place parsing itself
  // is covered by the unit test, which injects the Herdr function.
  it('posts one blocked card that names the session, the prompt and its pane', { skip: process.platform === 'win32' ? 'the fake herdr is a shell script' : false }, async () => {
    await connect('pi-prompt-1', { pane: 'w7:p1', herdr: herdr.bin });
    await startPrompt('select', 'Pick a database');
    const card = await oneCard();
    assert.equal(card.kind, 'blocked');
    assert.equal(card.priority, 'now');
    assert.equal(card.title, 'card inbox is waiting for you');
    assert.match(card.text ?? '', /card inbox \(pi-prompt-1\) is waiting at the select prompt: "Pick a database"\./);
    assert.match(card.text ?? '', /types it into the pane/);
    assert.equal(card.options, undefined, 'the prompt labels never reach the extension, so the card offers none');
    // A blocked card keeps the default delivery: `none` would keep the answer from the one integration that types it.
    assert.equal(card.deliver, 'stream');
    assert.equal(card.origin?.herdrPane, 'w7:p1');
    assert.equal(card.origin?.herdrWorkspace, 'Tests');
    assert.equal(card.origin?.herdrTab, 'prompt test');
  });

  it('posts one card for two overlapping prompts', async () => {
    await connect('pi-prompt-2', { pane: 'w7:p1', herdr: herdr.bin });
    await startPrompt('select', 'Pick a database');
    await oneCard();
    await startPrompt('input', 'Name the cache');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await cards()).length, 1);
  });

  it('closes the card as answered in the terminal when the prompt ends', async () => {
    await connect('pi-prompt-3', { pane: 'w7:p1', herdr: herdr.bin });
    await startPrompt('confirm', 'Run the tests?');
    const card = await oneCard();
    await endPrompt();
    assert.equal((await closed(card.id))?.kind, 'answered-in-terminal');
  });

  it('types an answer from the card into the session pane once, closes as resolved, and leaves the model out', { skip: process.platform === 'win32' ? 'the fake herdr is a shell script' : false }, async () => {
    await connect('pi-prompt-4', { pane: 'w7:p1', herdr: herdr.bin });
    await startPrompt('select', 'Pick a database');
    const card = await oneCard();
    await h.owner('POST', `/v1/cards/${card.id}/answer`, { comment: 'SQLite' });
    assert.equal((await closed(card.id))?.kind, 'resolved');
    const keys = herdr.calls().filter((c) => c.startsWith('agent send-keys'));
    assert.deepEqual(keys, ['agent send-keys w7:p1 SQLite']);
    assert.ok(!sent.some((m) => m.includes(card.id)), 'the model is asked nothing about the answer the prompt already took');
  });

  it('hands the model the guidance bundled with a prompt answer, and marks the card read once the model holds it', { skip: process.platform === 'win32' ? 'the fake herdr is a shell script' : false }, async () => {
    await connect('pi-prompt-guidance', { pane: 'w7:p1', herdr: herdr.bin });
    // Another agent proposes it, and the person approves it for this session without waking it.
    const proposed = (await (await h.owner('POST', '/v1/guidance', { replace_all_with: 'Name the tradeoff.', message: 'One rule.', agent: 'someone-else' })).json()) as { id: string };
    assert.equal((await h.owner('POST', `/v1/cards/${proposed.id}/answer`, { values: { choice: 'approve', agents: [`pi:${session}`] } })).status, 200);
    await startPrompt('select', 'Pick a database');
    const card = await oneCard();
    await h.owner('POST', `/v1/cards/${card.id}/answer`, { comment: 'SQLite' });
    const message = await until(() => sent.find((m) => m.includes('approved new card guidance')));
    assert.match(message, /Name the tradeoff\./);
    assert.ok(!message.includes('SQLite'), 'the answer the prompt took stays out of the message');
    const readAt = async (): Promise<number | null | undefined> => ((await (await h.owner('GET', `/v1/cards/${card.id}`)).json()) as { answer?: { readAt?: number | null } }).answer?.readAt;
    assert.equal((await closed(card.id))?.kind, 'resolved');
    assert.equal(await readAt() ?? null, null, 'unread until the model holds the message');
    await handlers.get('context')?.({ messages: [{ role: 'user', content: message }] }, ctx);
    await until(async () => await readAt() ?? undefined);
  });

  it('refuses an answer to a prompt that changed, and types nothing', async () => {
    await connect('pi-prompt-5', { pane: 'w7:p1', herdr: herdr.bin });
    await startPrompt('select', 'Pick a database');
    const card = await oneCard();
    herdr.screen('╭──────────────────────────╮\n│ Which region?            │\n╰──────────────────────────╯');
    await h.owner('POST', `/v1/cards/${card.id}/answer`, { comment: 'SQLite' });
    const outcome = (await closed(card.id))?.outcome ?? '';
    assert.match(outcome, /changed or closed/);
    assert.deepEqual(herdr.calls().filter((c) => c.startsWith('agent send-keys')), [], 'no keystroke lands on a prompt that moved on');
  });

  it('posts an informational card without a pane, and refuses an answer on it', async () => {
    await connect('pi-prompt-nopane', { herdr: herdr.bin });
    await startPrompt('input', 'Name the cache');
    const card = await oneCard();
    assert.equal(card.origin?.herdrPane, undefined);
    assert.match(card.text ?? '', /runs outside a herdr pane/);
    await h.owner('POST', `/v1/cards/${card.id}/answer`, { comment: 'shared' });
    const outcome = (await closed(card.id))?.outcome ?? '';
    assert.match(outcome, /no herdr pane/);
    assert.deepEqual(herdr.calls().filter((c) => c.startsWith('agent send-keys')), []);
  });

  it('closes the card whose prompt ends while the card is being posted', { skip: process.platform === 'win32' ? 'the fake herdr is a shell script' : false }, async () => {
    await connect('pi-prompt-late-end', { pane: 'w7:p1', herdr: herdr.bin });
    // The end lands while started() reads the pane and posts the card, so no later end comes for it.
    const posting = startPrompt('select', 'Pick a database');
    await endPrompt();
    await posting;
    const card = await oneCard();
    assert.equal((await closed(card.id))?.kind, 'answered-in-terminal');
  });

  it('sends Enter for a prompt with no title while its box still waits on the screen', { skip: process.platform === 'win32' ? 'the fake herdr is a shell script' : false }, async () => {
    herdr = fakeHerdr(PROMPT_SCREEN);
    await connect('pi-prompt-custom-enter', { pane: 'w7:p1', herdr: herdr.bin });
    await startPrompt('custom');
    const card = await oneCard();
    await h.owner('POST', `/v1/cards/${card.id}/answer`, { comment: 'SQLite' });
    assert.equal((await closed(card.id))?.outcome, 'Typed your answer in its session.');
    assert.deepEqual(herdr.calls().filter((c) => c.startsWith('agent send-keys')), ['agent send-keys w7:p1 SQLite', 'agent send-keys w7:p1 enter']);
  });

  it('sends no Enter into the agent that took over when a prompt with no title leaves the screen', { skip: process.platform === 'win32' ? 'the fake herdr is a shell script' : false }, async () => {
    herdr = fakeHerdr('Running the migration…\nWrote 3 files.\n');
    await connect('pi-prompt-custom-gone', { pane: 'w7:p1', herdr: herdr.bin });
    await startPrompt('custom');
    const card = await oneCard();
    await h.owner('POST', `/v1/cards/${card.id}/answer`, { comment: 'SQLite' });
    const outcome = (await closed(card.id))?.outcome ?? '';
    assert.deepEqual(herdr.calls().filter((c) => c.startsWith('agent send-keys')), ['agent send-keys w7:p1 SQLite'], 'the words go in, and no Enter follows the prompt');
    assert.match(outcome, /without Enter: the prompt was not on the screen/);
  });

  it('sends no Enter into an agent that resumed behind the frame the prompt left on the screen', { skip: process.platform === 'win32' ? 'the fake herdr is a shell script' : false }, async () => {
    // The terminal answers the prompt with the words typed on the card, and the agent that resumes prints under the
    // frame it left behind, so the screen still shows the same borders.
    herdr = fakeHerdr(`${PROMPT_SCREEN}\nRunning the migration…\nWrote 3 files.\n`);
    await connect('pi-prompt-custom-left-behind', { pane: 'w7:p1', herdr: herdr.bin });
    await startPrompt('custom');
    const card = await oneCard();
    await h.owner('POST', `/v1/cards/${card.id}/answer`, { comment: 'SQLite' });
    const outcome = (await closed(card.id))?.outcome ?? '';
    assert.match(outcome, /without Enter: the prompt was not on the screen/);
    assert.deepEqual(herdr.calls().filter((c) => c.startsWith('agent send-keys')), ['agent send-keys w7:p1 SQLite'], 'no Enter follows the frame the prompt left behind');
  });

  it('refuses an answer for a prompt with no title whose frame no longer closes the screen', { skip: process.platform === 'win32' ? 'the fake herdr is a shell script' : false }, async () => {
    await connect('pi-prompt-custom-moved-on', { pane: 'w7:p1', herdr: herdr.bin });
    await startPrompt('custom');
    const card = await oneCard();
    herdr.screen(`${PROMPT_SCREEN}\nRunning the migration…\nWrote 3 files.\n`);
    await h.owner('POST', `/v1/cards/${card.id}/answer`, { comment: 'SQLite' });
    const outcome = (await closed(card.id))?.outcome ?? '';
    assert.match(outcome, /has no title/);
    assert.deepEqual(herdr.calls().filter((c) => c.startsWith('agent send-keys')), [], 'nothing goes into an agent that resumed');
  });

  it('refuses an answer on a prompt card older than the last five, instead of handing it to the model', { skip: process.platform === 'win32' ? 'the fake herdr is a shell script' : false }, async () => {
    await connect('pi-prompt-old', { pane: 'w7:p1', herdr: herdr.bin });
    const ids: string[] = [];
    for (let i = 1; i <= 6; i++) {
      await startPrompt('input', `Question ${i}`);
      const all = await until(async () => { const now = await cards(); return now.length === i ? now : undefined; });
      ids.push(all.map((c) => c.id).find((id) => !ids.includes(id)) ?? '');
      await endPrompt();
    }
    await h.owner('POST', `/v1/cards/${ids[0]}/answer`, { comment: 'SQLite' });
    const done = await until(async () => {
      const card = (await cards()).find((c) => c.id === ids[0]);
      return card?.closed?.kind === 'resolved' ? card : undefined;
    });
    assert.match(done.closed?.outcome ?? '', /closed before your answer arrived/);
    assert.ok(!sent.some((m) => m.includes(ids[0]!)), 'the model hears nothing of an answer on an old prompt card');
  });

  it('clears a card the terminal answered the way it clears a resolved one', { skip: process.platform === 'win32' ? 'the fake herdr is a shell script' : false }, async () => {
    await connect('pi-prompt-clear', { pane: 'w7:p1', herdr: herdr.bin });
    await startPrompt('confirm', 'Run the tests?');
    const card = await oneCard();
    await endPrompt();
    assert.equal((await closed(card.id))?.kind, 'answered-in-terminal');
    const cleared = await h.owner('POST', '/v1/archive');
    assert.equal(cleared.status, 200);
    assert.equal(((await cleared.json()) as { archived: number }).archived >= 1, true, 'the route counts the card among the ones it clears');
    await until(async () => ((await cards()).some((c) => c.id === card.id) ? undefined : true));
  });
});
