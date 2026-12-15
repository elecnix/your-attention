// The key of a sealed inbox, as every client that is not the page holds and uses it. A hosted inbox keeps only
// ciphertext, and it reads its cards while a client has opened it with the key, which it never stores. Every call a
// client makes goes through `InboxOpener`, so a 428 opens the inbox and repeats the request in one place, whichever
// integration made the call. The key never goes into a message, a log line, an argument list or the environment.
import fs from 'node:fs';
import path from 'node:path';
import { isSealed, newSealKeys, openSealed, sealValue } from './core/sealed.ts';
import type { Sealed } from './core/types.ts';
import { homeDir, writePrivate } from './node/home.ts';

/** 32 random bytes, written as 43 characters of base64url. */
const KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Whether `v` is a key as the inbox reads one: 43 characters of base64url that decode to 32 bytes and encode back to
 * the same text, so the last character carries no stray bits. */
export function isInboxKey(v: unknown): v is string {
  return typeof v === 'string' && KEY_PATTERN.test(v) && Buffer.from(v, 'base64url').toString('base64url') === v;
}

/** What a client without the key reads, in one sentence that names both ways to get it. */
export const KEY_MISSING = 'This inbox is sealed and this machine has its token but not its key, so run `your-attention login` and paste the inbox\'s full address from a device that has it, or pair again with `your-attention pair <url>`.';

/** The inbox is sealed and this client holds no key for it. */
export class KeyMissing extends Error {
  readonly status = 428;
  constructor() { super(KEY_MISSING); }
}

/** The inbox answered 403 to the key this client holds. The message names where the key came from, never the key. */
export class KeyRefused extends Error {
  readonly status = 403;
  constructor(url: string) {
    super(`The key this machine keeps for ${url} is not this inbox's, so run \`your-attention login\` and paste the inbox's full address from a device that has it.`);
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
/** The refusal of an address whose key came as an argument. It names no key, so it prints as it is. */
export const LOGIN_ARGV = 'An address with its key or its owner token stays off the command line, where the process list and the shell history would keep it, so run `your-attention login` and paste the address at its prompt, or pipe the address to its standard input.';
/** What `your-attention open` prints for a sealed inbox, whose key it leaves out of the browser's launch, since a child
 * process's arguments are in the process list. */
export const OPEN_SEALED = "If the browser asks for this inbox's key, paste the address that `your-attention login-url --with-key` prints.";
/** What stderr says when a printed address leaves the key out. */
export const KEY_LEFT_OUT = 'The address leaves out the key of this sealed inbox, because this output is not a terminal and a file or a log would keep it. Add --with-key to include it.';

/** The address `your-attention login` works with: the argument when it has no key, or else a line read from standard
 * input without echo, a prompt on a terminal or a line from a pipe. An argument with a key is refused, since the
 * process list shows it to every user of the machine and the shell history keeps it. */
export async function loginAddress(arg: string | undefined, input: { askHidden(question: string): Promise<string> }): Promise<string> {
  if (arg !== undefined) {
    // The fragment is read as parameters, as `login` reads it, so a percent-encoded name is caught as well.
    if (fragment(arg)?.has('k') || fragment(arg)?.has('token')) throw new Error(LOGIN_ARGV);
    return arg;
  }
  return (await input.askHidden("The inbox's full address, which ends with #k= and its key (not shown as you paste it): ")).trim();
}

/** The address a command prints: with the key to a terminal, or with --with-key, and without it to a pipe or a file,
 * which a log or another reader would keep. `note` says on stderr that the key was left out. */
export function printedAddress(link: string, key: string | undefined, opts: { tty: boolean; withKey: boolean; note: (line: string) => void }): string {
  if (!key) return link;
  if (opts.tty || opts.withKey) return keyAddress(link, key);
  opts.note(KEY_LEFT_OUT);
  return link;
}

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
/** How long one open of the inbox may take, since the callers that share it cannot end it. */
const OPEN_DEADLINE_MS = 30_000;
/** How long a read of `GET /v1/info` may take: a host that accepts and never answers must not hold a command open. */
const INFO_DEADLINE_MS = 5_000;

/** `work`, or the abort of `signal` if that comes first. The work goes on for whoever else waits on it. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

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

  /** The opener for another token of the same inbox: an address change that pairs this machine again carries a new
   * token, and the inbox has one key, so the key stays unless the config brings one. */
  withToken(token: string, key?: string): InboxOpener { return new InboxOpener(token, key ?? this.#key); }

  /** Open the inbox at `url` with the key: 204 opens it, 403 says the key is another inbox's. Callers that meet one
   * lock share one request, so the request has a deadline of its own and no caller's signal: each caller's signal ends
   * only that caller's wait. */
  open(url: string, signal?: AbortSignal): Promise<void> {
    const key = this.#key;
    if (key === undefined) return Promise.reject(new KeyMissing());
    // A caller that has already left starts nothing.
    if (signal?.aborted) return Promise.reject(signal.reason);
    let pending = this.#opening.get(url);
    if (!pending) {
      pending = (async () => {
        const res = await fetch(`${url}/v1/key/open`, {
          method: 'POST',
          headers: { authorization: `Bearer ${this.#token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ key }),
          signal: AbortSignal.timeout(OPEN_DEADLINE_MS),
        });
        await res.body?.cancel();
        // 403 is another inbox's key, and 400 a text that is no key at all: either way this machine's key is wrong.
        if (res.status === 403 || res.status === 400) throw new KeyRefused(url);
        if (res.status === 409) throw new Error(`The inbox at ${url} is not sealed, so it takes no key.`);
        if (res.status === 401) {
          // The status travels with the error: a stream reads it to tell a token the inbox refuses from an inbox that is
          // upgrading, and a refusal ends the stream rather than retrying for ever.
          const refused = new Error(`The inbox at ${url} refused this machine's token, so pair again with \`your-attention pair ${url}\`.`) as Error & { status?: number };
          refused.status = 401;
          throw refused;
        }
        if (!res.ok) throw new Error(`POST /v1/key/open: ${res.status}`);
      })().finally(() => this.#opening.delete(url));
      // Every caller may stop waiting before the open ends, so the shared open has a handler of its own: its failure
      // reaches each caller still waiting, and never goes unhandled.
      pending.catch(() => {});
      this.#opening.set(url, pending);
    }
    return signal ? untilAborted(pending, signal) : pending;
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
      // A caller's signal ends its own wait, and the deadline ends it as well: a host that accepts and never answers
      // holds nothing open.
      const res = await fetch(`${url}/v1/info`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(INFO_DEADLINE_MS)]) : AbortSignal.timeout(INFO_DEADLINE_MS) });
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

/** The key a pairing brought: the inbox's key sealed to the public key the session sent, opened with its private half.
 * An answer without one, or with one that does not open to a key, brings none. */
export async function openPairingKey(privateKey: CryptoKey, sealed: unknown): Promise<string | undefined> {
  if (!isSealed(sealed)) return undefined;
  try {
    const key = await openSealed(privateKey, sealed);
    return isInboxKey(key) ? key : undefined;
  } catch {
    return undefined;
  }
}

/** The `key` an owner client sends beside `values` when it approves a pairing card: the inbox's key sealed to the
 * public key the pairing session sent, which the single-card read carries. Every owner client that is not the page
 * approves through this, so the session gets the key. A card that is not a pairing, a choice other than approve, a
 * pairing without a public key, or an owner without the key gives nothing to send. */
export async function pairingApprovalKey(card: { id: string; publicKey?: unknown }, choice: unknown, key: string | undefined): Promise<Sealed | undefined> {
  if (!card.id.startsWith('pair-') || choice !== 'approve' || !isInboxKey(key)) return undefined;
  const pub = card.publicKey;
  if (typeof pub !== 'object' || pub === null) return undefined;
  return sealValue(pub as JsonWebKey, key);
}

/** The pairing files of this machine, as `login` reads and writes them. */
const PAIRING_FILES = ['client.json', 'owner.json'] as const;

/** Keep the key of a full inbox address on this machine. An address that carries an owner token as well, as
 * `#token=...&k=...` does, writes both to owner.json in one step, which is how a new machine gets in. An address with
 * the key alone writes it beside each pairing whose address is that inbox. Either way the inbox checks the key first,
 * with the token it goes with, so a wrong key is never kept. */
export async function login(address: string, home = homeDir()): Promise<{ url: string; files: string[] }> {
  const parsed = parseKeyAddress(address);
  if (!parsed) throw new Error('That address carries no key, so give the full address of the inbox, which ends with #k= and 43 characters.');
  const { url, key, token } = parsed;
  const file = (f: string): string => path.join(home, f);
  if (token) {
    const id = await fetch(`${url}/v1/info`, { signal: AbortSignal.timeout(INFO_DEADLINE_MS) }).then(async (r) => ((await r.json()) as { id?: unknown }).id).catch(() => undefined);
    // One inbox per person: owner.json holds one owner pairing, and a second one is refused rather than grown in place.
    const owned = (() => { try { return JSON.parse(fs.readFileSync(file('owner.json'), 'utf8')) as { url?: unknown; id?: unknown }; } catch { return undefined; } })();
    if (owned && typeof owned.url === 'string') {
      const same = typeof owned.id === 'string' && typeof id === 'string' ? owned.id === id : owned.url.replace(/\/$/, '') === url;
      if (!same) throw new Error(`This machine is already the owner of ${owned.url}. Move ~/.your-attention/owner.json aside first if you mean to replace that pairing with ${url}.`);
    }
    await new InboxOpener(token, key).open(url);
    writePrivate(file('owner.json'), JSON.stringify({ url, token, ...(typeof id === 'string' ? { id } : {}), key }));
    return { url, files: [file('owner.json')] };
  }
  const matches: { name: string; pairing: Record<string, unknown> }[] = [];
  for (const name of PAIRING_FILES) {
    try {
      const pairing = JSON.parse(fs.readFileSync(file(name), 'utf8')) as Record<string, unknown>;
      if (typeof pairing['url'] === 'string' && same(pairing['url'], url) && typeof pairing['token'] === 'string' && pairing['token']) matches.push({ name, pairing });
    } catch { /* no such pairing */ }
  }
  if (matches.length === 0) throw new Error(`This machine has no pairing with ${url}, so pair with \`your-attention pair ${url}\` first, or log in with an address that carries a token.`);
  // A token the inbox no longer takes says nothing about the key, so the next pairing of that inbox gets the same key.
  let refused: unknown;
  let accepted = false;
  for (const m of matches) {
    try {
      await new InboxOpener(String(m.pairing['token']), key).open(url);
      accepted = true;
      break;
    } catch (e) {
      if (e instanceof KeyRefused) throw e;
      refused ??= e;
    }
  }
  if (!accepted) throw refused;
  // The key is written only after an open accepts it.
  for (const m of matches) writePrivate(file(m.name), JSON.stringify({ ...m.pairing, key }));
  return { url, files: matches.map((m) => file(m.name)) };
}

/** One request with a token this machine keeps, for a caller that holds no `Client`: it goes through an opener with
 * the key the pairing of that address keeps, unless the caller names the key. */
export function inboxFetch(target: { url: string; token: string; key?: string | undefined }, route: string, init: RequestInit & { body?: string | undefined } = {}, home?: string): Promise<Response> {
  return new InboxOpener(target.token, target.key ?? keyForUrl(target.url, home)).fetch(target.url, route, init);
}

/** What a pairing says, once, while a sealed inbox is locked: it takes a pairing only while a client has it open, and a
 * machine that pairs has no key to open it. */
/** A pairing whose id the inbox no longer knows, or whose token another process collected: the token goes out once. */
export const PAIR_ENDED = 'The inbox ended this pairing before this machine received its token: nobody approved it within ten minutes, or another process collected the token. Run `your-attention pair` again.';
/** How many reads in a row of an approval without a token end a pairing, one second apart. */
const EMPTY_APPROVALS = 5;
export const PAIR_WAITING = 'Waiting for this inbox to be opened on a device that has its key';
/** How long a pairing waits before it asks a locked inbox again: 5 seconds, then longer, until every 30 seconds. */
export const PAIR_RETRY_MS = [5_000, 10_000, 20_000, 30_000] as const;
/** What a pairing says when it collected its token and key and could not keep them: the inbox gives them once. */
export const PAIR_LOST = 'The inbox approved this machine but its token and key could not be saved, and the inbox gives them only once, so pair again.';
/** How often a pairing asks whether the person approved it. */
const COLLECT_MS = 1000;

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** A wait that an abort ends at once, by rejecting with the abort's reason. */
export const sleep: Sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason); return; }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
  const stop = (): void => { clearTimeout(timer); reject(signal?.reason); };
  signal?.addEventListener('abort', stop, { once: true });
});

/** A pairing the person approved: the token, the inbox id, whether the inbox is sealed, and its key when the approval
 * sealed it to this session. */
export interface Paired { token: string; id?: string; sealed: boolean; key?: string }

/** Pair this machine with the inbox at `url`, as every client that pairs does. The request carries a public key whose
 * private half stays in this process, so an approval on a sealed inbox can bring the inbox's key sealed to it. A locked
 * inbox answers 428, and the pairing waits for it to open and asks again by itself, saying so once. `say` prints a line
 * for the person; an abort of `signal` stops the pairing at once. The inbox hands the token and the key over once, so
 * `save` writes both before the pairing counts as done, and a save that fails says to pair again. */
export async function pairWithInbox(url: string, request: { name: string; role: string }, opts: { say: (line: string) => void; save: (paired: Paired) => void; signal?: AbortSignal; sleep?: Sleep }): Promise<Paired> {
  const wait = opts.sleep ?? sleep;
  const signal = opts.signal;
  const seal = await newSealKeys();
  let started: { id: string; code?: string } | undefined;
  for (let tries = 0; !started; tries++) {
    const res = await fetch(`${url}/v1/pair`, { method: 'POST', body: JSON.stringify({ ...request, publicKey: seal.publicKey }), ...(signal ? { signal } : {}) });
    const body = (await res.json().catch(() => ({}))) as { id?: unknown; code?: unknown; error?: unknown; need?: unknown };
    if (res.status === 428 && body.need === 'key') {
      if (tries === 0) opts.say(PAIR_WAITING);
      await wait(PAIR_RETRY_MS[Math.min(tries, PAIR_RETRY_MS.length - 1)]!, signal);
      continue;
    }
    if (!res.ok || typeof body.id !== 'string') throw new Error(`Pairing refused: ${typeof body.error === 'string' ? body.error : res.status}`);
    started = { id: body.id, ...(typeof body.code === 'string' ? { code: body.code } : {}) };
  }
  opts.say(`Pairing code: ${started.code}. Approve the card with this code in your inbox.`);
  let emptyApprovals = 0;
  for (;;) {
    await wait(COLLECT_MS, signal);
    // A read that fails, or that a lock answers, is asked again: the approval waits on the person either way.
    const res = await fetch(`${url}/v1/pair/${encodeURIComponent(started.id)}`, signal ? { signal } : {}).catch((e: unknown) => {
      if (signal?.aborted) throw e;
      return undefined;
    });
    if (res?.status === 404) throw new Error(PAIR_ENDED);
    const s = (await res?.json().catch(() => ({}))) as { status?: unknown; token?: unknown; key?: unknown } | undefined;
    // A request nobody approved in ten minutes expires as denied, which is as final as an unknown id.
    if (s?.status === 'denied') throw new Error(PAIR_ENDED);
    // The inbox marks a pairing approved a moment before it stores the token, so one such read is not yet a token that
    // another process collected.
    if (s?.status === 'approved' && !s.token) {
      if (++emptyApprovals >= EMPTY_APPROVALS) throw new Error(PAIR_ENDED);
      continue;
    }
    if (typeof s?.token !== 'string' || !s.token) continue;
    // The token has just been collected and is given once, so this read is bounded: a host that never answers must not
    // lose it.
    const info = (await fetch(`${url}/v1/info`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(INFO_DEADLINE_MS)]) : AbortSignal.timeout(INFO_DEADLINE_MS) }).then((r) => r.json()).catch(() => ({}))) as { id?: unknown; sealed?: unknown };
    const key = await openPairingKey(seal.privateKey, s.key);
    const paired: Paired = { token: s.token, ...(typeof info.id === 'string' ? { id: info.id } : {}), sealed: info.sealed === true, ...(key ? { key } : {}) };
    try {
      opts.save(paired);
    } catch {
      throw new Error(PAIR_LOST);
    }
    return paired;
  }
}
