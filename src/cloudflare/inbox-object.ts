// One inbox as one Durable Object. All its changes go through this object one
// at a time, and it hibernates when idle: agent sockets stay open, and the
// object rebuilds each connection from the socket's attachment when it wakes.
import { COOKIE, createHandler, originParam } from '../core/http.ts';
import { workerBuild } from './build.ts';
import { Inbox, tokenError } from '../core/inbox.ts';
import { connectionOrigin } from '../core/origin.ts';
import { validSeries } from '../core/series.ts';
import { pinKeyError, type PinKey } from '../core/pin.ts';
import { agentSocket, frameBudget, pageSocket, type AgentSocket } from '../core/socket.ts';
import { spawnerSocket, type SpawnerSocket } from '../core/spawners.ts';
import { INBOX_KEY_ERROR, parseInboxKey } from '../core/store-seal.ts';
import { dataPoint } from '../core/telemetry.ts';
import type { PresenceOrigin, Role, SpawnerHello } from '../core/types.ts';
import { notifies } from '../../web/queue.js';
import { SealedBlobs, SealedStorage } from './sealed-storage.ts';
import { sealedOtpKeys } from './otp-keys.ts';
import type { Env } from './worker.ts';

/** What each agent socket keeps across hibernation. */
interface SocketAttachment {
  /** Set for the inbox page's socket, which carries page events. */
  page?: boolean;
  /** Set for a spawner's socket: its id, and the hello it joined with, so a woken object still lists and reaches it. */
  spawner?: string;
  hello?: SpawnerHello;
  viewer?: string | undefined;
  /** The device whose key the page holds, which the inbox asks for a one-time code. */
  device?: string | undefined;
  /** A page that needs the PIN, and the id of the unlock token it opened with. */
  gated?: boolean;
  unlock?: string | undefined;
  agent: string;
  /** The agent process, the same across its reconnects. */
  instance?: string | undefined;
  token?: string;
  role?: Role;
  /** The session discards channel notifications, so presence keeps saying so across a wake. */
  channel?: 'off' | undefined;
  /** A consultation, which connected with deliver=off. */
  deliver?: 'off' | undefined;
  /** Where the session runs, so presence keeps the name and the pane across a wake. */
  origin?: PresenceOrigin;
  /** The series of the run, which takes the cards of a run of the same series that has gone. */
  series?: string | undefined;
  /** When the socket opened, the start of its heartbeat clock until its first ping. */
  connectedAt?: number;
  /** The last ping the object answered itself, in epoch milliseconds. The platform's pong timestamp may
   * not move while the object runs, so the object keeps this clock of its own. It survives hibernation. */
  lastPing?: number;
}

/** An unset limit means none. A value that is not a byte count blocks every upload, so a typo never lifts the cap. */
export function uploadLimit(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/** A socket closes when it has not answered a heartbeat for this long. Each check wakes the object,
 * so the limit trades how soon a silent agent shows offline against wakes: about 300 a day with a socket open. */
const HEARTBEAT_LIMIT_MS = 5 * 60_000;
type Conn = AgentSocket | ReturnType<typeof pageSocket> | SpawnerSocket;

/** A socket that has not signed in this long after it opened closes. */
const AUTH_LIMIT_MS = 10_000;
/** Two alarm runs are never closer than this. A deadline that is due is taken at once, and everything else waits for
 * this, so a deadline that stays in the past cannot make the object wake every 50 ms as it did in November. */
export const ALARM_FLOOR_MS = 1000;
/** How long a deadline that was already due when the last run started waits before the next try. Such a deadline did
 * not clear, so it is stuck: a slow retry keeps the object working on it without an alarm storm. */
export const ALARM_RETRY_MS = 60_000;
/** Alarm runs in one minute that count as a storm, and the window that counts them. */
export const ALARM_STORM_RUNS = 20;
const ALARM_STORM_WINDOW_MS = 60_000;
/** WebSocket.OPEN, which the Workers runtime and its stand-ins agree on. A socket the object closed is not a deadline:
 * the platform keeps listing it until the client answers the close. */
const SOCKET_OPEN = 1;
/** The most agent sockets one inbox serves at once. The platform's own ceiling is 32,768 hibernating sockets per
 * object, so this is headroom we choose, not a limit we inherit. */
const MAX_AGENT_SOCKETS = 512;
/** The most page sockets. They are counted apart from the agents' budget, so no fleet of agents can take the slot the
 * owner's page needs. */
const MAX_PAGE_SOCKETS = 16;
/** The most spawner sockets, also counted apart: a machine runs one spawner, and an inbox serves a person's machines. */
const MAX_SPAWNER_SOCKETS = 32;
/** A stamp of the object's own ping clock re-writes the socket's attachment at most this often. A page
 * pings every 2 seconds and the deadline is minutes away, so a finer stamp buys nothing. */
const PING_STAMP_MS = 10_000;
/** The frame a locked inbox sends on a socket: to a client message it cannot serve, and once when its alarm finds
 * content work it cannot do. It holds no content. A client that gets it opens the inbox, and sends its message again. */
export const LOCKED_FRAME = '{"type":"locked"}';

/** Read a numeric limit from the environment. */
function limit(value: string | undefined): number | undefined {
  return uploadLimit(value);
}

/** Redeems invite codes one at a time, so a code with one use left creates one inbox, however many requests race.
 * The operator sets the uses and the moment the code stops in KV, and gives the key a life of its own. This object
 * counts the uses taken and reads the clock, so a key that outlived its expiration still cannot be spent. */
export class RegistryObject {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(req: Request): Promise<Response> {
    const { code } = (await req.json()) as { code?: string };
    const value = String((await this.env.INVITES.get(`invite:${String(code ?? '')}`)) ?? '').trim();
    // "<uses> <moment>", such as "5 2027-01-01T00:00:00Z". A count alone is a code from before codes expired, and it
    // could create inboxes for ever, so it is refused rather than read as one with no end.
    const [uses, until] = value.split(/\s+/);
    const allowed = Number(uses);
    const expiresAt = Date.parse(until ?? '');
    if (!code || !Number.isInteger(allowed) || allowed < 1 || !Number.isFinite(expiresAt) || Date.now() >= expiresAt) return Response.json({ ok: false });
    // Durable Object storage calls queue behind each other, so this read and write cannot interleave with another request's.
    const used = (await this.ctx.storage.get<number>(`used:${code}`)) ?? 0;
    if (used >= allowed) return Response.json({ ok: false });
    await this.ctx.storage.put(`used:${code}`, used + 1);
    return Response.json({ ok: true, left: allowed - used - 1 });
  }
}

export class InboxObject {
  private readonly ctx: DurableObjectState;
  private readonly env: Env;
  /** The inbox, built again when a locked inbox opens, so its migrations and its memory start from the opened rows. */
  private inbox: Inbox;
  private handle: (req: Request) => Promise<Response>;
  /** The storage, sealed when the inbox is, with the key and the opened rows in memory only. */
  private readonly vault: SealedStorage;
  private readonly blobs: SealedBlobs;
  /** The moment the inbox reads as now, set while the open replays the expiries a locked inbox could not write. */
  private clock: number | undefined;
  private readonly sockets = new Map<WebSocket, Conn>();
  /** When the last alarm ran, how many alarm runs this minute, and the minute a storm was last logged for. */
  private lastAlarmRun: number | undefined;
  private runMinute = 0;
  private runsThisMinute = 0;
  private stormLogged: number | undefined;
  /** How many alarm runs in a row have left a deadline that was already due when they started. */
  private overdue = 0;
  /** When the last run left a stuck deadline, the moment of its slow retry. A request keeps it, so a deadline that a run
   * could not clear waits for the retry rather than waking the object at each request. */
  private retryAt: number | undefined;
  /** The run that set `retryAt`: a deadline due before it is the one that waits. `lastAlarmRun` also moves at a locked
   * alarm, which tries no content work, so it cannot stand in for this. */
  private failedRun: number | undefined;
  /** The `awake-retry` row of the seal record as this object last read or wrote it: the run that left a stuck deadline
   * and the moment of its retry, so that a hibernation loses neither. */
  private keptRetry: string | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    this.vault = new SealedStorage(ctx.storage.sql, ctx.id.toString());
    this.blobs = new SealedBlobs(env.FILES, ctx.id.toString(), this.vault);
    this.keptRetry = this.sealNote('awake-retry');
    if (this.keptRetry !== undefined) [this.failedRun, this.retryAt] = this.keptRetry.split(' ').map(Number) as [number, number];
    this.inbox = this.vault.tolerate(() => this.makeInbox());
    this.handle = this.makeHandler();
    // Heartbeats get their answer without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
    // Each socket here was open before the object hibernated, and its client already got its hello. A locked inbox
    // keeps them connected and attaches them when a client opens it.
    if (!this.vault.locked) for (const ws of ctx.getWebSockets()) this.attach(ws, true);
  }

  private makeInbox(): Inbox {
    return new Inbox(this.vault, () => this.clock ?? Date.now(), this.blobs, {
      build: workerBuild(this.env.COMMIT),
      // The Worker serves the hosted service and, in single mode, one person's own inbox. A client reads which from
      // GET /v1/info before it sends a one-time code key, which only a hosted inbox seals.
      kind: this.env.MODE === 'hosted' ? 'hosted' : 'own',
      keepPresence: true,
      // One-time code keys, sealed under the opening secret a person's client holds: the inbox stores only ciphertext
      // it cannot open, and a code needs a client that holds the secret online. The Worker secret OTP_KEY_SECRET opens
      // nothing here.
      otpKeys: sealedOtpKeys(this.vault),
      // A redemption waits on a device inside the request, so the alarm is set when that wait registers its deadline.
      onAlarmNeeded: () => { void this.schedule(); },
      uploadLimitBytes: uploadLimit(this.env.UPLOAD_LIMIT_BYTES),
      storageLimitBytes: limit(this.env.STORAGE_LIMIT_BYTES),
      shownCardLimit: limit(this.env.SHOWN_CARDS_LIMIT),
      attachmentReadsPerDay: limit(this.env.ATTACHMENT_READS_PER_DAY),
      // A request gets 10 ms of CPU time on the Workers Free plan, too little to parse a large body or a diagram.
      // So the posting client checks them, and the page reports what it cannot draw. See SPEC.md, "Checks on the client".
      clientChecks: true,
      // The hosted service always counts usage. A single-inbox deployment sends nothing.
      usageAlwaysOn: this.env.MODE === 'hosted',
      // The page's own rule for which cards notify, so a push follows what the open page would do.
      pushRule: (state, card, collapsed, clock) => notifies(state, card, collapsed, (state.settings || {}).groupBy || 'none', (state.settings || {}).pins || [], clock),
    });
  }

  private makeHandler(): (req: Request) => Promise<Response> {
    // Open requests keep the object awake and billed, so events go over hibernating WebSockets only.
    return createHandler(this.inbox, {
      heartbeatMs: 2000,
      streams: false,
      telemetry: { source: 'hosted', destination: 'the operator of this hosted service', blocked: () => this.usageBlocked() },
      seal: { status: () => ({ sealed: this.vault.sealed, locked: this.vault.locked }), seal: (key) => this.sealWith(key), open: (key) => this.openWith(key) },
    });
  }

  /** Seal an inbox that is not sealed: its rows in this request, then its files. */
  private async sealWith(key: Uint8Array<ArrayBuffer>): Promise<boolean> {
    if (!(await this.vault.seal(key))) return false;
    await this.blobs.sealExisting();
    return true;
  }

  /** Open a locked inbox: the keys and the key check, and no row. Its inbox is built again, the sockets that stayed
   * connected through the lock are attached, and the cards whose expiry passed while it was locked expire now, each at
   * its own moment, before any route reads them. */
  private async openWith(key: Uint8Array<ArrayBuffer>): Promise<boolean> {
    // Two opens can overlap at the await inside `vault.open`: only the one that unlocked the store builds the inbox and
    // attaches the sockets, so a socket never stays on an inbox that another open replaced.
    const opened = await this.vault.open(key);
    if (opened !== 'opened') return opened === 'open';
    this.ctx.storage.sql.exec("DELETE FROM seal WHERE k IN ('told', 'retry')");
    this.inbox = this.makeInbox();
    this.handle = this.makeHandler();
    for (const ws of this.ctx.getWebSockets()) if (ws.readyState === SOCKET_OPEN && !this.sockets.has(ws)) this.attach(ws, true);
    const failed = this.expireMissed();
    if (failed.length) {
      // A card whose expiry work threw keeps its deadline. This open is the run that left it, so the request's own
      // schedule finds it stuck and keeps the retry, instead of arming for the moment already past.
      this.lastAlarmRun = Date.now();
      await this.schedule(this.lastAlarmRun);
    }
    if (this.vault.filesPending()) this.ctx.waitUntil?.(this.blobs.sealExisting().catch(() => {}));
    return true;
  }

  /** End what each card clock that passed while the inbox was locked ends, at its own moment, and answer the ids of the
   * cards whose work threw. The `live` rows are readable, so this opens only the rows of the cards whose clock passed,
   * and while the earliest clock the live index records is still ahead it reads no row at all. */
  private expireMissed(): string[] {
    const now = Date.now();
    if (!this.inbox.clockDue(now)) return [];
    const due = [...new Set(this.vault.list<{ expiry?: number; triage?: number }>('live').flatMap((l) => [l.expiry, l.triage]).filter((t): t is number => typeof t === 'number' && t <= now))].sort((a, b) => a - b);
    const failed = new Set<string>();
    try {
      for (const t of due) {
        this.clock = t;
        this.inbox.expireDue((card, error) => {
          failed.add(card);
          console.log(JSON.stringify({ event: 'expiry-failed', card, at: t, error: (error as Error)?.message || String(error) }));
        });
      }
    } finally {
      this.clock = undefined;
    }
    return [...failed];
  }

  /** The next moment an open inbox has content work, which a locked alarm reads to know when to tell the sockets. */
  private noteContentDeadline(deadlines: { kind: string; at: number }[]): void {
    if (!this.vault.sealed) return;
    const content = deadlines.filter((d) => d.kind !== 'purge' && d.kind !== 'socket').map((d) => d.at);
    if (content.length) this.ctx.storage.sql.exec("INSERT INTO seal (k, v) VALUES ('work', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", String(Math.min(...content)));
    else this.ctx.storage.sql.exec("DELETE FROM seal WHERE k = 'work'");
  }

  private sealNote(k: string): string | undefined {
    const row = this.ctx.storage.sql.exec('SELECT v FROM seal WHERE k = ?', k).toArray()[0];
    return row ? String(row['v']) : undefined;
  }

  /** A locked inbox whose content work came due tells each socket once, until the inbox is opened and locked again. An
   * open that landed during the alarm's purge has already attached the sockets, so the tell stands down. */
  private tellLocked(now: number): void {
    if (!this.vault.locked) return;
    const work = Number(this.sealNote('work'));
    if (!Number.isFinite(work) || work > now || this.sealNote('told') !== undefined) return;
    this.ctx.storage.sql.exec("INSERT INTO seal (k, v) VALUES ('told', '1') ON CONFLICT (k) DO UPDATE SET v = excluded.v");
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== SOCKET_OPEN) continue;
      try { ws.send(LOCKED_FRAME); } catch { /* closing already */ }
    }
  }

  /** `resumed` is set for a socket the object rebuilds after waking, as opposed to one it just accepted. */
  private attach(ws: WebSocket, resumed = false): Conn {
    const a = ws.deserializeAttachment() as SocketAttachment;
    if (a.page) {
      const conn = pageSocket(this.inbox, { send: (t) => ws.send(t), close: (c, r) => ws.close(c, r) }, a.viewer, a.gated ? { unlock: a.unlock } : undefined);
      this.sockets.set(ws, conn);
      return conn;
    }
    const caller = a.token && a.role ? { token: a.token, role: a.role } : undefined;
    if (a.spawner !== undefined) {
      const conn = spawnerSocket(this.inbox, a.spawner, { send: (t) => ws.send(t), close: (c, r) => ws.close(c, r) }, caller, { allow: frameBudget(), ...(resumed && a.hello ? { resumed: a.hello } : {}) });
      this.sockets.set(ws, conn);
      return conn;
    }
    const conn = agentSocket(this.inbox, a.agent, { send: (t) => ws.send(t), close: (c, r) => ws.close(c, r) }, caller, a.instance, { resumed, channelOff: a.channel === 'off', origin: a.origin, deliverOff: a.deliver === 'off', ...(a.series ? { series: a.series } : {}) });
    this.sockets.set(ws, conn);
    return conn;
  }

  /** Why this deployment sends no usage counts. Only the hosted service sends them, to its own operator. */
  private usageBlocked(): string | undefined {
    if (this.env.MODE !== 'hosted') return 'a single-inbox deployment sends nothing';
    if (!this.env.TELEMETRY) return 'this deployment has no usage dataset';
    return undefined;
  }

  /** Write each finished day to Analytics Engine. A hosted inbox always sends: its Usage reads as enabled whatever is stored. */
  private sendUsage(): void {
    const usage = this.inbox.usage;
    const due = usage.due();
    if (!due.length) return;
    const s = usage.settings();
    for (const d of due) {
      if (s.enabled && !this.usageBlocked()) this.env.TELEMETRY?.writeDataPoint(dataPoint(usage.report(d, 'hosted')));
      usage.done(d.day);
    }
  }

  /** When this socket closes unless it signs in or answers a heartbeat first, and the clock that set that moment.
   * Two clocks track a socket: the platform's timestamp of the last auto-response pong, and the object's stamp of
   * the last ping it answered itself. Each covers the time the other may not see, so the later one counts. */
  private socketClock(ws: WebSocket, now: number): { deadline: number; source: 'ping' | 'pong' | 'open' | 'auth'; ping: number | null; pong: number | null } {
    const a = ws.deserializeAttachment() as SocketAttachment;
    const opened = a.connectedAt ?? now;
    const ping = a.lastPing ?? null;
    const pong = this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? null;
    let seen = opened;
    let source: 'ping' | 'pong' | 'open' = 'open';
    if (pong !== null) { seen = pong; source = 'pong'; }
    if (ping !== null && ping >= seen) { seen = ping; source = 'ping'; }
    // A socket that answers pings but never signed in would stay open for free, so it gets a deadline.
    const auth = a.token ? Infinity : opened + AUTH_LIMIT_MS;
    if (auth < seen + HEARTBEAT_LIMIT_MS) return { deadline: auth, source: 'auth', ping, pong };
    return { deadline: seen + HEARTBEAT_LIMIT_MS, source, ping, pong };
  }

  /** When this socket closes unless it signs in or answers a heartbeat first. */
  private socketDeadline(ws: WebSocket, now: number): number {
    return this.socketClock(ws, now).deadline;
  }

  /** Set the alarm for the next moment `sweep()` has work or a socket reaches its deadline. `runAt` is the moment the
   * alarm that calls this started: a deadline that was already due then and still stands is stuck, so it waits
   * ALARM_RETRY_MS, and a run that leaves one logs the fact. A request measures from the last run instead, and keeps
   * that run's retry. No run is sooner than ALARM_FLOOR_MS after the last one, which is the floor's only clock: a client
   * that sends a request every 100 ms must not push a due alarm out of reach. The alarm is never armed for a moment
   * already past: a deadline that is due is armed for now, which the platform runs at once. */
  private async schedule(runAt?: number): Promise<void> {
    if (this.vault.locked) return this.scheduleLocked();
    this.sendUsage();
    const now = Date.now();
    // On a sealed inbox the purge's deadline reads the readable times of the summaries, and opens none of them.
    const deadlines = this.vault.skim(() => this.inbox.deadlines());
    this.noteContentDeadline(deadlines);
    for (const ws of this.ctx.getWebSockets()) if (ws.readyState === SOCKET_OPEN) deadlines.push({ kind: 'socket', at: this.socketDeadline(ws, now) });
    // A deadline that had passed when the last run started, and is still there, did not clear. A request looks for one
    // only when that run left one, so a deadline a request adds in the past still runs at once.
    const since = runAt ?? (this.retryAt === undefined ? undefined : this.failedRun);
    const stuck = since === undefined ? [] : deadlines.filter((d) => d.at < since);
    const later = deadlines.filter((d) => since === undefined || d.at >= since).map((d) => d.at);
    if (runAt !== undefined) {
      if (stuck.length) this.noteOverdue(stuck, now);
      else this.overdue = 0;
      this.retryAt = stuck.length ? now + ALARM_RETRY_MS : undefined;
      this.failedRun = runAt;
      this.keepRetry();
    }
    const candidates = stuck.length ? [...later, this.retryAt ?? now + ALARM_RETRY_MS] : later;
    if (!candidates.length) return;
    // The floor counts from the last run alone. Measured from this call's clock, a client that asked often enough
    // would move a due alarm out of reach, and the socket it should close would stay open.
    const at = Math.max(Math.min(...candidates), (this.lastAlarmRun ?? -Infinity) + ALARM_FLOOR_MS, now);
    await this.ctx.storage.setAlarm(at);
  }

  /** Store the awake path's retry where a hibernation leaves it, writing only when it changed. It holds two times and no
   * card content. It has its own key, so the locked path's `retry` row and its rules stay as they are: a lock leaves this
   * row unread by `scheduleLocked`, and an open finds it again. */
  private keepRetry(): void {
    const note = this.retryAt === undefined ? undefined : `${this.failedRun} ${this.retryAt}`;
    if (note === this.keptRetry) return;
    if (note === undefined) this.ctx.storage.sql.exec("DELETE FROM seal WHERE k = 'awake-retry'");
    else this.ctx.storage.sql.exec("INSERT INTO seal (k, v) VALUES ('awake-retry', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", note);
    this.keptRetry = note;
  }

  /** A locked inbox's alarm: the next purge, and the moment content work comes due while the sockets have not been
   * told, which waits for the next open. It is never armed for now or for a moment past, so a deadline it cannot
   * finish never wakes the object at once again. A deadline before now did not clear, whether a purge or the tell, so
   * it waits ALARM_RETRY_MS, as an awake inbox's does, and not the floor. The moment it waits for is kept in the seal
   * record, so an eviction does not lose it and a request cannot push it out. */
  private async scheduleLocked(): Promise<void> {
    // An open that landed during the alarm leaves the awake path to arm the next run.
    if (!this.vault.locked) return this.schedule();
    const now = Date.now();
    const times = this.vault.tolerate(() => this.inbox.deadlines()).filter((d) => d.kind === 'purge').map((d) => d.at);
    const work = Number(this.sealNote('work'));
    if (Number.isFinite(work) && this.sealNote('told') === undefined) times.push(work);
    if (!times.length) return this.forgetRetry();
    const past = times.filter((t) => t < now);
    let retry = this.retryMoment();
    if (!past.length) this.forgetRetry();
    // A retry that has arrived stays where it is: the platform runs that alarm now, and a request at this instant does
    // not push it out by a minute.
    else if (retry === undefined || retry < now) {
      retry = now + ALARM_RETRY_MS;
      this.noteRetry(retry);
    }
    const candidates = [...times.filter((t) => t >= now), ...(past.length ? [retry!] : [])];
    await this.ctx.storage.setAlarm(Math.max(Math.min(...candidates), (this.lastAlarmRun ?? -Infinity) + ALARM_FLOOR_MS, now));
  }

  /** The moment a stuck deadline waits for, which the seal record keeps across an eviction. */
  private retryMoment(): number | undefined {
    const at = Number(this.sealNote('retry'));
    return Number.isFinite(at) ? at : undefined;
  }

  private noteRetry(at: number): void {
    this.ctx.storage.sql.exec("INSERT INTO seal (k, v) VALUES ('retry', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", String(at));
  }

  private forgetRetry(): void {
    this.ctx.storage.sql.exec("DELETE FROM seal WHERE k = 'retry'");
  }

  /** The purge of a locked inbox. Its record deletes run before its first await, so they all run inside `tolerate`; the
   * file deletes that follow touch R2 alone. */
  private lockedPurge(): Promise<unknown> {
    return this.vault.tolerate(() => this.inbox.purge());
  }

  /** Say in the log that a run left deadlines overdue, and how many runs in a row did. One line a run at most, and a
   * run comes no sooner than ALARM_RETRY_MS while the same deadline is stuck, so this line is about a minute apart. */
  private noteOverdue(stuck: { kind: string; at: number }[], now: number): void {
    this.overdue++;
    const kinds: Record<string, number> = {};
    for (const d of stuck) kinds[d.kind] = (kinds[d.kind] ?? 0) + 1;
    const oldest = Math.min(...stuck.map((d) => d.at));
    console.log(JSON.stringify({ event: 'alarm-overdue', runs: this.overdue, kinds, lateMs: now - oldest }));
  }

  /** Count the run, and say in the log when a minute holds more of them than ALARM_STORM_RUNS. The counter is the
   * minute and its runs, so a storm shows up without anyone reading a graph. */
  private countRun(at: number): void {
    const minute = Math.floor(at / ALARM_STORM_WINDOW_MS) * ALARM_STORM_WINDOW_MS;
    if (minute !== this.runMinute) {
      this.runMinute = minute;
      this.runsThisMinute = 0;
    }
    this.runsThisMinute++;
    if (this.runsThisMinute >= ALARM_STORM_RUNS && this.stormLogged !== minute) {
      this.stormLogged = minute;
      console.log(JSON.stringify({ event: 'alarm-storm', runsInMinute: this.runsThisMinute }));
    }
  }

  /** The open sockets of one kind. A page socket carries its tag from the day it was accepted; one accepted before the
   * tags existed is an agent's, which is what it was. */
  private socketsOf(kind: 'page' | 'agent' | 'spawner'): WebSocket[] {
    const kindOf = (tags: string[]): string => (tags.includes('page') ? 'page' : tags.includes('spawner') ? 'spawner' : 'agent');
    return this.ctx.getWebSockets().filter((ws) => kindOf(this.ctx.getTags(ws)) === kind);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === '/_init') {
      // The Worker calls this once per inbox. The object is never reachable from outside without the Worker.
      const { ownerToken, usage, key, pin, neverAsk } = (await req.json()) as { ownerToken?: string; usage?: { invite?: string }; key?: unknown; pin?: PinKey; neverAsk?: boolean };
      // Every refusal comes before the first write, the seal included, so a refused creation leaves
      // nothing behind and the next correct one succeeds. The object checks each value itself, whatever
      // its caller checked. A hosted inbox needs its key. Single mode sends none.
      const pinError = pin === undefined ? undefined : pinKeyError(pin, this.inbox.pin.iterations);
      if (pinError) return Response.json({ error: `pin: ${pinError}` }, { status: 400 });
      const ownerError = ownerToken ? tokenError(ownerToken) : undefined;
      if (ownerError) return Response.json({ error: `the OWNER_TOKEN secret is wrong: ${ownerError}` }, { status: 500 });
      const sealKey = parseInboxKey(key);
      if (!sealKey && (key !== undefined || this.env.MODE === 'hosted')) return Response.json({ error: INBOX_KEY_ERROR }, { status: 400 });
      // The seal is the first write, so each row written from here on is sealed.
      if (sealKey && !(await this.sealWith(sealKey))) return Response.json({ error: 'this inbox is sealed already' }, { status: 409 });
      // A hosted inbox learns its invite id here.
      if (usage) this.inbox.usage.update({ invite: String(usage.invite ?? '') });
      if (ownerToken) {
        if (!(await this.inbox.authenticate(ownerToken))) await this.inbox.adoptToken(ownerToken, 'owner from the deployment', 'owner');
        return Response.json({ ok: true });
      }
      const { token, secret } = await this.inbox.createToken('owner of this hosted inbox', 'owner');
      // The landing page set the PIN as it created the inbox, and the tab it opens in starts unlocked.
      if (neverAsk === true) this.inbox.pin.setNeverAsk(true);
      if (pin === undefined) return Response.json({ owner: secret });
      // The landing page derived the key. The object stores only its SHA-256.
      await this.inbox.pin.setKey(pin);
      return Response.json({ owner: secret, unlock: await this.inbox.pin.issue(token.id) });
    }
    if (url.pathname === '/v1/ws' && req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      // A locked inbox serves no socket: the client opens it with POST /v1/key/open and connects again.
      if (this.vault.locked) return Response.json({ need: 'key', error: 'this inbox is locked: open it with its key at POST /v1/key/open' }, { status: 428 });
      if (url.searchParams.get('page') === '1') {
        // The page signs in with its cookie, which the browser sends with the upgrade.
        const auth = req.headers.get('authorization');
        const secret = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : cookieValue(req.headers.get('cookie'), COOKIE);
        const token = await this.inbox.authenticate(secret);
        if (token?.role !== 'owner') return new Response('the page needs the owner token', { status: 401 });
        // A browser cannot set headers on a WebSocket, so the page sends its unlock token in the address.
        const gate = await this.inbox.pinGate(token, !auth?.startsWith('Bearer '), url.searchParams.get('unlock'));
        if (gate.locked) return new Response('this inbox is locked: type its PIN to open it', { status: 423 });
        // A page is never refused for an agent's sake: the two budgets are counted apart, and nothing active is
        // killed to admit a newcomer.
        if (this.socketsOf('page').length >= MAX_PAGE_SOCKETS) return new Response('too many open page sockets', { status: 503 });
        const pair = new WebSocketPair();
        const server = pair[1];
        this.ctx.acceptWebSocket(server, ['page']);
        const viewer = url.searchParams.get('viewer') ?? undefined;
        // The attachment holds at most 2 KB, so an address cannot put a long device id in it.
        const device = url.searchParams.get('device') ?? undefined;
        server.serializeAttachment({ page: true, viewer: viewer && /^[\w-]{4,64}$/.test(viewer) ? viewer : undefined, device: device && /^[\w-]{4,64}$/.test(device) ? device : undefined, gated: gate.gated, unlock: gate.unlock, agent: '', token: token.id, role: token.role, connectedAt: Date.now() } satisfies SocketAttachment);
        this.attach(server);
        await this.schedule();
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      const spawner = url.searchParams.get('spawner');
      if (spawner !== null) {
        if (!/^[\w-]{1,64}$/.test(spawner)) return new Response('spawner must be 1 to 64 letters, digits, dashes or underscores', { status: 400 });
        const auth = req.headers.get('authorization');
        const token = auth?.startsWith('Bearer ') ? await this.inbox.authenticate(auth.slice(7).trim()) : undefined;
        if (auth && !token) return new Response('unknown token', { status: 401 });
        if (token && token.role !== 'spawner') return new Response('only a spawner token opens a spawner socket', { status: 403 });
        if (this.socketsOf('spawner').length >= MAX_SPAWNER_SOCKETS) return new Response('too many open spawner sockets', { status: 503 });
        const pair = new WebSocketPair();
        const server = pair[1];
        this.ctx.acceptWebSocket(server, ['spawner']);
        server.serializeAttachment({ spawner, agent: '', token: token?.id, role: token?.role, connectedAt: Date.now() } satisfies SocketAttachment);
        this.attach(server);
        await this.schedule();
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      const agent = url.searchParams.get('agent');
      if (!agent || agent.length > 80) return new Response('agent is required, at most 80 characters', { status: 400 });
      const auth = req.headers.get('authorization');
      const token = auth?.startsWith('Bearer ') ? await this.inbox.authenticate(auth.slice(7).trim()) : undefined;
      if (auth && !token) return new Response('unknown token', { status: 401 });
      if (token?.role === 'spawner') return new Response('a spawner token opens only its socket at /v1/ws?spawner=<id>', { status: 403 });
      // Over budget, the newcomer is refused and its client retries; no working session is disconnected to admit it.
      // Closing an active socket is a denial of service on the agent that holds it, and what it would lose is only
      // a link: the answers it missed are in storage.
      if (this.socketsOf('agent').length >= MAX_AGENT_SOCKETS) return new Response('too many open sockets', { status: 503 });
      const series = url.searchParams.get('series') ?? undefined;
      if (series !== undefined && !validSeries(series)) return new Response('series must be 1 to 64 letters, digits, dashes or underscores', { status: 400 });
      const pair = new WebSocketPair();
      const server = pair[1];
      this.ctx.acceptWebSocket(server, ['agent']);
      const origin = connectionOrigin(originParam(url));
      server.serializeAttachment({ agent, instance: url.searchParams.get('instance') ?? undefined, channel: url.searchParams.get('channel') === 'off' ? 'off' : undefined, deliver: url.searchParams.get('deliver') === 'off' ? 'off' : undefined, ...(origin ? { origin } : {}), ...(series ? { series } : {}), token: token?.id, role: token?.role, connectedAt: Date.now() } satisfies SocketAttachment);
      this.attach(server);
      await this.schedule();
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    // The page probes this address with a plain request to classify a failed upgrade, which a browser reports without
    // a status. 200 says this build serves a page socket here.
    if (url.pathname === '/v1/ws' && req.method === 'GET' && req.headers.get('upgrade') === null) {
      await this.schedule();
      return Response.json({ webSocket: true });
    }
    const res = await this.handle(req);
    await this.schedule();
    // An answer calls its webhook at once, and a new card pushes to the owner's devices. When a webhook call fails, the alarm moves to its retry.
    // A push runs in the background, so a slow push service never delays the card.
    const calls = [...this.inbox.deliveries];
    if (calls.length) this.ctx.waitUntil?.(Promise.allSettled(calls).then(() => this.schedule()));
    return res;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (this.vault.locked) {
      // The socket stays: its client opens the inbox and sends the message again.
      try { ws.send(LOCKED_FRAME); } catch { /* closing already */ }
      return;
    }
    const conn = this.sockets.get(ws) ?? this.attach(ws, true);
    const spawner = 'hello' in conn ? conn : undefined;
    const agent = 'origin' in conn ? conn : undefined;
    const before = agent?.authenticated ?? true;
    const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
    // An awake object answers the ping itself, and the platform may not move its auto-response clock then,
    // so the object stamps its own clock on the socket before it answers.
    if (text.includes('"ping"')) {
      const a = ws.deserializeAttachment() as SocketAttachment;
      const now = Date.now();
      if (now - (a.lastPing ?? 0) >= PING_STAMP_MS) ws.serializeAttachment({ ...a, lastPing: now } satisfies SocketAttachment);
    }
    await conn.message(text);
    // A client that authenticated in its first frame keeps that across hibernation.
    if (!before && agent?.caller) {
      const a = ws.deserializeAttachment() as SocketAttachment;
      ws.serializeAttachment({ ...a, token: agent.caller.token, role: agent.caller.role } satisfies SocketAttachment);
    }
    // A spawner's hello and its token, from an auth frame, stay with the socket, so a woken object rebuilds its link.
    if (spawner?.caller) {
      const a = ws.deserializeAttachment() as SocketAttachment;
      // The attachment holds at most 2 KB. A carrier's passkey id stays in its stored row, which a woken object reads, so
      // the copy here leaves it out and its length cannot push a hello past the limit.
      const kept = spawner.hello ? { ...spawner.hello, passkey: undefined } : undefined;
      if (!a.token || (spawner.hello && !a.hello)) ws.serializeAttachment({ ...a, token: spawner.caller.token, role: spawner.caller.role, ...(kept ? { hello: kept } : {}) } satisfies SocketAttachment);
    }
    // A session renamed since it connected reports its new origin, and the object rebuilds the connection with it after
    // a wake, so the presence row keeps the new name instead of the one in the socket's address.
    if (agent && agent.origin !== undefined && text.includes('"origin"')) {
      const a = ws.deserializeAttachment() as SocketAttachment;
      if (JSON.stringify(a.origin) !== JSON.stringify(agent.origin)) ws.serializeAttachment({ ...a, origin: agent.origin as PresenceOrigin } satisfies SocketAttachment);
    }
    await this.schedule();
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    this.sockets.get(ws)?.close();
    this.sockets.delete(ws);
    await this.schedule();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  /** The platform alarm: sweep the inbox, purge old cards, call the answer webhooks that are due, and close sockets that did
   * not sign in or stopped answering heartbeats. Each stage runs in its own guard, because a throw in one used to skip
   * the rescheduling below and, once the platform's six retries ran out, nothing swept again. */
  async alarm(): Promise<void> {
    const runAt = Date.now();
    this.lastAlarmRun = runAt;
    this.countRun(runAt);
    if (this.vault.locked) {
      // A locked inbox purges by the readable times, tells the sockets once when content work came due, and leaves
      // that work, and the liveness of each socket, for the next open.
      try {
        await this.stage('purge', () => this.lockedPurge());
        await this.stage('tell', () => this.tellLocked(runAt));
      } finally {
        await this.scheduleLocked();
      }
      return;
    }
    try {
      await this.stage('sweep', () => this.inbox.sweep());
      await this.stage('purge', () => this.inbox.purge());
      await this.stage('answers', () => this.inbox.deliverAnswers());
      await this.stage('sockets', () => this.closeLateSockets());
    } finally {
      await this.schedule(runAt);
    }
  }

  /** One alarm stage, whose failure is logged and leaves the stages after it and the rescheduling to run. */
  private async stage(name: string, run: () => unknown | Promise<unknown>): Promise<void> {
    try {
      await run();
    } catch (error) {
      console.log(JSON.stringify({ event: 'alarm-stage-failed', stage: name, error: (error as Error)?.message || String(error) }));
    }
  }

  /** Close each socket that did not sign in or stopped answering heartbeats. A socket the object already closed is
   * skipped: the platform keeps listing it until the client answers the close, and closing it again would throw. */
  private closeLateSockets(): void {
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== SOCKET_OPEN) continue;
      const clock = this.socketClock(ws, now);
      if (clock.deadline > now) continue;
      const a = ws.deserializeAttachment() as SocketAttachment;
      // One structured line per close. It records both clocks, so a production close shows whether the platform's
      // pong timestamp moves while the object is awake, which the WebSocket hibernation docs leave open.
      console.log(JSON.stringify({
        event: 'socket-close',
        ...(a.page ? { page: true } : { agent: a.agent, instance: a.instance }),
        deadline: clock.deadline,
        now,
        clock: clock.source,
        ping: clock.ping,
        pong: clock.pong,
      }));
      this.sockets.get(ws)?.close();
      this.sockets.delete(ws);
      try { ws.close(1001, 'missed heartbeats'); } catch { /* the platform had it closing already */ }
    }
  }
}

function cookieValue(header: string | null, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k !== name) continue;
    try { return decodeURIComponent(v.join('=')); } catch { return undefined; }
  }
  return undefined;
}
