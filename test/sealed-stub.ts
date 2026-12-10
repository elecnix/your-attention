// A stand-in for a sealed hosted inbox, built from #510's wire contract alone, until the server part serves it. Each
// test that needs a sealed inbox starts one here, so moving to the real server is a change in this one file.
//
// It answers GET /v1/info with `sealed` and `locked`, POST /v1/key/open with 204 or 403, and every other /v1 route with
// 428 {"need":"key"} while it is locked, pairing included. It keeps pairings as the server part does: the public key
// the request carries, the pairing card that shows it to the owner, and the sealed key an approval stores. `upstream` forwards an open inbox's requests to a real inbox, so a client
// sees a whole inbox behind the lock. Without it, a route answers 200 with `{}`. `lock()` locks it again, as a sleep
// does, and closes the sockets it carries.
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';

export interface SealedStub {
  url: string;
  /** Each request, in order. `body` is the text it carried. */
  calls: { method: string; route: string; body?: string }[];
  locked: boolean;
  lock(): void;
  /** The pairings the stub keeps, by id, as the server part stores them: the public key the session sent, and the
   * sealed key the owner's approval stored. */
  pairings: Map<string, { publicKey?: JsonWebKey; key?: unknown; status: 'pending' | 'approved' | 'denied'; token?: string; role: string; name: string; code: string }>;
  close(): Promise<void>;
}

export async function sealedStub(opts: { key: string; sealed?: boolean; relockAfterOpen?: boolean; other428?: boolean; upstream?: string; id?: string }): Promise<SealedStub> {
  const sealed = opts.sealed ?? true;
  const sockets = new Set<net.Socket>();
  const streams = new Set<http.ServerResponse>();
  const pairings: SealedStub['pairings'] = new Map();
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
      for (const s of upgraded) s.destroy();
      upgraded.clear();
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  const upgraded = new Set<Duplex>();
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
    if (route === '/v1/info' && !opts.upstream) return json(res, 200, { name: 'your-attention', kind: 'hosted', id: opts.id ?? 'stub', sealed, locked: stub.locked });
    if (route === '/v1/key/open' && req.method === 'POST') {
      if (!sealed) return json(res, 409, { error: 'this inbox is not sealed' });
      const key = (JSON.parse(body || '{}') as { key?: unknown }).key;
      if (key !== opts.key) return json(res, 403, { error: 'that key is not this inbox\'s' });
      stub.locked = !!opts.relockAfterOpen;
      return json(res, 204);
    }
    // While locked, only these two answer, as the server part does; every other route answers 428.
    if (opts.other428 && route !== '/v1/info' && route !== '/v1/key/open') return json(res, 428, { need: 'pin' });
    if (stub.locked && route.startsWith('/v1/') && route !== '/v1/info') return json(res, 428, { need: 'key' });
    if (route === '/v1/pair' && req.method === 'POST' && !opts.upstream) {
      const { name, role, publicKey } = JSON.parse(body || '{}') as { name: string; role: string; publicKey?: JsonWebKey };
      const id = `p${pairings.size + 1}`;
      pairings.set(id, { name, role, status: 'pending', code: '123456', ...(publicKey ? { publicKey } : {}) });
      return json(res, 200, { id, code: '123456' });
    }
    const pair = /^\/v1\/pair\/([^/]+)$/.exec(route);
    if (pair && req.method === 'GET' && !opts.upstream) {
      const p = pairings.get(pair[1] ?? '');
      if (!p) return json(res, 404, { error: 'no such pairing' });
      return json(res, 200, { status: p.status, ...(p.token ? { token: p.token } : {}), ...(p.key ? { key: p.key } : {}) });
    }
    // The pairing card an owner client reads before it approves, with the public key the session sent, and its answer,
    // whose `key` beside `values` the inbox keeps on the pairing record.
    const card = /^\/v1\/cards\/pair-([^/]+)(\/answer)?$/.exec(route);
    if (card && !opts.upstream) {
      const p = pairings.get(card[1] ?? '');
      if (!p) return json(res, 404, { error: 'no such card' });
      if (!card[2]) return json(res, 200, { card: { id: `pair-${card[1]}`, kind: 'system', title: `Pair ${p.name}`, ...(p.publicKey ? { publicKey: p.publicKey } : {}) }, state: 'open' });
      const answer = JSON.parse(body || '{}') as { values?: { choice?: unknown }; key?: unknown };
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
    const target = new URL(opts.upstream);
    const up = net.connect(Number(target.port), target.hostname, () => {
      let head0 = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) head0 += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      up.write(`${head0}\r\n`);
      if (head.length) up.write(head);
      socket.pipe(up).pipe(socket);
    });
    upgraded.add(socket);
    const end = (): void => { up.destroy(); socket.destroy(); upgraded.delete(socket); };
    socket.on('close', end);
    up.on('close', end);
    socket.on('error', end);
    up.on('error', end);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  stub.url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return stub;
}
