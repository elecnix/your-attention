// `Client.stream`: a transport that answers with a permanent status is not retried in a hot loop.
// A hosted inbox serves no event stream and says so with 410. Before this test, the client fell back to
// `/v1/stream` forever, retried it every second, and every retry woke the inbox's Durable Object.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';

/** A token in the shape a client sends; the fake inbox never checks it. */
const TOKEN = `aaaaaaaaaaaa.${'a'.repeat(64)}`;

interface FakeInbox {
  url: string;
  hits: string[];
  /** The address of each socket the client asked to open, with its query string. */
  upgraded: string[];
  /** End the event stream a `hold` inbox keeps open, as a live inbox ending its stream does. */
  end(): void;
  close(): Promise<void>;
}

/**
 * An inbox that refuses the socket upgrade and answers its event stream with `status`, the way a hosted
 * inbox answers `/v1/stream` with 410. Every request is recorded by path. With `hold`, the stream opens and stays
 * open until `end`, as a live inbox's does.
 */
async function fakeInbox(status: number, opts: { hold?: boolean; id?: string } = {}): Promise<FakeInbox> {
  const hits: string[] = [];
  const upgraded: string[] = [];
  let held: http.ServerResponse | undefined;
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://inbox').pathname;
    hits.push(path);
    if (path === '/v1/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'your-attention', protocol: 1, ...(opts.id ? { id: opts.id } : {}) }));
      return;
    }
    if ((path === '/v1/stream' || path === '/v1/poll') && opts.hold) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"hello","guidance":1,"at":1}\n\n');
      held = res;
      return;
    }
    if (path === '/v1/stream' || path === '/v1/poll') {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{"error":"this inbox serves events over the WebSocket at /v1/ws only"}');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });
  // A socket that never opens: the client must treat an answer instead of a socket as "no socket here".
  server.on('upgrade', (req, socket) => { hits.push('/v1/ws'); upgraded.push(req.url ?? '/'); socket.destroy(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    upgraded,
    end: () => { held?.end(); held = undefined; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

for (const status of [410]) {
  describe(`a stream answered with ${status}`, () => {
    let inbox: FakeInbox | undefined;
    afterEach(async () => { await inbox?.close(); });

    it('asks for the event stream once, then stops using it', async () => {
      inbox = await fakeInbox(status);
      const client = new Client({ url: inbox.url, token: TOKEN });
      const control = new AbortController();
      const stream = client.stream('pi:test', () => {}, control.signal);
      await sleep(1200);
      control.abort();
      await stream;
      const streams = inbox.hits.filter((h) => h === '/v1/stream').length;
      assert.equal(streams, 1, `the event stream was refused but requested ${streams} times`);
      assert.ok(inbox.hits.length <= 12, `the client made ${inbox.hits.length} requests in 1.2s`);
    });
  });
}

describe('the address of the socket a stream opens', () => {
  let inbox: FakeInbox | undefined;
  afterEach(async () => { await inbox?.close(); });

  it('carries the origin, the one place every transport carries it', async () => {
    inbox = await fakeInbox(410);
    const client = new Client({ url: inbox.url, token: TOKEN });
    const control = new AbortController();
    const origin = { harness: 'pi', session: 's1', name: 'Rename the retry flag', host: 'laptop', herdrPane: 'w7:p2' };
    const stream = client.stream('pi:test', () => {}, control.signal, 'ws', { origin });
    for (let i = 0; i < 100 && !inbox.upgraded.length; i++) await sleep(10);
    control.abort();
    await stream.catch(() => {});
    const at = new URL(inbox.upgraded[0] ?? '/', 'http://inbox');
    assert.equal(at.pathname, '/v1/ws');
    assert.equal(at.searchParams.get('agent'), 'pi:test');
    assert.deepEqual(JSON.parse(at.searchParams.get('origin') ?? 'null'), origin);
  });
});

describe('a stream answered with 401', () => {
  let inbox: FakeInbox | undefined;
  afterEach(async () => { await inbox?.close(); });

  it('stops instead of retrying a token the inbox refuses', async () => {
    inbox = await fakeInbox(401);
    const client = new Client({ url: inbox.url, token: TOKEN });
    const control = new AbortController();
    const stream = client.stream('pi:test', () => {}, control.signal);
    stream.catch(() => {});
    const refused = await Promise.race([
      stream.then(() => 'resolved', (e: Error) => e.message),
      sleep(800).then(() => 'still retrying'),
    ]);
    control.abort();
    await stream.catch(() => {});
    assert.match(String(refused), /401/, `expected the client to stop on 401, got ${refused}`);
  });
});

describe('a session that outlives its inbox address', () => {
  it('follows the config to a new address on its next attempt, and only when the config differs', async () => {
    const first = await fakeInbox(200, { hold: true });
    const second = await fakeInbox(410);
    const client = new Client({ url: first.url, token: TOKEN });
    const control = new AbortController();
    const stream = client.stream('claude:test', () => {}, control.signal, 'sse').catch(() => {});
    try {
      for (let i = 0; i < 200 && !first.hits.includes('/v1/stream'); i++) await sleep(10);
      assert.ok(first.hits.includes('/v1/stream'), 'the stream runs on the first address');
      assert.equal(client.follow({ url: first.url, token: TOKEN }), false, 'a config that names the same inbox changes nothing');
      assert.equal(client.follow({ url: second.url, token: TOKEN, id: 'inbox-b' }), false, 'a config that names another inbox changes nothing');
      assert.equal(client.follow({ url: second.url, token: TOKEN }), true, 'a new address moves the client');
      assert.equal(client.url, second.url);
      first.end();
      await first.close();
      for (let i = 0; i < 400 && !second.hits.includes('/v1/stream'); i++) await sleep(10);
      assert.ok(second.hits.includes('/v1/stream'), `the next attempt goes to the new address, got ${second.hits.join(', ')}`);
    } finally {
      control.abort();
      await stream;
      first.end();
      await first.close().catch(() => {});
      await second.close();
    }
  });

  it('still follows an id-less config after it learned its inbox id from a mirror', async () => {
    // A config with mirrors and no id: the stream learns the inbox's id from the first link, and that must not stop
    // `follow` from accepting the next address of the same, id-less, server.json.
    const first = await fakeInbox(200, { hold: true, id: 'inbox-a' });
    const moved = await fakeInbox(410);
    const client = new Client({ url: first.url, token: TOKEN, urls: [first.url] });
    const control = new AbortController();
    const stream = client.stream('claude:test', () => {}, control.signal, 'sse').catch(() => {});
    try {
      for (let i = 0; i < 200 && !first.hits.includes('/v1/stream'); i++) await sleep(10);
      assert.ok(first.hits.includes('/v1/info'), 'the client read the inbox id of its first link');
      assert.equal(client.follow({ url: moved.url, token: TOKEN }), true, 'the id it learned is not the id it began with');
      first.end();
      await first.close();
      for (let i = 0; i < 400 && !moved.hits.includes('/v1/stream'); i++) await sleep(10);
      assert.ok(moved.hits.includes('/v1/stream'), `the next attempt goes to the new address, got ${moved.hits.join(', ')}`);
    } finally {
      control.abort();
      await stream;
      first.end();
      await first.close().catch(() => {});
      await moved.close();
    }
  });
});
