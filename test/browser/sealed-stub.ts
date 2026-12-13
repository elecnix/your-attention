// A stand-in for the routes of a sealed hosted inbox, as the wire contract of #510 states them, in front of the test inbox
// of ./inbox.ts. Your own inbox is never sealed, so the page's half of #512 is tested against this until the hosted build
// serves the routes itself. It is the one place the specs reach the contract: the switch to the real server is here.
//
//   POST /v1/key {"key"}       owner, on an inbox that is not sealed: seals it and answers 204. A sealed inbox answers 409.
//   POST /v1/key/open {"key"}  any role: 204, or 403 for a key that is not this inbox's.
//   locked                     a route that needs content answers 428 {"need":"key"}. A page socket stays open, and the
//                              inbox sends it {"type":"locked"} once.
//   GET /v1/info               gains "sealed" and "locked".
import type { BrowserContext, Page, Request, WebSocketRoute } from '@playwright/test';

/** Routes that need no content, which a locked inbox still answers. */
const OPEN_ROUTES = /\/v1\/(info|login|key|key\/open)$/;

export interface SealedStub {
  /** Whether the inbox holds its key in memory: a locked one answers 428 until a client opens it. */
  sealed: boolean;
  locked: boolean;
  /** The key the inbox was sealed with, as a client sent it. */
  key: string | null;
  /** Every POST /v1/key and /v1/key/open the pages sent, with the key they carried. */
  keyCalls: { path: string; key: string }[];
  /** Every request the pages made, with its URL and body, so a spec checks where the key went. */
  requests: { url: string; body: string | null }[];
  /** The body of each answer the pages sent. */
  answers: { card: string; body: Record<string, unknown> }[];
  /** Route a page or a browser context through the stand-in. */
  install(target: Page | BrowserContext): Promise<void>;
  /** The most opens in flight at one moment, so a spec sees that two causes of an open share one request. */
  maxOpensInFlight: number;
  /** How long each open takes to answer, so the causes of an open can overlap. */
  openDelay: number;
  /** How many page sockets the pages opened, so a spec sees that a lock reconnects nothing. */
  sockets: number;
  /** The inbox falls asleep and wakes without its key: it keeps every page socket and sends each one the locked frame.
   * With `frame: false` it sends none, so the page meets the lock only on its next call, as a 428. */
  lock(opts?: { frame?: boolean }): void;
  /** The connection drops, as a network change or a restart drops it: every page socket closes. */
  disconnect(): void;
}

export function sealedStub(opts: { sealed?: boolean; key?: string } = {}): SealedStub {
  const sockets = new Set<WebSocketRoute>();
  let inFlight = 0;
  const stub: SealedStub = {
    sealed: !!opts.sealed,
    locked: !!opts.sealed,
    key: opts.key ?? null,
    keyCalls: [],
    requests: [],
    answers: [],
    sockets: 0,
    maxOpensInFlight: 0,
    openDelay: 0,
    async install(target) {
      target.on('request', (r: Request) => { stub.requests.push({ url: r.url(), body: r.postData() }); });
      await target.route(/\/v1\//, async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const path = url.pathname;
        const method = req.method();
        const body = () => { try { return JSON.parse(req.postData() || '{}') as Record<string, unknown>; } catch { return {}; } };
        const json = (status: number, value?: unknown) => route.fulfill({ status, contentType: 'application/json', body: value === undefined ? '' : JSON.stringify(value) });
        if (method === 'POST' && path.endsWith('/v1/key')) {
          const key = String(body()['key'] ?? '');
          stub.keyCalls.push({ path: '/v1/key', key });
          if (stub.sealed) return json(409, { error: 'this inbox is sealed already' });
          if (!/^[A-Za-z0-9_-]{43}$/.test(key)) return json(400, { error: 'key: 43 characters of base64url' });
          Object.assign(stub, { sealed: true, locked: false, key });
          return json(204);
        }
        if (method === 'POST' && path.endsWith('/v1/key/open')) {
          const key = String(body()['key'] ?? '');
          stub.keyCalls.push({ path: '/v1/key/open', key });
          inFlight++;
          stub.maxOpensInFlight = Math.max(stub.maxOpensInFlight, inFlight);
          if (stub.openDelay) await new Promise((r) => setTimeout(r, stub.openDelay));
          inFlight--;
          if (!stub.sealed || key !== stub.key) return json(403, { error: 'not this inbox\'s key' });
          stub.locked = false;
          return json(204);
        }
        if (method === 'GET' && path.endsWith('/v1/info')) {
          const res = await route.fetch();
          return json(res.status(), { ...(await res.json()), sealed: stub.sealed, locked: stub.locked });
        }
        if (stub.sealed && stub.locked && !OPEN_ROUTES.test(path)) return json(428, { need: 'key' });
        const answer = /\/v1\/cards\/([^/]+)\/answer$/.exec(path);
        if (method === 'POST' && answer) {
          const sent = body();
          stub.answers.push({ card: decodeURIComponent(answer[1] ?? ''), body: sent });
        }
        return route.continue();
      });
      await target.routeWebSocket(/\/v1\/ws/, (ws) => {
        stub.sockets++;
        // Playwright forwards frames both ways after connectToServer(), unless onMessage replaces that default. An
        // onClose handler does replace the default closure forwarding, so each side closes the other here.
        const server = ws.connectToServer();
        sockets.add(ws);
        let shut = false;
        const shutBoth = () => {
          if (shut) return;
          shut = true;
          sockets.delete(ws);
          void server.close();
          void ws.close();
        };
        ws.onClose(shutBoth);
        server.onClose(shutBoth);
      });
    },
    lock(opts = {}) {
      if (!stub.sealed) return;
      stub.locked = true;
      if (opts.frame !== false) for (const ws of sockets) ws.send(JSON.stringify({ type: 'locked' }));
    },
    disconnect() {
      for (const ws of sockets) void ws.close({ code: 1006, reason: 'gone' });
      sockets.clear();
    },
  };
  return stub;
}
