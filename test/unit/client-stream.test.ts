// `Client.stream`: a transport that answers with a permanent status is not retried in a hot loop.
// A hosted inbox serves no event stream and says so with 410. Before this test, the client fell back to
// `/v1/stream` forever, retried it every second, and every retry woke the inbox's Durable Object.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { Client, seriesFromEnv } from '../../src/client.ts';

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

describe('a session of a series', () => {
  let inbox: FakeInbox | undefined;
  afterEach(async () => { await inbox?.close(); });

  it('reads the series from YOUR_ATTENTION_SERIES, and only a name counts', () => {
    assert.equal(seriesFromEnv({ YOUR_ATTENTION_SERIES: 'friction-report' }), 'friction-report');
    assert.equal(seriesFromEnv({ YOUR_ATTENTION_SERIES: ' friction-report ' }), 'friction-report');
    assert.equal(seriesFromEnv({}), undefined);
    assert.equal(seriesFromEnv({ YOUR_ATTENTION_SERIES: '' }), undefined);
  });

  it('puts the series in the stream address, beside the instance', async () => {
    inbox = await fakeInbox(410);
    const client = new Client({ url: inbox.url, token: TOKEN, series: 'friction-report' });
    const control = new AbortController();
    const stream = client.stream('pi:test', () => {}, control.signal, 'ws');
    for (let i = 0; i < 100 && !inbox.upgraded.length; i++) await sleep(10);
    control.abort();
    await stream.catch(() => {});
    const at = new URL(inbox.upgraded[0] ?? '/', 'http://inbox');
    assert.equal(at.searchParams.get('series'), 'friction-report');
    assert.ok(at.searchParams.get('instance'));
  });

  it('posts each card with the series, unless the card names its own', async () => {
    const bodies: Record<string, unknown>[] = [];
    const server = http.createServer((req, res) => {
      let data = '';
      req.on('data', (c) => { data += c; });
      req.on('end', () => {
        if (req.url === '/v1/cards') bodies.push(JSON.parse(data) as Record<string, unknown>);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(req.url === '/v1/info' ? '{"name":"your-attention","protocol":1,"checks":{"diagrams":true,"body":true}}' : '{"id":"c1","agent":"pi:test","title":"Which?","version":1}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const client = new Client({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: TOKEN, series: 'friction-report' });
      await client.post({ agent: 'pi:test', title: 'Which?' });
      await client.post({ agent: 'pi:test', title: 'Which?', series: 'other' });
      assert.deepEqual(bodies.map((b) => b['series']), ['friction-report', 'other']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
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
  /**
   * Run an event stream against one inbox, try the configs a test names, follow a config for a second inbox, and end
   * the first stream. Answers whether each refused config left the client alone and whether the next attempt went to
   * the second inbox. The inboxes close in `finally`, so a failed assertion cannot leave one listening.
   */
  async function followWhen(opts: { id?: string; mirrors?: boolean; probeRefusals?: boolean } = {}): Promise<{ followed: boolean; moved: string[]; refusals: boolean[] }> {
    const first = await fakeInbox(200, { hold: true, id: opts.id });
    const moved = await fakeInbox(410);
    const client = new Client({ url: first.url, token: TOKEN, ...(opts.mirrors ? { urls: [first.url] } : {}) });
    const control = new AbortController();
    const stream = client.stream('claude:test', () => {}, control.signal, 'sse').catch(() => {});
    try {
      for (let i = 0; i < 200 && !first.hits.includes('/v1/stream'); i++) await sleep(10);
      assert.ok(first.hits.includes('/v1/stream'), 'the stream runs on the first address');
      const refusals = opts.probeRefusals
        ? [client.follow({ url: first.url, token: TOKEN }), client.follow({ url: moved.url, token: TOKEN, id: 'inbox-b' })]
        : [];
      const followed = client.follow({ url: moved.url, token: TOKEN });
      assert.equal(client.url, followed ? moved.url : first.url);
      first.end();
      await first.close();
      for (let i = 0; i < 400 && !moved.hits.includes('/v1/stream'); i++) await sleep(10);
      return { followed, moved: moved.hits, refusals };
    } finally {
      control.abort();
      await stream;
      first.end();
      await first.close().catch(() => {});
      await moved.close();
    }
  }

  it('follows the config to a new address on its next attempt, and only when the config differs', async () => {
    const { followed, moved, refusals } = await followWhen({ probeRefusals: true });
    assert.deepEqual(refusals, [false, false], 'the same inbox, and a config that names another one, change nothing');
    assert.equal(followed, true, 'a new address moves the client');
    assert.ok(moved.includes('/v1/stream'), `the next attempt goes to the new address, got ${moved.join(', ')}`);
  });

  it('still follows an id-less config after it learned its inbox id from a mirror', async () => {
    // A config with mirrors and no id: the stream learns the inbox's id from the first link, and that must not stop
    // `follow` from accepting the next address of the same, id-less, server.json.
    const { followed, moved } = await followWhen({ mirrors: true, id: 'inbox-a' });
    assert.equal(followed, true, 'the id it learned is not the id it began with');
    assert.ok(moved.includes('/v1/stream'), `the next attempt goes to the new address, got ${moved.join(', ')}`);
  });
});

describe('a call that was in flight when the inbox moved', () => {
  it('does not write the old address back when it ends', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const server = http.createServer(async (req, res) => {
      if ((req.url ?? '').startsWith('/v1/unread')) await gate;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"unread":0,"cards":[]}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const first = `http://127.0.0.1:${port}`;
    const client = new Client({ url: first, token: TOKEN });
    try {
      const pending = client.unread();
      await sleep(50);
      assert.equal(client.follow({ url: 'http://127.0.0.1:9', token: TOKEN }), true, 'the inbox moved while the call waited');
      release();
      await pending;
      assert.equal(client.url, 'http://127.0.0.1:9', 'the call that ended afterwards left the new address alone');
    } finally {
      release();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
