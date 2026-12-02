// A channel keeps its stream for as long as its process lives. One refused connection used to end it for good, so the
// session read offline in the inbox while its tools still answered: the person then treats a working agent as gone.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import { start, until, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h.stop(); });

/** An inbox's address in front of a proxy that answers the next stream request with a status, or cuts the open one. */
interface Proxy {
  url: string;
  /** The statuses to answer the next stream requests with, in order. A 0 passes that request through to the inbox. */
  plan: number[];
  /** How many stream requests the proxy passed on to the inbox, which only a fresh connection raises. */
  passed(): number;
  /** End the stream the proxy carries now, as a link that drops does. */
  cut(): void;
  close(): Promise<void>;
}

async function proxied(target: string): Promise<Proxy> {
  const plan: number[] = [];
  let open: { up: http.ClientRequest; res: http.ServerResponse } | undefined;
  let passed = 0;
  const server = http.createServer((req, res) => {
    const isStream = (req.url ?? '').startsWith('/v1/stream');
    if (isStream && plan.length) {
      const status = plan.shift()!;
      if (status !== 0) {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `the proxy refuses with ${status}` }));
        return;
      }
    }
    if (isStream) passed++;
    const up = http.request(`${target}${req.url}`, { method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 500, answer.headers);
      answer.pipe(res);
    });
    if (isStream) open = { up, res };
    up.on('error', () => res.destroy());
    res.on('close', () => { if (isStream && open?.up === up) open = undefined; });
    req.pipe(up);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    plan,
    passed: () => passed,
    // Destroying only the request upstream leaves the answer the client reads open, so the client would still believe
    // its stream is alive. A link that drops ends both ends.
    cut: () => { const now = open; open = undefined; now?.res.destroy(); now?.up.destroy(); },
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

/** Whether the inbox reads this agent online right now, and the time of that reading. */
async function rowOf(agent: string): Promise<{ online: boolean; lastSeen: number } | undefined> {
  const presence = (await h.stored()).presence as Record<string, { online: boolean; lastSeen: number }>;
  const row = presence[agent];
  return row ? { online: row.online, lastSeen: row.lastSeen } : undefined;
}

/** Start one stream that records how it settled, so a test can say whether a refusal ended it. */
function streamOf(client: Client, agent: string, ctl: AbortController): { settled(): string | undefined; done: Promise<void> } {
  let outcome: string | undefined;
  const done = client.stream(agent, () => {}, ctl.signal, 'sse').then(() => { outcome = 'ended'; }, (e: Error) => { outcome = e.message; });
  return { settled: () => outcome, done };
}

describe('a stream the inbox refuses', () => {
  it('comes back after a 404, with no new process, and the row reads online again', async () => {
    const proxy = await proxied(h.server.url);
    const client = new Client({ url: proxy.url, token: h.agentToken });
    const agent = 'claude:refused-404';
    const ctl = new AbortController();
    const stream = streamOf(client, agent, ctl);
    try {
      await until(async () => (await rowOf(agent))?.online === true, 10_000);
      const seen = proxy.passed();
      // The link drops, and the inbox answers the reconnect with a 404, as an inbox being upgraded does.
      proxy.plan.push(404);
      proxy.cut();
      // Only a stream request that reaches the inbox afterwards proves the stream lived on: the row is rewritten as
      // the old connection closes, so online alone would pass without a reconnect.
      await until(() => proxy.passed() > seen, 10_000);
      await until(async () => (await rowOf(agent))?.online === true, 10_000);
      assert.equal(stream.settled(), undefined, 'the one 404 did not end the stream');
    } finally {
      ctl.abort();
      await stream.done;
      await proxy.close();
    }
  });

  it('comes back after a 503, the deploy the session is meant to sit through', async () => {
    const proxy = await proxied(h.server.url);
    const client = new Client({ url: proxy.url, token: h.agentToken });
    const agent = 'claude:refused-503';
    const ctl = new AbortController();
    const stream = streamOf(client, agent, ctl);
    try {
      await until(async () => (await rowOf(agent))?.online === true, 10_000);
      const seen = proxy.passed();
      proxy.plan.push(503);
      proxy.cut();
      await until(() => proxy.passed() > seen, 10_000);
      await until(async () => (await rowOf(agent))?.online === true, 10_000);
      assert.equal(stream.settled(), undefined, 'one 503 did not end the stream');
    } finally {
      ctl.abort();
      await stream.done;
      await proxy.close();
    }
  });

  it('ends for good on a 401, says the token was refused, and the row goes offline', async () => {
    const proxy = await proxied(h.server.url);
    const client = new Client({ url: proxy.url, token: h.agentToken });
    const agent = 'claude:refused-401';
    const ctl = new AbortController();
    const stream = streamOf(client, agent, ctl);
    try {
      await until(async () => (await rowOf(agent))?.online === true, 10_000);
      proxy.plan.push(401);
      proxy.cut();
      const ended = await Promise.race([stream.done.then(() => stream.settled()), new Promise<'still running'>((r) => setTimeout(() => r('still running'), 10_000))]);
      assert.notEqual(ended, 'still running', 'a refused token ends the stream');
      assert.match(String(ended), /401/);
      assert.match(String(ended), /token/);
      // With no stream left, the sweep ends presence after its grace, and nothing brings it back.
      await until(async () => (await rowOf(agent))?.online === false, 10_000);
    } finally {
      ctl.abort();
      await stream.done;
      await proxy.close();
    }
  });
});
