// A request the inbox, a bridge or a relay cannot read is refused, and the process keeps serving everyone else. Each case
// runs the real command as its own process, because what a bad request must not do is end one.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { relayClient, relayServer } from '../../src/node/links.ts';
import { CLI_ARGS, serveForTest, start, startDeadline, until, type CliServer, type Harness } from './harness.ts';

const KEY = 'relay-test-key';
const UPGRADE = 'Host: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n';
/** A text frame a client did not mask, which the protocol forbids. */
const UNMASKED = Buffer.from([0x81, 0x01, 0x61]);
/** The close frame for a protocol error, code 1002. */
const PROTOCOL_ERROR = Buffer.from([0x88, 0x02, 0x03, 0xea]);

/** Send `head` over a raw socket, then `frame` once the far end switched protocols, and give what came back by the time
 * the far end closed. A process that ended reads as whatever it sent before that. */
function raw(url: string, head: string, frame?: Buffer): Promise<Buffer> {
  return new Promise((resolve) => {
    let got = Buffer.alloc(0);
    let sent = false;
    const s = net.connect(Number(new URL(url).port), '127.0.0.1', () => s.write(head));
    s.on('data', (d) => {
      got = Buffer.concat([got, d]);
      if (frame && !sent && got.includes('\r\n\r\n')) { sent = true; s.write(frame); }
      // The far end said why it closes, and waits for this end to go.
      if (sent && got.includes(PROTOCOL_ERROR)) s.destroy();
    });
    s.on('error', () => {});
    s.on('close', () => resolve(got));
  });
}

// A case that times out never reaches its `stop`, so the file's end stops what is left.
const children = new Set<ChildProcess>();
process.on('exit', () => { for (const c of children) c.kill('SIGKILL'); });

/** Run `your-attention <args>` until `stop`, once it printed the address it listens on. */
async function command(...args: string[]): Promise<{ url: string; child: ChildProcess; stop(): Promise<void> }> {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...CLI_ARGS, ...args], { env: { ...process.env, YOUR_ATTENTION_RELAY_KEY: KEY }, stdio: ['ignore', 'ignore', 'pipe'] });
  children.add(child);
  const exited = new Promise<void>((r) => { child.once('close', () => { children.delete(child); r(); }); });
  let printed = '';
  child.stderr!.on('data', (b: Buffer) => { printed += b.toString('utf8'); });
  const url = await until(() => /http:\/\/127\.0\.0\.1:\d+/.exec(printed)?.[0], startDeadline().ms, () => `an address from ${args[0]}, which printed: ${printed}`);
  return { url, child, stop: async () => { child.kill(); await exited; } };
}

/** The status of a plain request, or why none came. */
const status = (url: string): Promise<number | string> => fetch(url).then((r) => r.status, (e: Error) => String((e.cause as { code?: string } | undefined)?.code ?? e.message));

describe('a relay that gets a request it cannot read', () => {
  let relay: Awaited<ReturnType<typeof command>>;
  const register = async (id: string): Promise<{ ws: WebSocket; frames: { t: string }[]; closed: Promise<number> }> => {
    const ws = new WebSocket(`${relay.url.replace('http', 'ws')}/connect?inbox=${id}`, { headers: { 'x-relay-key': KEY } });
    const frames: { t: string }[] = [];
    ws.on('message', (d) => { frames.push(JSON.parse(String(d)) as { t: string }); });
    ws.on('error', () => {});
    const closed = new Promise<number>((r) => { ws.on('close', (code) => r(code)); });
    await new Promise((r) => { ws.on('open', r); });
    return { ws, frames, closed };
  };
  const serving = async (): Promise<void> => {
    assert.equal(await status(`${relay.url}/i/nobody/`), 404, 'the relay still answers');
    assert.equal(relay.child.exitCode, null);
  };
  // A process of its own for each case, so one that ends leaves the others their own verdict.
  const withRelay = (run: () => Promise<void>) => async (): Promise<void> => {
    relay = await command('relay', '--port', '0', '--host', '127.0.0.1');
    try { await run(); } finally { await relay.stop(); }
  };

  it('answers 400 to an upgrade whose target is no address', { timeout: 15_000 }, withRelay(async () => {
    assert.match(String(await raw(relay.url, `GET // HTTP/1.1\r\n${UPGRADE}\r\n`)), /^HTTP\/1\.1 400 /);
    await serving();
  }));

  it('drops a request whose caller leaves in the middle of its body', { timeout: 15_000 }, withRelay(async () => {
    const inbox = await register('victim');
    const s = net.connect(Number(new URL(relay.url).port), '127.0.0.1', () => s.write('POST /i/victim/ HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\na', () => setTimeout(() => s.destroy(), 50)));
    // The relay noticed the caller left once it tells the inbox so, and a relay that ended closes the socket.
    await Promise.race([inbox.closed, until(() => inbox.frames.find((f) => f.t === 'cancel'))]);
    await serving();
    assert.deepEqual(inbox.frames.map((f) => f.t), ['cancel'], 'the inbox never gets half a request');
    inbox.ws.terminate();
  }));

  it('answers 413 to a body its link to the inbox cannot carry, and keeps the link', { timeout: 60_000 }, withRelay(async () => {
    const inbox = await register('victim');
    const post = (length: number, sent: Buffer | string): Promise<Buffer> => new Promise((resolve) => {
      let got = Buffer.alloc(0);
      const s = net.connect(Number(new URL(relay.url).port), '127.0.0.1', () => { s.write(`POST /i/victim/ HTTP/1.1\r\nHost: x\r\n${length ? `Content-Length: ${length}` : 'Transfer-Encoding: chunked'}\r\n\r\n`); s.write(sent); });
      s.on('data', (d) => { got = Buffer.concat([got, d]); s.destroy(); });
      s.on('error', () => {});
      s.on('close', () => resolve(got));
    });
    assert.match(String(await post(422_576_128, '')), /^HTTP\/1\.1 413 /, 'a stated length is refused before the body arrives');
    const size = 65 * 1024 * 1024;
    assert.match(String(await post(0, Buffer.concat([Buffer.from(`${size.toString(16)}\r\n`), Buffer.alloc(size), Buffer.from('\r\n')]))), /^HTTP\/1\.1 413 /, 'an unstated one once it passes the limit');
    assert.equal(inbox.ws.readyState, WebSocket.OPEN);
    await serving();
    inbox.ws.terminate();
  }));

  // The order that loses the answer, forced: this caller reads nothing until it has sent its whole body, and 32 MB or
  // more of that body are behind the refusal, more than the sockets between the two ends hold.
  for (const framing of ['unstated', 'stated'] as const) {
    it(`gets its 413 to a caller of an ${framing} length that reads only after it sent the whole body`, { timeout: 60_000 }, withRelay(async () => {
      const inbox = await register('victim');
      const parts = [65, 32].map((mb) => Buffer.alloc(mb * 1024 * 1024));
      const chunked = framing === 'unstated';
      const header = chunked ? 'Transfer-Encoding: chunked' : `Content-Length: ${parts.reduce((n, p) => n + p.length, 0)}`;
      const s = net.connect(Number(new URL(relay.url).port), '127.0.0.1');
      s.pause();
      let failed = 'none';
      s.on('error', (e: NodeJS.ErrnoException) => { failed = e.code ?? e.message; });
      s.write(`POST /i/victim/ HTTP/1.1\r\nHost: x\r\n${header}\r\n\r\n`);
      for (const part of parts) {
        if (chunked) s.write(`${part.length.toString(16)}\r\n`);
        s.write(part);
        if (chunked) s.write('\r\n');
      }
      await new Promise((r) => { s.write(chunked ? '0\r\n\r\n' : '', r); });
      let got = '';
      s.on('data', (d) => { got += String(d); s.destroy(); });
      const closed = new Promise((r) => { s.on('close', r); });
      s.resume();
      if (!s.closed) await closed;
      assert.match(got, /^HTTP\/1\.1 413 /, `the caller read its answer; its socket error was ${failed}`);
      assert.equal(inbox.ws.readyState, WebSocket.OPEN);
      await serving();
      inbox.ws.terminate();
    }));
  }

  it('closes on a caller that goes on sending long after its 413', { timeout: 60_000 }, withRelay(async () => {
    const inbox = await register('victim');
    const s = net.connect(Number(new URL(relay.url).port), '127.0.0.1');
    s.on('data', () => {});
    s.on('error', () => {});
    let open = true;
    const closed = new Promise<void>((r) => { s.on('close', () => { open = false; r(); }); });
    s.write('POST /i/victim/ HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n');
    const megabyte = Buffer.concat([Buffer.from('100000\r\n'), Buffer.alloc(1024 * 1024), Buffer.from('\r\n')]);
    let sent = 0;
    // The limit, the same again that the relay reads and drops, and room for what the sockets hold.
    while (open && sent < 192) {
      if (await new Promise((r) => { s.write(megabyte, r); })) break;
      sent++;
    }
    s.destroy();
    await closed;
    assert.ok(sent < 192, `the relay still took the body after ${sent} MB`);
    await serving();
    inbox.ws.terminate();
  }));

  it('takes a frame about a request only from the inbox the request went to', { timeout: 15_000 }, withRelay(async () => {
    const [inbox, other] = [await register('victim'), await register('other')];
    const caller = fetch(`${relay.url}/i/victim/`).then((r) => r.text());
    await until(() => inbox.frames.find((f) => f.t === 'req'));
    for (const f of ['{"t":"head","id":"1","status":200,"headers":{}}', '{"t":"data","id":"1","chunk":"Zm9yZ2Vk"}', '{"t":"end","id":"1"}']) other.ws.send(f);
    // The relay reads one socket's frames in order, so the pong says it read the three before the ping.
    await new Promise((r) => { other.ws.once('pong', r); other.ws.ping(); });
    for (const f of ['{"t":"head","id":"1","status":200,"headers":{}}', '{"t":"data","id":"1","chunk":"b3du"}', '{"t":"end","id":"1"}']) inbox.ws.send(f);
    assert.equal(await caller, 'own');
    inbox.ws.terminate();
    other.ws.terminate();
  }));

  it('answers 502 when the inbox ends a request it never answered, and when it registers again meanwhile', { timeout: 15_000 }, withRelay(async () => {
    const first = await register('victim');
    const caller = status(`${relay.url}/i/victim/`);
    await until(() => first.frames.find((f) => f.t === 'req'));
    first.ws.send('{"t":"end","id":"1"}');
    assert.equal(await caller, 502);
    const waiting = status(`${relay.url}/i/victim/`);
    await until(() => first.frames.find((f) => f.t === 'req' && (f as { id?: string }).id === '2'));
    const second = await register('victim');
    assert.equal(await waiting, 502);
    second.ws.terminate();
  }));

  it('lets go of the socket of an upgrade it refused, whatever the client does', { timeout: 15_000 }, withRelay(async () => {
    const closed = (target: string): Promise<string> => new Promise((resolve) => {
      let got = '';
      // allowHalfOpen: this client never closes its own side, and it sends more than the relay reads.
      const s = net.connect({ port: Number(new URL(relay.url).port), host: '127.0.0.1', allowHalfOpen: true }, () => s.write(`GET ${target} HTTP/1.1\r\n${UPGRADE}\r\n`));
      s.on('data', (d) => { got += String(d); s.write('x'.repeat(100)); });
      s.on('error', () => {});
      // The write after the far end let go fails, which is what closes this side.
      const poke = setInterval(() => s.write('x'), 50);
      s.on('close', () => { clearInterval(poke); resolve(got); });
    });
    assert.match(await closed('//'), /^HTTP\/1\.1 400 /);
    assert.match(await closed('/connect'), /^HTTP\/1\.1 401 /);
    await serving();
  }));

  const HEAD = '"t":"head","id":"1"';
  for (const [what, frame] of [['is not JSON', 'nope'], ['is JSON null', 'null'], ['has no request id', '{"t":"end"}'], ['is of no kind the relay knows', '{"t":"wat","id":"1"}'], ['brings a body before its head', '{"t":"data","id":"1","chunk":"aGk="}'], ['carries a status no response has', `{${HEAD},"status":7,"headers":{}}`], ['carries text for headers', `{${HEAD},"status":200,"headers":"a\\r\\nb"}`], ['carries a header no response can', `{${HEAD},"status":500,"headers":{"a":"\\n"}}`]] as const) {
    it(`closes the socket of an inbox whose frame ${what}, and its callers hear the inbox left`, { timeout: 15_000 }, withRelay(async () => {
      const inbox = await register('victim');
      const caller = status(`${relay.url}/i/victim/`);
      await until(() => inbox.frames.find((f) => f.t === 'req'));
      inbox.ws.send(frame);
      // What a real inbox sends next, which must not turn the refused head into a 200.
      inbox.ws.send('{"t":"data","id":"1","chunk":"aGk="}');
      inbox.ws.send('{"t":"end","id":"1"}');
      assert.equal(await inbox.closed, 1008);
      assert.equal(await caller, 502);
      await serving();
    }));
  }

  it('closes the socket of an inbox that breaks the WebSocket protocol', { timeout: 15_000 }, withRelay(async () => {
    const got = await raw(relay.url, `GET /connect?inbox=victim HTTP/1.1\r\nx-relay-key: ${KEY}\r\n${UPGRADE}\r\n`, UNMASKED);
    assert.ok(got.includes(PROTOCOL_ERROR), String(got));
    await serving();
  }));
});

describe('a relay whose refused caller stops sending', () => {
  it('closes the connection once it has waited long enough', { timeout: 15_000 }, async () => {
    const relay = await relayServer({ port: 0, host: '127.0.0.1', key: KEY, drainMs: 200 });
    const inbox = new WebSocket(`${relay.url.replace('http', 'ws')}/connect?inbox=victim`, { headers: { 'x-relay-key': KEY } });
    try {
      await new Promise((r) => { inbox.on('open', r); });
      // A stated length over the limit, and not one byte of it: the answer comes, and then the relay ends the wait.
      const got = await raw(relay.url, 'POST /i/victim/ HTTP/1.1\r\nHost: x\r\nContent-Length: 422576128\r\n\r\n');
      assert.match(String(got), /^HTTP\/1\.1 413 [\s\S]*at most \d+ bytes/);
    } finally {
      inbox.terminate();
      await relay.close();
    }
  });
});

describe('a bridge that gets a request it cannot read', () => {
  let h: Harness;
  before(async () => { h = await start(); });
  after(async () => { await h.stop(); });
  const withBridge = (run: (b: Awaited<ReturnType<typeof command>>) => Promise<void>) => async (): Promise<void> => {
    const b = await command('bridge', '--upstream', h.server.url, '--port', '0');
    try {
      await run(b);
      assert.equal(await status(`${b.url}/v1/info`), 200, 'the bridge still answers');
      assert.equal(b.child.exitCode, null);
    } finally { await b.stop(); }
  };

  for (const target of ['x://y/', '/v1/ws?agent=x#part']) {
    it(`answers 400 to an upgrade to ${target}`, { timeout: 15_000 }, withBridge(async (b) => {
      assert.match(String(await raw(b.url, `GET ${target} HTTP/1.1\r\n${UPGRADE}\r\n`)), /^HTTP\/1\.1 400 /);
    }));
  }

  it('answers 400 to a request whose target is no path, which would name another host', { timeout: 15_000 }, withBridge(async (b) => {
    assert.match(String(await raw(b.url, 'GET x://y/ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')), /^HTTP\/1\.1 400 /);
  }));

  it('closes the socket of a client that breaks the WebSocket protocol', { timeout: 15_000 }, withBridge(async (b) => {
    const got = await raw(b.url, `GET /v1/ws?agent=x HTTP/1.1\r\n${UPGRADE}\r\n`, UNMASKED);
    assert.ok(got.includes(PROTOCOL_ERROR), String(got));
  }));
});

describe('an inbox that gets a request it cannot read', () => {
  const withInbox = (run: (s: CliServer) => Promise<void>) => async (): Promise<void> => {
    const s = await serveForTest('ya-malformed-');
    try {
      await run(s);
      assert.equal(await status(`${s.url}/v1/info`), 200, 'the inbox still answers');
    } finally { await s.close(); }
  };

  it('answers 400 to an upgrade whose target is no address', { timeout: 15_000 }, withInbox(async (s) => {
    assert.match(String(await raw(s.url, `GET // HTTP/1.1\r\n${UPGRADE}\r\n`)), /^HTTP\/1\.1 400 /);
  }));

  for (const [who, query] of [['an agent', 'agent=x'], ['a spawner', 'spawner=x']] as const) {
    it(`closes the socket of ${who} that breaks the WebSocket protocol before it signs in`, { timeout: 15_000 }, withInbox(async (s) => {
      const got = await raw(s.url, `GET /v1/ws?${query} HTTP/1.1\r\n${UPGRADE}\r\n`, UNMASKED);
      assert.ok(got.includes(PROTOCOL_ERROR), String(got));
    }));
  }

  it('closes the socket of a page that breaks the WebSocket protocol', { timeout: 15_000 }, withInbox(async (s) => {
    const got = await raw(s.url, `GET /v1/ws?page=1 HTTP/1.1\r\nAuthorization: Bearer ${s.read('owner-token')}\r\n${UPGRADE}\r\n`, UNMASKED);
    assert.ok(got.includes(PROTOCOL_ERROR), String(got));
  }));

  it('answers 400 to an agent id that is too long', { timeout: 15_000 }, withInbox(async (s) => {
    const got = await raw(s.url, `GET /v1/ws?agent=${'a'.repeat(81)} HTTP/1.1\r\nAuthorization: Bearer ${s.read('agent-token')}\r\n${UPGRADE}\r\n`);
    assert.match(String(got), /^HTTP\/1\.1 400 /);
  }));
});

describe('an inbox whose relay sends a frame it cannot read', () => {
  it('drops that connection and dials the relay again', { timeout: 15_000 }, async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise((r) => { wss.on('listening', r); });
    const codes: number[] = [];
    let dials = 0;
    wss.on('connection', (ws) => {
      dials++;
      ws.on('close', (code) => codes.push(code));
      if (dials === 1) ws.send('nope');
    });
    const link = relayClient({ relay: `http://127.0.0.1:${(wss.address() as net.AddressInfo).port}`, key: KEY, inboxId: 'victim', local: 'http://127.0.0.1:9', log: () => {} });
    try {
      await until(() => dials > 1 || undefined, 10_000, 'the second dial');
      assert.deepEqual(codes, [1008]);
    } finally {
      link.stop();
      for (const ws of wss.clients) ws.terminate();
      await new Promise((r) => { wss.close(r); });
    }
  });
});
