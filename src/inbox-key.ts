// The key of a sealed inbox, as every client that is not the page holds and uses it. A hosted inbox keeps only
// ciphertext, and it reads its cards while a client has opened it with the key, which it never stores. Every call a
// client makes goes through `InboxOpener`, so a 428 opens the inbox and repeats the request in one place, whichever
// integration made the call. The key never goes into a message, a log line, an argument list or the environment.
import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './node/home.ts';

/** 32 random bytes, written as 43 characters of base64url. */
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function isInboxKey(v: unknown): v is string {
  return typeof v === 'string' && KEY_PATTERN.test(v);
}

/** What a client without the key reads, in one sentence that names both ways to get it. */
export const KEY_MISSING = 'This inbox is sealed and this machine has its token but not its key, so run `your-attention login` with the inbox\'s full address from a device that has it, or pair again with `your-attention pair <url>`.';

/** The inbox is sealed and this client holds no key for it. */
export class KeyMissing extends Error {
  readonly status = 428;
  constructor() { super(KEY_MISSING); }
}

/** The inbox answered 403 to the key this client holds. The message names where the key came from, never the key. */
export class KeyRefused extends Error {
  readonly status = 403;
  constructor(url: string) {
    super(`The key this machine keeps for ${url} is not this inbox's, so run \`your-attention login\` with the inbox's full address from a device that has it.`);
  }
}

/** The inbox answered 428 again right after an open it accepted. One open and one repeat is the whole retry. */
export class StillLocked extends Error {
  readonly status = 428;
  constructor(url: string) {
    super(`The inbox at ${url} locked again right after this machine opened it, so try the request again.`);
  }
}

/** The fragment parameters of an address, as `#a=1&k=2` writes them. */
function fragment(address: string): URLSearchParams | undefined {
  const at = address.indexOf('#');
  return at < 0 ? undefined : new URLSearchParams(address.slice(at + 1));
}

/** The inbox address and what its fragment carries: the key in `k`, and an owner token in `token` when it has one. */
export function parseKeyAddress(address: string): { url: string; key: string; token?: string } | undefined {
  const params = fragment(address);
  const key = params?.get('k');
  if (!isInboxKey(key)) return undefined;
  const base = address.slice(0, address.indexOf('#')).replace(/\/$/, '');
  try {
    const u = new URL(base);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
  } catch {
    return undefined;
  }
  const token = params?.get('token');
  return { url: base, key, ...(token ? { token } : {}) };
}

/** The address with the key in its fragment, beside the parameters the fragment already carries. */
export function keyAddress(address: string, key: string): string {
  return address.includes('#') ? `${address}&k=${key}` : `${address}#k=${key}`;
}

const same = (a: string, b: string): boolean => a.replace(/\/$/, '') === b.replace(/\/$/, '');

/** The key this machine keeps for the inbox at `url`: from the agent pairing, else the owner pairing, whose address it
 * is. A key that is not 43 characters of base64url is no key. */
export function keyForUrl(url: string, home = homeDir()): string | undefined {
  for (const f of ['client.json', 'owner.json']) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(home, f), 'utf8')) as { url?: unknown; key?: unknown };
      if (typeof c.url === 'string' && same(c.url, url) && isInboxKey(c.key)) return c.key;
    } catch { /* no such pairing */ }
  }
  return undefined;
}

/** What `openIfLocked` found: open, opened just now, or locked with no key to open it. */
export type LockState = 'open' | 'opened' | 'needs-key';

/** The one place a client opens a sealed inbox. It holds the token and the key of one pairing. */
export class InboxOpener {
  readonly #token: string;
  readonly #key: string | undefined;
  /** One open in flight per link, so requests that meet one lock together open the inbox once. */
  readonly #opening = new Map<string, Promise<void>>();

  constructor(token: string, key: string | undefined) {
    this.#token = token;
    this.#key = isInboxKey(key) ? key : undefined;
  }

  get hasKey(): boolean { return this.#key !== undefined; }

  /** Open the inbox at `url` with the key: 204 opens it, 403 says the key is another inbox's. */
  open(url: string, signal?: AbortSignal): Promise<void> {
    const key = this.#key;
    if (key === undefined) return Promise.reject(new KeyMissing());
    let pending = this.#opening.get(url);
    if (!pending) {
      pending = (async () => {
        const res = await fetch(`${url}/v1/key/open`, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.#token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ key }),
          ...(signal ? { signal } : {}),
        });
        await res.body?.cancel();
        if (res.status === 403) throw new KeyRefused(url);
        if (!res.ok) throw new Error(`POST /v1/key/open: ${res.status}`);
      })().finally(() => this.#opening.delete(url));
      this.#opening.set(url, pending);
    }
    return pending;
  }

  /** A request to the inbox. A 428 that asks for the key opens the inbox and sends the request once more; the second
   * answer is the answer, and a second 428 is `StillLocked`. `init.body` must be a string, so it can go twice. */
  async fetch(url: string, route: string, init: RequestInit & { body?: string | undefined }): Promise<Response> {
    const res = await fetch(`${url}${route}`, init);
    if (res.status !== 428) return res;
    const need = ((await res.clone().json().catch(() => ({}))) as { need?: unknown }).need;
    if (need !== 'key') return res;
    await res.body?.cancel();
    await this.open(url, init.signal ?? undefined);
    const again = await fetch(`${url}${route}`, init);
    if (again.status === 428) {
      await again.body?.cancel();
      throw new StillLocked(url);
    }
    return again;
  }

  /** Before a stream connects, or after one closed: open the inbox when `GET /v1/info` says it is locked. A stream of a
   * locked inbox closes, and this is how its client opens it again. An info call that fails leaves the connect to fail
   * on its own. */
  async openIfLocked(url: string, signal?: AbortSignal): Promise<LockState> {
    let locked = false;
    try {
      const res = await fetch(`${url}/v1/info`, { signal: signal ?? AbortSignal.timeout(5000) });
      locked = ((await res.json().catch(() => ({}))) as { locked?: unknown }).locked === true;
    } catch {
      return 'open';
    }
    if (!locked) return 'open';
    if (!this.hasKey) return 'needs-key';
    await this.open(url, signal);
    return 'opened';
  }

  toJSON(): Record<string, never> { return {}; }
}
