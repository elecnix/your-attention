// What carries a granted value to a Bash command of a Claude Code session, as the channel can tell when it writes the
// answer. The channel holds the value, but only the plugin's two hooks hand it on: `secret-pre` on Bash, which rewrites
// the command to read the value from the channel's socket, and `secret-post` on every tool, which masks it. Claude Code
// loads them from the plugin's hooks file at the session's start, and a plugin installed before #193 has no such hooks,
// so the channel reads both its plugin's file and what the hooks of its session did on its socket before it promises.
import fs from 'node:fs';
import path from 'node:path';
import type { GrantDelivery } from '../secrets.ts';

/** The plugin that started this channel, as its files on disk say: where it is, the version its manifest declares, and
 * which of the two hooks that hand a granted value to a command its hooks file registers. */
export interface PluginCarrier {
  root: string;
  version?: string;
  /** `secret-pre` on Bash, which rewrites a command so that it reads the session's grants. */
  pre: boolean;
  /** `secret-post` on every tool, which masks a granted value in output. */
  post: boolean;
}

/** What a plugin's hooks file lacks, in the words the answer uses, so a file that registers one hook names that one and
 * says nothing false about the other. */
function lacks(plugin: PluginCarrier): string {
  if (!plugin.pre && !plugin.post) return 'registers neither `secret-pre` on Bash nor `secret-post` on every tool, the two hooks that hand a granted value to a command';
  if (!plugin.pre) return 'registers `secret-post` on every tool but no `secret-pre` on Bash, and `secret-pre` is the hook that hands a granted value to a command';
  return 'registers `secret-pre` on Bash but no `secret-post` on every tool, and `secret-post` is the hook that masks a granted value in a tool\'s output';
}

/** Which hooks of this session asked the channel's socket for anything since it opened: `pre` for `secret-pre`, or the
 * reader a command it rewrote runs, and `post` for `secret-post`. Only those processes know the socket's path. */
export interface Heard {
  pre: boolean;
  post: boolean;
}

interface HookEntry { matcher?: unknown; hooks?: unknown }

/** Whether a matcher of a hooks file covers `tool`, as Claude Code reads one: no matcher, an empty one and `*` cover
 * every tool, and any other one is a pattern the whole tool name must match. */
function covers(matcher: unknown, tool: string): boolean {
  if (matcher === undefined || matcher === '' || matcher === '*') return true;
  if (typeof matcher !== 'string') return false;
  try { return new RegExp(`^(?:${matcher})$`).test(tool); } catch { return false; }
}

/** The matcher of one entry of a hooks file. An entry that isn't an object gives none. */
function matcherOf(entry: unknown): unknown {
  return entry && typeof entry === 'object' ? (entry as HookEntry).matcher : undefined;
}

/** The hooks of one entry, and none when the entry or its list has another shape. A hooks file that parses but writes a
 * hook list as an object, or an entry as null, reads as no hook rather than stopping the channel at its start. */
function hooksOf(entry: unknown): { command?: unknown }[] {
  const list = entry && typeof entry === 'object' ? (entry as HookEntry).hooks : undefined;
  return Array.isArray(list) ? list as { command?: unknown }[] : [];
}

/** Whether `entries`, one event of a hooks file, run the hook `mode` for `tool`. */
function runs(entries: unknown, tool: string, mode: string): boolean {
  if (!Array.isArray(entries)) return false;
  const word = new RegExp(`\\bclaude-hook ${mode}(\\s|$)`);
  return entries.some((e) => covers(matcherOf(e), tool) && hooksOf(e).some((h) => typeof h?.command === 'string' && word.test(h.command)));
}

/** Read the plugin at `root`: undefined when no root is known or its hooks file cannot be read, which is a channel
 * registered with `claude mcp add` or a plugin folder that an update removed. A tool name that no matcher of the plugin
 * names stands for "every other tool", so `secret-post` counts only when it runs on every tool. */
export function readPluginCarrier(root: string | undefined): PluginCarrier | undefined {
  if (!root) return undefined;
  let hooks: Record<string, unknown>;
  try {
    const file = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json'), 'utf8')) as { hooks?: Record<string, unknown> };
    hooks = file.hooks && typeof file.hooks === 'object' ? file.hooks : {};
  } catch {
    return undefined;
  }
  let version: string | undefined;
  try {
    const v = (JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8')) as { version?: unknown }).version;
    if (typeof v === 'string') version = v;
  } catch { /* a plugin with no manifest still has hooks */ }
  return {
    root,
    ...(version ? { version } : {}),
    pre: runs(hooks['PreToolUse'], 'Bash', 'secret-pre'),
    post: runs(hooks['PostToolUse'], 'mcp__any_other__tool', 'secret-post'),
  };
}

/** How a granted value reaches this session's commands, and the line the model reads beside it when it does not.
 *
 * A hook that called in is the evidence: the channel opens its socket when the session posts a card that asks for a
 * sealed value, and Claude Code then runs `secret-post` on that card_post's own result, so a session whose hooks run has
 * called in long before a person types a value. A hooks file says what the session loaded at its start, and it cannot
 * say whether Claude Code runs it, so it never makes the promise alone. It only says which kind of absence a silent
 * session has. Every hooks file this plugin has shipped registers both hooks or neither, so a call from `secret-post`
 * stands for both unless the plugin's own file says otherwise. */
export function claudeDelivery(heard: Heard, plugin: PluginCarrier | undefined): { state: GrantDelivery; text?: string } {
  if (heard.pre) return { state: 'environment' };
  const registered = plugin !== undefined && plugin.pre && plugin.post;
  if (heard.post && (plugin === undefined || registered)) return { state: 'environment' };
  const which = plugin ? `The your-attention plugin this session loaded${plugin.version ? `, version ${plugin.version},` : ''} at ${plugin.root}` : undefined;
  if (registered) {
    return { state: 'unknown', text: `${which} registers the hooks that hand a granted value to a command, secret-pre on Bash and secret-post on every tool, but neither has called this session's channel since the card was posted, so Claude Code may not be running them: hooks turned off in its settings stop them. Tell the person.` };
  }
  if (plugin) {
    return { state: 'none', text: `${which} ${lacks(plugin)}. Update the plugin with \`claude plugin update your-attention\` and restart the session. Tell the person.` };
  }
  return { state: 'none', text: 'This channel runs outside a Claude Code plugin, or cannot read its plugin\'s hooks file, and no hook of this session has called it since the card was posted, so nothing hands a granted value to a command. The plugin registers those hooks: `claude plugin install your-attention --marketplace elecnix/claude-plugins`, then restart the session. Tell the person.' };
}
