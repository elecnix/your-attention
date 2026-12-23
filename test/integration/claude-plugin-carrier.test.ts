// The Claude Code plugin as Claude Code loads it: the tree the marketplace cache holds, the channel the plugin manifest
// names, and the hooks its hooks file registers. A granted secret reaches a Bash command only through those hooks, so a
// session whose plugin lacks them must hear that nothing carries the value, and a session whose hooks run must hear it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { shellQuote } from '../../src/integrations/claude/secret-socket.ts';
import { channelEnv, connectChannel, type ChannelNote } from './channel-harness.ts';
import type { Card } from '../../src/core/types.ts';
import { seal } from '../../web/sealed.js';
import { ROOT, start, until, type Harness } from './harness.ts';

let h: Harness;
type Note = ChannelNote;
/** The plugin trees this file makes, and the runtime folders their sockets live in. */
const made: string[] = [];
// The runtime folder sits in the temp folder on every platform, however long that is: a socket path past the 103 bytes
// a socket path may take moves to the short folder of this user under /tmp, so the session still gets its secrets.
const RUNTIME = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-plugin-rt-'));
const VALUE = 'demo-value-not-real';

/** A plugin tree as the marketplace cache holds it, with `your-attention` on PATH, which is the CLI its runner starts
 * when the machine has none. `secretHooks: false` drops the two hooks that carry a granted value from the copy, and
 * leaves the ones the plugin installed before #193 carried: the AskUserQuestion hooks alone. */
function install(opts: { secretHooks: boolean } = { secretHooks: true }): { root: string; path: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-plugin-'));
  made.push(dir);
  // The folder carries a space, and the shim points at the copy's own `bin`, so every test here runs a CLI whose path a
  // shell would split without quoting. `src` follows this checkout, which is what the copy's `bin` imports.
  const root = path.join(dir, 'your attention');
  for (const part of ['.claude-plugin', 'hooks', 'bin']) fs.cpSync(path.join(ROOT, part), path.join(root, part), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'src'), path.join(root, 'src'), 'dir');
  const hooksFile = path.join(root, 'hooks', 'hooks.json');
  const hooks = JSON.parse(fs.readFileSync(hooksFile, 'utf8')) as { hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]> };
  if (!opts.secretHooks) {
    const keep = (entries: { hooks: { command: string }[] }[]): { hooks: { command: string }[] }[] =>
      entries.filter((e) => !e.hooks.some((hook) => /claude-hook secret-(pre|post)/.test(hook.command)));
    for (const event of Object.keys(hooks.hooks)) {
      hooks.hooks[event] = keep(hooks.hooks[event]!) as { matcher?: string; hooks: { command: string }[] }[];
      if (!hooks.hooks[event]!.length) delete hooks.hooks[event];
    }
    fs.writeFileSync(hooksFile, JSON.stringify(hooks, null, 2));
    const manifestFile = path.join(root, '.claude-plugin', 'plugin.json');
    fs.writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as object, version: '0.1.1' }, null, 2));
  }
  // The npm package the runner would otherwise run, put on PATH as the checkout's own command.
  const shim = path.join(dir, 'shim');
  fs.mkdirSync(shim);
  // Both paths are quoted, so a folder with a space in its name still runs: `/bin/sh` splits an unquoted expansion at
  // each space.
  const cli = path.join(shim, 'your-attention');
  fs.writeFileSync(cli, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(path.join(root, 'bin', 'your-attention.js'))} "$@"\n`);
  fs.chmodSync(cli, 0o755);
  return { root, path: `${shim}${path.delimiter}${process.env['PATH'] ?? ''}` };
}

/** The environment Claude Code gives the channel of the plugin, and the hooks it runs for it. */
function envOf(plugin: { root: string; path?: string }, session: string, extra: Record<string, string> = {}): Record<string, string> {
  return channelEnv(h, session, {
    CLAUDE_PLUGIN_ROOT: plugin.root, CLAUDE_PROJECT_DIR: h.home,
    XDG_RUNTIME_DIR: RUNTIME, PATH: plugin.path ?? process.env['PATH'] ?? '',
    ...extra,
  });
}

/** Start the channel the way Claude Code starts a plugin's MCP server: the command and args of its manifest, through the
 * runner in the plugin tree, with the plugin root in its environment. */
function connect(plugin: { root: string; path: string }, session: string, notes: Note[]): Promise<McpClient> {
  const manifest = JSON.parse(fs.readFileSync(path.join(plugin.root, '.claude-plugin', 'plugin.json'), 'utf8')) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  const server = manifest.mcpServers['your-attention']!;
  return connectChannel(h, session, envOf(plugin, session), (note) => notes.push(note), {
    command: server.command,
    args: server.args.map((a) => a.replaceAll('${CLAUDE_PLUGIN_ROOT}', plugin.root)),
  });
}

/** Run the hooks of one event for one tool, as Claude Code runs them: every entry whose matcher covers the tool, each
 * command through a shell with CLAUDE_PLUGIN_ROOT in its environment, and the tool call on standard input. It answers
 * what each hook printed, so a test reads the rewrite a PreToolUse hook made. */
function runPluginHooks(plugin: { root: string }, session: string, event: string, tool: string, input: unknown): string[] {
  const hooks = JSON.parse(fs.readFileSync(path.join(plugin.root, 'hooks', 'hooks.json'), 'utf8')) as {
    hooks: Record<string, { matcher?: string; hooks: { command: string }[] }[]>;
  };
  const covers = (matcher: string | undefined): boolean => matcher === undefined || matcher === '' || matcher === '*' || new RegExp(`^(?:${matcher})$`).test(tool);
  const out: string[] = [];
  for (const entry of hooks.hooks[event] ?? []) {
    if (!covers(entry.matcher)) continue;
    for (const hook of entry.hooks) {
      const run = spawnSync('sh', ['-c', hook.command], { input: JSON.stringify(input), env: envOf(plugin, session), encoding: 'utf8' });
      assert.equal(run.status, 0, `hook ${hook.command} failed: ${run.stderr}`);
      if (run.stdout.trim()) out.push(run.stdout);
    }
  }
  return out;
}

before(async () => { h = await start(); });
after(async () => {
  await h.stop();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(RUNTIME, { recursive: true, force: true });
});

describe('the plugin that carries a granted secret', () => {
  it('hands the value to a Bash command through its own hooks, and says every command gets it', { skip: process.platform === 'win32' ? 'the session\'s commands read a Unix socket, which Windows does not serve' : false }, async () => {
    const plugin = install();
    const notes: Note[] = [];
    const session = 'plugin-session-1';
    const client = await connect(plugin, session, notes);
    try {
      const posted = await client.callTool({ name: 'card_post', arguments: { id: 'pl-key', title: 'Need the token', text: 'To set the CI secret.', body: 'root = Card([key])\nkey = widget secret {"name": "SLACK_RELEASE_BOT_TOKEN"}' } });
      // The card's own result states that the answer says what a command gets, rather than promising it there.
      assert.match(JSON.stringify(posted.content), /Once answered, the answer says whether each command you run gets each secret as a variable of its name/);
      // Claude Code runs the PostToolUse hooks of the card_post, and that call is what proves this session's hooks run.
      const post = runPluginHooks(plugin, session, 'PostToolUse', 'mcp__your-attention__card_post', {
        session_id: session, tool_name: 'mcp__your-attention__card_post', tool_input: { id: 'pl-key' }, tool_response: posted.content,
      });
      assert.equal(post.length, 0, 'nothing to mask in the card_post result');

      const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'pl-key')!;
      const publicKey = JSON.parse(JSON.parse(/SecretInput\("SLACK_RELEASE_BOT_TOKEN", ("(?:[^"\\]|\\.)*")\)/.exec(card.body!)![1]!)) as JsonWebKey;
      assert.equal((await h.owner('POST', '/v1/cards/pl-key/answer', { version: 1, values: { SLACK_RELEASE_BOT_TOKEN: await seal(publicKey, VALUE) } })).status, 200);
      const note = await until(() => notes.find((n) => n.meta.card_id === 'pl-key'));
      assert.match(note.content, /Every command you run from now gets it as \$SLACK_RELEASE_BOT_TOKEN in its environment/);
      assert.doesNotMatch(note.content, /readable only in this conversation/);
      assert.doesNotMatch(note.content, /no carrier|nothing confirmed/);

      // The Bash tool's PreToolUse hook rewrites the command, and the rewritten command reads the value from the channel.
      const command = 'printf "%s|%s" "$SLACK_RELEASE_BOT_TOKEN" "${#SLACK_RELEASE_BOT_TOKEN}"';
      const pre = runPluginHooks(plugin, session, 'PreToolUse', 'Bash', { session_id: session, tool_name: 'Bash', tool_input: { command, description: 'Print it' } });
      assert.equal(pre.length, 1, 'the PreToolUse hook rewrote the command');
      const rewritten = (JSON.parse(pre[0]!) as { hookSpecificOutput: { hookEventName: string; updatedInput: { command: string } } }).hookSpecificOutput;
      assert.equal(rewritten.hookEventName, 'PreToolUse');
      assert.doesNotMatch(rewritten.updatedInput.command, new RegExp(VALUE), 'the value is never in argv');
      const run = spawnSync('bash', ['-c', rewritten.updatedInput.command], { encoding: 'utf8', env: { ...process.env, XDG_RUNTIME_DIR: RUNTIME } as Record<string, string> });
      assert.equal(run.stdout, `[secret SLACK_RELEASE_BOT_TOKEN]|${VALUE.length}`, run.stderr);
      // The probe of the defect report: a command either sees the value or an empty variable, and this one sees it.
      const probe = spawnSync('bash', ['-c', 'printf %s "${SLACK_RELEASE_BOT_TOKEN:-EMPTY}"'], { encoding: 'utf8', env: { ...process.env, XDG_RUNTIME_DIR: RUNTIME } as Record<string, string> });
      assert.equal(probe.stdout, 'EMPTY', 'a shell outside the rewrite has no value, which is why the hook rewrites it');
    } finally {
      await client.close();
    }
  });

  it('says no command gets the value, and never promises it, when the plugin registers no hook to carry it', { skip: process.platform === 'win32' ? 'the session\'s commands read a Unix socket, which Windows does not serve' : false }, async () => {
    const plugin = install({ secretHooks: false });
    const notes: Note[] = [];
    const session = 'plugin-session-2';
    const client = await connect(plugin, session, notes);
    try {
      // The hooks file of this copy registers nothing for these tools, which is the plugin installed before #193.
      assert.deepEqual(runPluginHooks(plugin, session, 'PreToolUse', 'Bash', { session_id: session, tool_name: 'Bash', tool_input: { command: 'echo hi' } }), []);
      assert.deepEqual(runPluginHooks(plugin, session, 'PostToolUse', 'mcp__your-attention__card_post', { session_id: session, tool_name: 'mcp__your-attention__card_post', tool_response: { stdout: 'posted' } }), []);

      const posted = await client.callTool({ name: 'card_post', arguments: { id: 'pl-none', title: 'Need the token', text: 'To set the CI secret.', body: 'root = Card([key])\nkey = widget secret {"name": "SLACK_RELEASE_BOT_TOKEN"}' } });
      assert.match(JSON.stringify(posted.content), /Posted card pl-none/);
      // The card's own result says the answer states it, and never promises that a command gets it.
      assert.match(JSON.stringify(posted.content), /Once answered, the answer says whether each command you run gets each secret/);
      assert.doesNotMatch(JSON.stringify(posted.content), /Once answered, each command you run gets each secret/);

      const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'pl-none')!;
      const publicKey = JSON.parse(JSON.parse(/SecretInput\("SLACK_RELEASE_BOT_TOKEN", ("(?:[^"\\]|\\.)*")\)/.exec(card.body!)![1]!)) as JsonWebKey;
      assert.equal((await h.owner('POST', '/v1/cards/pl-none/answer', { version: 1, values: { SLACK_RELEASE_BOT_TOKEN: await seal(publicKey, VALUE) } })).status, 200);
      const note = await until(() => notes.find((n) => n.meta.card_id === 'pl-none'));
      assert.doesNotMatch(note.content, /Every command you run from now/, 'nothing promises a command a value it never gets');
      assert.doesNotMatch(note.content, new RegExp(VALUE), 'the value is never in the note');
      assert.match(note.content, /No command in this session gets it: this session has no carrier for a granted value, so \$SLACK_RELEASE_BOT_TOKEN is readable only in this conversation/);
      assert.match(note.content, /restarting the session, which loads its extension again, is the one action that changes that/);
      assert.match(note.content, /this session loaded, version 0\.1\.1, at .*your attention.* registers neither `secret-pre` on Bash nor `secret-post` on every tool/);
      assert.match(note.content, /Update the plugin with `claude plugin update your-attention` and restart the session/);

      // The probe of the defect report, in the session the promise used to be made to: a Bash command sees nothing.
      const probe = spawnSync('bash', ['-c', 'printf %s "${SLACK_RELEASE_BOT_TOKEN:-EMPTY}"'], { encoding: 'utf8', env: envOf(plugin, session) });
      assert.equal(probe.stdout, 'EMPTY');
    } finally {
      await client.close();
    }
  });

  it('says no command is confirmed to get it, and never promises it, when the plugin registers the hooks and none ran', { skip: process.platform === 'win32' ? 'the session\'s commands read a Unix socket, which Windows does not serve' : false }, async () => {
    const plugin = install();
    const notes: Note[] = [];
    const session = 'plugin-session-3';
    const client = await connect(plugin, session, notes);
    try {
      const posted = await client.callTool({ name: 'card_post', arguments: { id: 'pl-quiet', title: 'Need the token', text: 'To set the CI secret.', body: 'root = Card([key])\nkey = widget secret {"name": "SLACK_RELEASE_BOT_TOKEN"}' } });
      assert.match(JSON.stringify(posted.content), /Posted card pl-quiet/);
      // Claude Code never ran the PostToolUse hook of that card, so nothing proves the hooks of this session run.
      const card = ((await h.stored()) as { cards: Card[] }).cards.find((c) => c.id === 'pl-quiet')!;
      const publicKey = JSON.parse(JSON.parse(/SecretInput\("SLACK_RELEASE_BOT_TOKEN", ("(?:[^"\\]|\\.)*")\)/.exec(card.body!)![1]!)) as JsonWebKey;
      assert.equal((await h.owner('POST', '/v1/cards/pl-quiet/answer', { version: 1, values: { SLACK_RELEASE_BOT_TOKEN: await seal(publicKey, VALUE) } })).status, 200);
      const note = await until(() => notes.find((n) => n.meta.card_id === 'pl-quiet'));
      assert.doesNotMatch(note.content, /Every command you run from now/, 'a hooks file alone is no promise');
      assert.match(note.content, /A command may run without it: this session has the carrier for a granted value, but nothing confirmed that a command reads the grant store/);
      assert.match(note.content, /registers the hooks that hand a granted value to a command, secret-pre on Bash and secret-post on every tool, but neither has called this session's channel since the card was posted/);
      assert.match(note.content, /hooks turned off in its settings stop them/);
    } finally {
      await client.close();
    }
  });
});
