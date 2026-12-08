// The spawner role: a client that pairs for named hosts, dials the inbox, and takes the start requests the inbox stores.
// docs/spawners.md is the design, and SPEC.md, "Spawners", is the protocol.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHandler } from '../../src/core/http.ts';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { agentSocket } from '../../src/core/socket.ts';
import { shortHostName, spawnerSocket } from '../../src/core/spawners.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { StartRequest } from '../../src/core/types.ts';

const owner: Caller = { token: 'to', role: 'owner' };
const agent: Caller = { token: 'ta', role: 'agent' };

function setup() {
  let now = 1_800_000_000_000;
  const clock = { now: () => now, advance: (ms: number) => { now += ms; } };
  const store = new MemoryStorage();
  const inbox = new Inbox(store, clock.now, new MemoryBlobs());
  return { inbox, store, clock };
}

/** Pair a spawner for `hosts`, approve it as the person, and return its caller. */
async function pairSpawner(inbox: Inbox, name: string, hosts: string[], machines?: unknown): Promise<Caller & { secret: string }> {
  const p = inbox.requestPairing(name, 'spawner', hosts, machines);
  await inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' }, by: owner });
  const secret = inbox.collectPairing(p.id).token ?? '';
  const token = await inbox.authenticate(secret);
  assert.ok(token);
  return { token: token.id, role: token.role, secret };
}

class FakeWs {
  sent: Record<string, unknown>[] = [];
  closed: { code?: number; reason?: string } | undefined;
  send(text: string) { this.sent.push(JSON.parse(text) as Record<string, unknown>); }
  close(code?: number, reason?: string) { this.closed = { code, reason }; }
  of(type: string) { return this.sent.filter((f) => f['type'] === type); }
}

const hello = (hosts: string[], extra: Record<string, unknown> = {}) => JSON.stringify({ type: 'spawner-hello', protocol: 1, self: hosts[0], hosts, harnesses: ['claude', 'pi'], capabilities: ['resume'], instance: 'p1', ...extra });

/** Open a spawner socket, send its hello, and return the socket and its frames. */
async function dial(inbox: Inbox, me: Caller, id: string, hosts: string[], extra: Record<string, unknown> = {}) {
  const ws = new FakeWs();
  const conn = spawnerSocket(inbox, id, ws, me);
  await conn.message(hello(hosts, extra));
  return { ws, conn };
}

/** A card from a Claude Code session on `host`. */
function postCard(inbox: Inbox, id = 'c1', host = 'hawthorne') {
  return inbox.postCard(agent, { id, agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host, name: 'fix-login', handle: 'cc-steady-shark-44', herdrPane: 'w1:p3', cwd: '/home/me/fix-login' } });
}

describe('the spawner role', () => {
  it('pairs for the hosts it names, which the card shows and the token keeps', async () => {
    const { inbox } = setup();
    const p = inbox.requestPairing('bellwether on hawthorne', 'spawner', ['hawthorne', 'vandenberg']);
    const card = inbox.getCard(`pair-${p.id}`);
    assert.match(card.title, /spawner/i);
    assert.match(card.text ?? '', /hawthorne/);
    assert.match(card.text ?? '', /vandenberg/);
    await inbox.answer(card.id, { values: { choice: 'approve' }, by: owner });
    const secret = inbox.collectPairing(p.id).token;
    const token = await inbox.authenticate(secret);
    assert.equal(token?.role, 'spawner');
    assert.deepEqual(token?.hosts, ['hawthorne', 'vandenberg']);
  });

  it('refuses a spawner pairing without hosts, with more than 16, or with a name that is not a host', () => {
    const { inbox } = setup();
    assert.throws(() => inbox.requestPairing('s', 'spawner', []), /hosts/);
    assert.throws(() => inbox.requestPairing('s', 'spawner', Array.from({ length: 17 }, (_, i) => `h${i}`)), /16/);
    assert.throws(() => inbox.requestPairing('s', 'spawner', ['hawthorne.local']), /host/);
    assert.throws(() => inbox.requestPairing('s', 'agent', ['hawthorne']), /only a spawner/);
  });

  it('gets 403 on every card, answer, search and state route', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const handle = createHandler(inbox, { heartbeatMs: 50 });
    const spawner = await pairSpawner(inbox, 's', ['hawthorne']);
    const call = (method: string, path: string, body?: unknown) => handle(new Request(`http://inbox${path}`, { method, headers: { authorization: `Bearer ${spawner.secret}` }, body: body === undefined ? undefined : JSON.stringify(body) }));
    for (const [method, path, body] of [
      ['GET', '/v1/state'], ['GET', '/v1/cards'], ['GET', '/v1/cards/c1'], ['POST', '/v1/cards', { agent: 'x', title: 't' }],
      ['POST', '/v1/cards/c1/answer', { values: {} }], ['POST', '/v1/cards/c1/ack', {}], ['GET', '/v1/search?q=Which'],
      ['GET', '/v1/dead-letters'], ['GET', '/v1/unread'], ['GET', '/v1/stream?agent=x'], ['GET', '/v1/poll?agent=x&wait=0'],
      ['GET', '/v1/person'], ['GET', '/v1/settings'], ['GET', '/v1/templates'], ['GET', '/v1/spawners'], ['GET', '/v1/starts'],
    ] as [string, string, unknown?][]) {
      const res = await call(method, path, body);
      assert.equal(res.status, 403, `${method} ${path}`);
    }
    assert.throws(() => inbox.connect(spawner, 'claude:8d93', () => {}), /spawner/);
  });
});

describe('the spawner socket', () => {
  it('records a presence row from the hello, and a close leaves it with leftAt', async () => {
    const { inbox, clock } = setup();
    const me = await pairSpawner(inbox, 'bw', ['hawthorne', 'vandenberg']);
    const { conn } = await dial(inbox, me, 'sp-1', ['hawthorne'], { self: 'hawthorne' });
    const row = inbox.spawners.list().find((r) => r.id === 'sp-1');
    assert.equal(row?.connected, true);
    assert.deepEqual(row?.hosts, ['hawthorne']);
    assert.deepEqual(row?.harnesses, ['claude', 'pi']);
    assert.equal(row?.name, 'bw');
    clock.advance(1000);
    conn.close();
    const after = inbox.spawners.list().find((r) => r.id === 'sp-1');
    assert.equal(after?.connected, false);
    assert.equal(after?.leftAt, 1_800_000_001_000);
    assert.deepEqual(after?.hosts, ['hawthorne'], 'the row keeps the hosts of the last hello');
  });

  it('closes with a reason of at most 123 bytes when the refused host is not ASCII', async () => {
    const { inbox } = setup();
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const { ws } = await dial(inbox, me, 'sp-1', ['hawthorne', 'é'.repeat(63)]);
    assert.equal(ws.closed?.code, 4403);
    assert.ok(new TextEncoder().encode(String(ws.closed?.reason)).byteLength <= 123, 'a WebSocket close reason holds at most 123 bytes');
    assert.match(String(ws.of('error')[0]?.['error']), /é{63}/, 'the error frame keeps the whole host');
  });

  it('refuses a hello that declares a host the pairing did not approve, and names the host', async () => {
    const { inbox } = setup();
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const { ws } = await dial(inbox, me, 'sp-1', ['hawthorne', 'vandenberg']);
    assert.match(String(ws.closed?.reason), /vandenberg/);
    assert.equal(ws.closed?.code, 4403);
    assert.match(String(ws.of('error')[0]?.['error']), /vandenberg/);
    assert.equal(inbox.spawners.list().length, 0);
  });

  it('refuses a hello whose self is not one of its hosts', async () => {
    const { inbox } = setup();
    const me = await pairSpawner(inbox, 'bw', ['hawthorne', 'vandenberg']);
    const { ws } = await dial(inbox, me, 'sp-1', ['hawthorne'], { self: 'vandenberg' });
    assert.equal(ws.closed?.code, 4400);
    assert.match(String(ws.closed?.reason), /self/);
  });

  it('refuses any frame before the hello, and a socket signed in with another role', async () => {
    const { inbox } = setup();
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const ws = new FakeWs();
    const conn = spawnerSocket(inbox, 'sp-1', ws, me);
    await conn.message(JSON.stringify({ type: 'start-accepted', id: 'x' }));
    assert.equal(ws.closed?.code, 4400);
    const ws2 = new FakeWs();
    await spawnerSocket(inbox, 'sp-2', ws2, agent).message(hello(['hawthorne']));
    assert.equal(ws2.closed?.code, 4403);
  });

  it('closes the first connection when a second one opens with the same id and token', async () => {
    const { inbox } = setup();
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const first = await dial(inbox, me, 'sp-1', ['hawthorne']);
    const second = await dial(inbox, me, 'sp-1', ['hawthorne']);
    assert.equal(first.ws.closed?.code, 4409);
    first.conn.close();
    assert.equal(inbox.spawners.list().find((r) => r.id === 'sp-1')?.connected, true, 'the old socket closing leaves the new one listed');
    assert.equal(second.ws.closed, undefined);
    const other = await pairSpawner(inbox, 'other', ['hawthorne']);
    const third = await dial(inbox, other, 'sp-1', ['hawthorne']);
    assert.equal(third.ws.closed?.code, 4409, 'another pairing cannot take this id');
    assert.equal(second.ws.closed, undefined);
  });
});

describe('a start request', () => {
  it('goes to the connected spawner, and each frame is written before the ack', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const { ws, conn } = await dial(inbox, me, 'sp-1', ['hawthorne']);
    const r = inbox.requestStart(owner, 'c1', { why: 'command' });
    const start = ws.of('start')[0];
    assert.ok(start);
    assert.deepEqual(
      { ...start, at: 0 },
      { type: 'start', id: r.id, key: r.key, card: 'c1', agent: 'claude:8d93', harness: 'claude', session: '8d93', host: 'hawthorne', origin: { name: 'fix-login', handle: 'cc-steady-shark-44', herdrPane: 'w1:p3', cwd: '/home/me/fix-login' }, by: 'person', why: 'command', at: 0 },
    );
    assert.doesNotMatch(JSON.stringify(start), /Which one/, 'the frame carries no card text');
    assert.equal(inbox.spawners.start(r.id)?.state, 'sent');
    let seen: StartRequest | undefined;
    const sendAck = ws.send.bind(ws);
    ws.send = (text: string) => { if (text.includes('"ack"')) seen = inbox.spawners.start(r.id); sendAck(text); };
    await conn.message(JSON.stringify({ type: 'start-accepted', id: r.id }));
    assert.equal(seen?.state, 'accepted', 'the frame was stored before the ack');
    assert.deepEqual(ws.of('ack').at(-1), { type: 'ack', id: r.id });
    await conn.message(JSON.stringify({ type: 'start-queued', id: r.id, position: 2, reason: 'machine busy' }));
    await conn.message(JSON.stringify({ type: 'start-started', id: r.id, host: 'hawthorne', place: 'tmux:ya-8d93' }));
    const done = inbox.spawners.start(r.id);
    assert.equal(done?.state, 'started');
    assert.deepEqual(done?.frames.map((f) => f.type), ['start-accepted', 'start-queued', 'start-started']);
    assert.equal(done?.last?.place, 'tmux:ya-8d93');
  });

  it('waits in storage for a spawner without a connection, and goes in the first frames after its next hello', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const first = await dial(inbox, me, 'sp-1', ['hawthorne']);
    first.conn.close();
    const r = inbox.requestStart(owner, 'c1', { why: 'command' });
    assert.equal(inbox.spawners.start(r.id)?.state, 'stored');
    const { ws } = await dial(inbox, me, 'sp-1', ['hawthorne']);
    assert.equal(ws.sent[0]?.['type'], 'start');
    assert.equal(ws.sent[0]?.['id'], r.id);
    assert.equal(inbox.spawners.start(r.id)?.state, 'sent');
  });

  it('goes again after a reconnect while no frame of the spawner is stored, and never once one is', async () => {
    const { inbox } = setup();
    postCard(inbox);
    postCard(inbox, 'c2');
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const a = await dial(inbox, me, 'sp-1', ['hawthorne']);
    const sent = inbox.requestStart(owner, 'c1', { why: 'command' });
    const started = inbox.requestStart(owner, 'c2', { why: 'command' });
    await a.conn.message(JSON.stringify({ type: 'start-started', id: started.id, host: 'hawthorne', place: 'p' }));
    a.conn.close();
    const b = await dial(inbox, me, 'sp-1', ['hawthorne']);
    assert.deepEqual(b.ws.of('start').map((f) => f['id']), [sent.id]);
  });

  it('sends again a request the spawner no longer lists in start-state, unless it started', async () => {
    const { inbox } = setup();
    postCard(inbox);
    postCard(inbox, 'c2');
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const a = await dial(inbox, me, 'sp-1', ['hawthorne']);
    const accepted = inbox.requestStart(owner, 'c1', { why: 'command' });
    const started = inbox.requestStart(owner, 'c2', { why: 'command' });
    await a.conn.message(JSON.stringify({ type: 'start-accepted', id: accepted.id }));
    await a.conn.message(JSON.stringify({ type: 'start-started', id: started.id, host: 'hawthorne', place: 'p' }));
    a.conn.close();
    const b = await dial(inbox, me, 'sp-1', ['hawthorne']);
    await b.conn.message(JSON.stringify({ type: 'start-state', requests: [] }));
    assert.deepEqual(b.ws.of('start').map((f) => [f['id'], f['key']]), [[accepted.id, accepted.key]], 'the same key goes again');
    await b.conn.message(JSON.stringify({ type: 'start-state', requests: [{ id: accepted.id, state: 'queued' }] }));
    assert.equal(inbox.spawners.start(accepted.id)?.reported?.state, 'queued');
    assert.equal(b.ws.of('start').length, 1, 'a request the spawner lists does not go again');
  });

  it('answers a second act with the card\'s open request, and moves the key on only after a request ended', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const { ws, conn } = await dial(inbox, me, 'sp-1', ['hawthorne']);
    const one = inbox.requestStart(owner, 'c1', { why: 'answer' });
    const two = inbox.requestStart(owner, 'c1', { why: 'command' });
    assert.equal(one.key, 'c1:1');
    assert.equal(two.id, one.id);
    assert.equal(ws.of('start').length, 1);
    await conn.message(JSON.stringify({ type: 'start-started', id: one.id, host: 'hawthorne', place: 'p' }));
    assert.equal(inbox.requestStart(owner, 'c1', { why: 'answer' }).id, one.id, 'a started request still answers');
    const c2 = postCard(inbox, 'c2');
    const first = inbox.requestStart(owner, c2.id, { why: 'answer' });
    await conn.message(JSON.stringify({ type: 'start-failed', id: first.id, reason: 'harness exited', detail: 'code 1' }));
    const next = inbox.requestStart(owner, c2.id, { why: 'command' });
    assert.notEqual(next.id, first.id);
    assert.equal(next.key, 'c2:2');
  });

  it('takes start-accepted again when a queued request leaves the queue', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const { conn } = await dial(inbox, me, 'sp-1', ['hawthorne']);
    const r = inbox.requestStart(owner, 'c1', { why: 'answer' });
    for (const type of ['start-accepted', 'start-queued', 'start-accepted']) await conn.message(JSON.stringify({ type, id: r.id }));
    assert.equal(inbox.spawners.start(r.id)?.state, 'accepted');
    assert.deepEqual(inbox.spawners.start(r.id)?.frames.map((f) => f.type), ['start-accepted', 'start-queued', 'start-accepted']);
  });

  it('refuses a frame about a request another spawner holds, and writes nothing', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    await dial(inbox, me, 'sp-1', ['hawthorne']);
    const r = inbox.requestStart(owner, 'c1', { why: 'command' });
    const other = await pairSpawner(inbox, 'other', ['vandenberg']);
    const { ws, conn } = await dial(inbox, other, 'sp-2', ['vandenberg']);
    await conn.message(JSON.stringify({ type: 'start-started', id: r.id, host: 'vandenberg', place: 'p' }));
    assert.equal(ws.of('ack').length, 0);
    assert.equal(ws.of('error').length, 1);
    assert.equal(inbox.spawners.start(r.id)?.state, 'sent');
  });

  it('asks the spawners of the machine a card was handed over to, from the presence row of its new agent', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const here = await pairSpawner(inbox, 'hawthorne', ['hawthorne']);
    const there = await pairSpawner(inbox, 'vandenberg', ['vandenberg']);
    const near = await dial(inbox, here, 'sp-h', ['hawthorne']);
    const far = await dial(inbox, there, 'sp-v', ['vandenberg']);
    const leave = inbox.connect(agent, 'pi:5e1', () => {}, undefined, { origin: { harness: 'pi', session: '5e1', host: 'vandenberg', name: 'release' } });
    leave();
    inbox.handOver(owner, 'c1', { to: 'pi:5e1' });
    const r = inbox.requestStart(owner, 'c1', { why: 'forward' });
    assert.deepEqual([r.host, r.harness, r.session, r.agent, r.spawner], ['vandenberg', 'pi', '5e1', 'pi:5e1', 'sp-v']);
    assert.equal(r.origin.cwd, undefined, "the folder of the session that posted the card is not the new agent's");
    assert.equal(far.ws.of('start').length, 1);
    assert.equal(near.ws.of('start').length, 0);
  });

  it('refuses a card handed over to an agent that never said which machine it runs on', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const me = await pairSpawner(inbox, 'hawthorne', ['hawthorne']);
    await dial(inbox, me, 'sp-h', ['hawthorne']);
    inbox.handOver(owner, 'c1', { to: 'claude:aaaa' });
    assert.throws(() => inbox.requestStart(owner, 'c1', { why: 'forward' }), /machine/);
  });

  it('refuses a frame type that only the prototype of the step table has, and writes nothing', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const { ws, conn } = await dial(inbox, me, 'sp-1', ['hawthorne']);
    const r = inbox.requestStart(owner, 'c1', { why: 'command' });
    for (const type of ['constructor', 'toString', '__proto__']) await conn.message(JSON.stringify({ type, id: r.id }));
    assert.equal(ws.of('ack').length, 0);
    assert.equal(ws.of('error').length, 3);
    assert.equal(inbox.spawners.start(r.id)?.state, 'sent');
  });

  it('refuses a card whose host no spawner serves, or that names no host, and stores nothing', async () => {
    const { inbox } = setup();
    postCard(inbox, 'c1', 'vandenberg');
    inbox.postCard(agent, { id: 'c2', agent: 'claude:77', title: 'No host' });
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    await dial(inbox, me, 'sp-1', ['hawthorne']);
    assert.throws(() => inbox.requestStart(owner, 'c1', { why: 'command' }), /No spawner on vandenberg/);
    assert.throws(() => inbox.requestStart(owner, 'c2', { why: 'command' }), /machine/);
    assert.throws(() => inbox.requestStart(agent, 'c1', { why: 'command' }), /owner/);
    assert.equal(inbox.spawners.starts().length, 0);
  });
});

describe('the choice of spawner', () => {
  it('ranks spawners on the card\'s host first, then by pairing time, and skips those without the harness', async () => {
    const { inbox, clock } = setup();
    postCard(inbox);
    const early = await pairSpawner(inbox, 'early', ['hawthorne', 'vandenberg']);
    clock.advance(1000);
    const local = await pairSpawner(inbox, 'local', ['hawthorne']);
    clock.advance(1000);
    const piOnly = await pairSpawner(inbox, 'pi only', ['hawthorne']);
    await dial(inbox, early, 'sp-early', ['hawthorne', 'vandenberg'], { self: 'vandenberg' });
    await dial(inbox, local, 'sp-local', ['hawthorne'], { self: 'hawthorne' });
    await dial(inbox, piOnly, 'sp-pi', ['hawthorne'], { self: 'hawthorne', harnesses: ['pi'] });
    assert.deepEqual(inbox.spawners.candidates('hawthorne', 'claude').map((c) => c.row?.id), ['sp-local', 'sp-early']);
  });

  it('counts a paired spawner that sleeps or never connected, and the first one to connect takes the request', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const never = await pairSpawner(inbox, 'never yet', ['hawthorne']);
    assert.deepEqual(inbox.spawners.candidates('hawthorne', 'claude').map((c) => [c.token.name, c.connected]), [['never yet', false]]);
    const r = inbox.requestStart(owner, 'c1', { why: 'answer' });
    assert.equal(r.state, 'stored');
    assert.equal(r.spawner, undefined, 'it waits for whichever candidate connects first');
    const { ws } = await dial(inbox, never, 'sp-new', ['hawthorne']);
    assert.equal(ws.of('start')[0]?.['id'], r.id);
    assert.equal(inbox.spawners.start(r.id)?.spawner, 'sp-new');
  });

  it('ranks connected spawners before sleeping ones, whatever their pairing order or self', async () => {
    const { inbox, clock } = setup();
    postCard(inbox);
    const early = await pairSpawner(inbox, 'early', ['hawthorne']);
    clock.advance(1000);
    const late = await pairSpawner(inbox, 'late', ['hawthorne', 'vandenberg']);
    const asleep = await dial(inbox, early, 'sp-early', ['hawthorne']);
    asleep.conn.close();
    const awake = await dial(inbox, late, 'sp-late', ['hawthorne', 'vandenberg'], { self: 'vandenberg' });
    assert.deepEqual(inbox.spawners.candidates('hawthorne', 'claude').map((c) => c.row?.id), ['sp-late', 'sp-early']);
    const r = inbox.requestStart(owner, 'c1', { why: 'answer' });
    assert.equal(awake.ws.of('start')[0]?.['id'], r.id);
    await awake.conn.message(JSON.stringify({ type: 'start-refused', id: r.id, reason: 'no such agent', detail: '' }));
    const after = inbox.spawners.start(r.id);
    assert.equal(after?.state, 'stored', 'a sleeping candidate is left, so the request waits for it');
    assert.equal(after?.spawner, undefined);
    const back = await dial(inbox, early, 'sp-early', ['hawthorne']);
    assert.equal(back.ws.of('start')[0]?.['id'], r.id);
  });

  it('keeps a connected spawner whose hello left out the host as a candidate that waits, and the request goes once it lists the host', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const me = await pairSpawner(inbox, 'two hosts', ['hawthorne', 'vandenberg']);
    const first = await dial(inbox, me, 'sp-1', ['vandenberg']);
    assert.deepEqual(inbox.spawners.candidates('hawthorne', 'claude').map((c) => [c.row?.id, c.connected]), [['sp-1', false]]);
    const r = inbox.requestStart(owner, 'c1', { why: 'answer' });
    assert.equal(r.state, 'stored');
    assert.equal(first.ws.of('start').length, 0, 'it is not sent to a spawner that left the host out');
    const again = await dial(inbox, me, 'sp-1', ['vandenberg', 'hawthorne'], { self: 'vandenberg' });
    assert.equal(again.ws.of('start')[0]?.['id'], r.id);
  });

  it('leaves out a spawner whose last hello left out the harness', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const me = await pairSpawner(inbox, 'pi only', ['hawthorne']);
    const { conn } = await dial(inbox, me, 'sp-pi', ['hawthorne'], { harnesses: ['pi'] });
    conn.close();
    assert.throws(() => inbox.requestStart(owner, 'c1', { why: 'answer' }), /The spawner on hawthorne can't start claude sessions/);
  });

  it('matches a card whose origin records the full .local name against a spawner that paired for the short one', async () => {
    const { inbox } = setup();
    // What a Claude Code client records on the Mac: os.hostname(), full name.
    inbox.postCard(agent, { id: 'c-fqdn', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'MacBookPro-de-Nicolas-6181.local', name: 'fix-login' } });
    assert.equal(inbox.getCard('c-fqdn')?.origin?.host, 'MacBookPro-de-Nicolas-6181', 'the origin keeps the short name');
    const me = await pairSpawner(inbox, 'the Mac', ['MacBookPro-de-Nicolas-6181']);
    const { ws } = await dial(inbox, me, 'sp-mac', ['MacBookPro-de-Nicolas-6181']);
    const r = inbox.requestStart(owner, 'c-fqdn', { why: 'command' });
    assert.equal(ws.of('start')[0]?.['id'], r.id, 'the start reaches the spawner');
    assert.equal(ws.of('start')[0]?.['host'], 'MacBookPro-de-Nicolas-6181', 'and names the short host');
  });

  it('shortens only a .local suffix, so two machines that share a first label stay apart', () => {
    assert.equal(shortHostName('studio.local'), 'studio');
    assert.equal(shortHostName('Studio.LOCAL'), 'Studio');
    assert.equal(shortHostName('studio.corp.example.com'), 'studio.corp.example.com', 'another domain keeps the whole name');
    assert.equal(shortHostName('  studio.local  '), 'studio');
    assert.equal(shortHostName(42), '', 'a host that is not a string matches nothing');
  });

  it('names the short host in the start frame of a card stored with the full .local name', async () => {
    const { inbox, store } = setup();
    postCard(inbox, 'c-legacy');
    const card = store.get<{ origin?: Record<string, unknown> }>('cards', 'c-legacy')!;
    store.put('cards', 'c-legacy', { ...card, origin: { ...card.origin, host: 'MacBookPro-de-Nicolas-6181.local' } });
    const me = await pairSpawner(inbox, 'the Mac', ['MacBookPro-de-Nicolas-6181']);
    const { ws } = await dial(inbox, me, 'sp-mac', ['MacBookPro-de-Nicolas-6181']);
    const r = inbox.requestStart(owner, 'c-legacy', { why: 'command' });
    assert.equal(ws.of('start')[0]?.['id'], r.id);
    assert.equal(ws.of('start')[0]?.['host'], 'MacBookPro-de-Nicolas-6181', 'the frame names the host the spawner pairs for');
  });

  it('keeps both hosts a pairing names for one machine id', async () => {
    const { inbox, store } = setup();
    const ID = '0123456789abcdef0123456789abcdef';
    const me = await pairSpawner(inbox, 'one machine, two names', ['old-name', 'new-name'], [{ host: 'old-name', id: ID }, { host: 'new-name', id: ID }]);
    const token = store.list<{ id: string; role: string; machines?: { host: string; id: string }[] }>('tokens').find((t) => t.id === me.token);
    assert.deepEqual(token?.machines?.map((m) => m.host).sort(), ['new-name', 'old-name'], 'both approved hosts keep the id');
  });

  it('names the approved machine ids in the owner read, though the last hello dropped one', async () => {
    const { inbox } = setup();
    const ID = '0123456789abcdef0123456789abcdef';
    const me = await pairSpawner(inbox, 'one machine, two names', ['old-name', 'new-name'], [{ host: 'old-name', id: ID }, { host: 'new-name', id: ID }]);
    await dial(inbox, me, 'sp-read', ['new-name'], { self: 'new-name', machines: [{ host: 'new-name', id: ID }] });
    const row = inbox.spawners.publicList().find((r) => r.id === 'sp-read');
    assert.deepEqual(row?.approvedHosts, ['old-name', 'new-name']);
    assert.deepEqual(row?.approvedMachines, [{ host: 'old-name', id: ID }, { host: 'new-name', id: ID }]);
    assert.ok(!('token' in (row ?? {})), 'the owner read carries no token id');
  });

  it('says the spawner cannot start the harness when only the machine id matches, not that no spawner connects', async () => {
    const { inbox } = setup();
    const ID = '0123456789abcdef0123456789abcdef';
    // The only spawner for this id starts pi, and the card asks for claude.
    const me = await pairSpawner(inbox, 'pi only, renamed', ['new-name'], [{ host: 'new-name', id: ID }]);
    const { conn } = await dial(inbox, me, 'sp-id', ['new-name'], { self: 'new-name', machines: [{ host: 'new-name', id: ID }], harnesses: ['pi'] });
    conn.close();
    inbox.postCard(agent, { id: 'c-renamed', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'old-name', machine: ID, name: 'fix-login' } });
    assert.throws(() => inbox.requestStart(owner, 'c-renamed', { why: 'command' }), /can't start claude sessions/);
  });

  it('passes a no such agent refusal to a spawner that approved the card machine id, when no other lists the old host', async () => {
    const { inbox, clock } = setup();
    const ID = '0123456789abcdef0123456789abcdef';
    // The card was posted before the rename: its host is gone, its machine id is not.
    inbox.postCard(agent, { id: 'c-old', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'MacBookPro-de-Nicolas-6097', machine: ID, name: 'fix-login' } });
    const first = await pairSpawner(inbox, 'the renamed machine', ['MacBookPro-de-Nicolas-6181'], [{ host: 'MacBookPro-de-Nicolas-6181', id: ID }]);
    clock.advance(1000);
    const second = await pairSpawner(inbox, 'the same machine, second spawner', ['MacBookPro-de-Nicolas-6182'], [{ host: 'MacBookPro-de-Nicolas-6182', id: ID }]);
    const sfirst = await dial(inbox, first, 'sp-first', ['MacBookPro-de-Nicolas-6181'], { self: 'MacBookPro-de-Nicolas-6181', machines: [{ host: 'MacBookPro-de-Nicolas-6181', id: ID }] });
    const ssecond = await dial(inbox, second, 'sp-second', ['MacBookPro-de-Nicolas-6182'], { self: 'MacBookPro-de-Nicolas-6182', machines: [{ host: 'MacBookPro-de-Nicolas-6182', id: ID }] });
    const r = inbox.requestStart(owner, 'c-old', { why: 'command' });
    assert.equal(sfirst.ws.of('start')[0]?.['id'], r.id, 'the machine id finds the first spawner');
    await sfirst.conn.message(JSON.stringify({ type: 'start-refused', id: r.id, reason: 'no such agent', detail: '' }));
    assert.equal(ssecond.ws.of('start')[0]?.['id'], r.id, 'the retry passes the id on to the second spawner that approved it');
    assert.equal(inbox.spawners.start(r.id)?.spawner, 'sp-second');
  });

  it('passes a no such agent refusal to the next candidate in the same pass, and ends on any other refusal', async () => {
    const { inbox, clock } = setup();
    postCard(inbox);
    postCard(inbox, 'c2');
    const a = await pairSpawner(inbox, 'a', ['hawthorne']);
    clock.advance(1000);
    const b = await pairSpawner(inbox, 'b', ['hawthorne']);
    const sa = await dial(inbox, a, 'sp-a', ['hawthorne']);
    const sb = await dial(inbox, b, 'sp-b', ['hawthorne']);
    const r = inbox.requestStart(owner, 'c1', { why: 'command' });
    assert.equal(sa.ws.of('start').length, 1);
    await sa.conn.message(JSON.stringify({ type: 'start-refused', id: r.id, reason: 'no such agent', detail: '' }));
    assert.equal(sb.ws.of('start')[0]?.['id'], r.id, 'the next candidate gets the same request');
    assert.equal(inbox.spawners.start(r.id)?.spawner, 'sp-b');
    await sb.conn.message(JSON.stringify({ type: 'start-refused', id: r.id, reason: 'no such agent', detail: '' }));
    assert.equal(inbox.spawners.start(r.id)?.state, 'refused', 'no candidate is left');
    const r2 = inbox.requestStart(owner, 'c2', { why: 'command' });
    await sa.conn.message(JSON.stringify({ type: 'start-refused', id: r2.id, reason: 'transcript gone', detail: '' }));
    assert.equal(inbox.spawners.start(r2.id)?.state, 'refused');
    assert.equal(sb.ws.of('start').filter((f) => f['id'] === r2.id).length, 0, 'the spawner that knows the session has spoken');
  });
});

describe('a spawner token that the owner revokes', () => {
  it('closes its socket and removes its rows', async () => {
    const { inbox } = setup();
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const { ws } = await dial(inbox, me, 'sp-1', ['hawthorne']);
    inbox.revokeToken(me.token);
    assert.ok(ws.closed);
    assert.equal(inbox.spawners.list().length, 0);
  });

  it('ends a request the spawner had accepted or queued, so the next act opens a new key', async () => {
    for (const step of ['start-accepted', 'start-queued']) {
      const { inbox } = setup();
      postCard(inbox);
      const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
      const { conn } = await dial(inbox, me, 'sp-1', ['hawthorne']);
      const r = inbox.requestStart(owner, 'c1', { why: 'answer' });
      await conn.message(JSON.stringify({ type: step, id: r.id, position: 1, reason: 'machine busy' }));
      inbox.revokeToken(me.token);
      const ended = inbox.spawners.start(r.id);
      assert.equal(ended?.state, 'failed', step);
      assert.equal(ended?.last?.reason, 'spawner removed');
      const other = await pairSpawner(inbox, 'next', ['hawthorne']);
      await dial(inbox, other, 'sp-2', ['hawthorne']);
      const again = inbox.requestStart(owner, 'c1', { why: 'answer' });
      assert.equal(again.key, 'c1:2');
    }
  });
});

describe('a spawner token that the owner revokes while a request is sent', () => {
  it('ends the request rather than send its key to another spawner, which never saw it', async () => {
    const { inbox } = setup();
    postCard(inbox);
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    await dial(inbox, me, 'sp-1', ['hawthorne']);
    const other = await pairSpawner(inbox, 'next', ['hawthorne']);
    const sb = await dial(inbox, other, 'sp-2', ['hawthorne']);
    const r = inbox.requestStart(owner, 'c1', { why: 'answer' });
    assert.equal(inbox.spawners.start(r.id)?.state, 'sent');
    assert.equal(inbox.spawners.start(r.id)?.spawner, 'sp-1');
    inbox.revokeToken(me.token);
    const ended = inbox.spawners.start(r.id);
    assert.equal(ended?.state, 'failed', 'the removed spawner may have begun the start');
    assert.equal(ended?.last?.reason, 'spawner removed');
    assert.equal(sb.ws.of('start').length, 0, 'the other spawner never receives that key');
    assert.equal(inbox.requestStart(owner, 'c1', { why: 'answer' }).key, 'c1:2');
  });
});

describe('a spawner token on an agent socket', () => {
  it('closes with 4403 when the caller came from the upgrade header', async () => {
    const { inbox } = setup();
    const me = await pairSpawner(inbox, 'bw', ['hawthorne']);
    const ws = new FakeWs();
    agentSocket(inbox, 'claude:8d93', ws, me);
    assert.equal(ws.closed?.code, 4403);
  });
});

describe('a machine id carries the match across a rename', () => {
  const ID = '0123456789abcdef0123456789abcdef';

  it('routes a start to the spawner that approved the card machine id, though the host is called something else now', async () => {
    const { inbox } = setup();
    await pairSpawner(inbox, 'bellwether on this Mac', ['MacBookPro-de-Nicolas-6181'], [{ host: 'MacBookPro-de-Nicolas-6181', id: ID }]);
    // The card was posted before the rename: its host no longer exists, its machine id does.
    inbox.postCard(agent, { id: 'c2', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'MacBookPro-de-Nicolas-6097', machine: ID, name: 'fix-login' } });
    const r = inbox.requestStart(owner, 'c2', { why: 'command' });
    assert.equal(r.state, 'stored', 'a spawner serves the card by its machine id');
  });

  it('ranks a connected spawner that serves the card machine id as connected, though its hello lists another host', async () => {
    const { inbox } = setup();
    const me = await pairSpawner(inbox, 'the renamed machine', ['MacBookPro-de-Nicolas-6181'], [{ host: 'MacBookPro-de-Nicolas-6181', id: ID }]);
    await dial(inbox, me, 'sp-renamed', ['MacBookPro-de-Nicolas-6181'], { self: 'MacBookPro-de-Nicolas-6181', machines: [{ host: 'MacBookPro-de-Nicolas-6181', id: ID }] });
    // The card still names the old host; the hello lists the new one and the id.
    inbox.postCard(agent, { id: 'c-connected', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'MacBookPro-de-Nicolas-6097', machine: ID, name: 'fix-login' } });
    const first = inbox.spawners.candidates('MacBookPro-de-Nicolas-6097', 'claude', [], ID)[0];
    assert.equal(first?.connected, true, 'the id it serves makes the renamed spawner a connected candidate');
    assert.equal(inbox.requestStart(owner, 'c-connected', { why: 'command' }).state, 'sent', 'so the start goes out at once rather than waiting');
  });

  it('falls back to the host for a card posted before ids, and finds no spawner once the name changed', async () => {
    const { inbox } = setup();
    await pairSpawner(inbox, 'bellwether on this Mac', ['MacBookPro-de-Nicolas-6181'], [{ host: 'MacBookPro-de-Nicolas-6181', id: ID }]);
    inbox.postCard(agent, { id: 'c3', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'MacBookPro-de-Nicolas-6097', name: 'fix-login' } });
    assert.throws(() => inbox.requestStart(owner, 'c3', { why: 'command' }), /No spawner on MacBookPro-de-Nicolas-6097 connects/);
  });
});
