// Finds the plaintext secret files that #193 removed, without reading one byte of any of them.
//
// Before #193 a granted secret reached a command as a file under `<home>/secrets/`: first
// `secrets/<agent>/<NAME>`, and later `secrets/<agent>/card-<card id>/<NAME>`, which the grant wrote when it answered
// and never deleted. #193 delivers a value into the environment of one command, in memory, and writes nothing. So a
// file in that folder is one of two things: a leftover of the earlier layout, or a test that ran against the real home
// instead of a temporary one. A live grant names the file, and that is the only file this check excuses.
//
// The check never opens a file in that folder: it reads names, the folder layout, and the inbox's own records of live
// grants. It also looks for a sealed inbox's key where it must not be, which means reading the other files of the home,
// since a leak is the key inside one. Reports are paths and reasons, so a report can go into a log, a ticket, or a pull
// request.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SecretRecord } from '../src/core/types.ts';
import { isInboxKey } from '../src/inbox-key.ts';

/** One file under the `secrets` folder, and the parts of the earlier layout its path follows. */
export interface SecretFile {
  /** The path within the home, such as `secrets/agent/card-1/NAME`. Never a path with the home in it. */
  readonly file: string;
  readonly agent?: string;
  readonly card?: string;
  readonly name?: string;
}

/** What a file with no live grant is, as far as its path can say. */
export type StaleKind = 'pre-#193 leftover' | 'test fixture' | 'unknown layout' | 'inbox key outside its pairing' | 'inbox key file mode' | 'unread by the key scan' | 'linear key file mode';

export interface StaleFile {
  readonly file: string;
  readonly kind: StaleKind;
  readonly why: string;
}

/** The characters the earlier layout kept in an agent's folder name, which is how a grant's agent and the folder of its
 * file compare: `pi:01a2…` reached the disk as `pi_01a2…`. */
export function agentFolder(agent: string): string {
  return agent.replace(/[^\w.-]/g, '_');
}

/** The card folder the earlier layout gave a card: `card-` and the card id, with a dot written as `%2E`. */
export function cardFolder(card: string): string {
  return `card-${encodeURIComponent(card).replace(/\./g, '%2E')}`;
}

/** Every entry under a home's `secrets` folder, described by its path alone. A folder that is not there has none. */
export function secretFiles(home: string): SecretFile[] {
  const root = path.join(home, 'secrets');
  if (!fs.existsSync(root)) return [];
  const found: SecretFile[] = [];
  const walk = (dir: string, parts: string[]): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const next = [...parts, entry.name];
      const full = path.join(dir, entry.name);
      // A symlink is a file here: the earlier layout wrote no link, and following one could leave the home.
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        walk(full, next);
        continue;
      }
      // `secrets/<agent>/<NAME>` and `secrets/<agent>/card-<id>/<NAME>` are the two layouts. Anything else has no
      // NAME this check can read, and the report says so rather than guessing at one.
      const [agent, second, third] = next;
      const card = second !== undefined && second.startsWith('card-') ? decodeCard(second) : undefined;
      const name = next.length === 2 ? second : next.length === 3 && card !== undefined ? third : undefined;
      found.push({ file: ['secrets', ...next].join('/'), ...(agent === undefined ? {} : { agent }), ...(card === undefined ? {} : { card }), ...(name === undefined ? {} : { name }) });
    }
  };
  walk(root, []);
  // A file system lists a folder in whatever order it likes, and Windows and APFS disagree. The report reads the same on
  // every system when the paths are in one order, and a test can hold the whole list.
  return found.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** The card id a card folder names, or the folder as it stands when it does not decode. */
function decodeCard(folder: string): string {
  try {
    return decodeURIComponent(folder.slice('card-'.length));
  } catch {
    return folder;
  }
}

/** The grants the inbox in that home holds live right now. A home whose inbox keeps its records elsewhere, such as a
 * hosted inbox, has no local record, and then every file in the folder is stale. Reads the database without SQLite's
 * write-ahead log, so the check cannot change the inbox it reads. */
export function liveGrants(home: string, now: number = Date.now()): SecretRecord[] {
  const file = path.join(home, 'inbox.sqlite');
  if (!fs.existsSync(file)) return [];
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare("SELECT value FROM docs WHERE collection = 'secrets'").all() as { value: string }[];
    return rows
      .map((row) => JSON.parse(row.value) as SecretRecord)
      .filter((record) => record.state === 'live' && record.expiresAt > now);
  } catch (e) {
    // An inbox whose records cannot be read names no grant, and the report says so rather than passing a stale file as
    // though a grant excused it.
    console.error(`check-secret-files: no grant record could be read from ${path.join(home, 'inbox.sqlite')} (${(e as NodeJS.ErrnoException).code ?? 'unreadable'}), so no file in that folder is named by one`);
    return [];
  } finally {
    db?.close();
  }
}

/** The agent ids the test suite posts cards as, as folders: `pi:01a2…` answers `pi_01a2…`, the name the layout #193
 * removed gave that agent. A file the tests wrote into the real home then reads as a fixture rather than as a leftover.
 * A missed id changes the label, never whether the file fails: both kinds fail. */
export function testAgents(root: string = path.resolve(import.meta.dirname, '..')): Set<string> {
  const agents = new Set<string>();
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(full);
        continue;
      }
      if (!entry.name.endsWith('.ts')) continue;
      const text = fs.readFileSync(full, 'utf8');
      for (const match of text.matchAll(/\b(?:agent|listen)\(\s*'([^']+)'|agent:\s*'([^']+)'/g)) {
        const id = match[1] ?? match[2];
        if (id !== undefined) agents.add(agentFolder(id));
      }
    }
  };
  const tests = path.join(root, 'test');
  if (fs.existsSync(tests)) walk(tests);
  return agents;
}

/** The files under a home's `secrets` folder that no live grant names, each with what its path says it is. */
export function staleFiles(home: string, opts: { grants?: SecretRecord[]; agents?: Set<string>; now?: number } = {}): StaleFile[] {
  const grants = opts.grants ?? liveGrants(home, opts.now);
  const agents = opts.agents ?? new Set<string>();
  const named = new Set(grants.map((record) => `${agentFolder(record.agent)}\u0000${cardFolder(record.card)}\u0000${record.name}`));
  const stale: StaleFile[] = [];
  for (const file of secretFiles(home)) {
    if (file.name === undefined) {
      stale.push({ file: file.file, kind: 'unknown layout', why: 'the path is not one an earlier layout wrote, so nothing explains which grant it came from' });
      continue;
    }
    const underCard = file.card !== undefined && named.has(`${file.agent}\u0000${cardFolder(file.card)}\u0000${file.name}`);
    const underAgent = file.card === undefined && grants.some((record) => agentFolder(record.agent) === file.agent && record.name === file.name);
    if (underCard || underAgent) continue;
    if (file.agent !== undefined && agents.has(file.agent)) {
      stale.push({ file: file.file, kind: 'test fixture', why: `the test suite uses the agent ${file.agent}, so a test wrote this into a home that is not temporary` });
    } else {
      stale.push({ file: file.file, kind: 'pre-#193 leftover', why: 'the path follows the layout #193 removed, and no live grant names it' });
    }
  }
  return stale.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** The pairing files that may hold a sealed inbox's key, beside the token. */
const KEY_FILES = ['client.json', 'owner.json'];
/** A file larger than this is not a log a session wrote, and reading it whole would cost more than the check is worth. */
/** How much of a file the key scan reads at a time, so a log of any size is read whole without holding it in memory. */
const SCAN_PART_BYTES = 1024 * 1024;

/** Whether the file holds any of `keys`. It reads the file in parts of `part` bytes, and each part begins with the end
 * of the one before it, as long as a key less one byte, so a key that straddles two parts is found. */
export function fileHolds(file: string, keys: string[], part = SCAN_PART_BYTES): boolean {
  const needles = keys.map((k) => Buffer.from(k, 'latin1'));
  const keep = Math.max(0, ...needles.map((n) => n.length - 1));
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(keep + part);
    let held = 0;
    for (;;) {
      const read = fs.readSync(fd, buf, held, part, null);
      if (read === 0) return false;
      const view = buf.subarray(0, held + read);
      if (needles.some((n) => view.includes(n))) return true;
      held = Math.min(keep, view.length);
      view.copy(buf, 0, view.length - held);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Where a sealed inbox's key sits that it must not: in a pairing file that other users can read, or in any other file
 * of the home, such as a log a session wrote. The key belongs in client.json and owner.json alone, mode 0600. These
 * files are read, since a leak is a key inside one, and the report still holds paths and reasons, never the key. */
export function keyFindings(home: string): StaleFile[] {
  const keys = new Set<string>();
  const found: StaleFile[] = [];
  for (const name of KEY_FILES) {
    const file = path.join(home, name);
    let text: string;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const mode = fs.statSync(file).mode & 0o777;
    const wide = process.platform !== 'win32' && mode !== 0o600;
    let key: unknown;
    try { key = (JSON.parse(text) as { key?: unknown }).key; } catch {
      // A file that does not parse may still hold the key: a mode others can read is reported, and every 43-character
      // base64url text in it that is a key joins the scan, so a copy of it elsewhere in the home is found too.
      if (wide) found.push({ file: name, kind: 'inbox key file mode', why: `it does not parse, so the check cannot tell it holds no key, and mode ${mode.toString(8)} lets other users read whatever it holds` });
      for (const m of text.matchAll(/[A-Za-z0-9_-]{43}/g)) if (isInboxKey(m[0])) keys.add(m[0]);
      continue;
    }
    // The mode is reported whether or not the key is there yet: the file holds it once this machine pairs with a sealed
    // inbox, and a mode other users can read would then show it. Windows has no mode bits to read.
    if (wide) found.push({ file: name, kind: 'inbox key file mode', why: `a pairing file with mode ${mode.toString(8)} lets other users read the inbox key once this machine pairs with a sealed inbox, and only mode 600 keeps them out` });
    if (!isInboxKey(key)) continue;
    keys.add(key);
  }
  if (keys.size === 0) return found;
  // A file or a folder this user cannot read may hold the key, so the check names it and fails rather than pass it.
  const unread = (file: string, e: unknown): void => {
    found.push({ file, kind: 'unread by the key scan', why: `the scan could not read it (${(e as NodeJS.ErrnoException).code ?? 'error'}), so it may hold the key` });
  };
  const walk = (dir: string, parts: string[]): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { unread(parts.join('/') || '.', e); return; }
    for (const entry of entries) {
      const next = [...parts, entry.name];
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      // The secrets folder holds the plaintext leftovers that the check above lists by name, and never opens.
      if (parts.length === 0 && entry.name === 'secrets') continue;
      if (entry.isDirectory()) { walk(full, next); continue; }
      if (!entry.isFile() || (parts.length === 0 && KEY_FILES.includes(entry.name))) continue;
      let holds: boolean;
      try { holds = fileHolds(full, [...keys]); } catch (e) { unread(next.join('/'), e); continue; }
      if (holds) found.push({ file: next.join('/'), kind: 'inbox key outside its pairing', why: 'it holds the key of a sealed inbox, which belongs in client.json and owner.json alone' });
    }
  };
  walk(home, []);
  return found;
}

/** The lines that report a stale file, and nothing of what the file holds. */
export function report(home: string, stale: StaleFile[]): string[] {
  return [
    ...stale.map((s) => `${s.kind}: ${s.file}\n  ${s.why}`),
    stale.length === 1 ? `1 stale plaintext secret file in ${home}` : `${stale.length} stale plaintext secret files in ${home}`,
  ];
}

/** The home this machine serves, which is the one a leftover would be left in. */
export function homeOf(env: NodeJS.ProcessEnv = process.env): string {
  return env['YOUR_ATTENTION_HOME'] ?? path.join(os.homedir(), '.your-attention');
}

/** The key files a home may hold in plain text, each one only its user may read. Windows keeps no such mode. */
const PRIVATE_FILES = ['linear-key'];

export function wideFiles(home: string): StaleFile[] {
  if (process.platform === 'win32') return [];
  return PRIVATE_FILES.flatMap((file): StaleFile[] => {
    const stat = fs.statSync(path.join(home, file), { throwIfNoEntry: false });
    if (!stat || (stat.mode & 0o077) === 0) return [];
    const mode = (stat.mode & 0o777).toString(8);
    return [{ file, kind: 'linear key file mode', why: `it holds the Linear API key with mode ${mode}, and only mode 600 keeps other users out` }];
  });
}

/** The report lines for one home, and whether anything is wrong in it. A home with no `secrets` folder, no inbox key
 * outside its pairing and no key file of a wide mode is clean. */
export function check(home: string, root: string = path.resolve(import.meta.dirname, '..')): { stale: StaleFile[]; lines: string[] } {
  const wide = wideFiles(home);
  const found = fs.existsSync(path.join(home, 'secrets')) ? staleFiles(home, { agents: testAgents(root) }) : [];
  const keys = fs.existsSync(home) ? keyFindings(home) : [];
  const all = [...found, ...keys, ...wide];
  return { stale: all, lines: all.length === 0 ? [] : report(home, all) };
}
