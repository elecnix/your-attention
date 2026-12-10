// Whether the Claude Code session that started this channel turned channel notifications on.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { channelEnabled, channelOffNote, channelOption, harnessArgs, procArgs, psOptions } from '../../src/integrations/claude/channel-flag.ts';

const claude = (words: string[]): string[] => ['/usr/local/bin/claude', ...words];

describe('the channels options of the parent', () => {
  it('is on when the flag names server:your-attention, joined with = or as the next word', () => {
    assert.equal(channelEnabled(claude(['--dangerously-load-development-channels=server:your-attention'])), true);
    assert.equal(channelEnabled(claude(['--dangerously-load-development-channels', 'server:your-attention'])), true);
    assert.equal(channelEnabled(claude(['--resume', '--dangerously-load-development-channels=server:other', '--dangerously-load-development-channels=server:your-attention'])), true);
  });

  it('is off without the flag, with another server, or with the flag left without a value', () => {
    assert.equal(channelEnabled(claude([])), false);
    assert.equal(channelEnabled(claude(['--dangerously-load-development-channels=server:other'])), false);
    assert.equal(channelEnabled(claude(['--dangerously-load-development-channels'])), false);
    assert.equal(channelEnabled(claude(['--dangerously-load-development-channels=plugin:x@y'])), false);
  });

  it('says nothing when it cannot read a command line, so no page claims the channel is off', () => {
    assert.equal(channelEnabled(undefined), undefined);
  });

  it('reads no flag out of a prompt that talks about it', () => {
    // An exact argument vector keeps the prompt in one word.
    assert.equal(channelEnabled(claude(['-p', 'why does --dangerously-load-development-channels server:your-attention drop answers'])), false);
    assert.equal(channelEnabled(claude(['why does --dangerously-load-development-channels=server:your-attention drop answers'])), false);
    // `-p` takes one word as its prompt, so a flag in a later argument is a flag the CLI itself reads.
    assert.equal(channelEnabled(claude(['-p', 'why', 'does', '--dangerously-load-development-channels=server:your-attention', 'drop', 'answers'])), true);
    // ps loses the quotes, so the words of the prompt reach no option scan.
    assert.deepEqual(psOptions('claude -p why does --dangerously-load-development-channels server:your-attention drop answers'), ['-p']);
    assert.deepEqual(psOptions('claude why does --dangerously-load-development-channels=server:your-attention drop'), []);
  });

  it('reads the flag from the byte exact argument vector, and from one a process rewrote its title in', () => {
    assert.deepEqual(procArgs('node\0script.mjs\0--flag\0'), ['node', 'script.mjs', '--flag']);
    assert.deepEqual(procArgs('claude --dangerously-load-development-channels=server:your-attention\0'), ['claude', '--dangerously-load-development-channels=server:your-attention']);
    assert.equal(channelEnabled(procArgs('claude --dangerously-load-development-channels=server:your-attention\0')), true);
    assert.deepEqual(procArgs(''), []);
  });

  it('reads the flag after a settings value that ps split at a space', () => {
    // `ps` joins the arguments with spaces, so a settings JSON that holds a quoted command splits into several words.
    const line = ['claude', '--settings', '{"apiKeyHelper":"\"/Users/me/prizmal\" auth token","model":"core[1m]"}', '--resume', '8d935d18', '--allow-dangerously-skip-permissions', '--dangerously-load-development-channels', 'server:your-attention'].join(' ');
    assert.equal(channelEnabled(['claude', ...psOptions(line)]), true);
  });

  it('reads a brace inside a settings string as text, so the flag after it still counts', () => {
    const line = ['claude', '--settings', '{"a":"{"}', '--dangerously-load-development-channels', 'server:your-attention'].join(' ');
    assert.equal(channelEnabled(['claude', ...psOptions(line)]), true);
    const closing = ['claude', '--settings', '{"a":"}"}', '--dangerously-load-development-channels', 'server:your-attention'].join(' ');
    assert.equal(channelEnabled(['claude', ...psOptions(closing)]), true);
    const escaped = ['claude', '--settings', '{"a":"\\"} {","b":1}', '--dangerously-load-development-channels', 'server:your-attention'].join(' ');
    assert.equal(channelEnabled(['claude', ...psOptions(escaped)]), true);
  });

  it('keeps scanning options a prompt has not started yet, whatever their values', () => {
    assert.deepEqual(psOptions('claude --model opus --dangerously-load-development-channels=server:your-attention'), ['--model', 'opus', '--dangerously-load-development-channels=server:your-attention']);
    assert.deepEqual(psOptions('claude --dangerously-load-development-channels server:your-attention -p hi'), ['--dangerously-load-development-channels', 'server:your-attention', '-p']);
    assert.equal(channelEnabled(claude(psOptions('claude --model opus --dangerously-load-development-channels=server:your-attention'))), true);
  });

  it('is on when --channels names the plugin, joined with = or as the next words, among other channels', () => {
    // The allowlisted form, as Claude Code started with the plugin from a marketplace.
    assert.equal(channelEnabled(claude(['--channels=plugin:your-attention@elecnix-plugins', '--channels=plugin:gh-monitor@elecnix-plugins', '--channels=plugin:bellwether@elecnix-plugins', '--resume', '8d935d18'])), true);
    assert.equal(channelEnabled(claude(['--channels=plugin:gh-monitor@elecnix-plugins', '--channels=plugin:your-attention@elecnix-plugins'])), true);
    assert.equal(channelEnabled(claude(['--channels', 'plugin:your-attention@elecnix-plugins', '--resume', 'abc'])), true);
    // The option takes every following word up to the next option, as Claude Code reads it.
    assert.equal(channelEnabled(claude(['--channels', 'plugin:gh-monitor@elecnix-plugins', 'plugin:your-attention@elecnix-plugins'])), true);
    assert.equal(channelEnabled(claude(['--channels', 'server:your-attention'])), false);
    assert.equal(channelEnabled(claude(['--dangerously-load-development-channels', 'server:other', 'plugin:your-attention@elecnix-plugins'])), true);
  });

  it('is off when --channels names only other plugins', () => {
    assert.equal(channelEnabled(claude(['--channels=plugin:gh-monitor@elecnix-plugins', '--channels', 'plugin:bellwether@elecnix-plugins'])), false);
    assert.equal(channelEnabled(claude(['--channels', 'plugin:your-attention-other@elecnix-plugins'])), false);
    // A value joined with = ends there, so a later word is not one of its channels.
    assert.equal(channelEnabled(claude(['--channels=plugin:gh-monitor@elecnix-plugins', 'plugin:your-attention@elecnix-plugins'])), false);
  });

  it('reads every value of --channels from a ps line, and the options after them', () => {
    const line = 'claude --channels plugin:gh-monitor@elecnix-plugins plugin:your-attention@elecnix-plugins --resume 8d935d18';
    assert.deepEqual(psOptions(line), ['--channels', 'plugin:gh-monitor@elecnix-plugins', 'plugin:your-attention@elecnix-plugins', '--resume', '8d935d18']);
    assert.equal(channelEnabled(['claude', ...psOptions(line)]), true);
    const fleet = 'claude --channels=plugin:your-attention@elecnix-plugins --channels=plugin:gh-monitor@elecnix-plugins --channels=plugin:bellwether@elecnix-plugins --resume 8d935d18-6595-4b27-b9e0-3dbaf30740ed';
    assert.equal(channelEnabled(['claude', ...psOptions(fleet)]), true);
    assert.equal(channelEnabled(procArgs(`${fleet}\0`)), true);
  });
});

describe('the grammar Claude Code reads', () => {
  // Every case below was observed on Claude Code 2.1.332: start a session with the option and read
  // the debug log line `MCP server "<name>": Channel notifications registered|skipped`.
  it('loads a bare server only under the development option, because the allowlisted option refuses one', () => {
    assert.equal(channelEnabled(claude(['--channels=server:your-attention'])), false);
    assert.equal(channelEnabled(claude(['--dangerously-load-development-channels=server:your-attention'])), true);
  });

  it('loads the plugin under either option', () => {
    assert.equal(channelEnabled(claude(['--channels=plugin:your-attention@elecnix-plugins'])), true);
    assert.equal(channelEnabled(claude(['--dangerously-load-development-channels=plugin:your-attention@elecnix-plugins'])), true);
  });

  it('does not split a comma list, because Claude Code reads one entry per option', () => {
    // `--channels=plugin:your-attention@elecnix-plugins,plugin:gh-monitor@elecnix-plugins` registers neither:
    // Claude Code compares the whole value with one installed plugin and reports it as not installed.
    assert.equal(channelEnabled(claude(['--channels=plugin:your-attention@elecnix-plugins,plugin:gh-monitor@elecnix-plugins'])), false);
    assert.equal(channelEnabled(claude(['--channels=plugin:gh-monitor@elecnix-plugins,plugin:your-attention@elecnix-plugins'])), false);
    assert.equal(channelEnabled(claude(['--dangerously-load-development-channels=server:other,server:your-attention'])), false);
    assert.equal(channelEnabled(claude(['--channels=server:your-attention,plugin:gh-monitor@elecnix-plugins'])), false);
  });

  it('loads every repeated option, one entry each, which is the form the launchers emit', () => {
    assert.equal(channelEnabled(claude(['--channels=plugin:gh-monitor@elecnix-plugins', '--channels=plugin:your-attention@elecnix-plugins'])), true);
    assert.equal(channelEnabled(claude(['--dangerously-load-development-channels=server:other', '--dangerously-load-development-channels=server:your-attention'])), true);
  });
});

describe('finding the harness above the channel server', () => {
  const HARNESS = ['/Users/me/bin/claude', '--dangerously-load-development-channels=server:your-attention'];
  const RUNNER = ['node', '/Users/me/.claude/plugins/cache/x/bin/claude-plugin-runner.js', 'claude-channel'];
  // What the option scan keeps of a runner started without node flags: the script is a word that opens no dash.
  const RUNNER_OPTIONS = ['node'];
  const tree = (entries: Record<number, { ppid?: number; argv: string[]; options?: string[] }>) => ({
    args: (pid: number): string[] | undefined => entries[pid]?.options ?? entries[pid]?.argv,
    words: (pid: number): string[] | undefined => entries[pid]?.argv,
    ppid: (pid: number): number | undefined => entries[pid]?.ppid,
  });

  it('reads the harness command line above the plugin runner', () => {
    const t = tree({ 100: { ppid: 1, argv: HARNESS }, 50: { ppid: 100, argv: RUNNER } });
    assert.deepEqual(harnessArgs(50, t), HARNESS);
  });

  it('reads it above a runner the ps option scan reduced to the node word', () => {
    // On macOS the runner reads as ['node'] in the option view, so only the raw words name the script.
    const t = tree({ 100: { ppid: 1, argv: HARNESS }, 50: { ppid: 100, argv: RUNNER, options: RUNNER_OPTIONS } });
    assert.deepEqual(harnessArgs(50, t), HARNESS);
  });

  it('reads it above a shell, and above a shell above a runner', () => {
    const shell = ['/bin/sh', '-c', 'your-attention claude-channel'];
    const one = tree({ 100: { ppid: 1, argv: HARNESS }, 60: { ppid: 100, argv: shell } });
    assert.deepEqual(harnessArgs(60, one), HARNESS);
    const two = tree({ 100: { ppid: 1, argv: HARNESS }, 60: { ppid: 50, argv: shell }, 50: { ppid: 100, argv: RUNNER } });
    assert.deepEqual(harnessArgs(60, two), HARNESS);
  });

  it('returns a direct parent that is not a launcher, even when it is no harness', () => {
    const t = tree({ 200: { ppid: 1, argv: ['node', '--test'] } });
    assert.deepEqual(harnessArgs(200, t), ['node', '--test']);
  });

  it('stops at the depth bound instead of walking a cycle of launchers', () => {
    const shell = (word: string): string[] => ['/bin/sh', '-c', word];
    const t = tree({ 10: { ppid: 11, argv: shell('a') }, 11: { ppid: 12, argv: shell('b') }, 12: { ppid: 10, argv: shell('c') } });
    assert.deepEqual(harnessArgs(10, t, 2), shell('c'));
  });

  it('says nothing when it cannot read the direct parent', () => {
    assert.equal(harnessArgs(9, { args: () => undefined, words: () => undefined, ppid: () => undefined }), undefined);
  });
});

describe('the sentence a post ends with in a session whose channel is off', () => {
  const plugin = '/home/me/.claude/plugins/cache/elecnix-plugins/your-attention/1.4.0';
  const dev = '--dangerously-load-development-channels';
  // [plugin root, herdr pane, the option the sentence names]
  const cases: [string | undefined, boolean, string][] = [
    [plugin, false, `${dev}=plugin:your-attention@elecnix-plugins`],
    [undefined, false, `${dev}=server:your-attention`],
    ['/opt/your-attention', true, `${dev}=server:your-attention`],
  ];
  it('names the plugin and its marketplace from the plugin cache folder, and the bare server otherwise', () => {
    for (const [root, , option] of cases) {
      assert.equal(channelOption(root), option);
      assert.ok(channelOffNote(root, false).endsWith(`start Claude Code with ${option} so they do.`));
    }
  });

  it('says no answer arrives outside herdr, and that one arrives typed into the pane inside it', () => {
    assert.match(channelOffNote(plugin, false), /^Answers will not arrive in this session, because it started without a channels option for this plugin: /);
    const inPane = channelOffNote(undefined, true);
    assert.doesNotMatch(inPane, /will not arrive/, 'the channel types an unseen answer into the session\'s own pane');
    assert.match(inPane, /^The channel types each answer into this session's herdr pane once the transcript shows neither of its two pushes, and never over a draft, because it started without a channels option for this plugin: start Claude Code with --dangerously-load-development-channels=server:your-attention so they arrive as channel events\.$/);
  });
});
