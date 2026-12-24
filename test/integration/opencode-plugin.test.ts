// Loads the OpenCode plugin against a stand-in for OpenCode's plugin input, with the real Zod OpenCode hands plugins.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { z } from 'zod';
import { Client } from '../../src/client.ts';
import { createPlugin, toolArgs } from '../../src/integrations/opencode/plugin.ts';
import { cardTools } from '../../src/integrations/tools.ts';
import { setHome } from '../home-env.ts';
import { start, triage, until, type Harness } from './harness.ts';
import { opencodeClient } from '../opencode-client.ts';

let h: Harness;
// The plugin reads the herdr pane from the environment of the process that posts a card. These tests run it in this
// process, so the pane of the terminal that runs the tests would reach the inbox, and herdr with it.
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
  await hooks?.dispose?.();
  restoreHome();
  await h.stop();
});

type Hooks = Awaited<ReturnType<ReturnType<typeof createPlugin>>>;
let hooks: Hooks;
const { client, prompts } = opencodeClient('Release prep');
const toolCtx = (sessionID: string) => ({ sessionID, messageID: 'm1', agent: 'build', directory: '/repo', worktree: '/repo', abort: new AbortController().signal, metadata: () => {}, ask: async () => {} });
const state = async () => (await h.stored()) as { states: Record<string, string>; cards: { id: string; agent: string; origin?: Record<string, string> }[] };

describe('the OpenCode plugin', () => {
  it('turns each card tool schema into Zod arguments, with only the required ones required', () => {
    const post = cardTools.find((t) => t.name === 'card_post')!;
    const args = z.object(toolArgs(z, post.schema));
    assert.equal(args.safeParse({ title: 'Ship it?' }).success, true);
    assert.equal(args.safeParse({}).success, false);
    assert.equal(args.safeParse({ title: 'q', priority: 'whenever' }).success, false);
    assert.equal(args.safeParse({ title: 'q', options: [{ label: 'Yes', description: 'I merge it.' }, { label: 'No' }], tags: { topic: 'release' }, attachments: [{ path: '/tmp/a.png' }] }).success, true);
    for (const t of cardTools) assert.doesNotThrow(() => z.toJSONSchema(z.object(toolArgs(z, t.schema))), t.name);
  });

  it('gives OpenCode every card tool', async () => {
    hooks = await createPlugin(z)({ client, directory: '/repo', worktree: '/repo' } as never);
    assert.deepEqual(Object.keys(hooks.tool ?? {}).sort(), cardTools.map((t) => t.name).sort());
  });

  it('posts a card for the session that called the tool, named after the session', async () => {
    const out = await hooks.tool!['card_post']!.execute({ id: 'oc-1', title: 'Ship on Friday?', options: ['Yes', 'No'] }, toolCtx('ses_1') as never);
    assert.match(String(out), /Posted card oc-1/);
    const card = (await state()).cards.find((c) => c.id === 'oc-1')!;
    assert.equal(card.agent, 'opencode:ses_1');
    assert.deepEqual({ harness: card.origin?.['harness'], session: card.origin?.['session'], cwd: card.origin?.['cwd'], name: card.origin?.['name'] }, { harness: 'opencode', session: 'ses_1', cwd: '/repo', name: 'Release prep' });
  });

  it('sends the answer into that session as a new message, and marks it read once it reaches the conversation', async () => {
    await h.owner('POST', '/v1/cards/oc-1/answer', { values: { choice: 'o2' }, comment: 'after the freeze' });
    const msg = await until(() => prompts.find((p) => p.text.includes('oc-1')));
    assert.equal(msg.id, 'ses_1');
    assert.match(msg.text, /choice: No/);
    assert.match(msg.text, /after the freeze/);
    assert.notEqual((await state()).states['oc-1'], 'read');
    await hooks['chat.message']!({ sessionID: 'ses_1' }, { message: {} as never, parts: [{ type: 'text', text: msg.text }] as never });
    await until(async () => (await state()).states['oc-1'] === 'read' || undefined);
  });

  it('acknowledges a card the person sent only once the note reaches the conversation, not when OpenCode queues it', async () => {
    const res = await h.owner('POST', '/v1/send', { agent: 'opencode:ses_1', text: 'Please rebase on main.' });
    const { id } = (await res.json()) as { id: string };
    const msg = await until(() => prompts.find((p) => p.text.includes(id)));
    assert.match(msg.text, /The person sent this session a card/);
    // promptAsync only queues the note, and a session interrupted before the queue runs never shows it.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(h.server.inbox.sent(id)?.readAt, null);
    await hooks['chat.message']!({ sessionID: 'ses_1' }, { message: {} as never, parts: [{ type: 'text', text: msg.text }] as never });
    await until(() => h.server.inbox.sent(id)?.readAt ?? undefined);
  });

  it('acknowledges the notice of a card reassigned to the session only once the note reaches the conversation', async () => {
    assert.equal((await h.postAsAgent({ id: 'oc-moved', agent: 'opencode:retired-child', title: 'Which schema?' })).status, 201);
    assert.equal((await h.owner('POST', '/v1/cards/oc-moved/reassign', { to: 'opencode:ses_1', why: 'fix-login retired' })).status, 200);
    const msg = await until(() => prompts.find((p) => p.text.includes('oc-moved') && p.text.includes('reassigned')));
    const entry = async () => (await h.card('oc-moved'))?.reassignedFrom?.at(-1);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await entry())?.noticeReadAt, undefined);
    await hooks['chat.message']!({ sessionID: 'ses_1' }, { message: {} as never, parts: [{ type: 'text', text: msg.text }] as never });
    await until(async () => (await entry())?.noticeReadAt);
    await h.owner('POST', '/v1/cards/oc-moved/close', { kind: 'retracted', outcome: 'test over' });
  });

  it('acknowledges a return only once the note reaches the conversation, so the inbox stops sending it', async () => {
    const extension = await triage(h);
    try {
      await new Client({ url: h.server.url, token: h.agentToken }).post({ id: 'oc-returned', agent: 'opencode:ses_1', title: 'Ship the export?' });
      await extension.verdictOn('oc-returned', 'return', 'Say which export.');
    } finally {
      extension.close();
    }
    const msg = await until(() => prompts.find((p) => p.text.includes('sent back card oc-returned')));
    assert.equal(msg.id, 'ses_1');
    const readAt = async () => (await h.card('oc-returned'))?.returnNotices?.at(-1)?.readAt;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await readAt(), undefined);
    await hooks['chat.message']!({ sessionID: 'ses_1' }, { message: {} as never, parts: [{ type: 'text', text: msg.text }] as never });
    await until(readAt);
  });

  it('follows a session that lost its card to a hand-over, so the departure notice reaches it', async () => {
    await new Client({ url: h.server.url, token: h.agentToken }).post({ id: 'oc-fwd', agent: 'opencode:ses_fwd', title: 'Mine until the person moved it' });
    assert.equal((await h.owner('POST', '/v1/cards/oc-fwd/hand-over', { to: 'opencode:ses_other' })).status, 200);
    await hooks.event!({ event: { type: 'session.status', properties: { sessionID: 'ses_fwd', status: { type: 'idle' } } } as never });
    const msg = await until(() => prompts.find((p) => p.id === 'ses_fwd' && p.text.includes('oc-fwd')));
    assert.match(msg.text, /handed card oc-fwd .* over to opencode:ses_other/);
    await h.owner('POST', '/v1/cards/oc-fwd/close', { kind: 'retracted', outcome: 'test over' });
  });

  /** A card of `session` that triage sent back while nothing followed the session, as a restart of OpenCode leaves it. */
  const returnedWhileAway = async (id: string, session: string) => {
    const extension = await triage(h);
    try {
      await new Client({ url: h.server.url, token: h.agentToken }).post({ id, agent: `opencode:${session}`, title: 'Ship the export?' });
      await extension.verdictOn(id, 'return', 'Say which export.');
    } finally {
      extension.close();
    }
  };
  const seen = (session: string) => hooks.event!({ event: { type: 'session.status', properties: { sessionID: session, status: { type: 'idle' } } } as never });
  const online = async (session: string) => {
    const { presence } = (await (await h.owner('GET', '/v1/state')).json()) as { presence: Record<string, { online?: boolean }> };
    return presence[`opencode:${session}`]?.online === true;
  };

  it('follows a session whose only card triage returned, so the return notice reaches it', async () => {
    await returnedWhileAway('oc-ret-restart', 'ses_ret');
    await seen('ses_ret');
    const msg = await until(() => prompts.find((p) => p.id === 'ses_ret' && p.text.includes('sent back card oc-ret-restart')));
    assert.equal(await online('ses_ret'), true);
    await hooks['chat.message']!({ sessionID: 'ses_ret' }, { message: {} as never, parts: [{ type: 'text', text: msg.text }] as never });
    await until(async () => (await h.card('oc-ret-restart'))?.returnNotices?.at(-1)?.readAt);
  });

  it('follows the session a return was sent to, not the one that holds the card since a hand-over', async () => {
    await returnedWhileAway('oc-ret-moved', 'ses_from');
    assert.equal((await h.owner('POST', '/v1/cards/oc-ret-moved/hand-over', { to: 'opencode:ses_to' })).status, 200);
    // The session has heard of the hand-over, so the unread return is the one thing that waits for it.
    const move = (await h.card('oc-ret-moved'))!.reassignedFrom!.at(-1)!;
    await new Client({ url: h.server.url, token: h.agentToken }).ackDeparture({ type: 'handed-over', card: { id: 'oc-ret-moved' }, at: move.at } as never);
    assert.ok((await h.card('oc-ret-moved'))!.reassignedFrom!.at(-1)!.leftReadAt);
    await h.owner('POST', '/v1/cards/oc-ret-moved/close', { kind: 'retracted', outcome: 'test over' });
    await seen('ses_to');
    await seen('ses_from');
    await until(() => prompts.find((p) => p.id === 'ses_from' && p.text.includes('sent back card oc-ret-moved')));
    assert.equal(await online('ses_to'), false);
  });

  it('does not follow a session whose only return notice is already read', async () => {
    await returnedWhileAway('oc-ret-read', 'ses_read');
    const at = (await h.card('oc-ret-read'))!.returnNotices!.at(-1)!.at;
    await new Client({ url: h.server.url, token: h.agentToken }).ackReturn({ card: { id: 'oc-ret-read' }, at });
    await seen('ses_read');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await online('ses_read'), false);
  });

  it('follows a session it sees in an event when that session has an open card', async () => {
    await new Client({ url: h.server.url, token: h.agentToken }).post({ id: 'oc-2', agent: 'opencode:ses_2', title: 'From before a restart' });
    await hooks.event!({ event: { type: 'session.status', properties: { sessionID: 'ses_2', status: { type: 'idle' } } } as never });
    await h.owner('POST', '/v1/cards/oc-2/answer', { values: {}, comment: 'still yes' });
    const msg = await until(() => prompts.find((p) => p.text.includes('oc-2')));
    assert.equal(msg.id, 'ses_2');
  });
});

describe('your-attention opencode-plugin', () => {
  it('writes a file in OpenCode plugin directory that loads this checkout', async () => {
    const { pluginFile, pluginSource } = await import('../../src/integrations/opencode/install.ts');
    assert.equal(pluginFile({ XDG_CONFIG_HOME: '/cfg' }), path.join('/cfg', 'opencode', 'plugin', 'your-attention.ts'));
    const src = pluginSource();
    assert.match(src, /from '@opencode-ai\/plugin'/);
    assert.match(src, /src\/integrations\/opencode\/plugin\.ts"/);
    assert.match(src, /export const YourAttention = createPlugin\(tool\.schema\)/);
    assert.match(pluginSource('C:\\ya\\src\\integrations\\opencode\\plugin.ts', 'win32'), /from "file:\/\/\/C:\/ya\/src\/integrations\/opencode\/plugin\.ts"/);
  });
});
