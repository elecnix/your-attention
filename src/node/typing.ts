// The built-in machine client of your own inbox: it types into the herdr panes of the computer that serves the inbox,
// and keeps its journal in the home directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shortHostName } from '../core/spawners.ts';
import { carrier, type Journal, type JournalEntry, type PaneTyper, type TypingClient } from '../core/typing.ts';
import { herdrTyper } from '../integrations/herdr/approve.ts';
import { machineOriginOrNone } from './machine-key.ts';

/** What a journal keeps of the lines it holds: the last line for each id, so a retry or a crash recovery finds what it
 * needs. */
function withoutOlder(lines: JournalEntry[]): JournalEntry[] {
  const last = new Map<string, JournalEntry>();
  for (const e of lines) { last.delete(e.id); last.set(e.id, e); }
  return [...last.values()];
}

/** What a journal keeps when it prunes: the last line of each id, every line of a claim the inbox still holds as on its
 * way, and every line younger than the longest claim life. A line goes only once its claim is settled, because a start
 * reads the journal for each claim that is not. */
function kept(lines: JournalEntry[], live: ReadonlySet<string>, now: number, life: number): JournalEntry[] {
  return withoutOlder(lines).filter((e) => live.has(e.id) || now - e.at <= life);
}

/** The journal as one whole file, written beside itself and renamed over it, so a crash leaves either the old file or
 * the new one, and never a short one. */
function put(file: string, lines: JournalEntry[]): void {
  const temp = `${file}.tmp`;
  fs.rmSync(temp, { force: true });
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    fs.writeSync(fd, lines.map((e) => `${JSON.stringify({ id: e.id, state: e.state, at: e.at })}\n`).join(''));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  // The new name is durable once the folder holding it is. A platform that cannot flush a folder keeps the file's own
  // flush alone, as it did before.
  try {
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } catch { /* no folder flush here */ }
}

/** A journal of one JSON line for each write, mode 0600, flushed before the write returns. A line goes at start once the
 * inbox has settled its claim, and only then if the line is older than the longest claim life, so the file stays small
 * on a machine that types for months and a claim still on its way keeps the line a recovery reads. */
export function fileJournal(file: string, now: () => number = Date.now): Journal {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if ((e as { code?: string }).code !== 'ENOENT') throw e; }
  const written: JournalEntry[] = [];
  for (const line of text.split('\n')) {
    // A line cut short by a crash, or one that is no entry, says nothing, and every other line stands.
    try {
      const e = JSON.parse(line) as { id?: unknown; state?: unknown; at?: unknown } | null;
      if (typeof e?.id === 'string' && (e.state === 'started' || e.state === 'sent') && typeof e.at === 'number') written.push({ id: e.id, state: e.state, at: e.at });
    } catch { /* not a whole line */ }
  }
  let lines = withoutOlder(written);
  return {
    read: (id) => lines.find((e) => e.id === id),
    find: (claim) => lines.find((e) => e.id.endsWith(`/${claim}`)),
    write(id, state, at) {
      const next = withoutOlder([...lines, { id, state, at }]);
      put(file, next);
      lines = next;
    },
    prune(live, life) {
      const next = kept(lines, live, now(), life);
      if (next.length === lines.length) return;
      put(file, next);
      lines = next;
    },
  };
}

export interface BuiltinTyping {
  home: string;
  typer?: PaneTyper;
  host?: string;
  /** The id of this machine's key, which a card posted here carries beside the host. */
  machine?: () => string | undefined;
}

const name = (host: string): string => shortHostName(host).toLowerCase();

export function builtinTyping(opts: BuiltinTyping): TypingClient {
  const host = opts.host ?? os.hostname();
  const machine = opts.machine ?? (() => machineOriginOrNone({ YOUR_ATTENTION_HOME: opts.home }).machine);
  const journal = fileJournal(path.join(opts.home, 'typed.jsonl'));
  return {
    ...carrier(opts.typer ?? herdrTyper(), journal),
    prune: journal.prune,
    // The machine key decides when a card carries one, since short host names and pane ids repeat across computers. Only a
    // card without a key falls back to the host name, and a card with neither is taken to be from this machine.
    serves: (origin) => {
      if (origin?.machine) return origin.machine === machine();
      return !origin?.host || name(String(origin.host)) === name(host);
    },
  };
}
