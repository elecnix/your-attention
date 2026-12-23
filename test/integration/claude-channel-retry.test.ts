// The channel does not hand an answer to a session that cannot receive it. It holds every push until the
// client has finished connecting, pushes once more when the transcript never shows the receipt, and then
// types the answer into the session's own herdr pane or says on the card that the agent did not see it.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import type { Card } from '../../src/core/types.ts';
import { sending } from '../unit/typing-fixture.ts';
import { ROOT, callAt, start, until, type Harness } from './harness.ts';

const CLI = path.join(ROOT, 'src/cli.ts');
const CHANNEL_ARGS = ['--disable-warning=ExperimentalWarning', CLI, 'claude-channel'];
const FLAG = '--dangerously-load-development-channels=server:your-attention';
// The allowlisted form the fleet starts with, which lists the plugin and two more channels.
const CHANNELS = '--channels=plugin:your-attention@elecnix-plugins --channels=plugin:gh-monitor@elecnix-plugins --channels=plugin:bellwether@elecnix-plugins';
// A 60 second wait does not fit a test, so the channel reads its retry window from the environment.
const RETRY_MS = 300;
// herdr and ps are POSIX tools, and the fake herdr below is a shell script. Windows runs neither path.
const posixOnly = process.platform === 'win32' ? 'herdr and ps are POSIX tools' : false;

let h: Harness;
/** What the inbox typed for an approval, as [pane, text]. */
const approved: [string, string][] = [];
before(async () => { h = await start({ typing: sending(async (pane, text) => { approved.push([pane, text]); }) }); });
after(async () => { await h.stop(); });

/** The environment a channel in this home needs, without the herdr session that runs the tests. */
function envFor(extra: Record<string, string>): Record<string, string> {
  const env = { ...process.env, YOUR_ATTENTION_HOME: h.home, HOME: h.home, USERPROFILE: h.home, YOUR_ATTENTION_CHANNEL_RETRY_MS: String(RETRY_MS) } as Record<string, string>;
  for (const k of Object.keys(env)) if (k.startsWith('HERDR_')) delete env[k];
  delete env['YOUR_ATTENTION_URL'];
  delete env['YOUR_ATTENTION_TOKEN'];
  // A transcript lives in the home this test made, whatever folder the developer's own Claude Code keeps theirs in.
  delete env['CLAUDE_CONFIG_DIR'];
  return { ...env, ...extra };
}

/** A herdr that records each command, answers for one pane, and shows `box` as its input box. */
function fakeHerdr(box: string): { bin: string; text(): string; calls(): string[] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-channel-herdr-'));
  const log = path.join(dir, 'calls');
  fs.writeFileSync(log, '');
  fs.writeFileSync(path.join(dir, 'herdr'), `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$1 $2" in
  'pane current') printf '%s' '{"result":{"pane":{"pane_id":"w7:p1","tab_id":"w7:t1","workspace_id":"w7"}}}' ;;
  'tab get') printf '%s' '{"result":{"tab":{"tab_id":"w7:t1","label":"retry test"}}}' ;;
  'workspace get') printf '%s' '{"result":{"workspace":{"workspace_id":"w7","label":"Tests"}}}' ;;
  'pane get') printf '%s' '{"result":{"pane":{"pane_id":"w7:p1","agent":"claude","terminal_title_stripped":"retry test"}}}' ;;
  'pane read') printf 'earlier output in the session\\n❯ ${box}\\n' ;;
esac
exit 0
`, { mode: 0o755 });
  const text = () => fs.readFileSync(log, 'utf8');
  return { bin: path.join(dir, 'herdr'), text, calls: () => text().split('\n').filter(Boolean) };
}

/** Connect to a channel, and wait until the inbox reports its agent online. */
async function connectChannel(session: string, command: string, args: string[]): Promise<McpClient> {
  const mcp = new McpClient({ name: 'test', version: '1' });
  await mcp.connect(new StdioClientTransport({ command, args, env: envFor({ CLAUDE_CODE_SESSION_ID: session }), stderr: 'ignore' }));
  await until(async () => ((await h.stored()) as { presence: Record<string, { online: boolean }> }).presence[`claude:${session}`]?.online);
  return mcp;
}

/** A channel process the test speaks MCP to itself, so it can answer a card before the client connects. */
function rawChannel(env: Record<string, string>) {
  const child: ChildProcess = spawn(process.execPath, CHANNEL_ARGS, { env, stdio: ['pipe', 'pipe', 'ignore'] });
  child.on('error', () => {});
  const notes: { content: string; meta: { card_id: string; receipt: string } }[] = [];
  const replies: Record<string, unknown>[] = [];
  let buf = '';
  child.stdout?.on('data', (d: Buffer) => {
    buf += d.toString();
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        const msg = JSON.parse(line) as { id?: string; method?: string; result?: unknown; params?: unknown };
        if (msg.method === 'notifications/claude/channel') notes.push(msg.params as (typeof notes)[number]);
        else if (msg.id !== undefined) replies.push(msg);
      } catch { /* a line that is not a message */ }
    }
  });
  return {
    notes,
    replies,
    send: (msg: unknown) => child.stdin?.write(`${JSON.stringify(msg)}\n`),
    stop: () => child.kill(),
  };
}

describe('the channel while a session cannot receive an answer', () => {
  it('pushes again after a quiet retry window, then types the answer into the session pane', { skip: posixOnly }, async () => {
    const SESSION = 'retry-session-1';
    const herdr = fakeHerdr('');
    const mcp = new McpClient({ name: 'test', version: '1' });
    const notes: { content: string; meta: { card_id: string; receipt: string } }[] = [];
    mcp.fallbackNotificationHandler = async (n) => {
      if (n.method === 'notifications/claude/channel') notes.push(n.params as (typeof notes)[number]);
    };
    const transcript = path.join(h.home, '.claude', 'projects', '-repo', `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"type":"start"}\n');
    try {
      await mcp.connect(new StdioClientTransport({
        command: process.execPath,
        args: CHANNEL_ARGS,
        env: envFor({ CLAUDE_CODE_SESSION_ID: SESSION, HERDR_PANE_ID: 'w7:p1', HERDR_BIN_PATH: herdr.bin }),
        stderr: 'ignore',
      }));
      // A tool call is the first request after the handshake, which is where Claude Code registers channels.
      await mcp.listTools();
      await mcp.callTool({ name: 'card_post', arguments: { id: 'retry-1', title: 'Ship it?', options: ['Yes'] } });
      await h.owner('POST', '/v1/cards/retry-1/answer', { values: { choice: 'o1' }, comment: 'ship the retry' });
      // The transcript never changes, so the receipt cannot appear in it.
      await until(() => notes.filter((n) => n.meta.card_id === 'retry-1').length === 1);
      await until(() => notes.filter((n) => n.meta.card_id === 'retry-1').length === 2);
      const typed = await until(() => (/agent prompt w7:p1 [\s\S]*ship the retry/.test(herdr.text()) ? herdr.text() : undefined));
      assert.match(typed, /The person answered card "Ship it\?"/);
      assert.ok(!herdr.calls().some((l) => /agent prompt w7:p\d+/.test(l) && !l.includes('w7:p1')), 'the answer goes to this session\'s pane only');
      // The session now has the answer as its own prompt, so the card reads as read.
      await until(async () => (await h.stored()).states['retry-1'] === 'read');
    } finally {
      await mcp.close();
    }
  });

  it('types an answer to an edited approval into the pane with neither the sentence asked for nor the one approved', { skip: posixOnly }, async () => {
    const SESSION = 'retry-session-edit';
    const ASKED = 'I authorize this session to push every branch.';
    const EDITED = 'I authorize this session to push the release branch only.';
    const herdr = fakeHerdr('');
    const mcp = new McpClient({ name: 'test', version: '1' });
    const pushed: string[] = [];
    mcp.fallbackNotificationHandler = async (n) => {
      if (n.method === 'notifications/claude/channel') pushed.push(JSON.stringify(n.params));
    };
    try {
      await mcp.connect(new StdioClientTransport({
        command: process.execPath,
        args: CHANNEL_ARGS,
        env: envFor({ CLAUDE_CODE_SESSION_ID: SESSION, HERDR_PANE_ID: 'w7:p1', HERDR_BIN_PATH: herdr.bin }),
        stderr: 'ignore',
      }));
      await mcp.listTools();
      await mcp.callTool({ name: 'card_post', arguments: { id: 'retry-edit', title: 'Push it?', approvals: [{ pane: 'w7:p1', text: ASKED }] } });
      const res = await h.owner('POST', '/v1/cards/retry-edit/answer', { values: { approval_0: EDITED }, comment: 'only that one', version: 1 });
      assert.equal(res.status, 200, await res.clone().text());
      // No transcript holds the receipt, so both pushes miss and the channel types the whole answer into the pane.
      const typed = await until(() => (/agent prompt w7:p1 [\s\S]*only that one/.test(herdr.text()) ? herdr.text() : undefined));
      for (const [what, text] of [['the pane', typed], ['a push', pushed.join('\n')]] as const) {
        assert.ok(!text.includes(ASKED), `${what} got what the person took out: ${text}`);
        assert.ok(!text.includes(EDITED), `${what} got the edited sentence a second time: ${text}`);
      }
      assert.match(typed, /Approval 1 for pane w7:p1: approved with your sentence edited, and the edited sentence was typed into the pane at \d\d:\d\d UTC\./);
      assert.deepEqual(approved, [['w7:p1', EDITED]], 'the approval itself typed it, once');
      // The agent reads both as data, and in no line of the tool that shows it the card.
      const read = JSON.stringify(await mcp.callTool({ name: 'card_read', arguments: { card_id: 'retry-edit' } }));
      assert.ok(!read.includes(ASKED) && !read.includes(EDITED), read);
    } finally {
      await mcp.close();
    }
  });

  it('reads the receipt from the transcript under CLAUDE_CONFIG_DIR, and pushes the answer once', { skip: posixOnly }, async () => {
    // A session started with CLAUDE_CONFIG_DIR writes its transcript there, not under ~/.claude.
    const SESSION = 'config-dir-session-1';
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-claude-config-'));
    const herdr = fakeHerdr('');
    const mcp = new McpClient({ name: 'test', version: '1' });
    const notes: { content: string; meta: { card_id: string; receipt: string } }[] = [];
    mcp.fallbackNotificationHandler = async (n) => {
      if (n.method === 'notifications/claude/channel') notes.push(n.params as (typeof notes)[number]);
    };
    const transcript = path.join(configDir, 'projects', '-repo', `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"type":"start"}\n');
    try {
      await mcp.connect(new StdioClientTransport({
        command: process.execPath,
        args: CHANNEL_ARGS,
        env: envFor({ CLAUDE_CODE_SESSION_ID: SESSION, CLAUDE_CONFIG_DIR: configDir, HERDR_PANE_ID: 'w7:p1', HERDR_BIN_PATH: herdr.bin }),
        stderr: 'ignore',
      }));
      await mcp.listTools();
      await mcp.callTool({ name: 'card_post', arguments: { id: 'config-dir-1', title: 'Ship it?', options: ['Yes'] } });
      await h.owner('POST', '/v1/cards/config-dir-1/answer', { values: { choice: 'o1' } });
      const note = await until(() => notes.find((n) => n.meta.card_id === 'config-dir-1'));
      fs.appendFileSync(transcript, `${JSON.stringify({ type: 'user', receipt: note.meta.receipt })}\n`);
      await until(async () => (await h.stored()).states['config-dir-1'] === 'read');
      // Past two retry windows, a channel that had not seen the receipt would have pushed again and typed into the pane.
      await new Promise((r) => setTimeout(r, RETRY_MS * 3));
      assert.equal(notes.filter((n) => n.meta.card_id === 'config-dir-1').length, 1, 'the answer is pushed once');
      assert.ok(!herdr.calls().some((l) => l.startsWith('agent prompt')), 'nothing is typed into the pane');
    } finally {
      await mcp.close();
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('delivers the answer the person saved last, not the one it replaced', { skip: posixOnly }, async () => {
    const SESSION = 'retry-session-3';
    const herdr = fakeHerdr('');
    const mcp = new McpClient({ name: 'test', version: '1' });
    try {
      await mcp.connect(new StdioClientTransport({
        command: process.execPath,
        args: CHANNEL_ARGS,
        env: envFor({ CLAUDE_CODE_SESSION_ID: SESSION, HERDR_PANE_ID: 'w7:p1', HERDR_BIN_PATH: herdr.bin }),
        stderr: 'ignore',
      }));
      await mcp.listTools();
      await mcp.callTool({ name: 'card_post', arguments: { id: 'retry-3', title: 'Ship it?', options: ['Yes'] } });
      await h.owner('POST', '/v1/cards/retry-3/answer', { comment: 'the first thought' });
      await h.owner('POST', '/v1/cards/retry-3/answer', { comment: 'the second thought' });
      await until(() => (/agent prompt w7:p1 [\s\S]*the second thought/.test(herdr.text()) ? true : undefined));
      assert.doesNotMatch(herdr.text(), /the first thought/);
    } finally {
      await mcp.close();
    }
  });

  it('leaves the answer delivered and says on the card why the agent did not see it, when the pane holds a draft', { skip: posixOnly }, async () => {
    const SESSION = 'retry-session-2';
    const herdr = fakeHerdr('my own half-written message');
    const mcp = new McpClient({ name: 'test', version: '1' });
    try {
      await mcp.connect(new StdioClientTransport({
        command: process.execPath,
        args: CHANNEL_ARGS,
        env: envFor({ CLAUDE_CODE_SESSION_ID: SESSION, HERDR_PANE_ID: 'w7:p1', HERDR_BIN_PATH: herdr.bin }),
        stderr: 'ignore',
      }));
      await mcp.listTools();
      await mcp.callTool({ name: 'card_post', arguments: { id: 'retry-2', title: 'Ship it?', options: ['Yes'] } });
      await h.owner('POST', '/v1/cards/retry-2/answer', { comment: 'not while you are typing' });
      const card = await until(async () => {
        const c = await h.card('retry-2');
        return c?.status?.startsWith('Not seen by the agent') ? c : undefined;
      });
      assert.equal(card.status, 'Not seen by the agent: the pane holds a draft');
      assert.equal(((await h.stored()) as { states: Record<string, string> }).states['retry-2'], 'delivered');
      assert.ok(!herdr.calls().some((l) => l.startsWith('agent prompt')), 'nothing is typed over the person\'s draft');
    } finally {
      await mcp.close();
    }
  });
});

describe('the channel at startup', () => {
  it('holds an answer until the client has finished connecting', async () => {
    const SESSION = 'startup-session-1';
    const agent = `claude:${SESSION}`;
    const channel = rawChannel(envFor({ CLAUDE_CODE_SESSION_ID: SESSION }));
    try {
      await until(async () => ((await h.stored()) as { presence: Record<string, { online: boolean }> }).presence[agent]?.online);
      // The card belongs to the channel's own token, which is the inbox's agent token.
      const posted = await callAt(h.server.url, h.agentToken, 'POST', '/v1/cards', { id: 'startup-1', agent, title: 'Send now?' });
      assert.equal(posted.status, 201);
      await h.owner('POST', '/v1/cards/startup-1/answer', { comment: 'send after connecting' });
      await new Promise((r) => setTimeout(r, RETRY_MS * 2));
      assert.equal(channel.notes.length, 0, 'nothing goes out before the session has connected');

      channel.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
      await until(() => channel.replies.find((r) => r.id === 1));
      channel.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      await new Promise((r) => setTimeout(r, RETRY_MS));
      assert.equal(channel.notes.length, 0, 'nothing goes out before the client asks for a tool, which is where it registers channels');

      channel.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const note = await until(() => channel.notes.find((n) => n.meta.card_id === 'startup-1'));
      assert.match(note.content, /send after connecting/);
    } finally {
      channel.stop();
    }
  });

  it('reports Channel off only for a session whose parent names no channel', { skip: posixOnly }, async () => {
    // Parents whose command lines carry a channels option, as Claude Code's does. ps reads the process title.
    const parent = (name: string, options: string): string => {
      const file = path.join(h.home, `claude-parent-${name}.mjs`);
      fs.writeFileSync(file, `import { spawn } from 'node:child_process';
process.title = 'claude ${options}';
const [script] = process.argv.slice(2);
const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, 'claude-channel'], { stdio: 'inherit', env: process.env });
child.on('exit', (code) => process.exit(code ?? 0));
`);
      return file;
    };
    const wrapper = parent('dev', FLAG);
    const allowlisted = parent('channels', CHANNELS);
    // The plugin starts its server through this runner, so the harness is the server's grandparent.
    const runner = path.join(h.home, 'claude-plugin-runner.mjs');
    fs.writeFileSync(runner, `import { spawn } from 'node:child_process';
// The plugin's runner ignores its own arguments and starts the channel it ships, as the real one does.
const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ${JSON.stringify(CLI)}, 'claude-channel'], { stdio: 'inherit', env: process.env });
child.on('exit', (code) => process.exit(code ?? 0));
`);
    const presenceOf = async (session: string): Promise<{ channelOff?: boolean } | undefined> =>
      ((await h.stored()) as { presence: Record<string, { channelOff?: boolean }> }).presence[`claude:${session}`];
    const without = await connectChannel('startup-session-2', process.execPath, CHANNEL_ARGS);
    const flagged = await connectChannel('startup-session-3', process.execPath, [wrapper, CLI]);
    const listed = await connectChannel('startup-session-4', process.execPath, [allowlisted, CLI]);
    const behindRunner = await connectChannel('startup-session-5', process.execPath, [wrapper, runner]);
    // The plugin's real command line has no node flag before the runner script, so ps's option scan drops the script.
    const bare = path.join(h.home, 'claude-parent-bare.mjs');
    fs.writeFileSync(bare, `import { spawn } from 'node:child_process';
process.title = 'claude ${FLAG}';
const [script] = process.argv.slice(2);
const child = spawn(process.execPath, [script], { stdio: 'inherit', env: process.env });
child.on('exit', (code) => process.exit(code ?? 0));
`);
    const bareRunner = await connectChannel('startup-session-6', process.execPath, [bare, runner]);
    try {
      assert.equal((await presenceOf('startup-session-2'))?.channelOff, true);
      assert.equal((await presenceOf('startup-session-3'))?.channelOff, undefined);
      assert.equal((await presenceOf('startup-session-4'))?.channelOff, undefined, 'the allowlisted --channels form names this plugin too');
      assert.equal((await presenceOf('startup-session-5'))?.channelOff, undefined, 'the harness is found above the plugin runner');
      assert.equal((await presenceOf('startup-session-6'))?.channelOff, undefined, 'the raw runner line is read when the option scan keeps only node');
      // The post's reply tells the agent the answer will not reach it, and how to start a session that hears it.
      const replyOf = async (mcp: McpClient, id: string): Promise<string> =>
        ((await mcp.callTool({ name: 'card_post', arguments: { id, title: 'Ship it?', options: ['Yes'] } })).content as { text: string }[])[0]?.text ?? '';
      const off = await replyOf(without, 'channel-off-reply');
      assert.doesNotMatch(off, /as a channel event/, 'a session that drops channel events is not promised one');
      assert.match(off, /This session started without a channels option for this plugin, so answers will not arrive here\. Start Claude Code with --dangerously-load-development-channels=server:your-attention to receive them\.$/);
      assert.doesNotMatch(await replyOf(flagged, 'channel-on-reply'), /without a channels option/);
    } finally {
      await without.close();
      await flagged.close();
      await listed.close();
      await behindRunner.close();
      await bareRunner.close();
    }
  });
});
