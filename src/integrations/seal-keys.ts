// The private seal keys of the secret cards a session posted, kept on disk until the answer is read, so a channel of the
// same session that starts after a reboot, a resume or a plugin restart still opens it. Each key sits in a file of mode
// 0600, in a folder per session of mode 0700, under a folder of mode 0700 in this user's home: no other local user can
// read it, and it never leaves the machine. A key lives until the session reads the answer, the agent closes the card,
// or SEAL_KEY_TTL_MS passes, and a new store sweeps the keys past that limit.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from '../node/home.ts';

const RSA = { name: 'RSA-OAEP', hash: 'SHA-256' } as const;
/** The most keys a card keeps, newest first, as the session's memory keeps them: a revision posted again makes a new one. */
const MAX_KEYS = 10;

/** The folder of the seal keys of this user's sessions. */
export function sealKeyDir(home: string = homeDir()): string {
  return path.join(home, 'seal-keys');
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
    if (stored.card !== card || stored.agent !== agent || !Array.isArray(stored.keys)) return undefined;
    if (!(stored.savedAt + this.ttl > this.now())) {
      fs.rmSync(file, { force: true });
      return undefined;
    }
    return stored;
  }

  /** Keep `key` for `card`, before the card's other keys. */
  async save(agent: string, card: string, key: CryptoKey): Promise<void> {
    const jwk = (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey;
    const file = this.file(agent, card);
    privateDir(this.dir);
    privateDir(path.dirname(file));
    const stored: Stored = { card, agent, savedAt: this.now(), keys: [jwk, ...(this.read(agent, card)?.keys ?? [])].slice(0, MAX_KEYS) };
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(stored), { mode: 0o600 });
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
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

  delete(agent: string, card: string): void {
    fs.rmSync(this.file(agent, card), { force: true });
  }

  /** Remove every key past its time, and every file that is not a key of this store, along with folders left empty. */
  private sweep(): void {
    let sessions: string[];
    try { sessions = fs.readdirSync(this.dir); } catch { return; }
    for (const session of sessions) {
      const folder = path.join(this.dir, session);
      let names: string[];
      try { names = fs.readdirSync(folder); } catch { continue; }
      // A `.tmp` file is a save in progress, which its rename finishes.
      for (const name of names.filter((n) => n.endsWith('.json'))) {
        const file = path.join(folder, name);
        let stored: Stored | undefined;
        try { stored = JSON.parse(fs.readFileSync(file, 'utf8')) as Stored; } catch { stored = undefined; }
        if (!stored || !(stored.savedAt + this.ttl > this.now())) fs.rmSync(file, { force: true });
      }
      try { fs.rmdirSync(folder); } catch { /* it still holds a key */ }
    }
  }
}
