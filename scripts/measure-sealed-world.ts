// The real World of the socket checks (criteria 15 and 16 of #534): the sealed inbox, a raw observer socket, and the
// shared client of the measured ref. It lives apart from the job's entry point so a harness can run it against a local
// Worker.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { lock, type Deps, type Inbox, type Options } from './measure-sealed-run.ts';
import type { World } from './measure-sealed-socket.ts';

export type ClientClass = new (c: { url: string; token: string; key: string }) => { stream(agent: string, on: (e: any) => void, signal: AbortSignal, transport: string, opts: object): Promise<void> };

/** The Client of the checked-out ref, from the path of its source. */
export async function loadClient(file: string): Promise<ClientClass> {
  const Client = ((await import(pathToFileURL(path.resolve(file)).href)) as { Client?: ClientClass }).Client;
  if (typeof Client !== 'function') throw new Error(`${file} exports no Client class`);
  return Client;
}

/** The real world of the socket checks: the sealed inbox, a raw observer socket, and the shared client of the ref. */
export function socketWorld(d: Deps, inbox: Inbox, o: Options, Client: ClientClass, idleMs = 15000): World {
  const { url, token } = inbox.endpoint();
  return {
    now: () => Date.now(),
    sleep: d.sleep,
    lock: () => lock(inbox, d, true, idleMs),
    mark: async (id) => { await inbox.call('GET', '/v1/info', undefined, undefined, id); },
    originSeen: async (name) => { const j = (await inbox.call('GET', `/v1/agents?q=${encodeURIComponent(name)}`)).json; const rows: unknown[] = Array.isArray(j) ? j : Array.isArray(j?.agents) ? j.agents : []; return rows.some((r) => JSON.stringify(r).includes(name)); },
    open: async () => { await inbox.call('POST', '/v1/key/open', { key: o.key }); },
    info: async () => ({ locked: (await inbox.call('GET', '/v1/info')).json?.locked === true }),
    postCard: async (id, agent, expiresAt) => { await inbox.call('POST', '/v1/cards', { id, agent, title: `Socket check ${id}`, text: 'generated', ...(expiresAt === undefined ? {} : { expiresAt }) }); },
    answer: async (id) => { await inbox.call('POST', `/v1/cards/${id}/answer`, { comment: 'generated answer' }); },
    card: async (id) => {
      const j = (await inbox.call('GET', `/v1/cards/${id}`)).json;
      const c = j?.card ?? j;
      return c ? { closedAt: c.closed?.at, expiresAt: c.expiresAt } : undefined;
    },
    observer: async () => {
      let n = 0;
      const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/v1/ws?agent=${encodeURIComponent('measure:observer')}`);
      await new Promise<void>((resolve, reject) => { ws.addEventListener('open', () => { ws.send(JSON.stringify({ type: 'auth', token })); resolve(); }); ws.addEventListener('error', () => reject(new Error('the observer socket did not open'))); });
      ws.addEventListener('message', (m) => { try { if (JSON.parse(String(m.data))?.type === 'locked') n++; } catch { /* not a frame */ } });
      return { lockedFrames: () => n, close: () => ws.close() };
    },
    attachClient: (onEvent) => {
      const stop = new AbortController();
      let ended = false;
      let step = 0;
      const client = new Client({ url, token, key: o.key });
      client.stream('measure:sock', onEvent, stop.signal, 'auto', { origin: () => ({ name: `measure-origin-${step}` }), originEveryMs: 500 }).then(() => { ended = !stop.signal.aborted; }, () => { ended = !stop.signal.aborted; });
      return { changeOrigin: () => { step++; return `measure-origin-${step}`; }, ended: () => ended, stop: () => stop.abort() };
    },
  };
}

