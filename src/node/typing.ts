// The built-in machine client of your own inbox: it types into the herdr panes of the computer that serves the inbox,
// and keeps its journal in the home directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shortHostName } from '../core/spawners.ts';
import { carrier, memoryJournal, type Journal, type PaneTyper, type TypingClient } from '../core/typing.ts';
import { herdrTyper } from '../integrations/herdr/approve.ts';
import { machineOriginOrNone } from './machine-key.ts';

/** A journal of one JSON line for each write, mode 0600, flushed before the write returns. */
export function fileJournal(file: string): Journal {
  const held = memoryJournal();
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if ((e as { code?: string }).code !== 'ENOENT') throw e; }
  for (const line of text.split('\n')) {
    // A line cut short by a crash, or one that is no entry, says nothing, and every other line stands.
    try {
      const e = JSON.parse(line) as { id?: unknown; state?: unknown; at?: unknown } | null;
      if (typeof e?.id === 'string' && (e.state === 'started' || e.state === 'sent') && typeof e.at === 'number') held.write(e.id, e.state, e.at);
    } catch { /* not a whole line */ }
  }
  let torn = text !== '' && !text.endsWith('\n');
  return {
    read: held.read,
    find: held.find,
    write(id, state, at) {
      const fd = fs.openSync(file, 'a', 0o600);
      try {
        fs.writeSync(fd, `${torn ? '\n' : ''}${JSON.stringify({ id, state, at })}\n`);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      torn = false;
      held.write(id, state, at);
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
  return {
    ...carrier(opts.typer ?? herdrTyper(), fileJournal(path.join(opts.home, 'typed.jsonl'))),
    // The machine key decides when a card carries one, since short host names and pane ids repeat across computers. Only a
    // card without a key falls back to the host name, and a card with neither is taken to be from this machine.
    serves: (origin) => {
      if (origin?.machine) return origin.machine === machine();
      return !origin?.host || name(String(origin.host)) === name(host);
    },
  };
}
