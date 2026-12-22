// The Durable Object in Node, with stand-ins for the Workers runtime: storage,
// hibernatable sockets and alarms. "Hibernation" builds a new object on the same
// storage and sockets, as the runtime does when it wakes the object. A test file
// imports these, so the stand-ins live in one place.
import { DatabaseSync } from 'node:sqlite';
import type { RowKeys } from '../../src/cloudflare/row-seal.ts';
import { valuePlace } from '../../src/core/store-seal.ts';

/** Every stored page of summaries of a sealed inbox, opened with its keys: the ids the sealed value holds, and the ids
 * the readable part names as dropped. */
export function storedPages(db: DatabaseSync, keys: RowKeys, place: string): { held: string[]; dropped: string[] }[] {
  return (db.prepare("SELECT id, value FROM docs WHERE collection = 'summaries'").all() as { id: string; value: string }[]).map((r) => {
    const env = JSON.parse(r.value) as { sealed: string; readable: { dropped?: string[] } };
    const [, text] = JSON.parse(new TextDecoder().decode(keys.open(valuePlace(place, 'summaries', r.id), Buffer.from(env.sealed, 'base64')))) as [string, string];
    return { held: (JSON.parse(text) as [string, string][]).map(([id]) => id), dropped: env.readable.dropped ?? [] };
  });
}

/** The `sql` of a Durable Object's storage, over a SQLite database in memory. */
export function sqlOn(db: DatabaseSync = new DatabaseSync(':memory:'), read: (rows: number, query: string, bound: unknown[]) => void = () => {}) {
  return { exec: (q: string, ...b: unknown[]) => {
    const stmt = db.prepare(q);
    const rows = /^\s*select/i.test(q) ? stmt.all(...(b as never[])) as Record<string, unknown>[] : (stmt.run(...(b as never[])), []);
    read(rows.length, q, b);
    return { toArray: () => rows };
  } };
}

export class FakeSocket {
  sent: string[] = [];
  attachment: unknown;
  closed: number | undefined;
  /** How many times the object called close on this socket. */
  closes = 0;
  lastPong: Date | null = new Date();
  /** OPEN until the object closes the socket, then CLOSING, as a Workers WebSocket reports it. */
  get readyState(): number { return this.closed === undefined ? 1 : 2; }
  send(t: string) { this.sent.push(t); }
  close(code: number) { this.closed = code; this.closes++; }
  serializeAttachment(a: unknown) { this.attachment = structuredClone(a); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  events() { return this.sent.map((s) => JSON.parse(s) as { type: string; card?: { id: string } }); }
}

const g = globalThis as Record<string, unknown>;
g['WebSocketRequestResponsePair'] = class {};
g['WebSocketPair'] = class { 0 = new FakeSocket(); 1 = new FakeSocket(); };
// Node's Response refuses status 101, which a Worker uses to hand over a WebSocket.
/** Node's Response, which refuses nothing: a Worker's 101 is built on it, and a test's fake fetch answers with it. */
export const NodeResponse = Response;
g['Response'] = class extends NodeResponse {
  webSocket: unknown;
  constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
    super(body, init?.status === 101 ? { ...init, status: 200 } : init);
    this.webSocket = init?.webSocket;
  }
};

const { InboxObject } = await import('../../src/cloudflare/inbox-object.ts');

export type Obj = InstanceType<typeof InboxObject>;

/** A statement the storage raises on instead of running, as a failed storage call does. `sql` matches the statement,
 * `bound` names values it must bind, and `times` counts how many matching calls fail, all of them when absent. */
export interface Fault { sql: RegExp; bound?: unknown[]; times?: number }

/** One inbox's stand-in runtime. `db` is the object's SQLite database, which an operator holding the storage reads.
 * `extra` is read at each `make()`, so a test may change the environment before the next hibernation. With `listClosing`,
 * `getWebSockets()` keeps listing a socket the object closed, as the platform does until the client answers the close. */
export function runtime(extra: Record<string, unknown> = {}, opts: { listClosing?: boolean; faults?: Fault[] } = {}) {
  const db = new DatabaseSync(':memory:');
  const sockets: FakeSocket[] = [];
  const socketTags = new Map<FakeSocket, string[]>();
  const blobs = new Map<string, { bytes: Uint8Array; type: string }>();
  let alarm: number | undefined;
  /** The rows the object's SELECT statements returned, which is how much of its storage it read. */
  let rowsRead = 0;
  /** The rows of the `live` collection those statements returned. */
  let liveRead = 0;
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => { waits.push(p); },
    id: { toString: () => 'object-1' },
    storage: {
      // Like SqlStorage.exec: the statement runs at once, and the cursor holds its rows.
      // A fault raises before the statement runs, and the reader counts only statements that returned rows.
      sql: { exec: (q: string, ...b: unknown[]) => {
        // A regex with the `g` flag advances its lastIndex on every test, so the match uses a copy without it.
        const matches = (f: Fault) => new RegExp(f.sql.source, f.sql.flags.replace('g', '')).test(q);
        const fault = (opts.faults ?? []).find((f) => matches(f) && (f.bound ?? []).every((v) => b.includes(v)) && (f.times ?? 1) > 0);
        if (fault) { if (fault.times !== undefined) fault.times--; throw new Error('a storage call failed, for a test'); }
        return sqlOn(db, (n, query, bound) => { rowsRead += n; if (/\bdocs\b/.test(query) && bound.includes('live')) liveRead += n; }).exec(q, ...b);
      } },
      setAlarm: async (t: number) => { alarm = t; },
    },
    acceptWebSocket: (ws: FakeSocket, tags: string[] = []) => { sockets.push(ws); socketTags.set(ws, tags); },
    getTags: (ws: FakeSocket) => socketTags.get(ws) ?? [],
    getWebSockets: () => (opts.listClosing ? [...sockets] : sockets.filter((s) => s.closed === undefined)),
    setWebSocketAutoResponse: () => {},
    getWebSocketAutoResponseTimestamp: (ws: FakeSocket) => ws.lastPong,
  };
  const env = {
    FILES: {
      put: async (k: string, v: Uint8Array, o: { httpMetadata: { contentType: string } }) => { blobs.set(k, { bytes: v, type: o.httpMetadata.contentType }); },
      get: async (k: string) => { const b = blobs.get(k); return b ? { arrayBuffer: async () => b.bytes.slice().buffer, httpMetadata: { contentType: b.type } } : null; },
      // R2 answers later, so a delete nobody awaits leaves the file in place when the caller returns.
      delete: async (k: string) => { await new Promise((r) => setImmediate(r)); blobs.delete(k); },
      // One object a page, so a caller that follows the cursor is the only one that sees every object.
      list: async ({ prefix, cursor }: { prefix: string; cursor?: string }) => {
        const keys = [...blobs.keys()].filter((k) => k.startsWith(prefix)).sort();
        const at = cursor ? keys.indexOf(cursor) + 1 : 0;
        const objects = keys.slice(at, at + 1).map((key) => ({ key }));
        const more = at + 1 < keys.length;
        return { objects, truncated: more, ...(more ? { cursor: keys[at] } : {}) };
      },
    },
  };
  const make = () => new InboxObject(ctx as never, { ...env, ...extra } as never);
  // The platform clears an alarm when it fires, so `take` hands the moment over and leaves none set.
  const take = () => { const at = alarm; alarm = undefined; return at; };
  return { make, sockets, blobs, db, alarm: () => alarm, take, waits, rowsRead: () => rowsRead, liveRead: () => liveRead };
}

export async function call(obj: Obj, method: string, path: string, token?: string, body?: unknown) {
  return obj.fetch(new Request(`https://inbox${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) }));
}

/** Create the inbox and return its owner token. */
export async function init(obj: Obj): Promise<string> {
  return ((await (await call(obj, 'POST', '/_init', undefined, {})).json()) as { owner: string }).owner;
}

/** Open an agent socket, signed in with a header when `token` is given. */
export function openSocket(obj: Obj, query: string, token?: string): Promise<Response> {
  return obj.fetch(new Request(`https://inbox/v1/ws?${query}`, { headers: { upgrade: 'websocket', ...(token ? { authorization: `Bearer ${token}` } : {}) } }));
}

/** Wait until `find` answers, yielding to the event loop, and fail after about two seconds. The predicate may be async,
 * so a promise it returns is awaited before the loop decides. */
export async function until<T>(find: () => T | undefined | Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 2000; i++) {
    const found = await find();
    if (found !== undefined) return found;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('the inbox never sent what the test waited for');
}

/** A hosted inbox from before `POST /new` took the key: created unsealed, then woken by today's code. A hosted object
 * refuses such a creation now, so the first object runs in single mode, on the storage the second one opens. */
export async function olderHosted(extra: Record<string, unknown> = {}, body: unknown = {}) {
  const env: Record<string, unknown> = { ...extra, MODE: 'single' };
  const rt = runtime(env);
  const { owner } = (await (await call(rt.make(), 'POST', '/_init', undefined, body)).json()) as { owner: string };
  env.MODE = 'hosted';
  return { rt, obj: rt.make(), owner };
}
