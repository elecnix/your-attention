// Loads the pi extension against a stand-in for pi's ExtensionAPI.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yourAttention from '../../src/integrations/pi/extension.ts';
import type { Card } from '../../src/core/types.ts';
import { base32Encode, totp } from '../../src/core/otp.ts';
import { seal } from '../../web/sealed.js';
import { setHome } from '../home-env.ts';
import { start, triage, until, type Harness } from './harness.ts';

let h: Harness;
// A minute of the ask schedule lasts 100 ms here, so the asks land at 200, 500 and 1000 ms.
const MINUTE = 100;
process.env['YOUR_ATTENTION_CARD_ASK_MINUTE_MS'] = String(MINUTE);
// A card's origin takes the herdr pane from the environment of the process that posts it. These tests run the extension
// in this process, so the pane of the terminal that runs the tests would reach the inbox, and herdr with it.
const savedPane = process.env['HERDR_PANE_ID'];
delete process.env['HERDR_PANE_ID'];
let restoreHome = (): void => {};
before(async () => {
  h = await start();
  restoreHome = setHome(h.home);
});
after(() => {
  if (savedPane !== undefined) process.env['HERDR_PANE_ID'] = savedPane;
});
after(async () => {
  await handlers.get('session_shutdown')?.({}, ctx);
  restoreHome();
  await h.stop();
});

type Handler = (event: unknown, ctx: unknown) => unknown;
const handlers = new Map<string, Handler>();
const tools = new Map<string, { execute: (...a: unknown[]) => Promise<{ content: { text: string }[] }> }>();
/** pi's refusal of a message that names no way to queue it while a turn is processing. */
const PI_BUSY = "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message";
/** What the stand-in refused, so a test that never hears a message can say what pi answered. */
const refusals: string[] = [];
/** What the extension delivered as the person's own words: a user message starts a turn. */
/** What the extension typed into pi, with the moment it arrived. */
const sent: { text: string; options?: { deliverAs?: string }; at: number }[] = [];
/** What pi recorded as the extension's own message: role `custom`, with the type the extension gave it. */
const announced: { message: { customType: string; content: string; display: boolean; details?: unknown }; options?: { triggerTurn?: boolean; deliverAs?: string } }[] = [];
let idle = true;
/**
 * Whether pi is processing a turn at the moment a message arrives, which is pi's own state and not the one
 * `ctx.isIdle()` answers: a turn can start between the reading of the idle state and the call. pi refuses a message
 * that names no way to queue it while a turn is processing, and this stand-in throws exactly what pi throws.
 */
let streaming = false;
/** Whether pi refuses every message, as it does when the session is shutting down. */
let refusing = false;
/** Whether pi refuses the next message even when it names a way to queue it, and takes the one after. */
let refuseOnce = false;
/** The name pi reports for the session, which /name changes while the session runs. */
let piName = 'card inbox';
const ctx = { isIdle: () => idle, sessionManager: { getSessionId: () => 'pi-session-1', getCwd: () => '/repo', getSessionName: () => piName } };
const pi = {
  on: (name: string, fn: Handler) => { handlers.set(name, fn); },
  registerTool: (t: { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[] }> }) => { tools.set(t.name, t); },
  sendUserMessage: (text: string, options?: { deliverAs?: string }) => {
    if (refuseOnce) { refuseOnce = false; refusals.push(PI_BUSY); throw new Error(PI_BUSY); }
    if (refusing) { refusals.push(PI_BUSY); throw new Error(PI_BUSY); }
    if (streaming && options?.deliverAs === undefined) { refusals.push(PI_BUSY); throw new Error(PI_BUSY); }
    sent.push({ text, options, at: Date.now() });
  },
  sendMessage: (message: { customType: string; content: string; display: boolean; details?: unknown }, options?: { triggerTurn?: boolean; deliverAs?: string }) => { announced.push({ message, options }); },
};

/** pi's createBashTool and createLocalBashOperations as pi runs them: the spawn hook gives the environment, and the
 * operations run the command in a real bash and stream its output. */
const piTools = {
  createLocalBashOperations: () => ({
    exec: (command: string, _cwd: string, options: { onData: (d: Buffer) => void; env?: NodeJS.ProcessEnv }) => new Promise<{ exitCode: number | null }>((resolve, reject) => {
      // The session's cwd is a made-up path here, so the command runs where the test runs.
      const child = spawn('bash', ['-c', command], { env: options.env });
      child.stdout.on('data', options.onData);
      child.stderr.on('data', options.onData);
      child.on('error', reject);
      child.on('close', (exitCode) => resolve({ exitCode }));
    }),
  }),
  createBashTool: (cwd: string, options: { spawnHook: (c: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => { command: string; cwd: string; env: NodeJS.ProcessEnv }; operations: { exec: (command: string, cwd: string, o: { onData: (d: Buffer) => void; env?: NodeJS.ProcessEnv }) => Promise<{ exitCode: number | null }> } }) => ({
    name: 'bash',
    async execute(_id: string, params: unknown) {
      const run = options.spawnHook({ command: (params as { command: string }).command, cwd, env: { ...process.env } });
      let text = '';
      await options.operations.exec(run.command, run.cwd, { onData: (d) => { text += String(d); }, env: run.env });
      return { content: [{ type: 'text', text }], details: undefined };
    },
  }),
};

const state = async () => (await h.stored()) as { states: Record<string, string>; presence: Record<string, { online: boolean }> };

/** The extension's own log, where a message it could not deliver is recorded. */
const logged = (): string => {
  const file = path.join(h.home, 'pi-extension.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
};

/** The message that carries `id`, or a failure that quotes the log, which says why the session never heard it. */
async function delivered(id: string): Promise<{ text: string; options?: { deliverAs?: string } }> {
  try {
    return await until(() => sent.find((m) => m.text.includes(id)), 3000);
  } catch {
    throw new Error(`the session never heard ${id}; pi refused: ${refusals.join(' | ') || 'nothing'}; the extension logged: ${logged()}`);
  }
}

describe('the pi extension', () => {
  it('registers the card tools and connects on session start', async () => {
    yourAttention(pi as never, async () => piTools);
    assert.deepEqual([...tools.keys()].sort(), ['card_close', 'card_guidance', 'card_otp', 'card_patch', 'card_post', 'card_read', 'card_search', 'card_status', 'card_tag', 'card_tags', 'card_template_save', 'card_triage_feedback', 'card_widget_save', 'secret_revoke', 'settings']);
    await handlers.get('session_start')?.({}, ctx);
    await until(async () => (await state()).presence['pi:pi-session-1']?.online);
  });

  it('reports where the session runs on its connection, so the inbox names the row before any card', async () => {
    // The extension puts the origin on the connection the socket carries, which is what a hosted inbox reads too.
    const row = (await h.stored()).presence['pi:pi-session-1'] as { origin?: Record<string, string> };
    assert.equal(row.origin?.['harness'], 'pi');
    assert.equal(row.origin?.['session'], 'pi-session-1');
    assert.equal(row.origin?.['name'], 'card inbox', 'the name the session reports');
    assert.equal(row.origin?.['host'], os.hostname().split('.')[0], 'the short name, which a spawner pairs for');
  });

  it('names a card with the name the session has now, after a rename', async () => {
    piName = 'release prep';
    try {
      await tools.get('card_post')!.execute('call-r', { id: 'pi-renamed', title: 'Tag the release?', text: 'A card.' }, undefined, undefined, ctx);
      const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'pi-renamed');
      assert.equal(card?.origin?.name, 'release prep');
    } finally {
      piName = 'card inbox';
      // An open card would keep the turn-end request below from asking for one.
      await tools.get('card_close')!.execute('call-rc', { card_id: 'pi-renamed', kind: 'retracted', outcome: 'Asked only to test the name.' }, undefined, undefined, ctx);
    }
  });

  it('reports the handle its identity extension gave the session, so a card does not name the checkout every session shares', async () => {
    // The identity extension writes the handle into pi's own environment, which this extension reads on each post.
    const saved = process.env['PI_AGENT_NAME'];
    process.env['PI_AGENT_NAME'] = 'ripe-snake-11';
    try {
      await tools.get('card_post')!.execute('call-h', { id: 'pi-handled', title: 'Tag the release?', text: 'A card.' }, undefined, undefined, ctx);
      const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'pi-handled');
      assert.equal(card?.origin?.handle, 'ripe-snake-11');
    } finally {
      if (saved === undefined) delete process.env['PI_AGENT_NAME']; else process.env['PI_AGENT_NAME'] = saved;
      await tools.get('card_close')!.execute('call-hc', { card_id: 'pi-handled', kind: 'retracted', outcome: 'Asked only to test the handle.' }, undefined, undefined, ctx);
    }
  });

  it('starts a new turn with the answer when pi is idle, and marks it read from the context', async () => {
    const res = await tools.get('card_post')!.execute('call-1', { id: 'pi-1', title: 'Ship on Friday?', options: ['Yes', 'No'] }, undefined, undefined, ctx);
    assert.match(res.content[0]!.text, /Posted card pi-1/);
    await h.owner('POST', '/v1/cards/pi-1/answer', { values: { choice: 'o2' } });
    const msg = await until(() => sent.find((m) => m.text.includes('pi-1')));
    assert.equal(msg.options?.deliverAs, 'steer', 'the idle choice, which pi ignores while nothing streams');
    assert.match(msg.text, /choice: No/);
    await handlers.get('context')?.({ messages: [{ role: 'user', content: msg.text }] }, ctx);
    await until(async () => (await state()).states['pi-1'] === 'read' || undefined);
  });

  it('tells the session of a card the person sent it, and acknowledges the card only once the context holds it', async () => {
    const agent = (await h.card('pi-1'))!.agent;
    const res = await h.owner('POST', '/v1/send', { agent, text: 'Please rebase on main.' });
    assert.equal(res.status, 201);
    const { id } = (await res.json()) as { id: string };
    const msg = await until(() => sent.find((m) => m.text.includes(id)));
    assert.match(msg.text, /The person sent this session a card/);
    // A note queued for a later turn may never run, so the acknowledgment waits for the model's context.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(h.server.inbox.sent(id)?.readAt, null);
    await handlers.get('context')?.({ messages: [{ role: 'user', content: msg.text }] }, ctx);
    await until(() => h.server.inbox.sent(id)?.readAt ?? undefined);
  });

  it('tells the session of a card reassigned to it, and acknowledges the notice only once the context holds it', async () => {
    const agent = (await h.card('pi-1'))!.agent;
    const posted = await h.postAsAgent({ id: 'pi-moved', agent: 'pi:retired-child', title: 'Which schema?' });
    assert.equal(posted.status, 201);
    assert.equal((await h.owner('POST', '/v1/cards/pi-moved/reassign', { to: agent, why: 'fix-login retired' })).status, 200);
    const msg = await until(() => sent.find((m) => m.text.includes('pi-moved')));
    assert.match(msg.text, /was reassigned to you because fix-login retired/);
    const entry = async () => (await h.card('pi-moved'))?.reassignedFrom?.at(-1);
    // A note queued for a later turn may never run, so the acknowledgment waits for the model's context.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await entry())?.noticeReadAt, undefined);
    await handlers.get('context')?.({ messages: [{ role: 'user', content: msg.text }] }, ctx);
    await until(async () => (await entry())?.noticeReadAt);
    // The asks for a card below need a session with no open card.
    await h.owner('POST', '/v1/cards/pi-moved/close', { kind: 'retracted', outcome: 'test over' });
  });

  it('gives each bash command the secret as $PI_KEY, masks it in the output, and writes no file', async () => {
    const res = await tools.get('card_post')!.execute('call-s', { id: 'pi-key', title: 'Need the pi key', body: 'root = Card([key])\nkey = widget secret {"name": "PI_KEY"}' }, undefined, undefined, ctx);
    assert.match(res.content[0]!.text, /Posted card pi-key/);
    const id = 'pi-key';
    const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === id);
    const publicKey = JSON.parse(JSON.parse(/SecretInput\("PI_KEY", ("(?:[^"\\]|\\.)*")\)/.exec(card!.body!)![1]!)) as JsonWebKey;
    await h.owner('POST', `/v1/cards/${id}/answer`, { version: 1, values: { PI_KEY: await seal(publicKey, 'pi-value-not-real') } });
    const msg = await until(() => sent.find((m) => m.text.includes(String(id))));
    assert.doesNotMatch(msg.text, /pi-value-not-real/);
    assert.match(msg.text, /PI_KEY is available to this session until .* \(case [0-9a-f]+\)\. Every command you run from now gets it as \$PI_KEY in its environment/);
    assert.ok(tools.has('bash'), 'the extension rebuilt the bash tool once a grant arrived');
    const out = await tools.get('bash')!.execute('call-b', { command: 'printf "%s|%s" "$PI_KEY" "${#PI_KEY}"' }, undefined, undefined, ctx);
    assert.equal(out.content[0]!.text, '[secret PI_KEY]|17');
    assert.equal(process.env['PI_KEY'], undefined, 'the value never enters the extension process environment');
    const masked = await handlers.get('tool_result')!({ toolName: 'read', content: [{ type: 'text', text: 'key=pi-value-not-real' }] }, ctx) as { content: { text: string }[] };
    assert.equal(masked.content[0]!.text, 'key=[secret PI_KEY]');
  });

  it('steers a busy agent, and queues an answer marked as a follow-up', async () => {
    idle = false;
    await tools.get('card_post')!.execute('call-2', { id: 'pi-2', title: 'Rename it?', text: 'A card.' }, undefined, undefined, ctx);
    await h.owner('POST', '/v1/cards/pi-2/answer', { comment: 'yes' });
    assert.equal((await until(() => sent.find((m) => m.text.includes('pi-2')))).options?.deliverAs, 'steer');
    await tools.get('card_post')!.execute('call-3', { id: 'pi-3', title: 'Tests too?', text: 'A card.' }, undefined, undefined, ctx);
    await h.owner('POST', '/v1/cards/pi-3/answer', { comment: 'later', delivery: 'followUp' });
    assert.equal((await until(() => sent.find((m) => m.text.includes('pi-3')))).options?.deliverAs, 'followUp');
  });

  it('queues an answer when a turn starts between the idle read and the call', async () => {
    // The extension reads the idle state and sends a moment later. A turn that starts in that window makes pi refuse a
    // message that names no way to queue it, and the answer is lost. The session reads as idle here and pi is processing
    // at the call, which is the state pi checks.
    idle = true;
    streaming = true;
    try {
      await tools.get('card_post')!.execute('call-race', { id: 'pi-race', title: 'Race the turn?', text: 'A card.' }, undefined, undefined, ctx);
      await h.owner('POST', '/v1/cards/pi-race/answer', { comment: 'after the turn' });
      const msg = await delivered('pi-race');
      assert.equal(msg.options?.deliverAs, 'steer', 'the idle choice, which pi ignores while nothing streams');
      // The stream survives the refusal, so the next answer still reaches the session.
      await tools.get('card_post')!.execute('call-race-2', { id: 'pi-race-2', title: 'Still there?', text: 'A card.' }, undefined, undefined, ctx);
      await h.owner('POST', '/v1/cards/pi-race-2/answer', { comment: 'and again' });
      await delivered('pi-race-2');
    } finally {
      idle = true;
      streaming = false;
    }
  });

  it('queues a card the person sent when a turn starts between the idle read and the call', async () => {
    idle = true;
    streaming = true;
    try {
      await tools.get('card_post')!.execute('call-sent-race', { id: 'pi-sent-race', title: 'Before the race?', text: 'A card.' }, undefined, undefined, ctx);
      const agent = (await h.card('pi-sent-race'))!.agent;
      const res = await h.owner('POST', '/v1/send', { agent, text: 'Please rebase on main.' });
      assert.equal(res.status, 201);
      const { id } = (await res.json()) as { id: string };
      const msg = await delivered(id);
      assert.equal(msg.options?.deliverAs, 'steer', 'the idle choice, which pi ignores while nothing streams');
      // The card is acknowledged only once the model's context holds the message.
      await handlers.get('context')?.({ messages: [{ role: 'user', content: msg.text }] }, ctx);
      await until(() => h.server.inbox.sent(id)?.readAt ?? undefined);
    } finally {
      idle = true;
      streaming = false;
      // The card the person sent stays open otherwise, and an open card is what the asks below are for.
      await tools.get('card_close')!.execute('call-sent-race-close', { card_id: 'pi-sent-race', kind: 'retracted', outcome: 'The race test is over.' }, undefined, undefined, ctx).catch(() => {});
    }
  });

  it('retries a refused message once as a follow-up', async () => {
    // A refusal can name a way to queue the message and still fail, as pi can while a session shuts down. The retry
    // queues the message behind the turn rather than dropping it.
    idle = true;
    streaming = true;
    refuseOnce = true;
    const refused = refusals.length;
    try {
      await tools.get('card_post')!.execute('call-retry', { id: 'pi-retry', title: 'Try again?', text: 'A card.' }, undefined, undefined, ctx);
      await h.owner('POST', '/v1/cards/pi-retry/answer', { comment: 'retried' });
      const msg = await delivered('pi-retry');
      assert.equal(msg.options?.deliverAs, 'followUp', 'the retry queues it behind the turn');
      assert.equal(refusals.length - refused, 1, 'the first attempt was refused, and the retry was not');
    } finally {
      idle = true;
      streaming = false;
      refuseOnce = false;
    }
  });

  it('records an answer pi refuses twice, and never acknowledges it as read', async () => {
    idle = true;
    streaming = true;
    refusing = true;
    const before = logged().length;
    const refused = refusals.length;
    try {
      await tools.get('card_post')!.execute('call-refused', { id: 'pi-refused', title: 'Never arrives?', text: 'A card.' }, undefined, undefined, ctx);
      await h.owner('POST', '/v1/cards/pi-refused/answer', { comment: 'refused' });
      // pi is asked twice, so the retry is what carries the message when the first attempt fails.
      try {
        await until(() => (refusals.length - refused >= 2 ? true : undefined));
      } catch {
        throw new Error(`pi was not asked twice; it refused: ${refusals.slice(refused).join(' | ') || 'nothing'}; the extension logged: ${logged().slice(before)}`);
      }
      const said = logged().slice(before);
      assert.match(said, /could not deliver/);
      assert.match(said, /Agent is already processing/);
      // The session never took the answer, so nothing acknowledges it: the card stays delivered, not read.
      await new Promise((r) => setTimeout(r, 200));
      await handlers.get('context')?.({ messages: [{ role: 'user', content: 'something else' }] }, ctx);
      assert.equal((await state()).states['pi-refused'], 'delivered');
    } finally {
      idle = true;
      streaming = false;
      refusing = false;
    }
  });

  it('announces new guidance as the extension\'s own message, which an idle session is not started for', async () => {
    // The person approves new guidance. The announcement is not a request the person typed into this session, so it
    // arrives as a custom message with this extension's type, the way a Bellwether message does, and the model reads it
    // as a note from a tool.
    idle = true;
    const proposed = await h.owner('POST', '/v1/guidance', { replace_all_with: 'Show the link, not the number.', message: 'One rule the last cards needed.' });
    assert.equal(proposed.status, 201);
    const { id } = (await proposed.json()) as { id: string };
    assert.equal((await h.owner('POST', `/v1/cards/${id}/answer`, { values: { choice: 'approve', agents: ['pi:pi-session-1'], wake: true } })).status, 200);
    const note = await until(() => announced.find((n) => n.message.content.includes('Show the link, not the number.')));
    assert.equal(note.message.customType, 'your-attention');
    assert.equal(note.message.display, true, 'the person sees the announcement in the transcript');
    assert.match(note.message.content, /^\[your-attention\] The person approved new card guidance, version \d+\. Follow it from now on:\nShow the link, not the number\.$/);
    // Its own kind of entry is what tells a session this is not the person: an announcement starts no turn of its own.
    assert.equal(note.options?.triggerTurn, undefined, 'an idle session is not started for an announcement');
    assert.equal(sent.filter((m) => m.text.includes('Show the link, not the number.')).length, 0, 'and it never arrives as a user message');
  });

  it('starts a turn on an idle session for a card triage sent back, and acknowledges it once the model reads it', async () => {
    // A return asks the session to revise the card and post it again. An announcement waits for the next turn, which an
    // idle session never starts, so the card would wait on a revision nobody knows is due.
    idle = true;
    const t = await triage(h, 'triage-pi-return');
    try {
      await tools.get('card_post')!.execute('call-ret', { id: 'pi-returned', title: 'Ship the export?', text: 'A card.' }, undefined, undefined, ctx);
      await t.verdictOn('pi-returned', 'return', 'Say which export, and what the command prints.');
    } finally {
      t.close();
    }
    const msg = await delivered('sent back card pi-returned');
    assert.match(msg.text, /^\[your-attention pi-returned@\d+\] Triage sent back card pi-returned \("Ship the export\?"\): Say which export, and what the command prints\./);
    assert.equal(msg.options?.deliverAs, 'steer', 'an idle session starts a turn for it');
    assert.equal(announced.filter((n) => n.message.content.includes('pi-returned')).length, 0, 'it is not queued as an announcement');
    // The inbox stops sending the return once the model's context holds its notice.
    await handlers.get('context')?.({ messages: [{ role: 'user', content: msg.text }] }, ctx);
    await until(async () => ((await h.card('pi-returned')) as Card & { returnNotices?: { readAt?: number }[] }).returnNotices?.every((n) => n.readAt !== undefined) || undefined);
  });

  it('starts a turn on an idle session for triage advice on a card it let through', async () => {
    idle = true;
    const t = await triage(h, 'triage-pi-advice');
    try {
      await tools.get('card_post')!.execute('call-adv', { id: 'pi-advised', title: 'Merge the fix?', text: 'A card.' }, undefined, undefined, ctx);
      await t.verdictOn('pi-advised', 'pass', '', 5000, 'Link the pull request in the title.');
    } finally {
      t.close();
    }
    const msg = await delivered('Link the pull request in the title.');
    assert.match(msg.text, /^\[your-attention\] triage-pi-advice let card pi-advised \("Merge the fix\?"\) through to the person, with advice/);
    assert.equal(msg.options?.deliverAs, 'steer', 'an idle session starts a turn for it');
    assert.equal(announced.filter((n) => n.message.content.includes('pi-advised')).length, 0, 'it is not queued as an announcement');
    await tools.get('card_close')!.execute('call-adv-close', { card_id: 'pi-advised', kind: 'retracted', outcome: 'The advice test is over.' }, undefined, undefined, ctx).catch(() => {});
  });
});

/** A pi whose `bash` tool another extension registered first, as pi-bg-tasks does. pi keeps the first registration of
 * a name across extensions, so the bash tool the extension registers later never runs, and the command runs in
 * a shell with this process's environment. A run goes through the `tool_call` and `tool_result` handlers as pi's does. */
/** A shell command run as pi-bg-tasks runs one: in a shell that inherits this process's environment, with no grants. */
function shellTool(name: string, source: string) {
  return {
    name,
    source,
    execute: (_id: unknown, params: unknown) => new Promise<{ content: { type: string; text: string }[] }>((resolve, reject) => {
      const child = spawn('bash', ['-c', (params as { command: string }).command], { env: process.env });
      let text = '';
      child.stdout.on('data', (d) => { text += String(d); });
      child.stderr.on('data', (d) => { text += String(d); });
      child.on('error', reject);
      child.on('close', () => resolve({ content: [{ type: 'text', text }] }));
    }),
  };
}

/** `bash` and `bash_bg` as pi-bg-tasks registers them, before this extension loads. Its `bash` is the one pi runs. */
function piWithAnotherBash(session: string) {
  const on = new Map<string, Handler>();
  const registered = new Map<string, { name: string; source: string; execute: (...a: unknown[]) => Promise<{ content: { type?: string; text: string }[] }> }>();
  const notes: string[] = [];
  registered.set('bash', shellTool('bash', 'extension:pi-bg-tasks'));
  registered.set('bash_bg', shellTool('bash_bg', 'extension:pi-bg-tasks'));
  const context = { isIdle: () => true, sessionManager: { getSessionId: () => session, getCwd: () => '/repo', getSessionName: () => 'another bash' } };
  const api = {
    on: (name: string, fn: Handler) => { on.set(name, fn); },
    registerTool: (t: { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[] }> }) => {
      if (!registered.has(t.name)) registered.set(t.name, { ...t, source: 'extension:your-attention' });
    },
    getAllTools: () => [...registered.values()].map((t) => ({ name: t.name, sourceInfo: { path: t.source, source: 'local' } })),
    sendUserMessage: (text: string) => { notes.push(text); },
  };
  /** One call of `name` as pi makes it. */
  const run = async (name: string, input: Record<string, unknown>): Promise<string> => {
    const event = { toolName: name, toolCallId: 'call', input };
    const verdict = await on.get('tool_call')?.(event, context) as { block?: boolean; reason?: string } | undefined;
    if (verdict?.block) return `blocked: ${verdict.reason}`;
    const out = await registered.get(name)!.execute('call', event.input, undefined, undefined, context);
    const changed = await on.get('tool_result')?.({ toolName: name, input: event.input, content: out.content }, context) as { content?: { text: string }[] } | undefined;
    return (changed?.content ?? out.content).map((c) => c.text).join('');
  };
  return { api, on, registered, notes, context, run };
}

/** Post a card asking for `name` in `session`, and seal `value` into the answer as the page does. */
async function answerSecret(stand: ReturnType<typeof piWithAnotherBash>, id: string, name: string, value: string): Promise<string> {
  await stand.registered.get('card_post')!.execute('call', { id, title: `Need ${name}`, body: `root = Card([key])\nkey = widget secret {"name": "${name}"}` }, undefined, undefined, stand.context);
  const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === id);
  const publicKey = JSON.parse(JSON.parse(new RegExp(`SecretInput\\("${name}", ("(?:[^"\\\\]|\\\\.)*")\\)`).exec(card!.body!)![1]!)) as JsonWebKey;
  await h.owner('POST', `/v1/cards/${id}/answer`, { version: card!.version, values: { [name]: await seal(publicKey, value) } });
  return until(() => stand.notes.find((m) => m.includes(id)));
}

/** The folders `blockedRuntime` made, removed once the tests of this file have run. */
const blockedFolders: string[] = [];
after(() => { for (const dir of blockedFolders) fs.rmSync(dir, { recursive: true, force: true }); });

/** A runtime folder where the folder of this user's sockets is a link to another folder, which the channel refuses to
 * serve from, so the session cannot deliver its grants. A temp folder too long for a socket path no longer stops a
 * session (issue #457), and neither does a folder this user cannot write, so the refusal it hears comes from that link. */
function blockedRuntime(): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-pi-blocked-'));
  blockedFolders.push(dir);
  const target = path.join(dir, 'target');
  fs.mkdirSync(target);
  fs.symlinkSync(target, path.join(dir, `your-attention-${process.getuid!()}`), 'dir');
  return dir;
}

describe('a pi whose bash tool another extension owns', { skip: process.platform === 'win32' && 'the session\'s commands read secrets from a Unix socket' }, () => {
  it('gives the command the secret anyway, masked in its output, with no file written', async () => {
    const stand = piWithAnotherBash('pi-session-other-bash');
    yourAttention(stand.api as never, async () => piTools);
    await stand.on.get('session_start')?.({}, stand.context);
    try {
      await until(async () => (await state()).presence['pi:pi-session-other-bash']?.online);
      const msg = await answerSecret(stand, 'other-bash-key', 'NPM_OTP', 'otp-value-not-real');
      assert.match(msg, /NPM_OTP is available to this session until/);
      assert.doesNotMatch(msg, /do not get the value/);
      assert.equal(stand.registered.get('bash')!.source, 'extension:pi-bg-tasks', 'pi kept the bash tool registered first');
      // The three checks of the issue: the length, the environment, and the folder of sealed files.
      assert.equal(await stand.run('bash', { command: 'echo "len=${#NPM_OTP}"' }), 'len=18\n');
      assert.equal(await stand.run('bash', { command: 'env | grep -c \'^NPM_OTP=\'' }), '1\n');
      assert.equal(await stand.run('bash', { command: 'printf "%s" "$NPM_OTP"' }), '[secret NPM_OTP]');
      assert.equal(fs.existsSync(path.join(h.home, 'secrets')), false, 'no file holds the value');
      assert.equal(process.env['NPM_OTP'], undefined, 'the value never enters the extension process environment');
      // A command keeps its exit status, so a failure still reads as one.
      assert.equal(await stand.run('bash', { command: 'echo before; exit 3' }), 'before\n');
      // A job that outlives the turn reads the same grants, and its log holds no value.
      assert.equal(await stand.run('bash_bg', { command: 'printf "%s" "$NPM_OTP"' }), '[secret NPM_OTP]');
    } finally {
      await stand.on.get('session_shutdown')?.({}, stand.context);
    }
  });

  it('stops a command that reads a secret before the person answers, and names the card', async () => {
    const stand = piWithAnotherBash('pi-session-guard');
    yourAttention(stand.api as never, async () => piTools);
    await stand.on.get('session_start')?.({}, stand.context);
    try {
      await until(async () => (await state()).presence['pi:pi-session-guard']?.online);
      await stand.registered.get('card_post')!.execute('call', { id: 'guard-card', title: 'Deploy token', body: 'root = Card([key])\nkey = widget secret {"name": "DEPLOY_TOKEN", "purpose": "the release deploy"}' }, undefined, undefined, stand.context);
      // The value has not arrived, so the one command that needs it fails with the card rather than with npm's own
      // authentication error. A command that reads no secret runs as the model wrote it.
      assert.equal(await stand.run('bash', { command: 'printf %s "$DEPLOY_TOKEN"' }), 'blocked: This command reads DEPLOY_TOKEN, waiting on card guard-card for the release deploy, so it would run without the value. It did not run.');
      assert.equal(await stand.run('bash', { command: 'echo fine' }), 'fine\n');
      const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'guard-card');
      const publicKey = JSON.parse(JSON.parse(/SecretInput\("DEPLOY_TOKEN", ("(?:[^"\\]|\\.)*")\)/.exec(card!.body!)![1]!)) as JsonWebKey;
      await h.owner('POST', '/v1/cards/guard-card/answer', { version: 1, values: { DEPLOY_TOKEN: await seal(publicKey, 'deploy-token-not-real') } });
      await until(() => stand.notes.find((m) => m.includes('guard-card')));
      assert.equal(await stand.run('bash', { command: 'printf %s "$DEPLOY_TOKEN"' }), '[secret DEPLOY_TOKEN]');
    } finally {
      await stand.on.get('session_shutdown')?.({}, stand.context);
    }
  });

  it('keeps the grants and the socket a resumed session of the same id still holds', async () => {
    // pi reports session_start again when a session starts again in this process, and the grant it already received has
    // not ended, so the commands of the resumed session still read it.
    const stand = piWithAnotherBash('pi-session-resumed');
    yourAttention(stand.api as never, async () => piTools);
    await stand.on.get('session_start')?.({}, stand.context);
    try {
      await until(async () => (await state()).presence['pi:pi-session-resumed']?.online);
      await answerSecret(stand, 'resumed-key', 'NPM_OTP', 'otp-value-not-real');
      assert.equal(await stand.run('bash', { command: 'printf "%s" "$NPM_OTP"' }), '[secret NPM_OTP]');
      await stand.on.get('session_start')?.({}, stand.context);
      assert.equal(await stand.run('bash', { command: 'printf "%s" "$NPM_OTP"' }), '[secret NPM_OTP]');
    } finally {
      await stand.on.get('session_shutdown')?.({}, stand.context);
    }
  });

  it('says the commands do not get the secret when it cannot place it there, rather than that they do', async () => {
    const stand = piWithAnotherBash('pi-session-no-socket');
    yourAttention(stand.api as never, async () => piTools);
    // A folder the session cannot make, so it cannot serve its grants wherever the sockets live.
    const saved = process.env['XDG_RUNTIME_DIR'];
    process.env['XDG_RUNTIME_DIR'] = blockedRuntime();
    await stand.on.get('session_start')?.({}, stand.context);
    try {
      await until(async () => (await state()).presence['pi:pi-session-no-socket']?.online);
      const msg = await answerSecret(stand, 'no-socket-key', 'NPM_OTP', 'otp-value-not-real');
      assert.doesNotMatch(msg, /Every command/, 'the carrier is installed, and no command of this session reads it');
      assert.match(msg, /A command may run without it: this session has the carrier for a granted value, but nothing confirmed that a command reads the grant store/);
      assert.doesNotMatch(msg, /restart/i, 'the carrier is installed, so a restart is not what this session needs');
      assert.match(msg, /The commands of this session do not get the value where the answer says it goes: .*is not a folder.*Tell the person\./);
      assert.equal(await stand.run('bash', { command: 'echo "len=${#NPM_OTP}"' }), 'len=0\n');
    } finally {
      if (saved === undefined) delete process.env['XDG_RUNTIME_DIR'];
      else process.env['XDG_RUNTIME_DIR'] = saved;
      await stand.on.get('session_shutdown')?.({}, stand.context);
    }
  });

  it('says the value is readable only in this conversation, and names the restart, when the session has no carrier at all', async () => {
    // pi's tools module does not load, so the extension installs no bash tool, and the session has no socket either.
    const stand = piWithAnotherBash('pi-session-no-carrier');
    yourAttention(stand.api as never, async () => undefined);
    const saved = process.env['XDG_RUNTIME_DIR'];
    process.env['XDG_RUNTIME_DIR'] = blockedRuntime();
    await stand.on.get('session_start')?.({}, stand.context);
    try {
      await until(async () => (await state()).presence['pi:pi-session-no-carrier']?.online);
      const msg = await answerSecret(stand, 'no-carrier-key', 'NPM_OTP', 'otp-value-not-real');
      assert.doesNotMatch(msg, /Every command/, 'nothing promises a command a value it never gets');
      assert.match(msg, /No command in this session gets it: this session has no carrier for a granted value, so \$NPM_OTP is readable only in this conversation/);
      assert.match(msg, /restarting the session, which loads its extension again, is the one action that changes that/);
      assert.match(msg, /A restart drops the grant, so answer the card again after it/);
      assert.match(msg, /The commands of this session do not get the value where the answer says it goes: .*is not a folder/);
      assert.equal(await stand.run('bash', { command: 'echo "len=${#NPM_OTP}"' }), 'len=0\n');
    } finally {
      if (saved === undefined) delete process.env['XDG_RUNTIME_DIR'];
      else process.env['XDG_RUNTIME_DIR'] = saved;
      await stand.on.get('session_shutdown')?.({}, stand.context);
    }
  });

  it('promises the environment when the session has no bash tool of its own and its socket serves the commands', async () => {
    // pi's tools module does not load, so this extension registers no bash tool, and the socket serves `bash` instead.
    const stand = piWithAnotherBash('pi-session-socket-only');
    yourAttention(stand.api as never, async () => undefined);
    await stand.on.get('session_start')?.({}, stand.context);
    try {
      await until(async () => (await state()).presence['pi:pi-session-socket-only']?.online);
      const msg = await answerSecret(stand, 'socket-only-key', 'NPM_OTP', 'otp-value-not-real');
      assert.match(msg, /Every command you run from now gets it as \$NPM_OTP in its environment/);
      assert.doesNotMatch(msg, /do not get the value/);
      assert.equal(await stand.run('bash', { command: 'printf "%s" "$NPM_OTP"' }), '[secret NPM_OTP]');
    } finally {
      await stand.on.get('session_shutdown')?.({}, stand.context);
    }
  });

  it('keeps a one-time ticket when only the background tool of another extension loses the value', async () => {
    // The code the person approved goes to a command through `bash`, which keeps the spawn hook, so a background tool
    // without the grants must not refuse the ticket.
    const stand = piWithAnotherBash('pi-session-bg-refused');
    stand.registered.delete('bash');
    yourAttention(stand.api as never, async () => piTools);
    const saved = process.env['XDG_RUNTIME_DIR'];
    process.env['XDG_RUNTIME_DIR'] = blockedRuntime();
    await stand.on.get('session_start')?.({}, stand.context);
    try {
      await until(async () => (await state()).presence['pi:pi-session-bg-refused']?.online);
      const msg = await answerSecret(stand, 'bg-refused-key', 'NPM_OTP', 'otp-value-not-real');
      assert.match(msg, /The commands you run through bash_bg do not get the value where the answer says it goes: .*The `bash` tool still does\./);
      assert.equal(await stand.run('bash', { command: 'printf "%s" "$NPM_OTP"' }), '[secret NPM_OTP]');
      const refused = await stand.registered.get('card_otp')!.execute('call', { ticket: 'a-ticket' }, undefined, undefined, stand.context).then((r) => `answered ${r.content[0]!.text}`, (e: Error) => e.message);
      assert.match(refused, /this session has no key for ticket a-ticket/);
      assert.doesNotMatch(refused, /do not get the value/);
    } finally {
      if (saved === undefined) delete process.env['XDG_RUNTIME_DIR'];
      else process.env['XDG_RUNTIME_DIR'] = saved;
      await stand.on.get('session_shutdown')?.({}, stand.context);
    }
  });

  it('reaches the background tool of another extension while its own bash keeps the spawn hook', async () => {
    // pi-bg-tasks' `bash_bg` is registered, and this extension's own `bash` is the one pi runs, so a foreground command
    // keeps its environment from the spawn hook and a background job reads the socket.
    const stand = piWithAnotherBash('pi-session-bg-only');
    stand.registered.delete('bash');
    yourAttention(stand.api as never, async () => piTools);
    await stand.on.get('session_start')?.({}, stand.context);
    try {
      await until(async () => (await state()).presence['pi:pi-session-bg-only']?.online);
      const msg = await answerSecret(stand, 'bg-only-key', 'NPM_OTP', 'otp-value-not-real');
      assert.doesNotMatch(msg, /do not get the value/);
      assert.equal(stand.registered.get('bash')!.source, 'extension:your-attention', 'this extension owns bash here');
      assert.equal(await stand.run('bash', { command: 'printf "%s" "$NPM_OTP"' }), '[secret NPM_OTP]');
      assert.equal(await stand.run('bash_bg', { command: 'printf "%s" "$NPM_OTP"' }), '[secret NPM_OTP]');
    } finally {
      await stand.on.get('session_shutdown')?.({}, stand.context);
    }
  });

  it('gives the code card_otp redeemed to the next command, as the name the otp field carries', async () => {
    // The RFC 6238 test key for SHA-1, not anyone's authenticator key, approved by the owner's route as the page does.
    const key = new TextEncoder().encode('12345678901234567890');
    const stand = piWithAnotherBash('pi-session-otp');
    yourAttention(stand.api as never, async () => piTools);
    await stand.on.get('session_start')?.({}, stand.context);
    try {
      await until(async () => (await state()).presence['pi:pi-session-otp']?.online);
      const enrolled = await h.owner('PUT', '/v1/otp/keys/practice', { key: base32Encode(key), code: await totp(key, Date.now()), allow: ['pi:pi-session-otp'] });
      assert.equal(enrolled.status, 201, await enrolled.clone().text());
      const body = `root = Card([code])\ncode = widget otp ${JSON.stringify({ name: 'practice_otp', key: 'practice', purpose: 'a practice run' })}`;
      await stand.registered.get('card_post')!.execute('call', { id: 'otp-key', title: 'Practice code?', body }, undefined, undefined, stand.context);
      // Before the approval, a command that reads the name stops and names the card, rather than running with it empty.
      assert.equal(await stand.run('bash', { command: 'printf %s "$practice_otp"' }), 'blocked: This command reads practice_otp, waiting on card otp-key for a practice run, so it would run without the value. It did not run.');
      const answered = await h.owner('POST', '/v1/cards/otp-key/answer', { version: 1, values: { practice_otp: 'approve' } });
      assert.equal(answered.status, 200, await answered.clone().text());
      const note = await until(() => stand.notes.find((m) => m.includes('otp-key')));
      const ticket = /Call card_otp with ticket (\S+) right before/.exec(note)![1]!;
      const redeemed = await stand.registered.get('card_otp')!.execute('call', { ticket }, undefined, undefined, stand.context);
      assert.match(redeemed.content[0]!.text, /\$practice_otp holds a fresh one-time code until/);
      assert.equal(stand.registered.get('bash')!.source, 'extension:pi-bg-tasks', 'pi kept the bash tool registered first');
      // The bash of another extension gets the code under the field's name, six digits that verify now, masked in output.
      assert.equal(await stand.run('bash', { command: 'echo "len=${#practice_otp}"' }), 'len=6\n');
      assert.equal(await stand.run('bash', { command: 'printf "%s" "$practice_otp"' }), '[secret practice_otp]');
      const checked = await stand.run('bash', { command: `node -e 'const c = process.env.practice_otp; console.log(/^\\d{6}$/.test(c ?? "") ? "six digits" : "none")'` });
      assert.equal(checked, 'six digits\n');
      assert.equal(await stand.run('bash_bg', { command: 'printf "%s" "$practice_otp"' }), '[secret practice_otp]');
      assert.equal(process.env['practice_otp'], undefined, 'the code never enters the extension process environment');
    } finally {
      await stand.on.get('session_shutdown')?.({}, stand.context);
    }
  });
});

describe('the asks for a card', () => {
  // test/unit/card-asks.test.ts proves the schedule to the millisecond on a fake clock. Here a minute lasts 100 ms of real
  // time, and a loaded runner can hold back any timer or turn, so every check below holds however late an ask comes: it
  // bounds an ask from below, where a timer never fires early, and it finds a cancelled timer by an ask too many.
  it('asks an inactive session with no open card at 2, 5 and 10 minutes, and starts over on activity', async () => {
    idle = true;
    const asks = () => sent.filter((m) => m.text.includes('no open card'));
    const turnEnd = () => handlers.get('agent_settled')?.({}, ctx);
    const turnStart = () => handlers.get('agent_start')?.({}, ctx);
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    /** The minute of the schedule at which ask `n` arrived, counted from `from`. */
    const minuteOf = (n: number, from: number) => (asks()[n]!.at - from) / MINUTE;
    // Without the opt-in nothing is asked.
    await turnEnd();
    await sleep(MINUTE * 12);
    assert.equal(asks().length, 0);
    process.env['YOUR_ATTENTION_REQUIRE_CARD'] = '1';
    try {
      // The person types, and the run settles: the stretch starts here.
      await turnStart();
      const since = Date.now();
      await turnEnd();
      await until(() => asks().length === 1 || undefined);
      assert.ok(minuteOf(0, since) >= 2, `nothing before two minutes, but an ask came at ${minuteOf(0, since)}`);
      assert.equal(asks()[0]!.options?.deliverAs, 'steer', 'the ask starts a run of its own, and names a way to queue it');
      // The run the ask started is the session's own: it keeps the stretch, so the next ask lands at 5 minutes.
      await turnStart();
      await turnEnd();
      await until(() => asks().length === 2 || undefined);
      assert.ok(minuteOf(1, since) >= 5, `the second ask at 5 minutes, not ${minuteOf(1, since)}`);
      await turnStart();
      await turnEnd();
      await until(() => asks().length === 3 || undefined);
      assert.ok(minuteOf(2, since) >= 10, `the third ask at 10 minutes, not ${minuteOf(2, since)}`);
      await turnStart();
      await turnEnd();
      await sleep(MINUTE * 5);
      assert.equal(asks().length, 3, 'three asks, then nothing until the session does something');
      // A new stretch asks at 2 minutes. A turn that starts after that is activity: it cancels the stretch's 5 and 10 minute
      // asks for as long as it runs, however long that is.
      await turnStart();
      await turnEnd();
      await until(() => asks().length === 4 || undefined);
      await turnStart();
      await turnEnd();
      await turnStart();
      await sleep(MINUTE * 10);
      assert.equal(asks().length, 4, 'nothing while the session works, past the 5 and 10 minute marks of the stretch it ended');
      // The turn's end starts a fresh stretch, whose first ask waits 2 minutes from there: the old stretch, overdue by then,
      // would ask at once.
      const restart = Date.now();
      await turnEnd();
      await until(() => asks().length === 5 || undefined);
      assert.ok(minuteOf(4, restart) >= 2, `the new stretch asks 2 minutes after its own start, not ${minuteOf(4, restart)}`);
      // A card of its own is what the asks are for: once one is open, the stretch ends without an ask.
      await turnStart();
      await tools.get('card_post')!.execute('call-4', { id: 'pi-4', title: 'Still working?', text: 'A card.' }, undefined, undefined, ctx);
      await turnEnd();
      await sleep(MINUTE * 12);
      assert.equal(asks().length, 5);
      await h.owner('POST', '/v1/cards/pi-4/answer', { comment: 'ok' });
    } finally {
      delete process.env['YOUR_ATTENTION_REQUIRE_CARD'];
    }
  });

  it('asks with a way to queue the message when pi is processing a turn', async () => {
    idle = true;
    streaming = true;
    process.env['YOUR_ATTENTION_REQUIRE_CARD'] = '1';
    const asks = () => sent.filter((m) => m.text.includes('no open card'));
    const before = asks().length;
    try {
      await handlers.get('agent_start')?.({}, ctx);
      await handlers.get('agent_settled')?.({}, ctx);
      const ask = await until(() => (asks().length > before ? asks().at(-1) : undefined)).catch(() => {
        throw new Error(`the session was never asked for a card; the extension logged: ${logged()}`);
      });
      assert.equal(ask.options?.deliverAs, 'steer', 'the ask names a way to queue it, which pi ignores when nothing streams');
    } finally {
      delete process.env['YOUR_ATTENTION_REQUIRE_CARD'];
      idle = true;
      streaming = false;
    }
  });
});
