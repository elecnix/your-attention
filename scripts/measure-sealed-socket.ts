// Criteria 15 and 16 of #534: the `locked` frame, on a real eviction. The shared client of the measured ref attaches a
// socket, the inbox locks, and the check reads what the client did from outside it, since the frame never reaches a
// caller: the client's POST /v1/key/open in the Worker's tail, that its socket never reconnected, and the events that
// keep arriving. The orchestration takes a `World`, so a unit test drives it with a fake and the job passes the real one.
import type { Sample } from './measure-sealed-lib.ts';

export interface World {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Waits past the eviction and proves `"locked": true`, or throws. */
  lock(): Promise<void>;
  /** POST /v1/key/open from this job, not from a client under test. */
  open(): Promise<void>;
  info(): Promise<{ locked: boolean }>;
  postCard(id: string, agent: string, expiresAt?: number): Promise<void>;
  answer(id: string): Promise<void>;
  card(id: string): Promise<{ closedAt?: number; expiresAt?: number } | undefined>;
  /** A socket that only counts frames of type locked. It sends nothing, so it never opens the inbox. */
  observer(): Promise<{ lockedFrames(): number; close(): void }>;
  /** The shared client's stream, with an origin the check changes on demand. */
  attachClient(onEvent: (ev: { type?: string; card?: string }) => void): { changeOrigin(): void; ended(): boolean; stop(): void };
}

export interface Window { name: string; from: number; to: number }
export interface SocketFacts {
  name: '15' | '16';
  window: Window;
  /** What the client side saw, as strings that name each failure. */
  problems: string[];
  /** The key/open requests and socket upgrades the tail must show inside the window, and who made them. */
  expect: { keyOpens: number; upgrades: number };
}

/** True when the ref's client handles the frame: a socket message of type locked opens the inbox. */
export function clientHandlesFrame(source: string): boolean {
  return /\.type\s*===\s*'locked'/.test(source) && /sendKept|again\s*!==\s*undefined/.test(source);
}

const EXPIRES_AFTER_MS = 40_000;
const ALARM_WAIT_MS = 20_000;
const SLACK_MS = 1500;

export async function runSocketChecks(w: World): Promise<SocketFacts[]> {
  const out: SocketFacts[] = [];

  // 15: a client message meets a locked inbox. The client opens it, sends the message again, and the socket stays.
  {
    const events: string[] = [];
    const client = w.attachClient((ev) => { if (ev.card) events.push(ev.card); });
    await w.sleep(3000);
    await w.lock();
    const from = w.now();
    client.changeOrigin();
    await w.sleep(6000);
    const problems: string[] = [];
    if ((await w.info()).locked) problems.push('the inbox is still locked after the client sent its message, so the client did not open it');
    // The reply arrives on the same socket: a card answered after the open reaches the client's callback.
    await w.postCard('measure-socket-15', 'measure:sock');
    await w.answer('measure-socket-15');
    for (let i = 0; i < 10 && !events.includes('measure-socket-15'); i++) await w.sleep(1000);
    if (!events.includes('measure-socket-15')) problems.push('no event reached the client through its socket after the open');
    if (client.ended()) problems.push('the client\'s socket ended');
    const to = w.now();
    client.stop();
    out.push({ name: '15', window: { name: 'a client message on a locked inbox', from: from - SLACK_MS, to: to + SLACK_MS }, problems, expect: { keyOpens: 1, upgrades: 0 } });
  }

  // 16, once: a card expires while the inbox is locked and only an observer is attached, which never opens. Two cards
  // expire on two alarms, and the observer hears the frame once.
  {
    const obs = await w.observer();
    const now = w.now();
    await w.postCard('measure-expiry-a', 'measure:sock', now + EXPIRES_AFTER_MS);
    await w.postCard('measure-expiry-b', 'measure:sock', now + EXPIRES_AFTER_MS + 15_000);
    await w.lock();
    const from = w.now();
    await w.sleep(Math.max(0, now + EXPIRES_AFTER_MS + 15_000 - w.now()) + ALARM_WAIT_MS);
    const problems: string[] = [];
    const heard = obs.lockedFrames();
    if (heard !== 1) problems.push(`the locked inbox sent the frame ${heard} times for two expiries, not once`);
    const to = w.now();
    obs.close();
    // The job's own open stays out of the tail window above.
    await w.sleep(3 * SLACK_MS);
    await w.open();
    for (const id of ['measure-expiry-a', 'measure-expiry-b']) {
      const c = await w.card(id);
      if (!c?.closedAt || c.expiresAt === undefined) problems.push(`${id} was not closed by the open`);
      else if (Math.abs(c.closedAt - c.expiresAt) > SLACK_MS) problems.push(`${id} closed ${c.closedAt - c.expiresAt} ms from its expiry, not at it`);
    }
    out.push({ name: '16', window: { name: 'two expiries while locked, no client', from: from - SLACK_MS, to: to + SLACK_MS }, problems, expect: { keyOpens: 0, upgrades: 0 } });
  }

  // 16, then the client: the frame reaches an attached client, which opens the inbox, and the card closes at its expiry.
  {
    const client = w.attachClient(() => {});
    const obs = await w.observer();
    await w.sleep(3000);
    const now = w.now();
    await w.postCard('measure-expiry-c', 'measure:sock', now + EXPIRES_AFTER_MS);
    await w.lock();
    const from = w.now();
    await w.sleep(Math.max(0, now + EXPIRES_AFTER_MS - w.now()) + ALARM_WAIT_MS);
    const problems: string[] = [];
    if (obs.lockedFrames() !== 1) problems.push(`the frame came ${obs.lockedFrames()} times, not once`);
    if ((await w.info()).locked) problems.push('the inbox is still locked, so the client did not open it on the frame');
    const c = await w.card('measure-expiry-c');
    if (!c?.closedAt || c.expiresAt === undefined) problems.push('the card did not close after the open');
    else if (Math.abs(c.closedAt - c.expiresAt) > SLACK_MS) problems.push(`the card closed ${c.closedAt - c.expiresAt} ms from its expiry, not at it`);
    if (client.ended()) problems.push('the client\'s socket ended');
    const to = w.now();
    obs.close();
    client.stop();
    out.push({ name: '16', window: { name: 'an expiry while locked, a client attached', from: from - SLACK_MS, to: to + SLACK_MS }, problems, expect: { keyOpens: 1, upgrades: 0 } });
  }
  return out;
}

export interface TailRequest { method: string; path: string; at: number; upgrade: boolean }

/** Every invocation the tail shows, with its request and its moment, for the checks that join on time rather than on id. */
export function parseTailRequests(text: string): TailRequest[] {
  const out: TailRequest[] = [];
  for (const line of text.split('\n')) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    const req = e?.event?.request;
    const at = Number(e?.eventTimestamp);
    if (!req || typeof req.url !== 'string' || !Number.isFinite(at)) continue;
    let path: string;
    try { path = new URL(req.url).pathname; } catch { continue; }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) headers[k.toLowerCase()] = String(v);
    out.push({ method: String(req.method ?? 'GET'), path, at, upgrade: (headers['upgrade'] ?? '').toLowerCase() === 'websocket' });
  }
  return out;
}

export interface SocketResult { name: string; check: string; status: 'pass' | 'fail' | 'not run'; why: string }

/** The tail joined to what the client side saw. A request that the tail lacks fails the check, since the count would mean nothing. */
export function judgeSocket(facts: SocketFacts[], requests: TailRequest[]): SocketResult[] {
  return facts.map((f) => {
    const inside = requests.filter((r) => r.at >= f.window.from && r.at <= f.window.to);
    // Calls this job makes itself are not the client's: the job opens only outside these windows, or says so in `expect`.
    const keyOpens = inside.filter((r) => r.method === 'POST' && r.path.endsWith('/v1/key/open')).length;
    const upgrades = inside.filter((r) => r.upgrade).length;
    const problems = [...f.problems];
    if (keyOpens !== f.expect.keyOpens) problems.push(`the tail shows ${keyOpens} POST /v1/key/open in the window, expected ${f.expect.keyOpens}`);
    if (upgrades !== f.expect.upgrades) problems.push(`the tail shows ${upgrades} socket upgrades in the window, expected ${f.expect.upgrades}`);
    return { name: f.name, check: f.window.name, status: problems.length ? 'fail' : 'pass', why: problems.join('; ') || 'as expected' };
  });
}

export function notRun(why: string): SocketResult[] {
  return [{ name: '15', check: 'a client message on a locked inbox', status: 'not run', why }, { name: '16', check: 'an expiry while locked', status: 'not run', why }];
}

export function socketTable(results: SocketResult[], clientCommit: string, serverCommit: string): string {
  const lines = ['### The locked frame', '', `Client from commit ${clientCommit}. Server from commit ${serverCommit}. Evidence: what the client's callbacks saw, plus the Worker's tail for requests the client made, since the frame never reaches a caller.`, '', '| criterion | check | result | detail |', '| -- | -- | -- | -- |'];
  for (const r of results) lines.push(`| ${r.name} | ${r.check} | ${r.status} | ${r.why} |`);
  return lines.join('\n');
}

export type { Sample };
