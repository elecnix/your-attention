// Ways to offer an inbox where agents cannot reach it: a bridge on another
// machine, a reverse SSH tunnel, and a relay the inbox dials out to.
// Every link leads to the same inbox, with the same id, so clients can switch.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { advertise, type Advertisement } from '../adapters/mdns.ts';
import { guardUpgrade, guardWebSocket, refuseUpgrade, upgradeUrl } from './upgrade-socket.ts';

const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'host', 'content-length']);

function forwardHeaders(h: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (typeof v === 'string' && !HOP.has(k)) out[k] = v;
  return out;
}

/** The body of a request, or `too-large` once it states or reaches more than `max` bytes. */
async function readBody(req: http.IncomingMessage, max = Infinity): Promise<Buffer | undefined | 'too-large'> {
  if (Number(req.headers['content-length'] ?? 0) > max) return 'too-large';
  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving the loop early keeps the socket, which still has to carry the refusal.
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    size += (c as Buffer).length;
    if (size > max) return 'too-large';
    chunks.push(c as Buffer);
  }
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

async function pipeResponse(res: http.ServerResponse, upstream: Response): Promise<void> {
  const headers: Record<string, string> = {};
  upstream.headers.forEach((v, k) => { if (!HOP.has(k)) headers[k] = v; });
  res.writeHead(upstream.status, headers);
  if (!upstream.body) return void res.end();
  const reader = upstream.body.getReader();
  res.on('close', () => { reader.cancel().catch(() => {}); });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      res.write(value);
    }
  } catch {
    // The client or the upstream went away.
  }
  res.end();
}

export interface Running {
  url: string;
  close(): Promise<void>;
}

/** A bridge: a proxy that offers a remote inbox on this machine, or on its LAN with --mdns.
 * It forwards each caller's own token, so it grants nothing by itself. */
export async function bridge(opts: { upstream: string; port: number; host?: string; mdns?: boolean }): Promise<Running> {
  const upstream = opts.upstream.replace(/\/$/, '');
  const auth = (req: http.IncomingMessage): string | undefined => req.headers.authorization;
  // The caller's target goes after the upstream's address, so it has to be a path: `x://y/` would change the host.
  const isPath = (target: string | undefined): target is string => target?.startsWith('/') === true;
  const server = http.createServer(async (req, res) => {
    if (!isPath(req.url)) return void res.writeHead(400, { 'content-type': 'application/json' }).end('{"error":"the bridge takes a path of the inbox"}');
    try {
      const headers = forwardHeaders(req.headers);
      const a = auth(req);
      if (a) headers['authorization'] = a;
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
      const ctl = new AbortController();
      res.on('close', () => ctl.abort());
      await pipeResponse(res, await fetch(`${upstream}${req.url}`, { method: req.method, headers, body: body && body !== 'too-large' ? new Uint8Array(body) : undefined, signal: ctl.signal, redirect: 'manual' }));
    } catch (e) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `the inbox behind this bridge did not answer: ${(e as Error).message}` }));
    }
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    guardUpgrade(socket);
    // `ws` refuses an address with a fragment, which no client sends in a request.
    if (!isPath(req.url) || req.url.includes('#')) return refuseUpgrade(socket);
    const a = auth(req);
    const up = new WebSocket(`${upstream.replace(/^http/, 'ws')}${req.url}`, { headers: a ? { authorization: a } : {} });
    up.on('error', () => socket.destroy());
    // The client's socket closes on every path, including one that never reaches the upstream, so this is where the
    // upstream gets let go. Waiting for the upstream connection's own close would leave a client that went away
    // mid-handshake holding an open connection to the inbox behind the bridge.
    socket.on('close', () => up.close());
    up.on('open', () => wss.handleUpgrade(req, socket, head, (ws) => {
      guardWebSocket(ws);
      ws.on('message', (d) => { if (up.readyState === WebSocket.OPEN) up.send(String(d)); });
      up.on('message', (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(String(d)); });
      up.on('close', () => ws.close());
    }));
  });
  await new Promise<void>((r) => server.listen(opts.port, opts.host ?? '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  let ad: Advertisement | undefined;
  if (opts.mdns) {
    // Advertise the bridge under the upstream inbox's own id: it is one more link to the same inbox.
    const info = (await (await fetch(`${upstream}/v1/info`)).json()) as { id: string };
    ad = advertise({ port, inboxId: info.id, name: `your-attention bridge on ${opts.host ?? 'localhost'}` });
  }
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      await ad?.stop();
      for (const ws of wss.clients) ws.terminate();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** Offer the local inbox on a remote machine through a reverse SSH tunnel. Restarts the tunnel when it drops. */
export function offerOverSsh(opts: { host: string; localPort: number; remotePort: number; log?: (...a: unknown[]) => void }): { stop(): void } {
  const log = opts.log ?? ((...a: unknown[]) => console.error('[offer]', ...a));
  let stopped = false;
  let child: ReturnType<typeof spawn> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const start = (): void => {
    if (stopped) return;
    // A shared master connection would let ssh exit at once, so the tunnel gets a connection of its own.
    child = spawn('ssh', ['-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'BatchMode=yes', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
      '-R', `127.0.0.1:${opts.remotePort}:127.0.0.1:${opts.localPort}`, opts.host], { stdio: ['ignore', 'ignore', 'inherit'] });
    log(`offering the inbox on ${opts.host} at http://127.0.0.1:${opts.remotePort}`);
    // A missing ssh binary is reported here, and the tunnel tries again like after any other exit.
    child.on('error', (e) => log(`ssh did not start: ${e.message}`));
    child.on('close', (code) => {
      if (stopped) return;
      log(`the tunnel closed (exit ${code}); trying again in 5 seconds`);
      retry = setTimeout(start, 5000);
    });
  };
  start();
  return { stop() { stopped = true; clearTimeout(retry); child?.kill(); } };
}

// ---- relay ----
//
// The inbox dials out to the relay over a WebSocket and registers its id.
// The relay serves http(s)://relay/i/<inbox id>/<path> and forwards each request as frames:
//   relay -> inbox  {t: "req", id, method, path, headers, body}   body in base64
//   inbox -> relay  {t: "head", id, status, headers}, then {t: "data", id, chunk}, then {t: "end", id}
//   relay -> inbox  {t: "cancel", id} when the caller goes away
// The relay sees the traffic but holds no token: every request still needs the inbox's own token.

type Frame =
  | { t: 'req'; id: string; method: string; path: string; headers: Record<string, string>; body?: string }
  | { t: 'head'; id: string; status: number; headers: Record<string, string> }
  | { t: 'data'; id: string; chunk: string }
  | { t: 'end'; id: string }
  | { t: 'cancel'; id: string };

/** The close code for a frame that is not one of these. */
const BAD_FRAME = 1008;

/** The largest request body the relay takes. A frame carries it in base64, and `ws` closes a link whose frame passes
 * 100 MiB, so this leaves room for the frame's other fields. The inbox itself takes 16 MB. */
const MAX_RELAY_BODY = 64 * 1024 * 1024;

/** How long the relay keeps reading a body it refused, before it closes. A caller has this long to send what is left,
 * which for 64 MiB takes about 18 Mbit/s. */
const DRAIN_MS = 30_000;

const isHeaders = (h: unknown): boolean => !!h && typeof h === 'object' && !Array.isArray(h) && Object.values(h).every((v) => typeof v === 'string');

/** One frame the other end sent, or nothing when the text is not one, with every field of its kind checked. */
function readFrame(text: string): Frame | undefined {
  let f: Record<string, unknown> | null;
  try { f = JSON.parse(text) as typeof f; } catch { return undefined; }
  if (!f || typeof f['id'] !== 'string') return undefined;
  const fits = f['t'] === 'head' ? Number.isInteger(f['status']) && Number(f['status']) >= 200 && Number(f['status']) <= 599 && isHeaders(f['headers'])
    : f['t'] === 'data' ? typeof f['chunk'] === 'string'
    : f['t'] === 'req' ? typeof f['method'] === 'string' && typeof f['path'] === 'string' && f['path'].startsWith('/') && isHeaders(f['headers']) && ['string', 'undefined'].includes(typeof f['body'])
    : f['t'] === 'end' || f['t'] === 'cancel';
  return fits ? f as Frame : undefined;
}

export async function relayServer(opts: { port: number; host?: string; key: string; drainMs?: number }): Promise<Running> {
  const inboxes = new Map<string, WebSocket>();
  // Each request waits on the socket it went to, so only that socket answers it, and its close ends it.
  const waiting = new Map<string, { res: http.ServerResponse; ws: WebSocket }>();
  const sendTo = (ws: WebSocket, frame: Frame): boolean => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(frame));
    return true;
  };
  const refuse = (res: http.ServerResponse, error: string): void => {
    // The reason is given, since a head Node refused may have left its own on the response.
    res.writeHead(502, 'Bad Gateway', { 'content-type': 'application/json' }).end(JSON.stringify({ error }));
  };
  /** Answer 413 while the caller still sends its body. A socket that closes with bytes unread, or gets more afterwards,
   * resets the connection, and the caller can lose the answer. So the answer goes first, the rest of the body is read
   * and dropped, and only then does the connection close. A body of up to twice the limit is read to its end within
   * `DRAIN_MS`. A caller that sends more, or slower, is cut off. Nothing caps how many callers are read at once. */
  const refuseBody = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const answer = JSON.stringify({ error: `the relay takes a body of at most ${MAX_RELAY_BODY} bytes` });
    // The stated length completes the answer for the caller before the response ends, which is what closes.
    res.writeHead(413, 'Payload Too Large', { 'content-type': 'application/json', 'content-length': Buffer.byteLength(answer), connection: 'close' });
    res.write(answer);
    // A stated length over the limit is refused before any of it is read, and an unstated one after a limit's worth.
    let left = Number(req.headers['content-length'] ?? 0) > MAX_RELAY_BODY ? 2 * MAX_RELAY_BODY : MAX_RELAY_BODY;
    const close = (): void => { res.end(); };
    const late = setTimeout(close, opts.drainMs ?? DRAIN_MS);
    res.on('close', () => clearTimeout(late));
    req.on('end', close);
    // `readBody` stopped listening for `readable`, and the request flows again only once Node has taken that in.
    setImmediate(() => req.on('data', (c: Buffer) => { if ((left -= c.length) < 0) close(); }).resume());
  };
  /** End the requests that wait on a socket which will answer no more. */
  const leave = (ws: WebSocket): void => {
    for (const [id, w] of waiting) {
      if (w.ws !== ws) continue;
      waiting.delete(id);
      if (w.res.headersSent) w.res.end();
      else refuse(w.res, 'the inbox left the relay');
    }
  };
  let next = 0;
  const server = http.createServer(async (req, res) => {
    const m = /^\/i\/([\w-]+)(\/.*)?$/.exec(req.url ?? '');
    const ws = m ? inboxes.get(m[1] ?? '') : undefined;
    if (!m || !ws) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"no inbox with this id is connected to the relay"}');
    const id = String(++next);
    waiting.set(id, { res, ws });
    res.on('close', () => { if (waiting.delete(id)) sendTo(ws, { t: 'cancel', id }); });
    let body: Awaited<ReturnType<typeof readBody>>;
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') body = await readBody(req, MAX_RELAY_BODY);
    } catch {
      // The caller left before it sent the whole body. The response's close, above, tells the inbox to forget the request.
      return;
    }
    // The inbox left while the body arrived, and the caller has its answer.
    if (!waiting.has(id)) return;
    if (body === 'too-large') {
      waiting.delete(id);
      return refuseBody(req, res);
    }
    if (!sendTo(ws, { t: 'req', id, method: req.method ?? 'GET', path: m[2] || '/', headers: forwardHeaders(req.headers), body: body?.toString('base64') })) {
      waiting.delete(id);
      refuse(res, 'the inbox left the relay');
    }
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    guardUpgrade(socket);
    const u = upgradeUrl(req.url, socket);
    if (!u) return;
    const inbox = u.searchParams.get('inbox') ?? '';
    if (u.pathname !== '/connect' || req.headers['x-relay-key'] !== opts.key || !/^[\w-]{4,64}$/.test(inbox)) {
      return refuseUpgrade(socket, '401 Unauthorized');
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      guardWebSocket(ws);
      inboxes.get(inbox)?.close();
      inboxes.set(inbox, ws);
      const drop = (why: string): void => { ws.close(BAD_FRAME, why); leave(ws); };
      ws.on('message', (d) => {
        // `ws` still delivers what arrives between a close and its answer, and nothing after a refused frame counts.
        if (ws.readyState !== WebSocket.OPEN) return;
        const f = readFrame(String(d));
        if (!f) return drop('not a relay frame');
        const w = waiting.get(f.id);
        if (w?.ws !== ws) return;
        if (f.t === 'head') {
          // Node refuses a second head, and a header name or value no response can carry.
          try { w.res.writeHead(f.status, f.headers); } catch { drop('a head no response can carry'); }
        } else if (f.t === 'data') {
          // A body with no head would reach the caller as a 200.
          if (!w.res.headersSent) return drop('data before a head');
          w.res.write(Buffer.from(f.chunk, 'base64'));
        } else if (f.t === 'end') {
          waiting.delete(f.id);
          if (w.res.headersSent) w.res.end();
          else refuse(w.res, 'the inbox did not answer');
        }
      });
      ws.on('close', () => {
        if (inboxes.get(inbox) === ws) inboxes.delete(inbox);
        // Requests in flight to this socket end now, instead of waiting for nothing.
        leave(ws);
      });
    });
  });
  await new Promise<void>((r) => server.listen(opts.port, opts.host ?? '0.0.0.0', r));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      for (const ws of wss.clients) ws.terminate();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** Dial out from the inbox to a relay, and serve the requests that arrive there from the local server. */
export function relayClient(opts: { relay: string; key: string; inboxId: string; local: string; log?: (...a: unknown[]) => void }): { stop(): void; move(local: string): void } {
  const log = opts.log ?? ((...a: unknown[]) => console.error('[relay]', ...a));
  // The address this client dials for each request, so a server whose address moves keeps answering through the relay.
  let local = opts.local;
  let stopped = false;
  let ws: WebSocket | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const open = new Map<string, AbortController>();
  const connect = (): void => {
    if (stopped) return;
    ws = new WebSocket(`${opts.relay.replace(/^http/, 'ws').replace(/\/$/, '')}/connect?inbox=${encodeURIComponent(opts.inboxId)}`, { headers: { 'x-relay-key': opts.key } });
    const sock = ws;
    sock.on('open', () => log(`offered at ${opts.relay.replace(/\/$/, '')}/i/${opts.inboxId}`));
    sock.on('message', async (d) => {
      if (sock.readyState !== WebSocket.OPEN) return;
      const f = readFrame(String(d));
      if (!f) return sock.close(BAD_FRAME, 'not a relay frame');
      if (f.t === 'cancel') return void open.get(f.id)?.abort();
      if (f.t !== 'req') return;
      const ctl = new AbortController();
      open.set(f.id, ctl);
      const send = (frame: Frame): void => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(frame)); };
      try {
        const res = await fetch(`${local}${f.path}`, { method: f.method, headers: f.headers, body: f.body ? new Uint8Array(Buffer.from(f.body, 'base64')) : undefined, signal: ctl.signal, redirect: 'manual' });
        const headers: Record<string, string> = {};
        res.headers.forEach((v, k) => { if (!HOP.has(k)) headers[k] = v; });
        send({ t: 'head', id: f.id, status: res.status, headers });
        if (res.body) {
          const reader = res.body.getReader();
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            send({ t: 'data', id: f.id, chunk: Buffer.from(value).toString('base64') });
          }
        }
      } catch {
        // The caller went away, or the local server failed.
      }
      open.delete(f.id);
      send({ t: 'end', id: f.id });
    });
    sock.on('error', (e) => log('relay connection failed:', e.message));
    sock.on('close', () => {
      for (const c of open.values()) c.abort();
      open.clear();
      if (!stopped) retry = setTimeout(connect, 2000);
    });
  };
  connect();
  return {
    stop() { stopped = true; clearTimeout(retry); ws?.close(); },
    move(address: string) { local = address; },
  };
}
