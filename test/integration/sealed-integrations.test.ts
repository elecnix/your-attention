// The Claude Code channel and the pi extension against a sealed inbox: a real inbox behind the stand-in for the hosted
// lock. Each session takes the key from client.json, posts while the inbox is locked, and gets the answer the person gave
// after the inbox locked again. Nothing the session wrote, printed or returned holds the key.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import yourAttention from '../../src/integrations/pi/extension.ts';
import { check } from '../../scripts/secret-files.ts';
import { setHome } from '../home-env.ts';
import { sealedStub, type SealedStub } from '../sealed-stub.ts';
import { ROOT, start, until, type Harness } from './harness.ts';

const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
let h: Harness;
let stub: SealedStub;
let home: string;

before(async () => {
  h = await start();
  stub = await sealedStub({ key: KEY, upstream: h.server.url });
  // The session's machine: paired with the sealed inbox, with its key beside the token, and nothing else.
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-sealed-session-'));
  fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: stub.url, token: h.agentToken, key: KEY }), { mode: 0o600 });
});
after(async () => {
  await stub.close();
  await h.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

/** Every file the session's home holds but the pairing, as text, which is where a log line with the key would be. */
const homeText = (): string => {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && full !== path.join(home, 'client.json')) out.push(fs.readFileSync(full).toString('latin1'));
    }
  };
  walk(home);
  return out.join('\n');
};

test('the Claude Code channel posts to a locked inbox and gets the answer through a lock, and never writes the key', async () => {
  const session = 'sealed-cc-session';
  const notes: { content: string; meta: { card_id: string } }[] = [];
  const mcp = new McpClient({ name: 'test', version: '1' });
  mcp.fallbackNotificationHandler = async (n) => {
    if (n.method === 'notifications/claude/channel') notes.push(n.params as never);
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts'), 'claude-channel'],
    env: { ...process.env as Record<string, string>, YOUR_ATTENTION_HOME: home, HOME: home, USERPROFILE: home, CLAUDE_CODE_SESSION_ID: session, HERDR_PANE_ID: '', YOUR_ATTENTION_URL: '', YOUR_ATTENTION_TOKEN: '', YOUR_ATTENTION_DEBUG: '1' },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (c: Buffer) => { stderr += c.toString(); });
  stub.lock();
  await mcp.connect(transport);
  try {
    const posted = await mcp.callTool({ name: 'card_post', arguments: { id: 'sealed-cc-1', title: 'Merge it?', options: ['Yes', 'No'] } });
    assert.match(JSON.stringify(posted.content), /Posted card sealed-cc-1/);
    await until(async () => ((await h.stored()) as { presence: Record<string, { online: boolean }> }).presence[`claude:${session}`]?.online, 10_000, 'the channel online');
    stub.lock();
    await h.owner('POST', '/v1/cards/sealed-cc-1/answer', { values: { choice: 'o1' }, comment: 'yes' });
    stub.lock();
    // A timeout says what the channel logged and what reached the stand-in, the key masked, so a slow runner's failure
    // reads as a cause.
    const seen = (): string => `the answer through the lock; the stand-in saw ${stub.calls.slice(-12).map((x) => `${x.method} ${x.route}`).join(', ')}; the channel logged:\n${stderr.slice(-2000).replaceAll(KEY, '<key>')}`;
    const note = await until(() => notes.find((n) => n.meta.card_id === 'sealed-cc-1'), 30_000, seen);
    assert.match(note.content, /choice: Yes/);
    const read = await mcp.callTool({ name: 'card_read', arguments: { id: 'sealed-cc-1' } });
    assert.equal(JSON.stringify([posted, read, notes]).includes(KEY), false, 'no tool result or notification holds the key');
  } finally {
    await mcp.close();
  }
  assert.equal(stderr.includes(KEY), false, 'the channel stderr holds no key');
  assert.equal(homeText().includes(KEY), false, 'no log in the home holds the key');
  assert.deepEqual(check(home).stale, [], 'check:secrets passes the home');
});

test('the pi extension posts to a locked inbox and gets the answer through a lock, and never writes the key', async () => {
  const restore = setHome(home);
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const tools = new Map<string, { execute: (...a: unknown[]) => Promise<{ content: { text: string }[] }> }>();
  const sent: string[] = [];
  const ctx = { isIdle: () => true, sessionManager: { getSessionId: () => 'sealed-pi-session', getCwd: () => '/repo', getSessionName: () => 'sealed' } };
  const pi = {
    on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, fn); },
    registerTool: (t: { name: string; execute: (...a: unknown[]) => Promise<{ content: { text: string }[] }> }) => { tools.set(t.name, t); },
    sendUserMessage: (text: string) => { sent.push(text); },
    sendMessage: (message: { content: string }) => { sent.push(message.content); },
  };
  const saved = { url: process.env['YOUR_ATTENTION_URL'], token: process.env['YOUR_ATTENTION_TOKEN'] };
  delete process.env['YOUR_ATTENTION_URL'];
  delete process.env['YOUR_ATTENTION_TOKEN'];
  try {
    stub.lock();
    yourAttention(pi as never, async () => undefined);
    await handlers.get('session_start')?.({}, ctx);
    await until(async () => ((await h.stored()) as { presence: Record<string, { online: boolean }> }).presence['pi:sealed-pi-session']?.online, 10_000, 'the pi session online');
    stub.lock();
    const posted = await tools.get('card_post')!.execute('call-1', { id: 'sealed-pi-1', title: 'Tag it?', options: ['Yes', 'No'] }, undefined, undefined, ctx);
    assert.match(posted.content.map((c) => c.text).join(''), /sealed-pi-1/);
    stub.lock();
    await h.owner('POST', '/v1/cards/sealed-pi-1/answer', { values: { choice: 'o2' }, comment: 'not yet' });
    stub.lock();
    const msg = await until(() => sent.find((m) => m.includes('sealed-pi-1')), 15_000, 'the answer through the lock');
    assert.match(msg, /choice: No/);
    assert.equal(JSON.stringify([posted, sent]).includes(KEY), false, 'no tool result or message holds the key');
  } finally {
    await handlers.get('session_shutdown')?.({}, ctx);
    for (const [k, v] of [['YOUR_ATTENTION_URL', saved.url], ['YOUR_ATTENTION_TOKEN', saved.token]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    restore();
  }
  assert.equal(homeText().includes(KEY), false, 'no log in the home holds the key');
  assert.deepEqual(check(home).stale, [], 'check:secrets passes the home');
});

test('the OpenCode plugin posts to a locked inbox and gets the answer through a lock, and never writes the key', async () => {
  const { z } = await import('zod');
  const { createPlugin } = await import('../../src/integrations/opencode/plugin.ts');
  const restore = setHome(home);
  const saved = { url: process.env['YOUR_ATTENTION_URL'], token: process.env['YOUR_ATTENTION_TOKEN'], pane: process.env['HERDR_PANE_ID'] };
  delete process.env['YOUR_ATTENTION_URL'];
  delete process.env['YOUR_ATTENTION_TOKEN'];
  delete process.env['HERDR_PANE_ID'];
  const prompts: { id: string; text: string }[] = [];
  const client = {
    session: {
      promptAsync: async ({ path: p, body }: { path: { id: string }; body: { parts: { text: string }[] } }) => {
        prompts.push({ id: p.id, text: body.parts.map((x) => x.text).join('') });
        return { response: { status: 204 } };
      },
      get: async ({ path: p }: { path: { id: string } }) => ({ data: { id: p.id, title: 'Sealed' } }),
    },
  };
  const ctx = { sessionID: 'ses_sealed', messageID: 'm1', agent: 'build', directory: '/repo', worktree: '/repo', abort: new AbortController().signal, metadata: () => {}, ask: async () => {} };
  let hooks: Awaited<ReturnType<ReturnType<typeof createPlugin>>> | undefined;
  try {
    stub.lock();
    hooks = await createPlugin(z)({ client, directory: '/repo', worktree: '/repo' } as never);
    const out = await hooks.tool!['card_post']!.execute({ id: 'sealed-oc-1', title: 'Rebase?', options: ['Yes', 'No'] }, ctx as never);
    assert.match(String(out), /Posted card sealed-oc-1/);
    await until(async () => ((await h.stored()) as { presence: Record<string, { online: boolean }> }).presence['opencode:ses_sealed']?.online, 10_000, 'the OpenCode session online');
    stub.lock();
    await h.owner('POST', '/v1/cards/sealed-oc-1/answer', { values: { choice: 'o1' }, comment: 'yes' });
    stub.lock();
    const msg = await until(() => prompts.find((p) => p.text.includes('sealed-oc-1')), 15_000, 'the answer through the lock');
    assert.match(msg.text, /choice: Yes/);
    assert.equal(JSON.stringify([out, prompts]).includes(KEY), false, 'no tool result or message holds the key');
  } finally {
    await hooks?.dispose?.();
    for (const [k, v] of [['YOUR_ATTENTION_URL', saved.url], ['YOUR_ATTENTION_TOKEN', saved.token], ['HERDR_PANE_ID', saved.pane]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    restore();
  }
  assert.equal(homeText().includes(KEY), false, 'no log in the home holds the key');
  assert.deepEqual(check(home).stale, [], 'check:secrets passes the home');
});
