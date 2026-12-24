// The Node build, which runs your own inbox: the web-standard handler behind node:http, SQLite storage,
// mDNS discovery, and the built-in page.
import fs from 'node:fs';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FileBlobs, localFile } from '../adapters/files.ts';
import { guardedFetch, privateAddress as askResolver } from '../adapters/addresses.ts';
import { advertise, type Advertisement } from '../adapters/mdns.ts';
import { checkMermaid } from '../adapters/mermaid.ts';
import { PRISM_SCRIPTS } from '../../web/highlight.js';
import { bodyErrors, fallbackBody } from '../adapters/openui-body.ts';
import { SqliteStorage } from '../adapters/sqlite.ts';
import { APPROVAL_MAX_MS } from '../core/approval-payload.ts';
import { randomId } from '../core/crypto.ts';
import type { OtpKeyStore } from '../core/otp.ts';
import type { PreviewClient } from '../core/previews.ts';
import type { SecretSources } from '../core/secret-sources.ts';
import type { Storage } from '../core/storage.ts';
import { createHandler, originParam } from '../core/http.ts';
import { nodeBuild } from './build.ts';
import type { Caller, TypingClient } from '../core/inbox.ts';
import type { PrivilegedRunner } from '../core/privileged.ts';
import { instanceName } from '../secrets/registry.ts';
import { loadMachines, localRunner, MACHINES_FILE, sshRunner } from './privileged.ts';
import { fileOtpKeys } from './otp-keys.ts';
import { agentSocket, frameBudget, pageSocket } from '../core/socket.ts';
import { spawnerSocket } from '../core/spawners.ts';
import { builtinTyping } from './typing.ts';
import { guardUpgrade, guardWebSocket, refuseUpgrade, upgradeUrl } from './upgrade-socket.ts';
import { WebSocketServer } from 'ws';
import { Inbox } from '../core/inbox.ts';
import { MAX_AGENT_CHARS } from '../core/types.ts';
import { validSeries } from '../core/series.ts';
import { focusHerdrPane, focusSessionLink } from '../integrations/herdr/focus.ts';
import { notifies } from '../../web/queue.js';
import { homeDir, writePrivate } from './home.ts';
import { lanAddress, networkAddresses } from './addresses.ts';
import { relayClient } from './links.ts';
import { NOTICE, sendDue, telemetryEnv, type TelemetryEnv } from './telemetry.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WEB = path.join(ROOT, 'web');
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json' };

function vendorDir(): string {
  const url = import.meta.resolve('@openuidev/browser-bundle');
  return path.dirname(fileURLToPath(url));
}

/** Vendor files that come from other packages than the OpenUI bundle. */
export const VENDOR_FILES: Record<string, string> = {
  'qrcode.mjs': fileURLToPath(import.meta.resolve('qrcode-generator')),
  // The renderer the page draws diagrams with, the version the inbox checks them with.
  'mermaid.min.js': fileURLToPath(import.meta.resolve('mermaid/dist/mermaid.min.js')),
  // The highlighter that colors fenced code, and its languages, in the order web/index.html loads them.
  ...Object.fromEntries(PRISM_SCRIPTS.map((f) => [`prism/${f}`, fileURLToPath(import.meta.resolve(`prismjs/components/${f}`))])),
};

export interface ServeOptions {
  port: number;
  host: string;
  home?: string;
  mdns: boolean;
  /** Reload open pages when a file under web/ changes. */
  watch?: boolean;
  /** Milliseconds between WebSocket heartbeats. */
  heartbeatMs?: number;
  /** Dial out to a relay and offer the inbox there. */
  relay?: { url: string; key: string };
  log?: (...args: unknown[]) => void;
  /** Runs when the owner asks the inbox to stop. The default closes the server. */
  onShutdown?: () => void;
  /** Where usage counts go, and whether they may. The default reads the environment. */
  telemetry?: TelemetryEnv;
  /** Offer usage counts in the terminal the inbox runs in, once. Without it, the page offers them. */
  ask?: (question: string) => Promise<boolean>;
  /** The machine client that types approvals, in place of the built-in one for this computer. */
  typing?: TypingClient;
  /** The machine client that reads link previews. `serve` of the command line passes the built-in one. */
  previews?: PreviewClient;
  /** How the inbox calls webhooks. Tests take the calls here, since a webhook is https only. */
  fetch?: typeof fetch;
  /** Whether a name resolves to an address the inbox must not call. Tests pass their own; the default asks this
   * machine's resolver. */
  privateAddress?: (host: string) => Promise<boolean>;
  /** How the inbox calls an attachment address. The default pins the connection to the address it checked; a test that
   * passes `fetch` takes those calls there as well. */
  probeFetch?: typeof fetch;
  /** The secret sources this inbox runs. Tests pass a stand-in. */
  secretSources?: SecretSources;
  /** Run the privileged actions the owner approves. The default runs each one on this machine, as this user, or over
   * ssh on a machine of machines.jsonl in the home. Tests pass their own runners, and `false` turns privileged actions off. */
  privileged?: PrivilegedRunner | PrivilegedRunner[] | false;
  /** Where the inbox keeps the one-time code keys the owner enrolls. The default keeps your own inbox's in its
   * otp-keys.json. A test passes the hosted inbox's store, which seals each key under an opening secret. */
  otpKeys?: (store: Storage) => OtpKeyStore;
}

export interface RunningServer {
  url: string;
  port: number;
  ownerToken: string;
  inbox: Inbox;
  /** Send the finished days of usage counts now, as the hourly timer does. */
  sendUsage(): Promise<void>;
  close(): Promise<void>;
}

/** A token kept in a file only this user can read, for the page and for local agents. */
async function localToken(inbox: Inbox, home: string, role: 'owner' | 'agent' | 'extension'): Promise<string> {
  const file = path.join(home, `${role}-token`);
  if (fs.existsSync(file)) {
    const secret = fs.readFileSync(file, 'utf8').trim();
    const token = await inbox.authenticate(secret);
    if (token) {
      // Only this user reads the file, and file access on this machine is full control already, so the CLI needs no PIN.
      if (role === 'owner') inbox.exemptFromPin(token.id);
      return secret;
    }
  }
  const { secret } = await inbox.createToken(`${role === 'owner' ? 'page' : role === 'agent' ? 'local agents' : 'local extensions'} on ${os.hostname()}`, role, { pinExempt: role === 'owner' });
  writePrivate(file, secret);
  return secret;
}


function serveStatic(pathname: string, res: http.ServerResponse): boolean {
  const vendor = pathname.startsWith('/vendor/');
  const base = vendor ? vendorDir() : WEB;
  const rel = vendor ? pathname.slice('/vendor/'.length) : pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = vendor && VENDOR_FILES[rel] ? VENDOR_FILES[rel] : path.resolve(base, rel);
  if (!(vendor && VENDOR_FILES[rel]) && !file.startsWith(base + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', 'cache-control': vendor || pathname.startsWith('/fonts/') ? 'max-age=86400' : 'no-store' });
  fs.createReadStream(file).pipe(res);
  return true;
}

/** This machine's runner, then one ssh runner for each machine of machines.jsonl. A line that isn't a machine is left
 * out, and the log says why, so a card for it is refused rather than run elsewhere. */
function defaultRunners(home: string, log: (...a: unknown[]) => void): PrivilegedRunner[] {
  const local = instanceName();
  const { machines, problems } = loadMachines(home, local);
  for (const p of problems) log(`privileged actions: ${p}. serve ignores that line until ${MACHINES_FILE} is fixed and the inbox restarts.`);
  return [localRunner(local), ...machines.map((m) => sshRunner(m))];
}

export async function serve(opts: ServeOptions): Promise<RunningServer> {
  const log = opts.log ?? ((...a: unknown[]) => console.error('[your-attention]', ...a));
  const home = opts.home ?? homeDir();
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const store = new SqliteStorage(path.join(home, 'inbox.sqlite'));
  const typing = opts.typing ?? builtinTyping({ home });
  const inbox = new Inbox(store, Date.now, new FileBlobs(path.join(home, 'files')), { build: nodeBuild(), checkDiagram: checkMermaid, checkBody: bodyErrors, fallbackBody, typing, previews: opts.previews, fetch: opts.fetch, privateAddress: opts.privateAddress ?? askResolver, probeFetch: opts.probeFetch ?? opts.fetch ?? guardedFetch, secretSources: opts.secretSources, privileged: opts.privileged === false ? undefined : opts.privileged ?? defaultRunners(home, log), otpKeys: opts.otpKeys?.(store) ?? fileOtpKeys(home, instanceName()), pushRule: (state, card, collapsed, clock) => notifies(state, card, collapsed, (state.settings || {}).groupBy || 'none', (state.settings || {}).pins || [], clock), notice: (line) => log(line) });
  const secret = await localToken(inbox, home, 'owner');
  await localToken(inbox, home, 'agent');
  await localToken(inbox, home, 'extension');
  // Keep the identity an earlier version advertised in its own file.
  const idFile = path.join(home, 'inbox-id');
  if (fs.existsSync(idFile) && !store.get('meta', 'inbox-id')) store.put('meta', 'inbox-id', fs.readFileSync(idFile, 'utf8').trim());
  let listening = 0;
  const usage = opts.telemetry ?? telemetryEnv();
  const handle = createHandler(inbox, {
    log: (line) => log(line),
    // This log is the console of the person who owns the inbox.
    logMessages: true,
    openOrigin: (card) => focusHerdrPane(card),
    focusSession: (href) => focusSessionLink(href),
    // Where a phone on the same network reaches this inbox, which the page's phone dialog reads.
    networkAddresses: () => networkAddresses(opts.host, listening),
    telemetry: { source: 'laptop', destination: usage.url, blocked: () => usage.blocked },
    localFiles: { host: os.hostname(), file: localFile },
  });

  // One failed request must never stop the inbox: a client that drops its connection mid-body makes the read reject.
  const server = http.createServer((req, res) => {
    respond(req, res).catch(() => {
      if (res.headersSent || req.destroyed) return void res.destroy();
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'the inbox could not handle that request' }));
    });
  });
  async function respond(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = (req.url ?? '/').split('?')[0] ?? '/';
    if (req.method === 'GET' && !pathname.startsWith('/v1/') && serveStatic(pathname, res)) return;
    // `your-attention stop` asks here. Only the owner may stop the inbox, and only on this build.
    if (req.method === 'POST' && pathname === '/v1/shutdown') {
      const caller = await inbox.authenticate(/^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]);
      const status = !caller ? 401 : caller.role !== 'owner' ? 403 : 202;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(status === 202 ? { ok: true } : { error: status === 401 ? 'Sign in first.' : 'Only the owner can stop the inbox.' }));
      if (status === 202) setImmediate(opts.onShutdown ?? (() => void running.close()));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    // A client that goes away before its answer aborts this signal, so a long-poll stops waiting, and drops its
    // subscriber, instead of holding a connection and a timer until its wait expires.
    const gone = new AbortController();
    res.on('close', () => { if (!res.writableEnded) gone.abort(); });
    const request = new Request(`http://${req.headers.host ?? 'localhost'}${req.url ?? '/'}`, {
      method: req.method,
      headers,
      body: chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined,
      signal: gone.signal,
    });
    const response = await handle(request);
    if (res.destroyed || res.writableEnded) return;
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (!response.body) return void res.end();
    const reader = response.body.getReader();
    res.on('close', () => { reader.cancel().catch(() => {}); });
    req.socket.setKeepAlive(true, 1000);
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        res.write(value);
      }
    } catch {
      // The client went away.
    }
    res.end();
  }

  // Agents may also connect over a WebSocket at /v1/ws?agent=<id>.
  const wss = new WebSocketServer({ noServer: true });
  // One failed upgrade must never stop the inbox either, whatever it failed on.
  server.on('upgrade', (req, socket, head) => {
    guardUpgrade(socket);
    upgrade(req, socket, head).catch(() => socket.destroy());
  });
  async function upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    const u = upgradeUrl(req.url, socket);
    if (!u) return;
    if (u.pathname === '/v1/ws' && u.searchParams.get('page') === '1') {
      // The inbox page signs in with its cookie, which the browser sends with the upgrade.
      const auth = req.headers.authorization;
      const secret = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : /(?:^|;\s*)ya_token=([^;]*)/.exec(req.headers.cookie ?? '')?.[1];
      let decoded: string | undefined;
      try { decoded = secret ? decodeURIComponent(secret) : undefined; } catch { decoded = undefined; }
      const t = await inbox.authenticate(decoded);
      if (socket.destroyed) return;
      if (t?.role !== 'owner') return refuseUpgrade(socket, '401 Unauthorized');
      // A browser cannot set headers on a WebSocket, so the page sends its unlock token in the address.
      const gate = await inbox.pinGate(t, !auth?.startsWith('Bearer '), u.searchParams.get('unlock'));
      if (socket.destroyed) return;
      if (gate.locked) return refuseUpgrade(socket, '423 Locked');
      const viewer = u.searchParams.get('viewer') ?? undefined;
      wss.handleUpgrade(req, socket, head, (ws) => {
        guardWebSocket(ws);
        const conn = pageSocket(inbox, { send: (text) => ws.send(text), close: (c, r) => ws.close(c, r) }, viewer && /^[\w-]{4,64}$/.test(viewer) ? viewer : undefined, gate.gated ? { unlock: gate.unlock } : undefined);
        ws.on('message', (d) => conn.message(String(d)));
        ws.on('close', () => conn.close());
      });
      return;
    }
    const spawner = u.searchParams.get('spawner');
    if (u.pathname === '/v1/ws' && spawner !== null) {
      // A spawner is a program, so it signs in with the Authorization header or an auth frame, as an agent does.
      let me: Caller | undefined;
      const auth = req.headers.authorization;
      if (auth?.startsWith('Bearer ')) {
        const t = await inbox.authenticate(auth.slice(7).trim());
        if (socket.destroyed) return;
        if (!t) return refuseUpgrade(socket, '401 Unauthorized');
        if (t.role !== 'spawner') return refuseUpgrade(socket, '403 Forbidden');
        me = { token: t.id, role: t.role };
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        guardWebSocket(ws);
        const conn = spawnerSocket(inbox, spawner, { send: (t) => ws.send(t), close: (c, r) => ws.close(c, r) }, me, { allow: frameBudget() });
        let alive = true;
        ws.on('pong', () => { alive = true; });
        const beat = setInterval(() => {
          if (!alive || !conn.caller) return void ws.terminate();
          alive = false;
          ws.ping();
        }, opts.heartbeatMs ?? 15_000);
        ws.on('message', (d) => { conn.message(String(d)).catch(() => ws.close(1011, 'the frame could not be handled')); });
        ws.on('close', () => { clearInterval(beat); conn.close(); });
      });
      return;
    }
    const agent = u.searchParams.get('agent');
    if (u.pathname !== '/v1/ws' || !agent) return void socket.destroy();
    if (agent.length > MAX_AGENT_CHARS) return refuseUpgrade(socket);
    let caller: Caller | undefined;
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      const t = await inbox.authenticate(auth.slice(7).trim());
      if (socket.destroyed) return;
      if (!t) return refuseUpgrade(socket, '401 Unauthorized');
      if (t.role === 'spawner') return refuseUpgrade(socket, '403 Forbidden');
      caller = { token: t.id, role: t.role };
    }
    const series = u.searchParams.get('series') ?? undefined;
    if (series !== undefined && !validSeries(series)) return refuseUpgrade(socket);
    wss.handleUpgrade(req, socket, head, (ws) => {
      guardWebSocket(ws);
      const wire = { resumed: false, channelOff: u.searchParams.get('channel') === 'off', origin: originParam(u), deliverOff: u.searchParams.get('deliver') === 'off', ...(series ? { series } : {}) };
      const conn = agentSocket(inbox, agent, { send: (t) => ws.send(t), close: (c, r) => ws.close(c, r) }, caller, u.searchParams.get('instance') ?? undefined, wire);
      // A connection that misses a heartbeat is gone, and presence follows within seconds.
      let alive = true;
      ws.on('pong', () => { alive = true; });
      const beat = setInterval(() => {
        if (!alive || !conn.authenticated) return void ws.terminate();
        alive = false;
        ws.ping();
      }, opts.heartbeatMs ?? 15_000);
      ws.on('message', (d) => { conn.message(String(d)).catch(() => ws.close(1011, 'the frame could not be handled')); });
      ws.on('close', () => { clearInterval(beat); conn.close(); });
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      // A machine without IPv6 cannot listen on ::, so the inbox listens on every IPv4 address instead.
      if (opts.host !== '::' || !['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(e.code ?? '')) return reject(e);
      opts = { ...opts, host: '0.0.0.0' };
      server.once('error', reject);
      server.listen({ port: opts.port, host: opts.host }, resolve);
    });
    // A bind to `::` asks for a dual-stack socket, so the IPv4 loopback answers too even where the machine sets
    // net.ipv6.bindv6only. The browser this machine opens needs that address, and the file records the host it bound.
    server.listen({ port: opts.port, host: opts.host, ipv6Only: false }, resolve);
  });
  // Only the process that holds the port settles what the last one left unfinished, and it does so before it reads a
  // request. Then the carrier drops each journal line whose claim recovery settled, keeping the lines of the claims no
  // answer settles and the recent ones a reader may want.
  inbox.recoverActs();
  /** A line goes once no answer holds its claim as `sendingAt`, and only once it is older than the claim life. The start
   * sweeps here; the alarm sweeps again at each life, so a process that serves for days keeps a small file. */
  let prunedAt = Date.now();
  const pruneJournal = (): void => {
    prunedAt = Date.now();
    // A disk that cannot take the rewrite must not take the inbox with it: the next sweep tries again, and until then
    // the journal holds a line too many.
    try { typing.prune?.(inbox.sendingClaims(), APPROVAL_MAX_MS); } catch (e) { log(`journal not pruned: ${(e as Error).message}`); }
  };
  pruneJournal();
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : opts.port;
  listening = port;
  // A server bound to every interface has no address of its own, and 127.0.0.1 on this machine is not an address a
  // machine on the network can open. The file names the first address of this machine's network for that reason, and
  // keeps loopback only when the machine has no other one.
  const loopback = `http://${opts.host === '0.0.0.0' || opts.host === '::' ? '127.0.0.1' : opts.host}:${port}`;
  // The address moves when the machine joins a network after the inbox started, so the file is written again rather
  // than sampled once: a serve whose network came up later would otherwise name loopback for ever.
  let url = lanAddress(opts.host, port) ?? loopback;
  // The bytes the file holds, so `close` removes it only while it is still this inbox's own.
  let serverFile = '';
  /** Write the file for `address`. The inbox keeps the address it published until the write lands, so a call that
   * throws, as a full disk makes it throw, leaves both the file and `url` as they were. */
  const writeServerFile = (address: string): void => {
    // The host the socket bound is part of the record: a wildcard bind is the one case where the loopback of the same
    // port reaches this inbox, and a reader of the file cannot tell that from the address alone.
    const bytes = JSON.stringify({ url: address, port, pid: process.pid, host: opts.host });
    writePrivate(path.join(home, 'server.json'), bytes);
    serverFile = bytes;
    url = address;
  };
  writeServerFile(url);
  let published: RunningServer | undefined;

  // The platform alarm for this build: presence grace, hook timeouts and webhook retries need about a second. While a
  // purge still deletes files, the next tick starts no other, so purges never overlap, and close() waits for it.
  // Store calls fail once the inbox has closed, so a webhook call still running at shutdown is dropped, and sent again at the next start.
  let purging: Promise<unknown> | undefined;
  const alarm = setInterval(() => {
    inbox.sweep();
    if (Date.now() - prunedAt >= APPROVAL_MAX_MS) pruneJournal();
    void inbox.deliverAnswers().catch(() => {});
    // A machine that gained an address while the inbox ran gets it into server.json, so a reader that waits for one
    // never keeps a loopback a network could have replaced.
    const reachable = lanAddress(opts.host, port) ?? loopback;
    if (reachable !== url) {
      try {
        writeServerFile(reachable);
        if (published) published.url = reachable;
        // The relay forwards each request to the address it was given, so it is told the new one as well.
        relay?.move(reachable);
        log(`inbox on ${url}`);
      } catch (e) {
        // A disk that cannot take the write must not take the inbox with it: the next tick tries again, and until then
        // the file names the address the inbox already published.
        log(`server.json not written: ${(e as Error).message}`);
      }
    }
    if (purging) return;
    purging = inbox.purge().catch((e: unknown) => log(`purge failed: ${(e as Error).message}`)).finally(() => { purging = undefined; });
  }, 1000);
  let ad: Advertisement | undefined;
  if (opts.mdns) ad = advertise({ port, inboxId: inbox.id() });
  let watcher: fs.FSWatcher | undefined;
  if (opts.watch !== false) {
    let debounce: ReturnType<typeof setTimeout> | undefined;
    watcher = fs.watch(WEB, () => {
      clearTimeout(debounce);
      debounce = setTimeout(() => inbox.announceCode(), 150);
    });
  }
  const relay = opts.relay ? relayClient({ relay: opts.relay.url, key: opts.relay.key, inboxId: inbox.id(), local: url, log }) : undefined;
  log(`inbox on ${url}${opts.mdns ? ', advertised over mDNS' : ''}`);
  // The first start in a terminal offers usage counts. Without a terminal, the page offers them. They stay off until the person says yes.
  const offered = inbox.usage.settings();
  if (opts.ask && !offered.notified && !usage.blocked) {
    log(NOTICE);
    // An answer that comes after the inbox closed has no store to go to, so it is dropped.
    void opts.ask('Send anonymous usage counts?').then((yes) => inbox.usage.update({ enabled: yes, notified: true })).catch(() => {});
  }
  // Store calls fail once the inbox has closed, so a send still running at shutdown is dropped.
  const sendUsage = (): Promise<void> => sendDue(inbox.usage, { ...usage, log: (line) => log(line) }).catch(() => {});
  const usageTimer = setInterval(() => void sendUsage(), 60 * 60 * 1000);
  usageTimer.unref();
  const firstSend = setTimeout(() => void sendUsage(), 30_000);
  firstSend.unref();

  const running: RunningServer = {
    url,
    port,
    ownerToken: secret,
    inbox,
    sendUsage,
    async close() {
      clearInterval(alarm);
      await purging;
      clearInterval(usageTimer);
      clearTimeout(firstSend);
      relay?.stop();
      watcher?.close();
      await ad?.stop();
      // Let each socket's close handler update presence before the database closes.
      await Promise.all([...wss.clients].map((ws) => new Promise<void>((r) => { ws.once('close', () => r()); ws.terminate(); })));
      wss.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
      // Forget the address, unless another server has written its own since.
      const info = path.join(home, 'server.json');
      try { if (fs.readFileSync(info, 'utf8') === serverFile) fs.rmSync(info); } catch {}
    },
  };
  published = running;
  return running;
}
