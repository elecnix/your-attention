// The Durable Object in Node, with stand-ins for the Workers runtime: storage,
// hibernatable sockets and alarms. "Hibernation" builds a new object on the same
// storage and sockets, as the runtime does when it wakes the object.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

class FakeSocket {
  sent: string[] = [];
  attachment: unknown;
  closed: number | undefined;
  lastPong: Date | null = new Date();
  send(t: string) { this.sent.push(t); }
  close(code: number) { this.closed = code; }
  serializeAttachment(a: unknown) { this.attachment = structuredClone(a); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  events() { return this.sent.map((s) => JSON.parse(s) as { type: string; card?: { id: string } }); }
}

const g = globalThis as Record<string, unknown>;
g['WebSocketRequestResponsePair'] = class {};
g['WebSocketPair'] = class { 0 = new FakeSocket(); 1 = new FakeSocket(); };
// Node's Response refuses status 101, which a Worker uses to hand over a WebSocket.
const NodeResponse = Response;
g['Response'] = class extends NodeResponse {
  webSocket: unknown;
  constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
    super(body, init?.status === 101 ? { ...init, status: 200 } : init);
    this.webSocket = init?.webSocket;
  }
};

const { InboxObject, RegistryObject, uploadLimit } = await import('../../src/cloudflare/inbox-object.ts');
const { PURGE_AFTER_MS } = await import('../../src/core/inbox.ts');
const webpush = await import('../../src/core/webpush.ts');

function runtime(extra: Record<string, unknown> = {}) {
  const db = new DatabaseSync(':memory:');
  const sockets: FakeSocket[] = [];
  const socketTags = new Map<FakeSocket, string[]>();
  const blobs = new Map<string, { bytes: Uint8Array; type: string }>();
  let alarm: number | undefined;
  const waits: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => { waits.push(p); },
    id: { toString: () => 'object-1' },
    storage: {
      // Like SqlStorage.exec: the statement runs at once, and the cursor holds its rows.
      sql: { exec: (q: string, ...b: unknown[]) => {
        const stmt = db.prepare(q);
        const rows = /^\s*select/i.test(q) ? stmt.all(...(b as never[])) as Record<string, unknown>[] : (stmt.run(...(b as never[])), []);
        return { toArray: () => rows };
      } },
      setAlarm: async (t: number) => { alarm = t; },
    },
    acceptWebSocket: (ws: FakeSocket, tags: string[] = []) => { sockets.push(ws); socketTags.set(ws, tags); },
    getTags: (ws: FakeSocket) => socketTags.get(ws) ?? [],
    getWebSockets: () => sockets.filter((s) => s.closed === undefined),
    setWebSocketAutoResponse: () => {},
    getWebSocketAutoResponseTimestamp: (ws: FakeSocket) => ws.lastPong,
  };
  const env = {
    FILES: {
      put: async (k: string, v: Uint8Array, o: { httpMetadata: { contentType: string } }) => { blobs.set(k, { bytes: v, type: o.httpMetadata.contentType }); },
      get: async (k: string) => { const b = blobs.get(k); return b ? { arrayBuffer: async () => b.bytes.slice().buffer, httpMetadata: { contentType: b.type } } : null; },
      // R2 answers later, so a delete nobody awaits leaves the file in place when the caller returns.
      delete: async (k: string) => { await new Promise((r) => setImmediate(r)); blobs.delete(k); },
    },
  };
  const make = () => new InboxObject(ctx as never, { ...env, ...extra } as never);
  return { make, sockets, blobs, alarm: () => alarm, waits };
}

async function call(obj: InstanceType<typeof InboxObject>, method: string, path: string, token?: string, body?: unknown) {
  return obj.fetch(new Request(`https://inbox${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) }));
}

/** Create the inbox and return its owner token. */
async function init(obj: InstanceType<typeof InboxObject>): Promise<string> {
  return ((await (await call(obj, 'POST', '/_init', undefined, {})).json()) as { owner: string }).owner;
}

/** Open an agent socket, signed in with a header when `token` is given. */
function openSocket(obj: InstanceType<typeof InboxObject>, query: string, token?: string): Promise<Response> {
  return obj.fetch(new Request(`https://inbox/v1/ws?${query}`, { headers: { upgrade: 'websocket', ...(token ? { authorization: `Bearer ${token}` } : {}) } }));
}

/** A new inbox with one agent socket open, signed in with a header unless `signedIn` is false. */
async function oneSocket(query: string, signedIn = true) {
  const rt = runtime();
  const obj = rt.make();
  const owner = await init(obj);
  await openSocket(obj, query, signedIn ? owner : undefined);
  return { rt, obj, owner, server: rt.sockets[0]! as FakeSocket & { lastPong: Date | null } };
}

const MINUTE = 60_000;

/** Set a socket's heartbeat clock, then run the alarm that reads it. */
async function alarmAfter(obj: InstanceType<typeof InboxObject>, server: FakeSocket, lastPong: Date | null, openedMsAgo: number): Promise<void> {
  server.lastPong = lastPong;
  (server.attachment as { connectedAt: number }).connectedAt = Date.now() - openedMsAgo;
  await obj.alarm();
}

describe('the inbox Durable Object', () => {
  it('names the version its bundled package declares and the commit its deploy set', async () => {
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    const commit = 'a'.repeat(40);
    const info = (await (await call(runtime({ COMMIT: commit }).make(), 'GET', '/v1/info')).json()) as { version?: unknown; commit?: unknown };
    assert.equal(info.version, version, `the hosted inbox answered version ${String(info.version)}, but package.json declares ${version}`);
    assert.equal(info.commit, commit, `the hosted inbox answered commit ${String(info.commit)}, but its deploy set ${commit}`);
  });

  it('shows at most SHOWN_CARDS_LIMIT cards, so the state fits its CPU time', async () => {
    const rt = runtime({ SHOWN_CARDS_LIMIT: '2' });
    const obj = rt.make();
    const owner = await init(obj);
    for (const id of ['c1', 'c2']) assert.equal((await call(obj, 'POST', '/v1/cards', owner, { id, agent: 's', title: id })).status, 201);
    assert.equal((await call(obj, 'POST', '/v1/cards', owner, { id: 'c3', agent: 's', title: 'c3' })).status, 507);
  });

  it('refuses a PIN key it cannot check before it creates the owner token', async () => {
    const rt = runtime();
    const obj = rt.make();
    const res = await call(obj, 'POST', '/_init', undefined, { pin: { key: 'x', salt: 'y', iterations: 1 } });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /^pin: key must be/);
    assert.equal(obj['inbox'].listTokens().length, 0, 'no owner token without an inbox to sign in to');
  });

  for (const signIn of ['a header', 'its first frame'] as const) {
    it(`keeps the origin a socket reports on its presence row, signed in with ${signIn}`, async () => {
      const rt = runtime();
      let obj = rt.make();
      const owner = await init(obj);
      const origin = { harness: 'pi', session: 's1', name: 'Rename the retry flag', host: 'laptop', herdrPane: 'w7:p2' };
      const query = `agent=s1&origin=${encodeURIComponent(JSON.stringify(origin))}`;
      const signedInWithHeader = signIn === 'a header';
      await openSocket(obj, query, signedInWithHeader ? owner : undefined);
      if (!signedInWithHeader) await obj.webSocketMessage(rt.sockets[0]! as never, JSON.stringify({ type: 'auth', token: owner }));
      const state = (await (await call(obj, 'GET', '/v1/state', owner)).json()) as { presence: Record<string, { online: boolean; origin?: unknown }> };
      assert.equal(state.presence['s1']?.online, true, 'the socket opened');
      assert.deepEqual(state.presence['s1']?.origin, origin);
      // The socket attachment is what a wake rebuilds the connection from, so hibernation keeps the row as it was.
      obj = rt.make();
      await obj.webSocketMessage(rt.sockets[0]! as never, '{"type":"ping"}');
      const woken = (await (await call(obj, 'GET', '/v1/state', owner)).json()) as { presence: Record<string, { origin?: unknown }> };
      assert.deepEqual(woken.presence['s1']?.origin, origin, 'the origin survives a wake');
    });
  }

  it('keeps the name a renamed session reports after it connected, across a wake', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    await openSocket(obj, `agent=s1&origin=${encodeURIComponent(JSON.stringify({ harness: 'claude-code', session: 's1', name: 'Cross-platform agent card review tools' }))}`, owner);
    const renamed = { harness: 'claude-code', session: 's1', name: 'your-attention orchestrator' };
    await obj.webSocketMessage(rt.sockets[0]! as never, JSON.stringify({ type: 'origin', origin: renamed }));
    const state = (await (await call(obj, 'GET', '/v1/state', owner)).json()) as { presence: Record<string, { origin?: unknown }> };
    assert.deepEqual(state.presence['s1']?.origin, renamed);
    // A wake rebuilds the connection from the socket's attachment, which must hold the new name, not the one in its address.
    obj = rt.make();
    await obj.webSocketMessage(rt.sockets[0]! as never, '{"type":"ping"}');
    const woken = (await (await call(obj, 'GET', '/v1/state', owner)).json()) as { presence: Record<string, { origin?: unknown }> };
    assert.deepEqual(woken.presence['s1']?.origin, renamed, 'the new name survives a wake');
  });

  it('keeps answering agents across hibernation', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    assert.equal((await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 's1', title: 'Across hibernation?' })).status, 201);
    const ws = (await openSocket(obj, 'agent=s1', owner)) as Response & { webSocket: FakeSocket };
    assert.ok(ws.webSocket);
    const server = rt.sockets[0]!;
    assert.equal(server.events()[0]?.type, 'hello');

    obj = rt.make(); // hibernation: memory is gone, the socket and storage remain
    const state = (await (await call(obj, 'GET', '/v1/state', owner)).json()) as { presence: Record<string, { online: boolean }> };
    assert.equal(state.presence['s1']?.online, true, 'presence survives hibernation');
    await call(obj, 'POST', '/v1/cards/c1/answer', owner, { comment: 'after waking' });
    const answer = server.events().find((e) => e.type === 'answer');
    assert.equal(answer?.card?.id, 'c1');
    assert.ok(rt.alarm(), 'an open socket keeps a heartbeat alarm set');
  });

  it('keeps a socket that authenticated in its first frame authenticated after waking', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    await openSocket(obj, 'agent=s2');
    const server = rt.sockets[0]!;
    await obj.webSocketMessage(server as never, JSON.stringify({ type: 'auth', token: owner }));
    await call(obj, 'POST', '/v1/cards', owner, { id: 'c2', agent: 's2', title: 'q' });
    obj = rt.make();
    await call(obj, 'POST', '/v1/cards/c2/answer', owner, {});
    assert.ok(server.events().some((e) => e.type === 'answer'));
  });

  it('sends each socket one hello, however often the object wakes for its heartbeat alarm', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    // One socket signs in with a header, the other in its first frame, as the CLI does.
    await openSocket(obj, 'agent=w1&instance=i1', owner);
    await openSocket(obj, 'agent=w2&instance=i2');
    const [header, frame] = [rt.sockets[0]!, rt.sockets[1]!];
    await obj.webSocketMessage(frame as never, JSON.stringify({ type: 'auth', token: owner }));
    const hellos = (s: FakeSocket) => s.events().filter((e) => e.type === 'hello').length;
    assert.equal(hellos(header), 1);
    assert.equal(hellos(frame), 1);
    // The alarm wakes a hibernated object to check heartbeats while sockets are open; the sockets stay the same.
    for (let i = 0; i < 3; i++) {
      obj = rt.make();
      await obj.alarm();
    }
    obj = rt.make();
    await obj.webSocketMessage(frame as never, JSON.stringify({ type: 'ping' }));
    assert.equal(hellos(header), 1, 'a wake is not a reconnect, so it sends no hello');
    assert.equal(hellos(frame), 1, 'a wake is not a reconnect, so it sends no hello');
    assert.equal(header.closed, undefined);
    assert.equal(frame.closed, undefined);
    // The sockets still carry answers after the wakes.
    await call(obj, 'POST', '/v1/cards', owner, { id: 'w', agent: 'w2', title: 'still there?' });
    await call(obj, 'POST', '/v1/cards/w/answer', owner, {});
    assert.equal(frame.events().filter((e) => e.type === 'answer').length, 1);
    // A new socket for the same agent is a real connection, so it gets its hello.
    await openSocket(obj, 'agent=w1&instance=i1', owner);
    assert.equal(hellos(rt.sockets[2]!), 1);
  });

  it('closes a socket that never pinged, counting from when it opened', async () => {
    const { obj, server } = await oneSocket('agent=quiet');
    await alarmAfter(obj, server, null, 5 * MINUTE);
    assert.equal(server.closed, 1001);
  });

  it('keeps a socket that last answered a heartbeat under five minutes ago', async () => {
    const { obj, server } = await oneSocket('agent=slow');
    await alarmAfter(obj, server, new Date(Date.now() - 4 * MINUTE), 10 * MINUTE);
    assert.equal(server.closed, undefined);
  });

  it('wakes for a heartbeat check when the oldest socket would go five minutes without a pong, not every 30 seconds', async () => {
    const { rt, obj, server } = await oneSocket('agent=steady');
    const before = Date.now();
    await alarmAfter(obj, server, new Date(before - MINUTE), 10 * MINUTE);
    const at = rt.alarm()!;
    assert.ok(at >= before + 4 * MINUTE - 1000 && at <= Date.now() + 4 * MINUTE, `the alarm is set for ${at - before} ms from now`);
    // A message pushes no heartbeat check later than the socket's own deadline.
    await obj.webSocketMessage(server as never, '{"type":"ack","card":"none"}');
    assert.ok(rt.alarm()! <= at);
  });

  it('closes a socket that stopped answering heartbeats, and the agent goes offline', async () => {
    const { obj, owner, server } = await oneSocket('agent=s3');
    await alarmAfter(obj, server, new Date(Date.now() - 5 * MINUTE), 0);
    assert.equal(server.closed, 1001);
    await new Promise((r) => setTimeout(r, 2100));
    await obj.alarm();
    const state = (await (await call(obj, 'GET', '/v1/state', owner)).json()) as { presence: Record<string, { online: boolean }> };
    assert.equal(state.presence['s3']?.online, false);
  });

  it('keeps a socket that pings on time while the object is awake, though the platform clock stands still', async () => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const { rt, obj, server } = await oneSocket('agent=awake');
      // No auto-response pong moves the platform clock, as when the object stays awake and answers each ping itself.
      server.lastPong = new Date(now);
      // Eighteen pings, twenty seconds apart, as the client sends them, and the object answers every one.
      for (let i = 0; i < 18; i++) {
        now += 20_000;
        await obj.webSocketMessage(server as never, '{"type":"ping"}');
        assert.equal(server.sent.at(-1), '{"type":"pong"}', 'the object answered the ping');
      }
      // The object's clock lives in the socket attachment, so it survives the hibernation the object goes back to.
      await rt.make().alarm();
      assert.equal(server.closed, undefined, 'five minutes after it opened, the pinging socket stays open');
    } finally {
      Date.now = realNow;
    }
  });

  it('closes a socket that went silent, five minutes after the ping the object answered itself', async () => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      const { obj, server } = await oneSocket('agent=then-silent');
      server.lastPong = new Date(now);
      now += 20_000;
      await obj.webSocketMessage(server as never, '{"type":"ping"}');
      now += 5 * MINUTE;
      await obj.alarm();
      assert.equal(server.closed, 1001);
    } finally {
      Date.now = realNow;
    }
  });

  it('closes an unsigned socket at its 10-second limit, whatever either heartbeat clock reads', async () => {
    const rt = runtime();
    const obj = rt.make();
    await init(obj);
    await openSocket(obj, 'agent=lurker');
    const server = rt.sockets[0]!;
    // Both clocks read as if the socket had just proved it was alive.
    server.lastPong = new Date();
    server.serializeAttachment({ ...(server.attachment as object), lastPing: Date.now() });
    await alarmAfter(obj, server, server.lastPong, 11_000);
    assert.equal(server.closed, 1001);
  });

  it('logs the socket, the deadline, the time, the clock and both readings when it closes a silent socket', async () => {
    const realNow = Date.now;
    const realLog = console.log;
    let now = realNow();
    const logs: string[] = [];
    console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')); };
    Date.now = () => now;
    try {
      const { obj, server, owner } = await oneSocket('agent=gone');
      server.lastPong = new Date(now);
      now += 5 * MINUTE + 1_000;
      await obj.alarm();
      assert.equal(server.closed, 1001);
      const entries = logs.flatMap((l) => {
        try { return [JSON.parse(l) as Record<string, unknown>]; } catch { return []; }
      });
      const line = entries.find((e) => e['event'] === 'socket-close');
      assert.ok(line, 'the close writes one structured line');
      assert.equal(line['agent'], 'gone');
      assert.equal(line['clock'], 'pong', 'the platform clock set the deadline');
      assert.equal(line['deadline'], server.lastPong.getTime() + 5 * MINUTE);
      assert.equal(line['now'], now);
      assert.equal(line['pong'], server.lastPong.getTime());
      assert.equal(line['ping'], null);
      assert.ok(!JSON.stringify(line).includes(owner), 'no token in the log');
    } finally {
      console.log = realLog;
      Date.now = realNow;
    }
  });

  it('keeps file bytes in R2 under the inbox prefix', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    const src = `data:text/markdown;base64,${Buffer.from('# Hello').toString('base64')}`;
    const card = (await (await call(obj, 'POST', '/v1/cards', owner, { id: 'f1', agent: 's1', title: 'q', attachments: [{ src, name: 'hello.md' }] })).json()) as { attachments: { id: string }[] };
    assert.ok([...rt.blobs.keys()][0]?.startsWith('object-1/'));
    const res = await call(obj, 'GET', `/v1/attachments/${card.attachments[0]!.id}`, owner);
    assert.equal(await res.text(), '# Hello');
  });

  it('wakes for the purge with no socket open, and deletes the files of the card from R2 before the alarm returns', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    const src = `data:text/markdown;base64,${Buffer.from('# Hello').toString('base64')}`;
    await call(obj, 'POST', '/v1/cards', owner, { id: 'f1', agent: 's1', title: 'q', attachments: [{ src, name: 'hello.md' }] });
    assert.equal(rt.alarm(), Date.now() + PURGE_AFTER_MS);
    assert.equal(rt.blobs.size, 1);
    t.mock.timers.tick(PURGE_AFTER_MS);
    await obj.alarm();
    assert.equal(rt.blobs.size, 0);
    assert.equal((await call(obj, 'GET', '/v1/cards/f1', owner)).status, 404);
  });

  it('retries an answer webhook from its alarm, after hibernation', async () => {
    const realFetch = globalThis.fetch;
    const realNow = Date.now;
    const sent: string[] = [];
    let status = 503;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => { sent.push(String(init?.body)); return new NodeResponse(null, { status }); }) as typeof fetch;
    try {
      const rt = runtime();
      let obj = rt.make();
      const owner = await init(obj);
      const created = (await (await call(obj, 'POST', '/v1/cards', owner, {
        agent: 'bot', kind: 'system', title: 'Subscribe', system: { type: 'subscribe', webhook: { url: 'https://example.com/hook' } },
      })).json()) as { card: { id: string } };
      await call(obj, 'POST', `/v1/cards/${created.card.id}/answer`, owner, { values: { choice: 'approve' } });
      await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 'bot', title: 'Ship it?' });
      await call(obj, 'POST', '/v1/cards/c1/answer', owner, { comment: 'yes' });
      await Promise.all(rt.waits);
      assert.equal(sent.length, 1);
      // The failed call moved the alarm to its first retry, five seconds on.
      const retry = rt.alarm();
      assert.ok(retry !== undefined && retry - Date.now() <= 5000 && retry - Date.now() > 4000, `alarm in ${retry === undefined ? 'never' : retry - Date.now()} ms`);
      status = 200;
      // Hibernation: the waiting call is in storage. The object reads the clock it wakes with.
      Date.now = () => retry + 1;
      obj = rt.make();
      await obj.alarm();
      assert.equal(sent.length, 2);
      assert.equal((JSON.parse(sent[1]!) as { id: string }).id, (JSON.parse(sent[0]!) as { id: string }).id);
      const state = (await (await call(obj, 'GET', '/v1/state', owner)).json()) as { states: Record<string, string> };
      assert.equal(state.states['c1'], 'read');
    } finally {
      globalThis.fetch = realFetch;
      Date.now = realNow;
    }
  });
});

describe('the upload limit setting', () => {
  it('reads a byte count, means no limit when unset, and blocks uploads when it is not a number', () => {
    assert.equal(uploadLimit('104857600'), 104857600);
    assert.equal(uploadLimit(undefined), undefined);
    assert.equal(uploadLimit(''), undefined);
    assert.equal(uploadLimit('0'), 0);
    assert.equal(uploadLimit('100MB'), 0);
    assert.equal(uploadLimit('-5'), 0);
  });
});

describe('the owner token from the deployment', () => {
  it('answers 500 with the reason when the OWNER_TOKEN secret is not a token', async () => {
    const res = await call(runtime().make(), 'POST', '/_init', undefined, { ownerToken: 'a'.repeat(64) });
    assert.equal(res.status, 500);
    assert.match(((await res.json()) as { error: string }).error, /OWNER_TOKEN.*12 hex digits/);
  });
});

describe('sockets that cost the inbox', () => {
  it('closes a socket that answers pings but never signs in', async () => {
    const { obj, server } = await oneSocket('agent=lurker', false);
    await alarmAfter(obj, server, new Date(), 11_000);
    assert.equal(server.closed, 1001);
  });

  it('wakes 10 seconds after an unsigned socket opens to close it, and not for it once it signs in', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    const before = Date.now();
    await openSocket(obj, 'agent=late');
    const server = rt.sockets[0]!;
    const opened = (server.attachment as { connectedAt: number }).connectedAt;
    assert.equal(rt.alarm(), opened + 10_000, 'the deadline comes from the time the socket opened');
    // The alarm fires on time, so it closes the socket at exactly 10 seconds.
    await alarmAfter(obj, server, new Date(), 10_000);
    assert.equal(server.closed, 1001);

    await openSocket(obj, 'agent=signs-in');
    const signed = rt.sockets[1]!;
    await obj.webSocketMessage(signed as never, JSON.stringify({ type: 'auth', token: owner }));
    assert.ok(rt.alarm()! >= before + 4 * MINUTE, 'a signed-in socket waits for its heartbeat deadline');
  });

  it('closes a socket that sends more frames than its budget', async () => {
    const { obj, server } = await oneSocket('agent=chatty');
    for (let i = 0; i < 130 && server.closed === undefined; i++) await obj.webSocketMessage(server as never, '{"type":"ack","card":"none"}');
    assert.equal(server.closed, 4429);
  });

  it('carries page events to the owner page over a socket, and refuses other tokens', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    const refused = await openSocket(obj, 'page=1');
    assert.equal(refused.status, 401);
    await obj.fetch(new Request('https://inbox/v1/ws?page=1&viewer=tab-1', { headers: { upgrade: 'websocket', cookie: `ya_token=${encodeURIComponent(owner)}` } }));
    assert.equal(rt.sockets.length, 1, 'the owner cookie opens the page socket');
    const page = rt.sockets[0]!;
    await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 's1', title: 'Seen on the page?' });
    assert.ok(page.sent.some((t: string) => JSON.parse(t).type === 'change'));
  });

  it('carries page events to an owner watcher that signs in with a header and sends no page id', async () => {
    // `your-attention watch --role owner` follows the page socket this way, so a script is not counted as a page.
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    await openSocket(obj, 'page=1', owner);
    assert.equal(rt.sockets.length, 1, 'the owner token in the header opens the page socket');
    await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 's1', title: 'Seen by the watcher?' });
    assert.ok(rt.sockets[0]!.sent.some((t: string) => JSON.parse(t).type === 'change' && JSON.parse(t).card === 'c1'));
    const person = (await (await call(obj, 'GET', '/v1/person', owner)).json()) as { pages: number };
    assert.equal(person.pages, 0);
  });

  it('refuses a newcomer over the agents budget and closes nothing that was open', async () => {
    // Eviction was the first attempt, and it is a denial of service: closing an active socket takes the link away
    // from a session that did nothing wrong. A refused newcomer only retries, and what it missed is in storage.
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    for (let i = 0; i < 512; i++) await openSocket(obj, `agent=a${i}`, owner);
    const res = await openSocket(obj, 'agent=late', owner);
    assert.equal(res.status, 503, 'the newcomer is refused');
    assert.equal(rt.sockets.filter((s) => s.closed !== undefined).length, 0, 'no open socket was closed');
    assert.equal(rt.sockets.filter((s) => s.closed === undefined).length, 512, 'every open socket is still open');
  });

  it('keeps a socket for the page however many agents are open', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    for (let i = 0; i < 512; i++) await openSocket(obj, `agent=a${i}`, owner);
    const res = await openSocket(obj, 'page=1&viewer=v-test', owner);
    assert.equal(res.status, 200, 'the page has a budget of its own');
    assert.equal(rt.sockets.filter((s) => s.closed === undefined).length, 513);
  });

  it('serves no event stream, since an open request keeps the object awake', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    assert.equal((await call(obj, 'GET', '/v1/events', owner)).status, 410);
  });
});

describe('triage feedback on a hosted inbox', () => {
  it('keeps the pushback and the agent\'s feedback in Durable Object storage, across hibernation', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    // The hosted inbox serves no extension stream, so the test connects one to the inbox inside the object.
    const core = (obj as unknown as { inbox: import('../../src/core/inbox.ts').Inbox }).inbox;
    const agent = (await core.createToken('agent', 'agent')).secret;
    const ext = (await core.createToken('triage', 'extension')).token.id;
    const calls: { id: string }[] = [];
    core.connectExtension({ token: ext, role: 'extension' }, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as { id: string }));
    assert.equal((await call(obj, 'POST', '/v1/cards', agent, { id: 'c1', agent: 's1', title: 'Ship it?' })).status, 201);
    core.hookVerdict({ token: ext, role: 'extension' }, calls[0]!.id, 'return', 'The card states no goal.');
    assert.equal((await call(obj, 'POST', '/v1/cards/c1/triage-feedback', agent, { verdict: 'disagree', comment: 'The title is the goal.' })).status, 200);

    obj = rt.make(); // hibernation: memory is gone, storage remains
    const { card } = (await (await call(obj, 'GET', '/v1/cards/c1', owner)).json()) as { card: { pushback: { by: string; reason: string; feedback: { verdict: string; comment: string } }[] } };
    assert.deepEqual(card.pushback.map((p) => [p.by, p.reason, p.feedback.verdict, p.feedback.comment]), [['triage', 'The card states no goal.', 'disagree', 'The title is the goal.']]);
    const found = (await (await call(obj, 'GET', '/v1/search?format=page&triage_feedback=disagree', agent)).json()) as { results: { card: { id: string } }[] };
    assert.deepEqual(found.results.map((r) => r.card.id), ['c1']);
    const exported = (await (await call(obj, 'GET', '/v1/triage-feedback', owner)).json()) as { records: { card: string; outcome: string }[] };
    assert.deepEqual(exported.records.map((r) => [r.card, r.outcome]), [['c1', 'returned']]);
    assert.equal((await call(obj, 'GET', '/v1/triage-feedback', agent)).status, 403);
  });
});

describe('fixes from the review of the limits', () => {
  it('answers 401 to a page socket with a malformed cookie', async () => {
    const obj = runtime().make();
    const res = await obj.fetch(new Request('https://inbox/v1/ws?page=1', { headers: { upgrade: 'websocket', cookie: 'ya_token=%' } }));
    assert.equal(res.status, 401);
  });

  it('counts storage the way SQLite measures it, so rewrites with emoji do not inflate it', async () => {
    const { DurableSqlStorage } = await import('../../src/cloudflare/storage.ts');
    const db = new DatabaseSync(':memory:');
    const sql = { exec: (q: string, ...b: unknown[]) => {
      const stmt = db.prepare(q);
      const rows = /^\s*select/i.test(q) ? stmt.all(...(b as never[])) as Record<string, unknown>[] : (stmt.run(...(b as never[])), []);
      return { toArray: () => rows };
    } };
    const store = new DurableSqlStorage(sql);
    const start = store.bytes();
    for (let i = 0; i < 50; i++) { store.put('cards', 'c1', { text: '🙂'.repeat(100) }); store.index('c1', '🙂'.repeat(100)); }
    const fresh = new DurableSqlStorage(sql);
    assert.equal(store.bytes(), fresh.bytes());
    assert.ok(store.bytes() - start < 1000);
  });
});

describe('usage counts of a hosted inbox', () => {
  // The object reads the clock it got when it was built, so the test moves that clock.
  const realNow = Date.now;
  let offset = 0;
  const DAY = 24 * 60 * 60 * 1000;

  function hosted(opts: { telemetry?: boolean } = {}) {
    const points: { indexes: string[]; blobs: string[]; doubles: number[] }[] = [];
    const rt = runtime({ MODE: 'hosted', ...(opts.telemetry === false ? {} : { TELEMETRY: { writeDataPoint: (p: never) => { points.push(p); } } }) });
    return { rt, points };
  }

  it('writes each finished day to Analytics Engine with the invite id, and has no off switch', async () => {
    Date.now = () => realNow() + offset;
    try {
      const { rt, points } = hosted();
      const obj = rt.make();
      const { owner } = (await (await call(obj, 'POST', '/_init', undefined, { usage: { invite: '0123456789abcdef' } })).json()) as { owner: string };
      await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 'private-agent', title: 'A private question' });
      const status = (await (await call(obj, 'GET', '/v1/telemetry', owner)).json()) as { source: string; enabled: boolean; alwaysOn: boolean; notice: boolean; invite: string };
      assert.deepEqual([status.source, status.enabled, status.alwaysOn, status.notice, status.invite], ['hosted', true, true, true, '0123456789abcdef'], 'the page tells the person once');
      assert.equal((await call(obj, 'PUT', '/v1/telemetry', owner, { enabled: false })).status, 400);
      assert.equal(points.length, 0, 'today is not finished');
      offset += DAY;
      await obj.alarm();
      assert.equal(points.length, 1, 'a hosted inbox sends whether or not the page has shown the notice yet');
      assert.deepEqual(points[0]?.indexes, ['0123456789abcdef']);
      assert.equal(points[0]?.blobs[0], 'hosted');
      assert.equal(points[0]?.doubles[0], 1, 'one card');
      assert.doesNotMatch(JSON.stringify(points), /private|"c1"/);
      offset += DAY;
      await obj.alarm();
      assert.equal(points.length, 1, 'a day without activity sends no report');
    } finally {
      Date.now = realNow;
      offset = 0;
    }
  });

  it('keeps counting in an inbox created before the counts had no off switch', async () => {
    Date.now = () => realNow() + offset;
    try {
      const { rt, points } = hosted();
      const obj = rt.make();
      const { owner } = (await (await call(obj, 'POST', '/_init', undefined, { usage: { invite: '0123456789abcdef', enabled: false } })).json()) as { owner: string };
      await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 'a', title: 'q' });
      offset += DAY;
      await obj.alarm();
      assert.equal(points.length, 1);
    } finally {
      Date.now = realNow;
      offset = 0;
    }
  });

  it('shows no notice where the deployment sends nothing', async () => {
    const single = runtime({ MODE: 'single', TELEMETRY: { writeDataPoint: () => assert.fail('a single-inbox deployment wrote a data point') } });
    const obj = single.make();
    const owner = await init(obj);
    const status = (await (await call(obj, 'GET', '/v1/telemetry', owner)).json()) as { notice: boolean; blocked: string };
    assert.equal(status.notice, false);
    assert.match(status.blocked, /single/);
  });
});

describe('Web Push from the inbox Durable Object', () => {
  const { b64urlEncode, decryptPayload } = webpush;

  /** A subscriber as a browser makes one. */
  async function device(name: string) {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
    return {
      endpoint: `https://push.example.invalid/send/${name}`,
      keys: { p256dh: b64urlEncode(new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer)), auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))) },
      privateKey: String(jwk.d),
    };
  }

  /** Stand in for the push service: each request it gets, and the status it answers, which a test can hold back. */
  function pushService(status: (url: string) => number = () => 201, gate?: Promise<void>) {
    const seen: { url: string; headers: Headers; body: Uint8Array<ArrayBuffer> }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, headers: new Headers(init.headers), body: new Uint8Array(init.body as Uint8Array) });
      await gate;
      return new Response(null, { status: status(url) });
    }) as unknown as typeof fetch;
    return { seen, restore: () => { globalThis.fetch = real; } };
  }

  it('keeps its key and its devices across a hibernation, and pushes from the woken object', async () => {
    const service = pushService();
    try {
      const rt = runtime();
      let obj = rt.make();
      const owner = await init(obj);
      const key = ((await (await call(obj, 'GET', '/v1/push', owner)).json()) as { publicKey: string }).publicKey;
      const phone = await device('phone');
      assert.equal((await call(obj, 'PUT', '/v1/push', owner, phone)).status, 200);
      obj = rt.make();
      assert.equal(((await (await call(obj, 'GET', '/v1/push', owner)).json()) as { publicKey: string }).publicKey, key, 'the same key after a wake');
      assert.equal((await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 's', title: 'Deploy now?' })).status, 201);
      await Promise.all(rt.waits);
      assert.equal(service.seen.length, 1);
      assert.equal(service.seen[0]?.url, phone.endpoint);
      assert.match(service.seen[0]?.headers.get('authorization') ?? '', new RegExp(`k=${key}$`));
      const plain = await decryptPayload(service.seen[0]!.body, { publicKey: phone.keys.p256dh, privateKey: phone.privateKey, auth: phone.keys.auth });
      assert.deepEqual(JSON.parse(new TextDecoder().decode(plain)), { id: 'c1', title: 'Deploy now?' });
    } finally {
      service.restore();
    }
  });

  it('answers the post before a slow push service answers, and hands the push to the platform to finish', async () => {
    let release: () => void = () => {};
    const service = pushService(() => 201, new Promise<void>((r) => { release = r; }));
    try {
      const rt = runtime();
      const obj = rt.make();
      const owner = await init(obj);
      await call(obj, 'PUT', '/v1/push', owner, await device('slow'));
      const posted = await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 's', title: 'Slow' });
      assert.equal(posted.status, 201, 'the card did not wait for the push service');
      assert.equal(rt.waits.length, 1, 'the push runs under waitUntil');
      let finished = false;
      void Promise.all(rt.waits).then(() => { finished = true; });
      await new Promise((r) => setImmediate(r));
      assert.equal(finished, false);
      release();
      await Promise.all(rt.waits);
      assert.equal(service.seen.length, 1);
    } finally {
      service.restore();
    }
  });

  it('forgets a device the push service answers 410 for, and sends it nothing after', async () => {
    const service = pushService(() => 410);
    try {
      const rt = runtime();
      const obj = rt.make();
      const owner = await init(obj);
      await call(obj, 'PUT', '/v1/push', owner, await device('gone'));
      await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 's', title: 'One' });
      await Promise.all(rt.waits);
      await call(obj, 'POST', '/v1/cards', owner, { id: 'c2', agent: 's', title: 'Two' });
      await Promise.all(rt.waits);
      assert.equal(service.seen.length, 1);
    } finally {
      service.restore();
    }
  });

  it('applies a device\'s collapsed groups with the page\'s own rule', async () => {
    const service = pushService();
    try {
      const rt = runtime();
      const obj = rt.make();
      const owner = await init(obj);
      await call(obj, 'PUT', '/v1/settings', owner, { groupBy: 'tag:topic' });
      const quiet = await device('quiet');
      await call(obj, 'PUT', '/v1/push', owner, { ...quiet, collapsed: ['tag: topic: billing'] });
      await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 's', title: 'Invoice', priority: 'soon', tags: { topic: 'billing' } });
      await call(obj, 'POST', '/v1/cards', owner, { id: 'c2', agent: 's', title: 'Search', priority: 'soon', tags: { topic: 'search' } });
      await Promise.all(rt.waits);
      assert.equal(service.seen.length, 1);
      // The one push is the card outside the collapsed group. A reversed rule would also send exactly one.
      const plain = await decryptPayload(service.seen[0]!.body, { publicKey: quiet.keys.p256dh, privateKey: quiet.privateKey, auth: quiet.keys.auth });
      assert.deepEqual(JSON.parse(new TextDecoder().decode(plain)), { id: 'c2', title: 'Search' });
    } finally {
      service.restore();
    }
  });
});

// A code's uses and the moment it stops, in one key. The key gets a life of its own in KV, and the registry reads the
// moment as well, so a key the store kept past its expiration cannot be spent.
describe('the invite registry', () => {
  function registry() {
    const kv = new Map<string, string>();
    const used = new Map<string, number>();
    const ctx = { storage: { get: async (key: string) => used.get(key), put: async (key: string, value: number) => { used.set(key, value); } } };
    const env = { INVITES: { get: async (key: string) => kv.get(key) } };
    const redeem = async (code: string): Promise<{ ok: boolean; left?: number }> => {
      const res = await new RegistryObject(ctx as never, env as never).fetch(new Request('https://registry/redeem', { method: 'POST', body: JSON.stringify({ code }) }));
      return await res.json() as { ok: boolean; left?: number };
    };
    return { kv, redeem };
  }

  it('refuses a code whose moment has passed, even though the store kept its key', async () => {
    const { kv, redeem } = registry();
    kv.set('invite:expired-code-0123456', '5 2020-01-01T00:00:00Z');
    assert.deepEqual(await redeem('expired-code-0123456'), { ok: false });
  });

  it('refuses a code that carries no moment, so a key written before codes expired cannot be spent', async () => {
    const { kv, redeem } = registry();
    kv.set('invite:bare-code-0123456789ab', '5');
    assert.deepEqual(await redeem('bare-code-0123456789ab'), { ok: false });
  });

  it('spends the uses of a code whose moment is still to come, and then refuses it', async () => {
    const { kv, redeem } = registry();
    kv.set('invite:live-code-0123456789ab', '2 2099-01-01T00:00:00Z');
    assert.deepEqual(await redeem('live-code-0123456789ab'), { ok: true, left: 1 });
    assert.deepEqual(await redeem('live-code-0123456789ab'), { ok: true, left: 0 });
    assert.deepEqual(await redeem('live-code-0123456789ab'), { ok: false });
  });
});
