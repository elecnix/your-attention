// A spawner on the Durable Object, with the runtime's stand-ins: its socket keeps the hello in its attachment and the
// `spawner` tag, so a hibernated inbox still lists it and still sends it the requests the person makes.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FakeSocket, call, init, openSocket, runtime } from './object-harness.ts';

type Rt = ReturnType<typeof runtime>;
type Obj = ReturnType<Rt['make']>;

const hello = (hosts: string[]) => JSON.stringify({ type: 'spawner-hello', protocol: 1, self: hosts[0], hosts, harnesses: ['claude'], capabilities: ['resume'], instance: 'p1' });

/** Pair a spawner for `hosts` and return its token. */
async function pair(obj: Obj, owner: string, hosts: string[]): Promise<string> {
  const { id } = (await (await call(obj, 'POST', '/v1/pair', undefined, { name: 'reference spawner', role: 'spawner', hosts })).json()) as { id: string };
  assert.equal((await call(obj, 'POST', `/v1/cards/pair-${id}/answer`, owner, { values: { choice: 'approve' } })).status, 200);
  return ((await (await call(obj, 'GET', `/v1/pair/${id}`)).json()) as { token: string }).token;
}

/** Open a spawner socket and send its hello. Returns the object's side of the socket. */
async function dial(rt: Rt, obj: Obj, token: string, id: string, hosts: string[]): Promise<FakeSocket> {
  const res = await openSocket(obj, `spawner=${id}`, token);
  assert.equal(res.status, 200, 'the stand-in Response turns 101 into 200');
  const server = rt.sockets.at(-1)!;
  await obj.webSocketMessage(server as never, hello(hosts));
  return server;
}

const listed = async (obj: Obj, owner: string) => ((await (await call(obj, 'GET', '/v1/spawners', owner)).json()) as { spawners: { id: string; connected: boolean; hosts: string[] }[] }).spawners;
const frames = (ws: FakeSocket) => ws.sent.map((s) => JSON.parse(s) as Record<string, unknown>);

describe('a spawner on the Durable Object', () => {
  it('keeps its hello in the socket attachment under the spawner tag, and a hibernated inbox still lists and reaches it', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    const token = await pair(obj, owner, ['hawthorne']);
    const server = await dial(rt, obj, token, 'sp-1', ['hawthorne']);
    const a = server.attachment as { spawner?: string; hello?: { hosts: string[] } };
    assert.equal(a.spawner, 'sp-1');
    assert.deepEqual(a.hello?.hosts, ['hawthorne']);
    obj = rt.make(); // hibernation: memory is gone, the socket and storage remain
    assert.deepEqual((await listed(obj, owner)).map((s) => [s.id, s.connected]), [['sp-1', true]]);
    await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne' } });
    const res = await call(obj, 'POST', '/v1/cards/c1/start', owner, {});
    assert.equal(res.status, 201);
    const { start } = (await res.json()) as { start: { id: string } };
    assert.equal(frames(server).find((f) => f['type'] === 'start')?.['id'], start.id, 'the woken object sends on the socket it rebuilt');
    obj = rt.make();
    await obj.webSocketMessage(server as never, JSON.stringify({ type: 'start-accepted', id: start.id }));
    assert.deepEqual(frames(server).at(-1), { type: 'ack', id: start.id });
  });

  it('receives a stored start after a reconnect', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    const token = await pair(obj, owner, ['hawthorne']);
    const first = await dial(rt, obj, token, 'sp-1', ['hawthorne']);
    first.close(1000);
    await obj.webSocketClose(first as never);
    assert.deepEqual((await listed(obj, owner)).map((s) => s.connected), [false]);
    await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne' } });
    const { start } = (await (await call(obj, 'POST', '/v1/cards/c1/start', owner, {})).json()) as { start: { id: string; state: string } };
    assert.equal(start.state, 'stored');
    const second = await dial(rt, obj, token, 'sp-1', ['hawthorne']);
    assert.equal(frames(second)[0]?.['type'], 'start');
    assert.equal(frames(second)[0]?.['id'], start.id);
  });

  it('refuses a hello with a host the person did not approve, and the spawner token on an agent socket', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    const token = await pair(obj, owner, ['hawthorne']);
    const server = await dial(rt, obj, token, 'sp-1', ['hawthorne', 'vandenberg']);
    assert.equal(server.closed, 4403);
    assert.match(String(frames(server)[0]?.['error']), /vandenberg/);
    assert.equal((await openSocket(obj, 'agent=claude:8d93', token)).status, 403);
    assert.equal((await openSocket(obj, 'spawner=sp-2', owner)).status, 403);
  });
});
