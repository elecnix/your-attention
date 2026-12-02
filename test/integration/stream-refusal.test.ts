// A channel keeps its stream for as long as its process lives. One refused connection used to end it for good, so the
// session read offline in the inbox while its tools still answered: the person then treats a working agent as gone.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { presenceOf } from '../../web/queue.js';
import { start, until, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h.stop(); });

/** An inbox's address in front of a proxy that answers the next stream request with a status, or cuts the open one. */
interface Proxy {
  url: string;
  /** The statuses to answer the next stream requests with, in order. A 0 passes that request through, and a -1 drops
   * the request without an answer, which is what a dead link does. */
  plan: number[];
  /** How many stream requests the proxy passed on to the inbox, which only a fresh connection raises. */
  passed(): number;
  /** End the stream the proxy carries now, as a link that drops does. */
  cut(): void;
  /** How many stream requests were dropped without an answer, and how many the proxy answered with a status. */
  dropped(): number;
  refused(): number;
  close(): Promise<void>;
}

async function proxied(target: string): Promise<Proxy> {
  const plan: number[] = [];
  let open: { up: http.ClientRequest; res: http.ServerResponse } | undefined;
  let passed = 0;
  let dropped = 0;
  let refused = 0;
  const server = http.createServer((req, res) => {
    const isStream = (req.url ?? '').startsWith('/v1/stream');
    if (isStream && plan.length) {
      const status = plan.shift()!;
      if (status === -1) {
        dropped++;
        req.destroy();
        res.destroy();
        return;
      }
      if (status !== 0) {
        refused++;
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
    res.on('close', () => {
      if (!isStream || open?.up !== up) return;
      open = undefined;
      // A client that goes away leaves the request upstream open unless it is destroyed here.
      up.destroy();
    });
    req.pipe(up);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    plan,
    passed: () => passed,
    dropped: () => dropped,
    refused: () => refused,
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

/** Resolve with 'still running' after `ms`, and clear the timer as soon as the race is decided. */
function orStillRunning<T>(work: Promise<T>, ms: number): Promise<T | 'still running'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const later = new Promise<'still running'>((r) => { timer = setTimeout(() => r('still running'), ms); });
  return Promise.race([work, later]).finally(() => clearTimeout(timer));
}

/** Start one stream that records how it settled, so a test can say whether a refusal ended it. */
function streamOf(client: Client, agent: string, ctl: AbortController, onEvent: (ev: AgentEvent) => void = () => {}): { settled(): string | undefined; done: Promise<void> } {
  let outcome: string | undefined;
  const done = client.stream(agent, onEvent, ctl.signal, 'sse').then(() => { outcome = 'ended'; }, (e: Error) => { outcome = e.message; });
  return { settled: () => outcome, done };
}

describe('a stream the inbox refuses', () => {
  // One refusal is one case, whatever its status, so the two statuses that a later attempt clears share this test.
  for (const [status, why] of [[404, 'the 404 of a route a build lacks'], [503, 'the 503 of a deploy']] as [number, string][]) {
    it(`comes back after a ${status}, ${why}, with no new process`, async () => {
      const proxy = await proxied(h.server.url);
      const client = new Client({ url: proxy.url, token: h.agentToken });
      const agent = `claude:refused-${status}`;
      const ctl = new AbortController();
      const stream = streamOf(client, agent, ctl);
      try {
        await until(async () => (await rowOf(agent))?.online === true, 10_000);
        const seen = proxy.passed();
        // The link drops, and the inbox answers the reconnect with the status this case is about.
        proxy.plan.push(status);
        proxy.cut();
        // Only a stream request that reaches the inbox afterwards proves the stream lived on: the row is rewritten as
        // the old connection closes, so online alone would pass without a reconnect.
        await until(() => proxy.passed() > seen, 10_000);
        await until(async () => (await rowOf(agent))?.online === true, 10_000);
        assert.equal(stream.settled(), undefined, `the one ${status} did not end the stream`);
      } finally {
        ctl.abort();
        await stream.done;
        await proxy.close();
      }
    });
  }

  it('gives up after the refusals it allows, says why, and the row reads a lost channel', async () => {
    const proxy = await proxied(h.server.url);
    const client = new Client({ url: proxy.url, token: h.agentToken });
    const agent = 'claude:lost-404';
    const ctl = new AbortController();
    process.env['YOUR_ATTENTION_STREAM_REFUSALS'] = '2';
    const stream = streamOf(client, agent, ctl);
    try {
      await until(async () => (await rowOf(agent))?.online === true, 10_000);
      proxy.plan.push(404, 404);
      proxy.cut();
      const ended = await orStillRunning(stream.done.then(() => stream.settled()), 10_000);
      assert.notEqual(ended, 'still running', 'the allowed refusals end the stream');
      assert.match(String(ended), /refused this session's stream 2 times \(HTTP 404\)/);
      const presence = (await h.stored()).presence as Record<string, { online: boolean; lost?: { why: string } }>;
      assert.equal(presence[agent]?.lost?.why, "the inbox refused this session's stream 2 times (HTTP 404)");
      // The pill the person reads says the channel is lost rather than the agent away, and names the way back.
      const pill = presenceOf({ id: 'c1', agent, deliver: 'stream' } as never, { cards: [], answers: {}, states: {}, presence } as never)!;
      const [tone, why] = pill;
      assert.equal(tone, 'off');
      assert.match(String(why), /^Channel lost: the inbox refused this session's stream 2 times \(HTTP 404\)\. Restart the session to listen again$/);
      // A connection that opens is the channel back, so the row stops saying it is lost.
      const back = new Client({ url: h.server.url, token: h.agentToken });
      const again = new AbortController();
      const reopened = back.stream(agent, () => {}, again.signal, 'sse');
      try {
        await until(async () => (await h.stored()).presence[agent]?.lost === undefined, 10_000);
      } finally {
        again.abort();
        await reopened;
      }
    } finally {
      delete process.env['YOUR_ATTENTION_STREAM_REFUSALS'];
      ctl.abort();
      await stream.done;
      await proxy.close();
    }
  });

  it('keeps listening when a dead link fails and one 503 follows', async () => {
    // A link that never answers carries no status, so it must not count towards the refusals that mark a channel lost.
    // The limit is lowered here because each status-less failure waits out the exponential backoff, and the property is
    // the same one the default limit of eight proves with a minute of waiting.
    process.env['YOUR_ATTENTION_STREAM_REFUSALS'] = '3';
    const proxy = await proxied(h.server.url);
    const client = new Client({ url: proxy.url, token: h.agentToken });
    const agent = 'claude:dead-link';
    const ctl = new AbortController();
    const stream = streamOf(client, agent, ctl);
    try {
      await until(async () => (await rowOf(agent))?.online === true, 10_000);
      // Three stream requests that get no answer at all, then one 503. Only the 503 carries a status, so only it may
      // count towards the refusals that mark a channel lost.
      proxy.plan.push(-1, -1, -1);
      proxy.cut();
      await until(() => proxy.dropped() === 3, 30_000);
      proxy.plan.push(503);
      await until(() => proxy.refused() === 1, 30_000);
      assert.equal(stream.settled(), undefined, 'a dead link plus one 503 did not end the stream');
      const presence = (await h.stored()).presence as Record<string, { lost?: unknown }>;
      assert.equal(presence[agent]?.lost, undefined, 'the channel is not marked lost');
    } finally {
      delete process.env['YOUR_ATTENTION_STREAM_REFUSALS'];
      ctl.abort();
      await stream.done;
      await proxy.close();
    }
  });

  it('hands the same notice once across a reconnect', async () => {
    const proxy = await proxied(h.server.url);
    const agent = 'claude:notice-once';
    await h.postAsAgent({ id: 'notice-card', agent: 'claude:previous', title: 'Moved to you?', text: 'A card the test moves.' });
    const moved = await h.owner('POST', '/v1/cards/notice-card/reassign', { to: agent, why: 'the test moved it', from: 'claude:previous' });
    assert.equal(moved.status, 200, `the move was refused: ${moved.status}`);
    const client = new Client({ url: proxy.url, token: h.agentToken });
    const seen: string[] = [];
    const ctl = new AbortController();
    const stream = streamOf(client, agent, ctl, (ev) => { if (ev.type === 'reassigned') seen.push(ev.id); });
    try {
      await until(() => seen.length === 1, 10_000);
      const passed = proxy.passed();
      // The inbox sends a notice again on each stream that opens until its agent acknowledges it, so this reconnect
      // hands the same event a second time. The client must drop the copy, or the model reads it twice.
      proxy.cut();
      await until(() => proxy.passed() > passed, 10_000);
      await new Promise((r) => setTimeout(r, 500));
      assert.deepEqual(seen, [seen[0]], 'the same notice reached the session twice');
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
      const ended = await orStillRunning(stream.done.then(() => stream.settled()), 10_000);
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
