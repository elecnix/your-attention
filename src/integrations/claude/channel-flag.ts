// Whether the Claude Code session that started this channel turned channel notifications on.
// Claude Code discards every channel notification of a session started without them, so the
// inbox tells the person when their session cannot receive an answer. The answer comes from the
// session's own command line, because the client tells the server nothing about its registration:
// `--channels` lists a plugin on the approved allowlist, and `--dangerously-load-development-channels`
// lists one outside it, and either form makes this channel live.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

/** The two options that make a session register a channel, one for a plugin on the approved allowlist and one for a
 * plugin or a server it does not list. Each takes every following word up to the next option, and each may repeat. */
const FLAGS = ['--channels', '--dangerously-load-development-channels'];
const OURS = 'your-attention';
/** Whether a channel entry of either option names this channel. An entry reads `server:<name>` or
 * `plugin:<name>@<marketplace>`, and Claude Code compares the second part of a plugin entry with the server name. */
function ours(entry: string): boolean {
  for (const part of entry.split(',')) {
    const at = part.indexOf(':');
    const name = part.slice(at + 1);
    if (at > 0 && part.slice(0, at) === 'server' && name === OURS) return true;
    if (at > 0 && part.slice(0, at) === 'plugin' && name.split('@')[0] === OURS) return true;
  }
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

/** Whether an argument vector enables this channel, through either option and in either spelling: the value joined
 * with `=`, or every word the option takes up to the next one. `undefined` when there is no vector to read. */
export function channelEnabled(argv: readonly string[] | undefined): boolean | undefined {
  if (argv === undefined) return undefined;
  for (let i = 1; i < argv.length; i++) {
    const word = argv[i] ?? '';
    const joined = FLAGS.find((flag) => word.startsWith(`${flag}=`));
    if (joined) {
      if (ours(word.slice(joined.length + 1))) return true;
      continue;
    }
    if (FLAGS.includes(word)) {
      // The option takes every word up to the one that opens a dash, as the CLI reads it.
      for (let j = i + 1; j < argv.length && !(argv[j] ?? '').startsWith('-'); j++) if (ours(argv[j] ?? '')) return true;
      continue;
    }
    // `-p` and `--print` take the prompt as their own value, so that word is never a flag, and the words after it are
    // options again, since the CLI still reads them as such.
    if (word === '-p' || word === '--print') i++;
  }
  return false;
}
