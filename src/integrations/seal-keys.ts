// The private seal keys of the secret cards a session posted, kept on disk until the answer is read, so a channel of the
// same session that starts after a reboot, a resume or a plugin restart still opens it. Each key sits in a file of mode
// 0600, in a folder per session of mode 0700, under a folder of mode 0700 in this user's home: no other local user can
// read it, and it never leaves the machine. A key lives until the session reads the answer, the agent closes the card,
// or SEAL_KEY_TTL_MS passes, and a new store sweeps the keys past that limit. A folder the store refuses, or a disk
// that fails, never stops a channel: the key stays in that channel's memory, as it did before the store existed.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from '../node/home.ts';

const RSA = { name: 'RSA-OAEP', hash: 'SHA-256' } as const;
/** The most keys a card keeps, newest first, as the session's memory keeps them: a revision posted again makes a new one. */
const MAX_KEYS = 10;
/** How long a half-written key may wait for its rename. A save writes and renames in one step, so a minute is long past it. */
const TMP_STALE_MS = 60_000;

/** The folder of the seal keys of this user's sessions. */
export function sealKeyDir(home: string = homeDir()): string {
  return path.join(home, 'seal-keys');
}

/** Whether `entry` is a real folder of this user, never a link, so the sweep reads and deletes only inside the store. */
function ownFolder(entry: string): boolean {
  try {
    const st = fs.lstatSync(entry);
    return st.isDirectory() && !st.isSymbolicLink() && (typeof process.getuid !== 'function' || st.uid === process.getuid());
  } catch {
    return false;
  }
}

/** Whether the process that wrote `<card>.json.<pid>.tmp` still runs, so its rename may yet finish the save. */
function writerRuns(name: string): boolean {
  const pid = Number(/\.(\d+)\.tmp$/.exec(name)?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const hash = (s: string): string => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

interface Stored { card: string; agent: string; savedAt: number; keys: JsonWebKey[] }

/** Make the folder with mode 0700, or bring one already there to 0700 after checking it belongs to this user. */
function privateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

export class SealKeyStore {
  private readonly dir: string;
  private readonly now: () => number;
  private readonly ttl: number;

  constructor(dir: string, now: () => number, ttl: number) {
    this.dir = dir;
    this.now = now;
    this.ttl = ttl;
    this.sweep();
  }

  private file(agent: string, card: string): string {
    return path.join(this.dir, hash(agent), `${hash(card)}.json`);
  }

  /** The stored keys of `card`, or undefined when there are none, they belong to another card, or their time is up. */
  private read(agent: string, card: string): Stored | undefined {
    const file = this.file(agent, card);
    let stored: Stored;
    try { stored = JSON.parse(fs.readFileSync(file, 'utf8')) as Stored; } catch { return undefined; }
    if (!stored || stored.card !== card || stored.agent !== agent || !Array.isArray(stored.keys)) return undefined;
    if (!(stored.savedAt + this.ttl > this.now())) {
      try { fs.rmSync(file, { force: true }); } catch { /* the next sweep tries again */ }
      return undefined;
    }
    return stored;
  }

  /** Keep `key` for `card`, before the card's other keys. Answers false when the disk refused it, and the key then
   * lives only in the memory of the channel that posted the card. */
  async save(agent: string, card: string, key: CryptoKey): Promise<boolean> {
    const file = this.file(agent, card);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      const jwk = (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey;
      privateDir(this.dir);
      privateDir(path.dirname(file));
      const stored: Stored = { card, agent, savedAt: this.now(), keys: [jwk, ...(this.read(agent, card)?.keys ?? [])].slice(0, MAX_KEYS) };
      fs.writeFileSync(tmp, JSON.stringify(stored), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      return true;
    } catch {
      return false;
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* nothing was written */ }
    }
  }

  /** The keys of `card`, newest first. */
  async load(agent: string, card: string): Promise<CryptoKey[]> {
    const keys: CryptoKey[] = [];
    for (const jwk of this.read(agent, card)?.keys ?? []) {
      try { keys.push(await crypto.subtle.importKey('jwk', jwk, RSA, false, ['unwrapKey'])); } catch { /* a damaged key opens nothing */ }
    }
    return keys;
  }

  /** Whether a live key of `card` is on disk. */
  has(agent: string, card: string): boolean {
    return this.read(agent, card) !== undefined;
  }

  /** Remove the key of `card` from every session's folder, since a session of another agent, such as an ancestor that
   * holds the card after a retirement, may be the one that closes it. */
  delete(card: string): void {
    const name = `${hash(card)}.json`;
    if (!ownFolder(this.dir)) return;
    let sessions: string[];
    try { sessions = fs.readdirSync(this.dir); } catch { return; }
    for (const session of sessions) {
      const folder = path.join(this.dir, session);
      if (!ownFolder(folder)) continue;
      const file = path.join(folder, name);
      try {
        if ((JSON.parse(fs.readFileSync(file, 'utf8')) as Stored).card === card) fs.rmSync(file, { force: true });
      } catch { /* no key of this card here */ }
      try { fs.rmdirSync(folder); } catch { /* it still holds a key */ }
    }
  }

  /** Remove every key past its time, and every file that is not a key of this store, along with folders left empty. */
  private sweep(): void {
    // A link at the store's own path leads outside it, so neither the sweep nor a delete reads or removes through it.
    if (!ownFolder(this.dir)) return;
    let sessions: string[];
    try { sessions = fs.readdirSync(this.dir); } catch { return; }
    for (const session of sessions) {
      const folder = path.join(this.dir, session);
      // A link, or a folder of another user, is never the store's own, so the sweep neither reads nor deletes in it.
      if (!ownFolder(folder)) continue;
      let names: string[];
      try { names = fs.readdirSync(folder); } catch { continue; }
      for (const name of names) {
        const file = path.join(folder, name);
        try {
          if (name.endsWith('.tmp')) {
            // A save in progress, which its rename finishes at once, unless the channel that wrote it no longer runs. A
            // file older than TMP_STALE_MS is left over whatever runs under its pid now, since the system gives pids again.
            if (!writerRuns(name) || !(fs.statSync(file).mtimeMs + TMP_STALE_MS > Date.now())) fs.rmSync(file, { force: true });
            continue;
          }
          if (!name.endsWith('.json')) continue;
          let stored: Stored | undefined;
          try { stored = JSON.parse(fs.readFileSync(file, 'utf8')) as Stored; } catch { stored = undefined; }
          if (!stored || !(stored.savedAt + this.ttl > this.now())) fs.rmSync(file, { force: true });
        } catch { /* the next channel tries again */ }
      }
      try { fs.rmdirSync(folder); } catch { /* it still holds a key */ }
    }
  }
}
