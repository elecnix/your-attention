// A spawner on your own inbox: it pairs for its hosts, dials /v1/ws?spawner=<id>, and receives a start request the inbox
// stored while it was away, in the first frames after its next hello.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { start, until, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h.stop(); });

/** Pair a spawner for `hosts` through the HTTP routes, approve it as the person, and return its token. */
async function pair(hosts: string[]): Promise<string> {
  const res = await fetch(`${h.server.url}/v1/pair`, { method: 'POST', body: JSON.stringify({ name: 'reference spawner', role: 'spawner', hosts }) });
  assert.equal(res.status, 201);
  const { id } = (await res.json()) as { id: string };
  assert.equal((await h.owner('POST', `/v1/cards/pair-${id}/answer`, { values: { choice: 'approve' } })).status, 200);
  return ((await (await fetch(`${h.server.url}/v1/pair/${id}`)).json()) as { token: string }).token;
}

/** A spawner socket and every frame it received. */
async function dial(token: string, id: string, hosts: string[]) {
  const frames: Record<string, unknown>[] = [];
  const ws = new WebSocket(`${h.server.url.replace('http', 'ws')}/v1/ws?spawner=${id}`, { headers: { authorization: `Bearer ${token}` } });
  const closed = new Promise<{ code: number; reason: string }>((r) => ws.on('close', (code, reason) => r({ code, reason: String(reason) })));
  ws.on('message', (d) => frames.push(JSON.parse(String(d)) as Record<string, unknown>));
  await new Promise<void>((r, j) => { ws.once('open', () => r()); ws.once('error', j); });
  ws.send(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: hosts[0], hosts, harnesses: ['claude'], capabilities: ['resume'], instance: 'test' }));
  return { ws, frames, closed };
}

describe('a spawner on your own inbox', () => {
  it('receives a stored start after a reconnect, and the record keeps its frames', async () => {
    const token = await pair(['hawthorne']);
    const first = await dial(token, 'ref-1', ['hawthorne']);
    await until(async () => ((await (await h.owner('GET', '/v1/spawners')).json()) as { spawners: { id: string; connected: boolean }[] }).spawners.find((s) => s.id === 'ref-1' && s.connected));
    first.ws.close();
    await first.closed;
    await until(async () => ((await (await h.owner('GET', '/v1/spawners')).json()) as { spawners: { id: string; connected: boolean }[] }).spawners.find((s) => s.id === 'ref-1' && !s.connected));

    assert.equal((await h.postAsAgent({ id: 'c1', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne' } })).status, 201);
    const asked = await h.owner('POST', '/v1/cards/c1/start', {});
    assert.equal(asked.status, 201);
    const { start: stored } = (await asked.json()) as { start: { id: string; state: string } };
    assert.equal(stored.state, 'stored');

    const second = await dial(token, 'ref-1', ['hawthorne']);
    const frame = await until(() => second.frames.find((f) => f['type'] === 'start'));
    assert.equal(frame['id'], stored.id);
    assert.equal(frame['session'], '8d93');
    second.ws.send(JSON.stringify({ type: 'start-accepted', id: stored.id }));
    second.ws.send(JSON.stringify({ type: 'start-started', id: stored.id, host: 'hawthorne', place: 'tmux:ya-8d93' }));
    await until(() => second.frames.filter((f) => f['type'] === 'ack').length === 2);
    const { starts } = (await (await h.owner('GET', '/v1/starts?card=c1')).json()) as { starts: { state: string; frames: { type: string }[] }[] };
    assert.equal(starts[0]?.state, 'started');
    assert.deepEqual(starts[0]?.frames.map((f) => f.type), ['start-accepted', 'start-started']);
    second.ws.close();
  });

  it('keeps a spawner that signed in with an auth frame past the heartbeat', async () => {
    const fast = await start({ heartbeatMs: 40 });
    try {
      const res = await fetch(`${fast.server.url}/v1/pair`, { method: 'POST', body: JSON.stringify({ name: 'auth-frame spawner', role: 'spawner', hosts: ['hawthorne'] }) });
      const { id } = (await res.json()) as { id: string };
      assert.equal((await fast.owner('POST', `/v1/cards/pair-${id}/answer`, { values: { choice: 'approve' } })).status, 200);
      const { token } = (await (await fetch(`${fast.server.url}/v1/pair/${id}`)).json()) as { token: string };
      const ws = new WebSocket(`${fast.server.url.replace('http', 'ws')}/v1/ws?spawner=ref-auth`);
      let closed = false;
      ws.on('close', () => { closed = true; });
      await new Promise<void>((r, j) => { ws.once('open', () => r()); ws.once('error', j); });
      ws.send(JSON.stringify({ type: 'auth', token }));
      ws.send(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: 'hawthorne', hosts: ['hawthorne'], harnesses: ['claude'], capabilities: ['resume'], instance: 'test' }));
      await until(async () => ((await (await fast.owner('GET', '/v1/spawners')).json()) as { spawners: { id: string; connected: boolean }[] }).spawners.find((s) => s.id === 'ref-auth' && s.connected));
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(closed, false, 'ten heartbeats passed and the socket is still open');
      ws.close();
    } finally {
      await fast.stop();
    }
  });

  it('refuses a hello with a host the person did not approve, and names it', async () => {
    const token = await pair(['hawthorne']);
    const s = await dial(token, 'ref-2', ['hawthorne', 'vandenberg']);
    const { code, reason } = await s.closed;
    assert.equal(code, 4403);
    assert.match(reason, /vandenberg/);
  });

  it('refuses the spawner token on the card and state routes, and on an agent socket', async () => {
    const token = await pair(['hawthorne']);
    for (const path of ['/v1/state', '/v1/cards', '/v1/search?q=x']) {
      assert.equal((await fetch(`${h.server.url}${path}`, { headers: { authorization: `Bearer ${token}` } })).status, 403, path);
    }
    const ws = new WebSocket(`${h.server.url.replace('http', 'ws')}/v1/ws?agent=claude:8d93`, { headers: { authorization: `Bearer ${token}` } });
    const outcome = await new Promise<string>((r) => { ws.once('unexpected-response', (_req, res) => r(String(res.statusCode))); ws.once('open', () => r('open')); });
    assert.equal(outcome, '403');
  });
});
