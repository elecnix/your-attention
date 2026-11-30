// Where the parts of this project that run for a long time write their log lines: the pi extension inside a coding
// session, and a sidecar that follows cards.
//
// A record never goes to a terminal that belongs to a session. pi draws its session on the terminal behind stderr
// without capturing it, so a line written there lands above the person's prompt, in the middle of a screen nobody
// reads as a log. A record goes to `<state>/<name>.log`, beside `serve.log`, keeping one older file once a log reaches
// its limit. `YOUR_ATTENTION_DEBUG=1` copies it to stderr as well, deliberately, for someone watching a session on
// purpose.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** The state directory, which the inbox and its clients share. Read at each write, so a process that points
 * `YOUR_ATTENTION_HOME` at another folder logs there from then on. */
export function stateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env['YOUR_ATTENTION_HOME'] || path.join(os.homedir(), '.your-attention');
}

/** The file one part of this project logs to. Its name is made safe for a path, since an extension names itself. */
export function logFile(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(stateDir(env), `${name.replace(/[^\w.-]+/g, '-')}.log`);
}

/** How large a log file grows before it becomes `<file>.1` and a new one starts. Two files of this size is all one
 * sidecar keeps. */
export const LOG_LIMIT = 256 * 1024;

/** Append one line to a log file, keeping the earlier file as `<file>.1` once this one reaches the limit. A log that
 * cannot be written is dropped: it must never end the process that logs, and it must never reach a terminal instead. */
export function appendBounded(file: string, line: string, limit: number = LOG_LIMIT): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (size > 0 && size + Buffer.byteLength(line) + 1 > limit) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
  } catch {
    // A log is the record of the work, not the work: a full disk loses lines and changes nothing else.
  }
}

/** Whether the person asked to see the log lines on the terminal where they run. */
export function logToStderr(env: NodeJS.ProcessEnv = process.env): boolean {
  const asked = env['YOUR_ATTENTION_DEBUG'];
  return asked === '1' || asked === 'true' || asked === 'stderr';
}

export interface LogOptions {
  /** Where the records go. Defaults to the bounded file this name answers for. */
  sink?: (line: string) => void;
  /** The file the default sink appends to, when a caller names one instead of `<state>/<name>.log`. */
  file?: string;
  /** The environment that decides both the state directory and the debug flag. Defaults to the process's own. */
  env?: NodeJS.ProcessEnv;
  /** The clock a record is stamped with, so a test reads the same stamp twice. */
  now?: () => Date;
}

export type Log = (...a: unknown[]) => void;

/** One value as one line: a string as it is, an error by its message, and anything else by its JSON. */
function shown(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.message;
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** The logger of one part of this project: a stamped line to its file, and to stderr only when the person asked with
 * `YOUR_ATTENTION_DEBUG`. A caller that already writes somewhere, such as a service unit's own redirect, passes its
 * `sink` and keeps every line it chose to print. */
export function createLog(name: string, options: LogOptions = {}): Log {
  const now = options.now ?? (() => new Date());
  const sink = options.sink ?? ((line: string): void => appendBounded(options.file ?? logFile(name, options.env), line));
  return (...a: unknown[]): void => {
    const line = `${now().toISOString()} [${name}] ${a.map(shown).join(' ')}`;
    try {
      sink(line);
    } catch {
      // A sink of the caller's own that throws loses the record, not the caller.
    }
    if (!logToStderr(options.env)) return;
    try {
      process.stderr.write(`${line}\n`);
    } catch {
      // A closed stderr is not a reason to fail the work that logged.
    }
  };
}
