// Drives one staging deployment for #534: creates a hosted inbox, which its key seals from the start, seeds it with the hosted card ceiling less its measured
// posts, and times the first request after each fresh lock. It takes its network, its clock and its sleep as arguments, so the unit test runs it
// against an in-memory inbox. scripts/measure-sealed.ts passes the real ones.
import { CARDS, REPS, cardBody, redact, type Sample } from './measure-sealed-lib.ts';

export interface Deps {
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

export interface Options {
  base: string;
  invite: string;
  /** The inbox key, 43 characters of base64url. It reaches the inbox and nothing else. */
  key: string;
  cards?: number;
  reps?: number;
  /** Longer than the 10 seconds after which the platform evicts an idle object. */
  idleMs?: number;
}

export const OPS = ['open', 'state', 'post', 'answer', 'search'] as const;
type Op = (typeof OPS)[number];

interface Reply { status: number; wallMs: number; json: any }

export class Inbox {
  readonly name: string;
  private readonly secrets: string[];
  private seq = 0;
  /** Request id to the sample it measured, so the CPU can be joined once the tail is read. */
  readonly ids = new Map<string, Sample>();
  /** Every id this inbox sent, the opens before each operation and the seeding included. The socket judge leaves exactly these out of its windows. */
  readonly sent = new Set<string>();
  private readonly d: Deps;
  private readonly url: string;
  private readonly token: string;
  constructor(d: Deps, url: string, token: string, name: string, secrets: string[]) {
    this.d = d;
    this.url = url;
    this.token = token;
    this.name = name;
    this.secrets = [...secrets, token];
  }
  async call(method: string, path: string, body?: unknown, record?: { op: string; rep: number; openRequest?: string }, idOverride?: string): Promise<Reply> {
    const id = idOverride ?? `${this.name}-${++this.seq}`;
    this.sent.add(id);
    const t0 = this.d.now();
    const res = await this.d.fetch(`${this.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json', 'x-measure-id': id },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const wallMs = this.d.now() - t0;
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    if (record) {
      const sample: Sample = { op: record.op, rep: record.rep, status: res.status, wallMs, cpuMs: undefined, killed: false, ...(record.openRequest ? { openRequest: record.openRequest } : {}) };
      this.ids.set(id, sample);
      this.say(`${this.name} ${record.op} run ${record.rep}: ${res.status} in ${wallMs} ms`);
    }
    return { status: res.status, wallMs, json };
  }
  endpoint(): { url: string; token: string } { return { url: this.url, token: this.token }; }
  say(line: string): void { this.d.log(redact(line, this.secrets)); }
}

/** Creates a hosted inbox sealed under the run's key. A ref whose POST /new takes the key seals it there. An older one
 * ignores the key, so the inbox is sealed through POST /v1/key before anything is seeded. */
export async function createInbox(d: Deps, o: Options, name: string): Promise<Inbox> {
  const res = await d.fetch(`${o.base}/new`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ invite: o.invite, key: o.key }) });
  if (res.status !== 201) throw new Error(`creating the ${name} inbox answered ${res.status}`);
  const { url, login } = (await res.json()) as { url: string; login: string };
  const token = /#token=([^&]+)/.exec(login)?.[1];
  if (!token) throw new Error('the new inbox gave no owner token');
  const inbox = new Inbox(d, url.replace(/\/$/, ''), token, name, [o.key, o.invite]);
  if ((await inbox.call('GET', '/v1/info')).json?.sealed !== true) {
    const sealed = await inbox.call('POST', '/v1/key', { key: o.key });
    if (sealed.status !== 204) throw new Error(`sealing the ${name} inbox answered ${sealed.status}`);
  }
  return inbox;
}

/** Posts `n` cards and answers every other one, a few at a time. A 429 waits a second and tries again. */
export async function seed(inbox: Inbox, d: Deps, n: number): Promise<void> {
  const once = async (method: string, path: string, body: unknown): Promise<void> => {
    for (let attempt = 0; attempt < 6; attempt++) {
      const r = await inbox.call(method, path, body);
      if (r.status < 300) return;
      if (r.status !== 429 && r.status < 500) throw new Error(`${inbox.name}: ${method} ${path} answered ${r.status}`);
      await d.sleep(1000 * (attempt + 1));
    }
    throw new Error(`${inbox.name}: ${method} ${path} kept failing while seeding`);
  };
  const lanes = 8;
  let next = 0;
  await Promise.all(Array.from({ length: lanes }, async () => {
    for (let i = next++; i < n; i = next++) {
      const c = cardBody(i);
      await once('POST', '/v1/cards', c);
      if (i % 2 === 0) await once('POST', `/v1/cards/${c.id}/answer`, { comment: 'generated answer' });
    }
  }));
}

/** Waits past the platform's idle eviction, and proves the object is locked. A run that never sees
 * `"locked": true` throws, since every number after it would belong to an object that was still awake. */
export async function lock(inbox: Inbox, d: Deps, idleMs: number): Promise<void> {
  await d.sleep(idleMs);
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await inbox.call('GET', '/v1/info');
    if (r.json?.locked === true) {
      // The info call woke the object without a key. It evicts again after the same idle time.
      await d.sleep(idleMs);
      return;
    }
    await d.sleep(idleMs);
  }
  throw new Error(`${inbox.name}: GET /v1/info never said "locked": true, so the object was not evicted and the run measured nothing`);
}

export async function measure(inbox: Inbox, d: Deps, o: Options): Promise<void> {
  const reps = o.reps ?? REPS;
  const idleMs = o.idleMs ?? 15000;
  let fresh = (o.cards ?? CARDS);
  for (const op of OPS) {
    for (let rep = 0; rep < reps; rep++) {
      await lock(inbox, d, idleMs);
      const rec: { op: string; rep: number; openRequest?: string } = { op, rep };
      if (op === 'open') {
        await inbox.call('POST', '/v1/key/open', { key: o.key }, rec);
        continue;
      }
      // The flow of a client: the first request meets a locked inbox, the client opens it, and the request is repeated.
      // The repeated request is the measured one. The open before it is the 'open' row.
      // Its CPU counts with the operation's, since a client pays for both.
      const openRequest = `${inbox.name}-open-${op}-${rep}`;
      const r = await inbox.call('POST', '/v1/key/open', { key: o.key }, undefined, openRequest);
      if (r.status !== 204) throw new Error(`${inbox.name}: opening the inbox answered ${r.status}`);
      rec.openRequest = openRequest;
      if (op === 'state') await inbox.call('GET', '/v1/state', undefined, rec);
      else if (op === 'post') await inbox.call('POST', '/v1/cards', cardBody(fresh++), rec);
      else if (op === 'answer') await inbox.call('POST', `/v1/cards/${cardBody(1 + 2 * rep).id}/answer`, { comment: 'measured answer' }, rec);
      else await inbox.call('GET', `/v1/search?q=${encodeURIComponent('cedar')}`, undefined, rec);
    }
  }
}
