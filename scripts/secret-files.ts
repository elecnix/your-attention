// Finds the plaintext secret files that #193 removed, without reading one byte of any of them.
//
// Before #193 a granted secret reached a command as a file under `<home>/secrets/`: first
// `secrets/<agent>/<NAME>`, and later `secrets/<agent>/card-<card id>/<NAME>`, which the grant wrote when it answered
// and never deleted. #193 delivers a value into the environment of one command, in memory, and writes nothing. So a
// file in that folder is one of two things: a leftover of the earlier layout, or a test that ran against the real home
// instead of a temporary one. A live grant names the file, and that is the only file this check excuses.
//
// The check never opens a file: it reads names, the folder layout, and the inbox's own records of live grants. Reports
// are paths and reasons, so a report can go into a log, a ticket, or a pull request.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SecretRecord } from '../src/core/types.ts';

/** One file under the `secrets` folder, and the parts of the earlier layout its path follows. */
export interface SecretFile {
  /** The path within the home, such as `secrets/agent/card-1/NAME`. Never a path with the home in it. */
  readonly file: string;
  readonly agent?: string;
  readonly card?: string;
  readonly name?: string;
}

/** What a file with no live grant is, as far as its path can say. */
export type StaleKind = 'pre-#193 leftover' | 'test fixture' | 'unknown layout' | 'linear key file mode';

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

/** The report lines for one home, and whether anything is wrong in it. A home with neither a `secrets` folder nor a key
 * file of a wide mode is clean. */
export function check(home: string, root: string = path.resolve(import.meta.dirname, '..')): { stale: StaleFile[]; lines: string[] } {
  const wide = wideFiles(home);
  const found = fs.existsSync(path.join(home, 'secrets')) ? staleFiles(home, { agents: testAgents(root) }) : [];
  return { stale: [...found, ...wide], lines: [...(found.length === 0 ? [] : report(home, found)), ...wide.map((s) => `${s.kind}: ${s.file}\n  ${s.why}`)] };
}
