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
  /** A request with a known id, so the tail shows where a window starts and ends in the order of events. */
  mark(id: string): Promise<void>;
  /** Whether the inbox shows a session whose origin carries this name, from GET /v1/agents. */
  originSeen(name: string): Promise<boolean>;
  postCard(id: string, agent: string, expiresAt?: number): Promise<void>;
  answer(id: string): Promise<void>;
  card(id: string): Promise<{ closedAt?: number; expiresAt?: number } | undefined>;
  /** A socket that only counts frames of type locked. It sends nothing, so it never opens the inbox. */
  observer(): Promise<{ lockedFrames(): number; close(): void }>;
  /** The shared client's stream, with an origin the check changes on demand. */
  attachClient(onEvent: (ev: { type?: string; card?: string | { id?: string } }) => void): { changeOrigin(): string; ended(): boolean; stop(): void };
}

/** A window of the tail, between two marker requests. The tail's order decides what lies inside, never its clock. */
export interface Window { name: string; start: string; end: string }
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
  const q = `['"\`]locked['"\`]`;
  const compares = new RegExp(`\\.type\\s*===?\\s*${q}|${q}\\s*===?\\s*[\\w.?]*\\.type`).test(source);
  return compares && /sendKept|again\s*!==\s*undefined/.test(source);
}

const EXPIRES_AFTER_MS = 40_000;
const ALARM_WAIT_MS = 20_000;
const SLACK_MS = 1500;
let runTag = 0;

/** Polls GET /v1/info until the inbox reads open, or the time runs out. */
async function untilOpen(w: World, ms: number): Promise<boolean> {
  for (let waited = 0; waited <= ms; waited += 500) {
    if (!(await w.info()).locked) return true;
    await w.sleep(500);
  }
  return false;
}

export async function runSocketChecks(w: World): Promise<SocketFacts[]> {
  const out: SocketFacts[] = [];

  // 15: a client message meets a locked inbox. The client opens it, sends the message again, and the socket stays.
  {
    const events: string[] = [];
    const client = w.attachClient((ev) => { const id = typeof ev.card === 'string' ? ev.card : ev.card?.id; if (id) events.push(id); });
    await w.sleep(3000);
    await w.lock();
    const tag = `m15-${++runTag}`;
    await w.mark(`${tag}-start`);
    const origin = client.changeOrigin();
    // The open lasts only until the next idle eviction, so the check reads it as soon as it shows.
    const opened = await untilOpen(w, 8000);
    const problems: string[] = [];
    if (!opened) problems.push('the inbox is still locked after the client sent its message, so the client did not open it');
    // The resent message landed: the inbox shows the origin the client reported while the inbox was locked.
    let seen = false;
    for (let i = 0; i < 10 && !seen; i++) {
      seen = await w.originSeen(origin);
      if (!seen) await w.sleep(500);
    }
    if (!seen) problems.push(`the inbox shows no session with the origin ${origin}, so the repeated message did not arrive`);
    // The reply arrives on the same socket: a card answered after the open reaches the client's callback.
    await w.postCard('measure-socket-15', 'measure:sock');
    await w.answer('measure-socket-15');
    for (let i = 0; i < 10 && !events.includes('measure-socket-15'); i++) await w.sleep(1000);
    if (!events.includes('measure-socket-15')) problems.push('no event reached the client through its socket after the open');
    if (client.ended()) problems.push('the client\'s socket ended');
    await w.mark(`${tag}-end`);
    client.stop();
    out.push({ name: '15', window: { name: 'a client message on a locked inbox', start: `${tag}-start`, end: `${tag}-end` }, problems, expect: { keyOpens: 1, upgrades: 0 } });
  }

  // 16, once: a card expires while the inbox is locked and only an observer is attached, which never opens. Two cards
  // expire on two alarms, and the observer hears the frame once.
  {
    // A socket cannot attach to a locked inbox, so the job opens it first. The window below starts after the next lock.
    await w.open();
    const obs = await w.observer();
    const now = w.now();
    await w.postCard('measure-expiry-a', 'measure:sock', now + EXPIRES_AFTER_MS);
    await w.postCard('measure-expiry-b', 'measure:sock', now + EXPIRES_AFTER_MS + 15_000);
    await w.lock();
    const tag = `m16a-${++runTag}`;
    await w.mark(`${tag}-start`);
    await w.sleep(Math.max(0, now + EXPIRES_AFTER_MS + 15_000 - w.now()) + ALARM_WAIT_MS);
    const problems: string[] = [];
    const heard = obs.lockedFrames();
    if (heard !== 1) problems.push(`the locked inbox sent the frame ${heard} times for two expiries, not once`);
    await w.mark(`${tag}-end`);
    obs.close();
    // The job's own open comes after the window's end marker, so it stays out of the count.
    await w.open();
    for (const id of ['measure-expiry-a', 'measure-expiry-b']) {
      const c = await w.card(id);
      if (!c?.closedAt || c.expiresAt === undefined) problems.push(`${id} was not closed by the open`);
      else if (Math.abs(c.closedAt - c.expiresAt) > SLACK_MS) problems.push(`${id} closed ${c.closedAt - c.expiresAt} ms from its expiry, not at it`);
    }
    out.push({ name: '16', window: { name: 'two expiries while locked, no client', start: `${tag}-start`, end: `${tag}-end` }, problems, expect: { keyOpens: 0, upgrades: 0 } });
  }

  // 16, then the client: the frame reaches an attached client, which opens the inbox, and the card closes at its expiry.
  {
    await w.open();
    const client = w.attachClient(() => {});
    const obs = await w.observer();
    await w.sleep(3000);
    const now = w.now();
    await w.postCard('measure-expiry-c', 'measure:sock', now + EXPIRES_AFTER_MS);
    await w.lock();
    const tag = `m16b-${++runTag}`;
    await w.mark(`${tag}-start`);
    await w.sleep(Math.max(0, now + EXPIRES_AFTER_MS - w.now()));
    const opened = await untilOpen(w, ALARM_WAIT_MS);
    const problems: string[] = [];
    if (obs.lockedFrames() !== 1) problems.push(`the frame came ${obs.lockedFrames()} times, not once`);
    if (!opened) problems.push('the inbox is still locked, so the client did not open it on the frame');
    // Read at once: the open lasts only until the next idle eviction.
    const c = opened ? await w.card('measure-expiry-c') : undefined;
    if (!c?.closedAt || c.expiresAt === undefined) problems.push('the card did not close after the open');
    else if (Math.abs(c.closedAt - c.expiresAt) > SLACK_MS) problems.push(`the card closed ${c.closedAt - c.expiresAt} ms from its expiry, not at it`);
    if (client.ended()) problems.push('the client\'s socket ended');
    await w.mark(`${tag}-end`);
    obs.close();
    client.stop();
    out.push({ name: '16', window: { name: 'an expiry while locked, a client attached', start: `${tag}-start`, end: `${tag}-end` }, problems, expect: { keyOpens: 1, upgrades: 0 } });
  }
  return out;
}

export interface TailRequest { method: string; path: string; id?: string; upgrade: boolean }

/** Every invocation the tail shows, with its request and its moment, for the checks that join on time rather than on id. */
export function parseTailRequests(text: string): TailRequest[] {
  const out: TailRequest[] = [];
  for (const line of text.split('\n')) {
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    const req = e?.event?.request;
    if (!req || typeof req.url !== 'string') continue;
    let path: string;
    try { path = new URL(req.url).pathname; } catch { continue; }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) headers[k.toLowerCase()] = String(v);
    out.push({ method: String(req.method ?? 'GET'), path, ...(headers['x-measure-id'] ? { id: headers['x-measure-id'] } : {}), upgrade: (headers['upgrade'] ?? '').toLowerCase() === 'websocket' });
  }
  return out;
}

export interface SocketResult { name: string; check: string; status: 'pass' | 'fail' | 'not run'; why: string }

/** The tail joined to what the client side saw. A request that the tail lacks fails the check, since the count would mean nothing. */
export function judgeSocket(facts: SocketFacts[], requests: TailRequest[]): SocketResult[] {
  return facts.map((f) => {
    // The requests between the two marker requests, in the order the tail printed them.
    const a = requests.findIndex((r) => r.id === f.window.start);
    const b = requests.findIndex((r) => r.id === f.window.end);
    if (a < 0 || b < 0 || b < a) return { name: f.name, check: f.window.name, status: 'fail' as const, why: [...f.problems, 'the tail lacks the marker requests of this window, so its requests cannot be counted'].join('; ') };
    const inside = requests.slice(a + 1, b);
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

export function socketTable(results: SocketResult[], clientCommit: string, serverCommit: string, ref = ''): string {
  const lines = ['### The locked frame', '', `${ref ? `Measured ref ${ref}. ` : ''}Client from commit ${clientCommit}. Server from commit ${serverCommit}. Evidence: what the client's callbacks saw, plus the Worker's tail for requests the client made, since the frame never reaches a caller.`, '', '| criterion | check | result | detail |', '| -- | -- | -- | -- |'];
  for (const r of results) lines.push(`| ${r.name} | ${r.check} | ${r.status} | ${r.why} |`);
  return lines.join('\n');
}

export type { Sample };
