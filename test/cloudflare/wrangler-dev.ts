// What the tests that run the hosted build on `wrangler dev` share: where wrangler is, its environment, and a free port.
import net from 'node:net';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const WRANGLER = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler');
export const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' };

/** A port nothing listens on, for one wrangler dev. */
export const freePort = (): Promise<number> => new Promise((r) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); });
});

/** A request to an inbox at `base`, signed in with the bearer token, as a client sends it. */
export const bearer = (base: string, token: string) => (method: string, route: string, body?: unknown): Promise<Response> =>
  fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-your-attention': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
