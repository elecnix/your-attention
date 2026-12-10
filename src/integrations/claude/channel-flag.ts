// Whether the Claude Code session that started this channel turned channel notifications on.
// Claude Code discards every channel notification of a session started without them, so the
// inbox tells the person when their session cannot receive an answer. The answer comes from the
// harness's own command line, because the client tells the server nothing about its registration.
// `--channels` lists a plugin on the approved allowlist, and `--dangerously-load-development-channels`
// lists a plugin or a bare server, and either option makes this channel live.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

/** The two options that make a session register a channel, one for a plugin on the approved allowlist and one for a
 * plugin or a server it does not list. Each takes its entries joined with `=`, or as every word up to the next option,
 * and each may repeat. Claude Code splits no comma-separated list: `--channels=a,b` names one entry, `a,b`, which
 * matches no installed plugin. */
export const CHANNELS_FLAG = '--channels';
export const DEVELOPMENT_FLAG = '--dangerously-load-development-channels';
const FLAGS = [CHANNELS_FLAG, DEVELOPMENT_FLAG];
const OURS = 'your-attention';

/** Whether one option's value names this channel in a form Claude Code loads. The allowlisted option loads an
 * installed plugin only, and refuses a bare server with "not on the approved channels allowlist"; the development
 * option loads either. A plugin entry reads `plugin:<name>@<marketplace>`, and Claude Code compares its name with
 * the server name. */
function ours(flag: string, entry: string): boolean {
  // One entry, never a list: Claude Code compares a comma string with an installed plugin as a whole.
  if (entry.includes(',')) return false;
  const at = entry.indexOf(':');
  if (at <= 0) return false;
  const kind = entry.slice(0, at);
  const name = entry.slice(at + 1);
  if (kind === 'plugin') return name.includes('@') && name.split('@')[0] === OURS;
  if (kind === 'server') return flag === DEVELOPMENT_FLAG && name === OURS;
  return false;
}

/** The words of a command line that can hold an option, up to the word where the prompt starts.
 * ps joins the arguments with spaces and loses their quoting, so a prompt reads as a run of words.
 * Claude Code takes its options first, and its prompt after `-p` or as the first word that opens no
 * dash, so the scan reaches no word of a prompt. */
/** The index of the word that closes the JSON value opened at `from`, or the last word when it never closes.
 * A brace inside a string is text, not nesting, so the scan skips the quoted runs of the value. */
function jsonEnd(words: readonly string[], from: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = from; i < words.length; i++) {
    for (const ch of words[i] ?? '') {
      if (escaped) { escaped = false; continue; }
      if (inString) {
        if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth <= 0) return i;
    }
  }
  return words.length - 1;
}

export function psOptions(commandLine: string): string[] {
  const words = commandLine.trim().split(/\s+/);
  const options: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const word = words[i] ?? '';
    if (!word.startsWith('-') || word === '--') break;
    options.push(word);
    // `-p` and `--print` take the prompt, and every later word belongs to it.
    if (word === '-p' || word === '--print') break;
    // A channels option takes every word that opens no dash, not only the next one, so the scan reads them all.
    if (FLAGS.includes(word)) {
      while (i + 1 < words.length && !(words[i + 1] ?? '').startsWith('-')) options.push(words[++i] ?? '');
      continue;
    }
    // An option's value is the next word when it opens no dash.
    const next = words[i + 1];
    if (next !== undefined && !next.startsWith('-')) {
      // `ps` joins the arguments with spaces and loses their quoting, so a value that opens a brace is a JSON
      // argument that splits into several words. It ends where its braces close.
      if (next.startsWith('{')) {
        const end = jsonEnd(words, i + 1);
        options.push(words.slice(i + 1, end + 1).join(' '));
        i = end;
      } else {
        options.push(next);
        i++;
      }
    }
  }
  return options;
}

/** The argument vector of what Linux keeps in /proc/<pid>/cmdline. A process that rewrote its title,
 * as process.title does, leaves one word that holds the whole command line. */
export function procArgs(raw: string): string[] {
  const argv = raw.split('\0').filter((a) => a !== '');
  if (argv.length > 1) return argv;
  const line = argv[0];
  return line ? [line.split(/\s+/)[0] ?? '', ...psOptions(line)] : [];
}

/** The argument vector of a process, the program first. Linux keeps it byte exact, separated by
 * NUL, and elsewhere ps prints the command line it joined with spaces, widened so a long one keeps
 * its last word. Undefined when the platform offers no way to read one. */
export function parentArgs(pid: number): string[] | undefined {
  try {
    return procArgs(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
  } catch { /* no /proc, as on macOS and Windows */ }
  try {
    const line = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    if (!line) return undefined;
    return [line.split(/\s+/)[0] ?? '', ...psOptions(line)];
  } catch {
    // Windows has no ps, and a process that ended before the read leaves nothing to read.
    return undefined;
  }
}

/** The option a session starts with so this channel hears answers. Claude Code caches a plugin at
 * `plugins/cache/<marketplace>/<name>/<version>`, so a channel started from a plugin names that entry; outside a plugin, or
 * from a folder that names no marketplace, it names the bare server. The development option loads either form, while
 * `--channels` loads only a plugin that the machine's policy allowlists. */
export function channelOption(pluginRoot: string | undefined): string {
  const market = pluginRoot?.split(/[\\/]/).join('/').match(/\/plugins\/cache\/([^/]+)\/your-attention\//)?.[1];
  return `${DEVELOPMENT_FLAG}=${market ? `plugin:your-attention@${market}` : 'server:your-attention'}`;
}

/** The sentence a post ends with in a session whose channel is off. Claude Code drops the answer the channel pushes, so
 * outside herdr none arrives. In a herdr pane the channel types an answer into the session's own pane once the transcript
 * shows neither of its two pushes, unless the person has a draft there, so one does arrive, later and as a typed message. */
export function channelOffNote(pluginRoot: string | undefined, inPane: boolean): string {
  const why = 'because it started without a channels option for this plugin';
  const option = channelOption(pluginRoot);
  return inPane
    ? `The channel types each answer into this session's herdr pane once the transcript shows neither of its two pushes, and never over a draft, ${why}: start Claude Code with ${option} so they arrive as channel events.`
    : `Answers will not arrive in this session, ${why}: start Claude Code with ${option} so they do.`;
}

/** Whether an argument vector enables this channel, through either option and in either spelling: the value joined
 * with `=`, or every word the option takes up to the next one. `undefined` when there is no vector to read. */
export function channelEnabled(argv: readonly string[] | undefined): boolean | undefined {
  if (argv === undefined) return undefined;
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i] ?? '';
    const joined = FLAGS.find((flag) => word.startsWith(`${flag}=`));
    if (joined) {
      if (ours(joined, word.slice(joined.length + 1))) return true;
      continue;
    }
    if (FLAGS.includes(word)) {
      // The option takes every word up to the next one that opens a dash, as the CLI reads it.
      for (let j = i + 1; j < argv.length && !(argv[j] ?? '').startsWith('-'); j++) if (ours(word, argv[j] ?? '')) return true;
      continue;
    }
    // `-p` and `--print` take the prompt as their own value, so that word is never a flag, and the words after it are
    // options again, since the CLI still reads them as such.
    if (word === '-p' || word === '--print') i++;
  }
  return false;
}

/** How far above a channel server the harness may sit. The plugin's runner and an `sh -c` put one or two processes
 * in between, and a bound keeps a broken parent chain from walking forever. */
const HARNESS_DEPTH = 8;

const SHELLS = ['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'];
const RUNNERS = ['npm', 'npx', 'pnpm', 'bunx', 'yarn', 'deno', 'env'];

/** Whether a process is a transparent launcher between the harness and the channel server, such as the plugin's
 * runner, `sh -c`, or a package runner. Its command line is not the harness's, so the search goes above it. It takes
 * the raw words, because a launcher's script is a word the option scan drops. */
export function isLauncher(words: readonly string[]): boolean {
  const exe = (words[0] ?? '').split('/').pop() ?? '';
  if (RUNNERS.includes(exe)) return true;
  if (SHELLS.includes(exe) && words.includes('-c')) return true;
  // The plugin ships claude-plugin-runner.js, which starts the CLI it finds on PATH. Node may take flags
  // before the script, so every word is checked.
  return words.some((word) => (word.split('/').pop() ?? '').startsWith('claude-plugin-runner'));
}

/** The raw words of a process's command line. /proc keeps them exact, and ps prints them joined with spaces. A
 * launcher is named by a word the option scan of parentArgs drops, such as the script after `node`, so the search
 * reads this view too. Undefined when neither source answers. */
export function parentWords(pid: number): string[] | undefined {
  try {
    return procArgs(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
  } catch { /* no /proc, as on macOS and Windows */ }
  try {
    const line = execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return line ? line.split(/\s+/) : undefined;
  } catch {
    // Windows has no ps, and a process that ended before the read leaves nothing to read.
    return undefined;
  }
}

/** The three views of one process that the search above a channel server needs. */
export interface AncestorReaders {
  /** The option view channelEnabled reads, which keeps a prompt out of the flags. */
  args(pid: number): string[] | undefined;
  /** The raw words, which name a launcher even when the word opens no dash. */
  words(pid: number): string[] | undefined;
  /** The parent of a process. */
  ppid(pid: number): number | undefined;
}

/** The parent of a process, from `/proc` on Linux and from ps elsewhere. Undefined when neither answers. */
export function parentPid(pid: number): number | undefined {
  try {
    // `pid (comm) state ppid ...`, and comm is the one field that may hold spaces and parentheses.
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[1]);
    if (Number.isInteger(ppid)) return ppid;
  } catch { /* no /proc, as on macOS and Windows */ }
  try {
    const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    return /^\d+$/.test(out) ? Number(out) : undefined;
  } catch {
    // Windows has no ps, and a process that ended before the read leaves nothing to read.
    return undefined;
  }
}

const SYSTEM_READERS: AncestorReaders = { args: parentArgs, words: parentWords, ppid: parentPid };

/** The harness command line above a channel server. The direct parent is often not the harness: the plugin starts
 * the server through `claude-plugin-runner.js`, and an `sh -c` can sit in between, so the search climbs past the
 * transparent launchers and returns the option view of the first process that is not one, which is the harness.
 * `undefined` when not even the direct parent can be read. */
export function harnessArgs(
  pid: number,
  readers: AncestorReaders = SYSTEM_READERS,
  depth: number = HARNESS_DEPTH,
): string[] | undefined {
  let current = pid;
  let argv = readers.args(current);
  if (argv === undefined) return undefined;
  let words = readers.words(current) ?? argv;
  for (let level = 0; level < depth && current > 1; level++) {
    if (!isLauncher(words)) return argv;
    const above = readers.ppid(current);
    if (above === undefined) return argv;
    current = above;
    const next = readers.args(current);
    if (next === undefined) return argv;
    argv = next;
    words = readers.words(current) ?? argv;
  }
  return argv;
}
