// `your-attention status` reports the inbox this machine runs, its files, and its pairings.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ROOT, start } from './harness.ts';

const CLI = ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts')];

interface Run { code: number; out: string; err: string }

/** Run `status` with `home` as the machine's inbox home, and a home of its own so it finds no real service.
 * The inbox it reports may run in this process, so it runs without blocking the test's event loop. */
function status(home: string, extra: Record<string, string> = {}): Promise<Run> {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-status-user-'));
  // The two variables win over the files, so a test names them itself or leaves them out.
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: sandbox, USERPROFILE: sandbox, YOUR_ATTENTION_HOME: home };
  delete env['YOUR_ATTENTION_URL'];
  delete env['YOUR_ATTENTION_TOKEN'];
  Object.assign(env, extra);
  return new Promise<Run>((resolve) => {
    execFile(process.execPath, [...CLI, 'status'], { env, encoding: 'utf8' }, (error, stdout, stderr) => {
      fs.rmSync(sandbox, { recursive: true, force: true });
      resolve({ code: error ? 1 : 0, out: stdout, err: stderr });
    });
  });
}

/** A test of a machine home that holds nothing but what the test writes, removed after it. */
function withHome(run: (home: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-status-'));
    try { await run(home); } finally { fs.rmSync(home, { recursive: true, force: true }); }
  };
}

/** The report of such a home, which every case expects to exit 0. */
async function reportFor(home: string, extra: Record<string, string> = {}): Promise<string> {
  const r = await status(home, extra);
  assert.equal(r.code, 0, r.err);
  return r.out;
}

/** A stand-in inbox that answers every route at once, except `stall`, whose answer comes after the two seconds the report
 * allows. `answers` replaces the body of one route or more, such as with `null`, which parses without an error. One run
 * then shows the reason of one section beside the sections that still read their own facts. */
async function standIn(stall: string | undefined, answers: Record<string, unknown> = {}): Promise<{ url: string; close(): Promise<void> }> {
  const bodies: Record<string, unknown> = {
    '/v1/info': { name: 'your-attention', id: 'stand-in' },
    '/v1/pin': { set: false, neverAsk: false, lockedUntil: null, newIterations: 0 },
    '/v1/telemetry': { enabled: false, notified: true, notice: false, blocked: 'a stand-in sends nothing', destination: '', installId: 'stand-in', next: null },
    '/v1/unread': { unread: 0, cards: [] },
    '/v1/subscriptions': [],
    ...answers,
  };
  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    const route = (req.url ?? '').split('?')[0] ?? '';
    if (route !== stall && bodies[route] !== undefined) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(bodies[route]));
      return;
    }
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    }, 5000).unref();
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((closed) => server.close(() => closed()));
    },
  };
}

/** A machine home whose own inbox is the stand-in, with the owner token the report reads it with. */
function inboxHome(home: string, url: string): void {
  fs.writeFileSync(path.join(home, 'server.json'), JSON.stringify({ url, pid: 1 }));
  fs.writeFileSync(path.join(home, 'owner-token'), 'ya-owner-stand-in');
}

/** A port that was listening and no longer is: a connection is refused there, and unlike port 1 it is not one that fetch
 * blocks, so the report reaches a real refusal. */
/** One case against a machine home whose own inbox is a stand-in: `stall` is the route that answers past the two seconds
 * the report allows, `answers` replaces the body of any route, and `agentPairing` writes the pairing the agents of this
 * machine use. `check` reads the report, and the home and the stand-in go afterwards. */
async function reportOfStandIn(opts: { stall?: string; answers?: Record<string, unknown>; agentPairing?: boolean }, check: (out: string) => void): Promise<void> {
  const inbox = await standIn(opts.stall, opts.answers ?? {});
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-status-'));
  try {
    inboxHome(home, inbox.url);
    if (opts.agentPairing) fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: inbox.url, token: 'ya-agent-stand-in' }));
    check(await reportFor(home));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    await inbox.close();
  }
}

/** One case against a machine home paired with a stand-in `server`, through `client.json`, as the agents of this machine
 * hold it. The stand-in runs in this process, so the report runs without blocking it. */
async function reportOfPairing(server: http.Server, check: (out: string, url: string) => void): Promise<void> {
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-status-'));
  try {
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}`;
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url, token: 't' }));
    check(await reportFor(home), url);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    server.closeAllConnections();
    await new Promise<void>((closed) => server.close(() => closed()));
  }
}

async function closedPort(): Promise<number> {
  const once = http.createServer();
  await new Promise<void>((listening) => once.listen(0, '127.0.0.1', listening));
  const { port } = once.address() as AddressInfo;
  await new Promise<void>((closed) => once.close(() => closed()));
  return port;
}

describe('your-attention status', () => {
  it('reports the running inbox, its files and its settings, and prints no token', async () => {
    const h = await start();
    try {
      const r = await status(h.home);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /state\s+running/);
      assert.ok(r.out.includes(h.server.url), r.out);
      assert.match(r.out, /pid\s+\d+/);
      assert.match(r.out, /inbox id\s+\S+/);
      assert.match(r.out, /protocol\s+1/);
      assert.match(r.out, /PIN\s+none/);
      assert.match(r.out, /usage counts\s+off: this machine sends none \(a test inbox sends nothing\)/);
      assert.ok(r.out.includes(h.home), r.out);
      assert.match(r.out, /database\s+\S+inbox\.sqlite, [\d.]+ (bytes|KB|MB)/);
      assert.match(r.out, /tokens\s+owner-token, agent-token, extension-token/);
      // The report names the files, and never their contents.
      for (const f of ['owner-token', 'agent-token', 'extension-token']) {
        assert.ok(!r.out.includes(fs.readFileSync(path.join(h.home, f), 'utf8').trim()), `${f} leaked into the output`);
      }
    } finally {
      await h.stop();
    }
  });

  it('says no inbox runs on a machine that has none, and which command starts one', withHome(async (home) => {
    const out = await reportFor(home);
    assert.match(out, /state\s+none on this machine/);
    assert.match(out, /start it\s+your-attention start/);
    assert.match(out, /tokens\s+none yet/);
    assert.match(out, /Paired inboxes\n\s+none\s+pair with/);
  }));

  it('lists a pairing with what its address does and what its token does', async () => {
    const h = await start();
    try {
      await withHome(async (machine) => {
        fs.writeFileSync(path.join(machine, 'client.json'), JSON.stringify({ url: h.server.url, token: h.agentToken }));
        fs.writeFileSync(path.join(machine, 'owner.json'), JSON.stringify({ url: h.server.url, token: h.server.ownerToken }));
        const out = await reportFor(machine);
        // The reach of the address sits beside the URL; the fate of the token sits beside the file that holds it.
        assert.ok(out.includes(`${h.server.url}, reachable (client.json, approved)`), out);
        assert.ok(out.includes(`${h.server.url}, reachable (owner.json, approved)`), out);
        // A machine that runs no inbox still shows where its agents send their cards.
        assert.match(out, /state\s+none on this machine/);
      })();
    } finally {
      await h.stop();
    }
  });

  it('says a pairing whose token the inbox refuses is rejected, and why', async () => {
    const h = await start();
    try {
      await withHome(async (machine) => {
        fs.writeFileSync(path.join(machine, 'client.json'), JSON.stringify({ url: h.server.url, token: 'ya-not-a-real-token' }));
        const out = await reportFor(machine);
        // The address answers (so the pairing is not a network problem), but the token is refused.
        assert.ok(out.includes(`${h.server.url}, reachable (client.json, rejected: 401 unrecognised token)`), out);
      })();
    } finally {
      await h.stop();
    }
  });

  it('says a pairing to an address that refuses the connection has no answer, and its token stays unknown', withHome(async (home) => {
    const port = await closedPort();
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 't' }));
    const out = await reportFor(home);
    assert.ok(out.includes(`http://127.0.0.1:${port}, no answer: connection refused (client.json, unknown: connection refused)`), out);
  }));

  it('reads a slow inbox as a timeout in both probes, never as a rejected token', () => reportOfPairing(http.createServer((_req, res) => {
    // The inbox answers both calls, but after the two-second budget each probe has.
    res.on('error', () => {});
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'your-attention', unread: 0, cards: [] }));
    }, 3000).unref();
  }), (out, url) => {
    assert.ok(out.includes(`${url}, no answer: timed out after 2 seconds (client.json, unknown: timed out after 2 seconds)`), out);
    // A timeout is not a verdict on the token: the word never shows up beside one.
    assert.ok(!out.includes('rejected'), out);
  }));

  it('keeps saying reachable beside a token the inbox could not verify', () => reportOfPairing(http.createServer((req, res) => {
    // The unauthenticated probe answers at once, and the authenticated read stalls past its own budget.
    res.on('error', () => {});
    if (req.url === '/v1/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'your-attention', id: 'split' }));
      return;
    }
    setTimeout(() => res.end('{}'), 5000).unref();
  }), (out, url) => {
    // The reach of the address stands on its own observation, and the unfinished token check is unknown, not rejected.
    assert.ok(out.includes(`${url}, reachable (client.json, unknown: timed out after 2 seconds)`), out);
    assert.ok(!out.includes('rejected'), out);
  }));

  // A call that times out is not a section with nothing to report: each of these keeps its row, and the row carries the
  // reason. A row that vanished, or that read as no PIN and no answers, would be a claim the report never made.
  it('keeps the PIN row, with its reason, when GET /v1/pin times out', () => reportOfStandIn({ stall: '/v1/pin' }, (out) => {
    assert.match(out, /state\s+running/);
    assert.match(out, /PIN\s+unknown: timed out after 2 seconds/);
    // The sections beside it still read their own facts, so the reason sits on one row alone.
    assert.match(out, /usage counts\s+off: this machine sends none \(a stand-in sends nothing\)/);
  }));

  it('carries the reason to the usage counts row when GET /v1/telemetry times out', () => reportOfStandIn({ stall: '/v1/telemetry' }, (out) => {
    assert.match(out, /usage counts\s+unknown: timed out after 2 seconds/);
    // A PIN that answered is still read, so the timeout is the only unknown here.
    assert.match(out, /PIN\s+none; set one with/);
  }));

  it('keeps the unread answers section, with its reason, when GET /v1/unread times out', () => reportOfStandIn({ stall: '/v1/unread', agentPairing: true }, (out) => {
    // The section is the one an agent runs the command to see, so it needs the pairing this machine's agents use.
    assert.match(out, /Answers this machine has not read/);
    assert.match(out, /not read\s+unknown: timed out after 2 seconds/);
  }));

  it('keeps the answer webhooks section, with its reason, when GET /v1/subscriptions times out', () => reportOfStandIn({ stall: '/v1/subscriptions' }, (out) => {
    assert.match(out, /Answer webhooks/);
    assert.match(out, /not read\s+unknown: timed out after 2 seconds/);
  }));

  // A body of `null` parses without an error, so a read that checked only the status would hand the row `null`.
  it('says it cannot read a usage setting the inbox sends as null, rather than crashing on it', () => reportOfStandIn({ answers: { '/v1/telemetry': null } }, (out) => {
    assert.match(out, /usage counts\s+unknown: answered 200 with a body this report cannot read/);
  }));

  it('says it cannot read a PIN state the inbox sends as null, rather than crashing on it', () => reportOfStandIn({ answers: { '/v1/pin': null } }, (out) => {
    assert.match(out, /PIN\s+unknown: answered 200 with a body this report cannot read/);
  }));

  it('says it cannot tell whether its own inbox runs when the probe times out, never that it is not running', withHome(async (home) => {
    const inbox = await standIn('/v1/info');
    try {
      inboxHome(home, inbox.url);
      const out = await reportFor(home);
      // The verdict stays open, and the address row carries what the probe saw instead.
      assert.match(out, /state\s+could not tell whether it is running/);
      assert.match(out, /address\s+http:\/\/127\.0\.0\.1:\d+, no answer: timed out after 2 seconds/);
      assert.ok(!out.includes('not running'), out);
      // Nor does it tell the person to start an inbox that may already be running.
      assert.ok(!out.includes('start it'), out);
    } finally {
      await inbox.close();
    }
  }));

  it('reads a pairing file with an address but no token as a file that holds no token', withHome(async (home) => {
    fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: 'http://127.0.0.1:1' }));
    assert.ok((await reportFor(home)).includes('http://127.0.0.1:1 (client.json holds no token)'));
  }));

  it('reads a pairing file that parses to anything but an address as one without an address', withHome(async (home) => {
    // `null` and a bare number parse without an error, so the object check is what catches them.
    const file = path.join(home, 'client.json');
    for (const text of ['null', '42', '{"url":42}', '{}']) {
      fs.writeFileSync(file, text);
      assert.ok((await reportFor(home)).includes('client.json holds no address'), `client.json holding ${text}`);
    }
    // A zero-byte file is there, so it gets a row of its own rather than reading as no pairing.
    fs.writeFileSync(file, '');
    assert.ok((await reportFor(home)).includes('client.json is empty'));
  }));

  it('calls an address file that no inbox answers on not running', withHome(async (home) => {
    const file = path.join(home, 'server.json');
    const port = await closedPort();
    fs.writeFileSync(file, JSON.stringify({ url: `http://127.0.0.1:${port}`, port, pid: 1 }));
    const idle = await reportFor(home);
    assert.match(idle, /state\s+not running; \S+server\.json is left from an earlier run/);
    assert.match(idle, /start it\s+your-attention start/);

    // A crashed inbox can leave its address behind while another program takes the port.
    const other = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'some-other-program', id: 'not-an-inbox' }));
    });
    await new Promise<void>((listening) => other.listen(0, '127.0.0.1', listening));
    try {
      const { port } = other.address() as AddressInfo;
      fs.writeFileSync(file, JSON.stringify({ url: `http://127.0.0.1:${port}`, port, pid: 1 }));
      assert.match(await reportFor(home), /state\s+not running/);
    } finally {
      await new Promise<void>((closed) => other.close(() => closed()));
    }
  }));

  it('prints the fields of an answer only when they hold what the report can print', withHome(async (home) => {
    // A program that names itself your-attention, with junk in the other fields, is still no crash.
    const inbox = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ name: 'your-attention', id: 42, protocol: 'one' }));
    });
    await new Promise<void>((listening) => inbox.listen(0, '127.0.0.1', listening));
    try {
      const { port } = inbox.address() as AddressInfo;
      fs.writeFileSync(path.join(home, 'server.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, port, pid: 1 }));
      const out = await reportFor(home);
      assert.match(out, /state\s+running/);
      assert.ok(!out.includes('inbox id'), out);
      assert.ok(!out.includes('protocol'), out);
    } finally {
      await new Promise<void>((closed) => inbox.close(() => closed()));
    }
  }));

  it('reads an address file no server could listen at as no inbox, and offers the start', withHome(async (home) => {
    // fetch builds no request for an address without a scheme, nor for one whose scheme is `localhost:`, nor for one on
    // a port it blocks, so it connects to none of them: no inbox wrote such an address, and a start must not wait on one.
    for (const url of ['127.0.0.1:4815', 'localhost:4815', 'http://127.0.0.1:1']) {
      fs.writeFileSync(path.join(home, 'server.json'), JSON.stringify({ url, pid: 1 }));
      const out = await reportFor(home);
      assert.match(out, /state\s+not running; \S+server\.json is left from an earlier run/, url);
      assert.ok(out.includes(`${url}, no answer: `), out);
      // The reason is fetch's own for a blocked port, which whyNoAnswer passes through as it stands.
      if (url === 'http://127.0.0.1:1') assert.ok(out.includes(`${url}, no answer: bad port`), out);
      assert.match(out, /start it\s+your-attention start/, url);
    }
  }));

  it('says it cannot tell whether its own inbox runs when the body does not arrive', withHome(async (home) => {
    // The status arrives and the body stalls past the deadline, so the probe did not finish and the verdict stays open.
    const body = http.createServer((_req, res) => {
      res.on('error', () => {});
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"name":"your-attention"');
      setTimeout(() => res.end('}'), 5000).unref();
    });
    await new Promise<void>((listening) => body.listen(0, '127.0.0.1', listening));
    try {
      const { port } = body.address() as AddressInfo;
      inboxHome(home, `http://127.0.0.1:${port}`);
      const out = await reportFor(home);
      assert.match(out, /state\s+could not tell whether it is running/);
      assert.ok(!out.includes('not running'), out);
    } finally {
      body.closeAllConnections();
      await new Promise<void>((closed) => body.close(() => closed()));
    }
  }));

  it('reads a server.json that holds no address as no inbox, not a crash', withHome(async (home) => {
    // Another program, or a file written halfway, can leave anything in the address file.
    const file = path.join(home, 'server.json');
    for (const text of ['{"url":42}', '[]', 'null', '{"pid":7}']) {
      fs.writeFileSync(file, text);
      const out = await reportFor(home);
      assert.match(out, /state\s+not running; \S+server\.json holds no address/, `server.json holding ${text}`);
      assert.match(out, /start it\s+your-attention start/);
    }
  }));

  it('reports the environment that wins over the files, and never its token', withHome(async (home) => {
    const secret = 'ya-token-value-4c1f';
    const alone = await reportFor(home, { YOUR_ATTENTION_URL: 'https://inbox.example' });
    assert.match(alone, /agents use\s+YOUR_ATTENTION_URL is set alone, so agents ignore it/);

    const both = await reportFor(home, { YOUR_ATTENTION_URL: 'https://inbox.example', YOUR_ATTENTION_TOKEN: secret });
    assert.match(both, /agents use\s+https:\/\/inbox\.example, with YOUR_ATTENTION_TOKEN, before the files above/);
    assert.ok(!both.includes(secret), 'the environment token leaked into the output');
  }));
});
