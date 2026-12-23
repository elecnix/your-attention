// A spawner on the Durable Object, with the runtime's stand-ins: its socket keeps the hello in its attachment and the
// `spawner` tag, so a hibernated inbox still lists it and still sends it the requests the person makes.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { signApproval } from '../../web/approval-seal.js';
import { APPROVAL, setup, signWith } from '../unit/approval-fixture.ts';
import { FakeSocket, call, init, openSocket, runtime, until } from './object-harness.ts';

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

  it('keeps a carrier\'s passkey id out of the socket attachment, so its length cannot push the hello past 2 KB, and keeps it in the row', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    const token = await pair(obj, owner, ['hawthorne']);
    assert.equal((await openSocket(obj, 'spawner=sp-1', token)).status, 200);
    const server = rt.sockets.at(-1)!;
    const passkey = 'p'.repeat(256);
    await obj.webSocketMessage(server as never, JSON.stringify({ type: 'spawner-hello', protocol: 1, self: 'hawthorne', hosts: ['hawthorne'], harnesses: ['claude'], capabilities: ['resume', 'type'], passkey, instance: 'p1' }));
    const a = server.attachment as { hello?: { passkey?: string } };
    assert.ok(a.hello, 'the hello stays with the socket');
    assert.equal(a.hello.passkey, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(server.attachment)) < 2048, 'the attachment fits the platform limit');
    const rows = (await (await call(obj, 'GET', '/v1/spawners', owner)).json()) as { spawners: { id: string; passkey?: string }[] };
    assert.equal(rows.spawners.find((s) => s.id === 'sp-1')?.passkey, passkey, 'the row keeps it');
    const woken = rt.make(); // hibernation: the socket attachment is all that remains of the hello
    const after = (await (await call(woken, 'GET', '/v1/spawners', owner)).json()) as { spawners: { id: string; passkey?: string }[] };
    assert.equal(after.spawners.find((s) => s.id === 'sp-1')?.passkey, passkey, 'a woken object still lists it');
  });

  it('holds the page\'s focus open while the spawner\'s socket answers it, after a hibernation too', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    const token = await pair(obj, owner, ['hawthorne']);
    await openSocket(obj, 'spawner=sp-1', token);
    const server = rt.sockets.at(-1)!;
    await obj.webSocketMessage(server as never, JSON.stringify({ ...JSON.parse(hello(['hawthorne'])) as object, capabilities: ['resume', 'focus'] }));
    await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 'claude:8d93', title: 'Look', origin: { harness: 'claude', session: '8d93', host: 'hawthorne', herdrPane: 'w1:p3' } });
    obj = rt.make();
    const open = call(obj, 'POST', '/v1/cards/c1/open', owner, {});
    const frame = await until(() => frames(server).find((f) => f['type'] === 'focus'));
    assert.equal(frame['href'], 'https://herdr.invalid/v1/pane/w1:p3');
    await obj.webSocketMessage(server as never, JSON.stringify({ type: 'focus-done', id: frame['id'] }));
    assert.equal((await open).status, 200);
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

  it('carries a signed approval to a carrier, holds the agent\'s answer across a hibernation, and settles it from the carrier\'s report', async () => {
    const r = await setup();
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    const { id } = (await (await call(obj, 'POST', '/v1/pair', undefined, { name: 'reference carrier', role: 'spawner', hosts: ['far-box'], carrierKey: r.keys.publicKey })).json()) as { id: string };
    assert.equal((await call(obj, 'POST', `/v1/cards/pair-${id}/answer`, owner, { values: { choice: 'approve' } })).status, 200);
    const token = ((await (await call(obj, 'GET', `/v1/pair/${id}`)).json()) as { token: string }).token;
    const posted = { id: 'c1', agent: 'claude:8d93', title: 'Push it?', origin: { harness: 'claude', session: '8d93', host: 'far-box' }, approvals: [{ pane: APPROVAL.pane, text: APPROVAL.text }] };
    assert.equal((await call(obj, 'POST', '/v1/cards', owner, posted)).status, 400, 'no carrier serves far-box yet');
    assert.equal((await openSocket(obj, 'spawner=car-1', token)).status, 200);
    const server = rt.sockets.at(-1)!;
    await obj.webSocketMessage(server as never, JSON.stringify({ type: 'spawner-hello', protocol: 1, self: 'far-box', hosts: ['far-box'], harnesses: ['claude'], capabilities: ['resume', 'type'], passkey: r.pins.passkey.credential, instance: 'p1' }));
    assert.equal((await call(obj, 'POST', '/v1/cards', owner, posted)).status, 201);
    const other = await call(obj, 'POST', '/v1/cards', owner, { ...posted, id: 'c2', origin: { harness: 'claude', session: '8d93', host: 'vandenberg' } });
    assert.equal(other.status, 400, 'the one carrier serves far-box and no other host');
    assert.equal(((await other.json()) as { error: string }).error, `this inbox does not type into pane ${APPROVAL.pane} on vandenberg: no client on that machine types approvals. Put the sentence in inline code in the card's text, so the person can copy it and type it into that pane`);
    assert.equal((await call(obj, 'GET', '/v1/cards/c2', owner)).status, 404, 'the refused card was never stored');
    obj = rt.make(); // hibernation before the answer: the socket stays open and the new object rebuilds its link
    const refused = await call(obj, 'POST', '/v1/cards/c1/answer', owner, { values: { approval_0: true }, version: 1 });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: string }).error, /sealed\.0/);
    const signed = await signApproval({ ...APPROVAL, card: 'c1', version: 1 }, { carrierKey: r.keys.publicKey, passkey: r.passkey }, { sign: signWith(r.auth), now: () => Date.now() });
    assert.equal((await call(obj, 'POST', '/v1/cards/c1/answer', owner, { values: { approval_0: true }, version: 1, sealed: { 0: { spawner: 'car-1', ...signed } } })).status, 200);
    const frame = frames(server).find((f) => f['type'] === 'type');
    assert.ok(frame, 'the carrier receives a type frame');
    assert.ok(!JSON.stringify(frame).includes(APPROVAL.text), 'the frame has no sentence');
    obj = rt.make(); // hibernation: the record and the claim are in storage
    await obj.webSocketMessage(server as never, JSON.stringify({ type: 'type-sent', id: frame['id'], at: Date.now(), digest: frame['digest'] }));
    assert.deepEqual(frames(server).at(-1), { type: 'ack', id: frame['id'] });
    const answer = (await (await call(obj, 'GET', '/v1/cards/c1', owner)).json()) as { answer?: { approvalResults?: ({ sentAt?: number; digest?: string; typedDigest?: string } | null)[] } };
    assert.ok(answer.answer?.approvalResults?.[0]?.sentAt, 'the report settled the claim after the object woke');
    assert.deepEqual([answer.answer.approvalResults[0].digest, answer.answer.approvalResults[0].typedDigest], [signed.digest, signed.digest]);
  });
});
