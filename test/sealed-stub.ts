// A stand-in for a sealed hosted inbox, built from #510's wire contract alone, until the server part serves it. Each
// test that needs a sealed inbox starts one here, so moving to the real server is a change in this one file.
//
// It answers GET /v1/info with `sealed` and `locked`, POST /v1/key/open with 204 or 403, and every other /v1 route with
// 428 {"need":"key"} while it is locked, pairing included. It keeps pairings as the server part does: the public key
// the request carries, the pairing card that shows it to the owner, and the sealed key an approval stores. `upstream` forwards an open inbox's requests to a real inbox, so a client
// sees a whole inbox behind the lock. Without it, a route answers 200 with `{}`. `lock()` locks it again, as a sleep
// does. It closes the event streams it carries and keeps every socket attached, as the server part does: a client's
// message on a locked socket gets {"type":"locked"} back, and a frame of the inbox behind it waits until the inbox opens,
// with one {"type":"locked"} sent on its own. Pings pass either way, since the inbox answers them without waking.
import http from 'node:http';
import net from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';

export interface SealedStub {
  url: string;
  /** Each request, in order. `body` is the text it carried. A socket's frames show as `WS <type>` from the client and
   * `LOCKED` for each locked frame the stub sent. */
  calls: { method: string; route: string; body?: string }[];
  locked: boolean;
  lock(): void;
  /** The pairings the stub keeps, by id, as the server part stores them: the public key the session sent, and the
   * sealed key the owner's approval stored. */
  pairings: Map<string, { publicKey?: JsonWebKey; key?: unknown; status: 'pending' | 'approved' | 'denied'; token?: string; role: string; name: string; code: string }>;
  close(): Promise<void>;
}

export async function sealedStub(opts: { key: string; sealed?: boolean; relockAfterOpen?: boolean; other428?: boolean; upstream?: string; id?: string; infoDelayMs?: number; unrelatedBeforeLock?: boolean; openToken?: string; denyPairing?: boolean; infoHang?: boolean; infoNull?: boolean }): Promise<SealedStub> {
  const sealed = opts.sealed ?? true;
  const sockets = new Set<net.Socket>();
  const streams = new Set<http.ServerResponse>();
  const pairings: SealedStub['pairings'] = new Map();
  /** A body that parses to an object, or undefined for one that does not: `null`, a list and a broken text are no object. */
  const parseObject = (body: string): unknown => {
    try { const value = JSON.parse(body || '{}') as unknown; return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined; } catch { return undefined; }
  };
  const stub: SealedStub = {
    url: '',
    calls: [],
    locked: sealed,
    pairings,
    lock() {
      if (!sealed) return;
      stub.locked = true;
      for (const s of streams) s.destroy();
      streams.clear();
      for (const r of relays) r.told = false;
    },
    close: async () => {
      for (const r of relays) { r.client.terminate(); r.up.terminate(); }
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  /** Each socket the stub carries: the client's end, the real inbox's end, the inbox's frames that wait for an open, and
   * whether the stub told the client of them. */
  const relays = new Set<{ client: WebSocket; up: WebSocket; held: string[]; told: boolean }>();
  const wss = new WebSocketServer({ noServer: true });
  const typeOf = (text: string): string => {
    try { return String((JSON.parse(text) as { type?: unknown }).type ?? ''); } catch { return ''; }
  };
  const locked = (client: WebSocket): void => {
    stub.calls.push({ method: 'LOCKED', route: '/v1/ws' });
    client.send('{"type":"locked"}');
  };
  const json = (res: http.ServerResponse, status: number, body?: unknown): void => {
    res.writeHead(status, body === undefined ? {} : { 'content-type': 'application/json' });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const read = (req: http.IncomingMessage): Promise<string> => new Promise((resolve) => {
    let text = '';
    req.on('data', (c: Buffer) => { text += c.toString(); });
    req.on('end', () => resolve(text));
  });
  const server = http.createServer(async (req, res) => {
    const body = await read(req);
    const route = (req.url ?? '/').split('?')[0] ?? '/';
    stub.calls.push({ method: req.method ?? 'GET', route, ...(body ? { body } : {}) });
    // A slow answer to the info read, so a test can land an abort while the read is in flight.
    if (route === '/v1/info' && opts.infoDelayMs) await new Promise((r) => setTimeout(r, opts.infoDelayMs));
    // A server that accepts the request and never answers it.
    if (route === '/v1/info' && opts.infoHang) return;
    // A 200 whose body is `null`: not every program on an address answers the info the client asks for.
    if (route === '/v1/info' && opts.infoNull) return json(res, 200, null);
    if (route === '/v1/info' && !opts.upstream) return json(res, 200, { name: 'your-attention', kind: 'hosted', id: opts.id ?? 'stub', sealed, locked: stub.locked });
    if (route === '/v1/key/open' && req.method === 'POST') {
      if (!sealed) return json(res, 409, { error: 'this inbox is not sealed' });
      // The key opens the inbox only for a caller that sends its token: the real inbox answers 401 without one.
      if (!req.headers.authorization) return json(res, 401, { error: 'pair first: POST /v1/pair' });
      // A token the inbox no longer takes opens nothing, as after an address change that paired it again.
      if (opts.openToken !== undefined && req.headers.authorization !== `Bearer ${opts.openToken}`) return json(res, 401, { error: 'unknown token' });
      const parsed = parseObject(body);
      if (parsed === undefined) return json(res, 400, { error: 'the body must be a JSON object' });
      const key = (parsed as { key?: unknown }).key;
      if (key !== opts.key) return json(res, 403, { error: 'that key is not this inbox\'s' });
      stub.locked = !!opts.relockAfterOpen;
      if (!stub.locked) for (const r of relays) { for (const f of r.held.splice(0)) r.client.send(f); r.told = false; }
      return json(res, 204);
    }
    // While locked, only these two answer, as the server part does; every other route answers 428.
    if (opts.other428 && route !== '/v1/info' && route !== '/v1/key/open') return json(res, 428, { need: 'pin' });
    if (stub.locked && route.startsWith('/v1/') && route !== '/v1/info') return json(res, 428, { need: 'key' });
    if (route === '/v1/pair' && req.method === 'POST' && !opts.upstream) {
      const parsed = parseObject(body);
      if (parsed === undefined) return json(res, 400, { error: 'the body must be a JSON object' });
      const { name, role, publicKey } = parsed as { name: string; role: string; publicKey?: JsonWebKey };
      const id = `p${pairings.size + 1}`;
      pairings.set(id, { name, role, status: 'pending', code: '123456', ...(publicKey ? { publicKey } : {}) });
      return json(res, 200, { id, code: '123456' });
    }
    const pair = /^\/v1\/pair\/([^/]+)$/.exec(route);
    if (pair && req.method === 'GET' && !opts.upstream) {
      const p = pairings.get(pair[1] ?? '');
      if (!p) return json(res, 404, { error: 'no such pairing' });
      // A request nobody approved expires as denied, which the server keeps until its record goes a day later.
      if (opts.denyPairing) return json(res, 200, { status: 'denied' });
      return json(res, 200, { status: p.status, ...(p.token ? { token: p.token } : {}), ...(p.key ? { key: p.key } : {}) });
    }
    // The pairing card an owner client reads before it approves, with the public key the session sent, and its answer,
    // whose `key` beside `values` the inbox keeps on the pairing record.
    const card = /^\/v1\/cards\/pair-([^/]+)(\/answer)?$/.exec(route);
    if (card && !opts.upstream && (card[2] ? req.method === 'POST' : req.method === 'GET')) {
      const p = pairings.get(card[1] ?? '');
      if (!p) return json(res, 404, { error: 'no such card' });
      if (!card[2]) return json(res, 200, { card: { id: `pair-${card[1]}`, kind: 'system', title: `Pair ${p.name}`, ...(p.publicKey ? { publicKey: p.publicKey } : {}) }, state: 'open' });
      const parsed = parseObject(body);
      if (parsed === undefined) return json(res, 400, { error: 'the body must be a JSON object' });
      const answer = parsed as { values?: { choice?: unknown }; key?: unknown };
      const choice = [answer.values?.choice].flat()[0];
      if (answer.key !== undefined && (choice !== 'approve' || !p.publicKey)) return json(res, 400, { error: 'a key goes only with the approval of a pairing that sent a public key' });
      if (choice === 'approve') Object.assign(p, { status: 'approved', token: `token-${card[1]}`, ...(answer.key !== undefined ? { key: answer.key } : {}) });
      else p.status = 'denied';
      return json(res, 200, { ok: true });
    }
    if (!opts.upstream) return json(res, 200, {});
    // An open inbox: the request goes on to the real inbox behind the stub.
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && k !== 'host' && k !== 'content-length') headers[k] = v;
    const up = await fetch(`${opts.upstream}${req.url ?? '/'}`, { method: req.method, headers, ...(body ? { body } : {}) }).catch(() => undefined);
    if (!up) return json(res, 502, { error: 'upstream' });
    const out: Record<string, string> = {};
    up.headers.forEach((v, k) => { if (k !== 'content-length' && k !== 'content-encoding' && k !== 'transfer-encoding') out[k] = v; });
    if (route === '/v1/info') {
      const info = (await up.json()) as Record<string, unknown>;
      return json(res, 200, { ...info, kind: 'hosted', sealed, locked: stub.locked });
    }
    res.writeHead(up.status, out);
    if (!up.body) return res.end();
    streams.add(res);
    res.on('close', () => streams.delete(res));
    const reader = up.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || res.destroyed) break;
        res.write(value);
      }
    } catch { /* the client or the lock ended it */ }
    reader.cancel().catch(() => {});
    res.end();
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  // A socket of an open inbox goes through to the real inbox, byte for byte; a locked inbox refuses the upgrade.
  server.on('upgrade', (req, socket, head) => {
    const route = (req.url ?? '/').split('?')[0] ?? '/';
    stub.calls.push({ method: 'UPGRADE', route });
    if (stub.locked || !opts.upstream) {
      socket.end('HTTP/1.1 428 Precondition Required\r\ncontent-type: application/json\r\ncontent-length: 14\r\n\r\n{"need":"key"}');
      return;
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      const headers: Record<string, string> = {};
      for (const k of ['authorization', 'cookie']) { const v = req.headers[k]; if (typeof v === 'string') headers[k] = v; }
      const up = new WebSocket(`${opts.upstream!.replace(/^http/, 'ws')}${req.url ?? '/'}`, { headers });
      const relay = { client, up, held: [] as string[], told: false };
      relays.add(relay);
      const early: string[] = [];
      up.on('open', () => { for (const f of early.splice(0)) up.send(f); });
      up.on('message', (d) => {
        const text = String(d);
        const type = typeOf(text);
        if (!stub.locked || type === 'pong' || type === 'beat') { client.send(text); return; }
        relay.held.push(text);
        if (!relay.told) { relay.told = true; locked(client); }
      });
      client.on('message', (d) => {
        const text = String(d);
        const type = typeOf(text);
        stub.calls.push({ method: 'WS', route: type });
        if (stub.locked && type !== 'ping') {
          // A frame of the server's own, which says nothing about the message the client just sent.
          if (opts.unrelatedBeforeLock) { client.send('{"type":"presence","agent":"stub","origin":{"name":"elsewhere"}}'); stub.calls.push({ method: 'UNRELATED', route: '/v1/ws' }); }
          locked(client);
          return;
        }
        if (up.readyState === WebSocket.OPEN) up.send(text); else early.push(text);
      });
      const end = (): void => { relays.delete(relay); up.terminate(); client.terminate(); };
      client.on('close', end);
      up.on('close', end);
      client.on('error', end);
      up.on('error', end);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  stub.url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return stub;
}
