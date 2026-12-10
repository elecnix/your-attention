// `your-attention subscribe` sends an agent's answers to a webhook once the owner approves, and `status` lists it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { AnswerEvent } from '../../src/core/types.ts';
import { ROOT, start, until } from './harness.ts';
import { recordingFetch, type RecordedCall } from '../fetch-calls.ts';

interface Run { code: number; out: string; err: string }

/** How long one run of the CLI may take. A run takes about 2 seconds on a Windows runner, so this is generous. */
const CHILD_MS = 30_000;
/** How long one test may take: several CLI runs and a few waits, each well inside it. */
const TEST_MS = 90_000;

/** Run a child process and settle with what it printed. A child that hasn't exited after `timeoutMs` is killed, and the
 * run fails with an error that names its command, so a stuck child fails its own test within seconds instead of holding
 * the whole job until the runner cancels it. */
function run(file: string, args: string[], opts: { env?: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number } = {}): Promise<Run> {
  const timeoutMs = opts.timeoutMs ?? CHILD_MS;
  return new Promise<Run>((resolve, reject) => {
    const child = execFile(file, args, { env: opts.env ?? process.env, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
      if (error && error.killed) {
        reject(new Error(`${[file, ...args].join(' ')} did not exit within ${timeoutMs} ms. It printed: ${stdout}${stderr}`));
        return;
      }
      resolve({ code: error ? 1 : 0, out: stdout, err: stderr });
    });
    if (opts.stdin !== undefined) child.stdin?.end(opts.stdin);
  });
}

/** Run the CLI as an agent of the inbox, with its home as the machine's inbox home. It runs without blocking the inbox in this process. */
function cli(home: string, args: string[], env: Record<string, string> = {}, stdin?: string): Promise<Run> {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-subscribe-user-'));
  const vars: NodeJS.ProcessEnv = { ...process.env, HOME: sandbox, USERPROFILE: sandbox, YOUR_ATTENTION_HOME: home, ...env };
  return run(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts'), ...args], { env: vars, ...(stdin === undefined ? {} : { stdin }) })
    .finally(() => fs.rmSync(sandbox, { recursive: true, force: true }));
}

describe('your-attention subscribe', { timeout: TEST_MS }, () => {
  it('asks the owner, sends each answer once approved, shows in status, and stops on unsubscribe', async () => {
    // The inbox calls https only, so the test takes the calls in place of the network.
    const calls: RecordedCall[] = [];
    const h = await start({ fetch: recordingFetch(calls) });
    try {
      const agent = { YOUR_ATTENTION_URL: h.server.url, YOUR_ATTENTION_TOKEN: h.agentToken };
      const sub = await cli(h.home, ['subscribe', '--agent', 'cli:deploy', '--webhook', 'https://hooks.example.com/abc', '--header', 'Authorization: Bearer hook-secret'], agent);
      assert.equal(sub.code, 0, sub.err);
      const made = JSON.parse(sub.out) as { id: string; status: string; card: string; secret: string };
      assert.equal(made.status, 'pending');
      assert.match(sub.err, /approve the card/);

      const waiting = await cli(h.home, ['status']);
      assert.match(waiting.out, /Answer webhooks\n\s+cli:deploy\s+hooks\.example\.com \(waiting for your approval on its card; headers Authorization\)/);
      assert.ok(!waiting.out.includes('hook-secret') && !waiting.out.includes(made.secret), waiting.out);

      assert.equal((await h.owner('POST', `/v1/cards/${made.card}/answer`, { values: { choice: 'approve' } })).status, 200);
      const post = await fetch(`${h.server.url}/v1/cards`, { method: 'POST', headers: { authorization: `Bearer ${h.agentToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'ship', agent: 'cli:deploy', title: 'Ship to prod?' }) });
      assert.equal(post.status, 201);
      await h.owner('POST', '/v1/cards/ship/answer', { values: { choice: 'yes' } });
      const call = await until(() => calls[0]);
      assert.equal(call.url, 'https://hooks.example.com/abc');
      assert.equal(call.headers.get('authorization'), 'Bearer hook-secret');
      const ev = JSON.parse(call.body) as AnswerEvent;
      assert.equal(ev.card.id, 'ship');
      assert.equal(ev.answer.values['choice'], 'yes');
      await until(async () => (await h.stored()).states['ship'] === 'read');
      assert.match((await cli(h.home, ['status'])).out, /cli:deploy\s+hooks\.example\.com \(approved, 1 sent; headers Authorization\)/);

      const off = await cli(h.home, ['unsubscribe', '--agent', 'cli:deploy'], agent);
      assert.equal(off.code, 0, off.err);
      assert.match(off.out, /Stopped sending the answers for cli:deploy/);
      assert.match((await cli(h.home, ['status'])).out, /Answer webhooks\n\s+none\s+add one with/);
    } finally {
      await h.stop();
    }
  });

  it('reads secret headers from a file or stdin, so they stay out of argv', async () => {
    const h = await start();
    try {
      const agent = { YOUR_ATTENTION_URL: h.server.url, YOUR_ATTENTION_TOKEN: h.agentToken };
      const file = path.join(h.home, 'hook-headers');
      fs.writeFileSync(file, 'Authorization: Bearer from-a-file\n\nX-Team: deploy\n');
      const urlFile = path.join(h.home, 'hook-url');
      fs.writeFileSync(urlFile, 'https://hooks.example.com/abc/secret-path\n');
      const r = await cli(h.home, ['subscribe', '--agent', 'from-file', '--webhook-file', urlFile, '--header-file', file], agent);
      assert.equal(r.code, 0, r.err);
      const piped = await cli(h.home, ['subscribe', '--agent', 'from-stdin', '--webhook', 'https://hooks.example.com/abc', '--header-file', '-'], agent, 'Authorization: Bearer from-stdin\n');
      assert.equal(piped.code, 0, piped.err);
      const subs = h.server.inbox.listSubscriptions({ token: '', role: 'owner' });
      assert.deepEqual(subs.map((s) => [s.agent, s.headers]).sort(), [['from-file', ['Authorization', 'X-Team']], ['from-stdin', ['Authorization']]]);
      assert.equal(subs.find((s) => s.agent === 'from-file')?.url, 'https://hooks.example.com/abc/secret-path');
    } finally {
      await h.stop();
    }
  });

  it('reports a pairing whose inbox answers the webhook list with rows it cannot read', async () => {
    const other = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ agent: 'x' }, { agent: 'y', url: 'not a url', headers: 'none' }]));
    });
    await new Promise<void>((listening) => other.listen(0, '127.0.0.1', listening));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-subscribe-'));
    try {
      const { port } = other.address() as AddressInfo;
      fs.writeFileSync(path.join(home, 'client.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, token: 't' }));
      const r = await cli(home, ['status']);
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /Answer webhooks\n\s+x\s+an entry this report cannot read/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      // close() waits for every connection to end, and a keep-alive one from the CLI may not, so drop them first.
      other.closeAllConnections();
      await new Promise<void>((closed) => other.close(() => closed()));
    }
  });

  it('refuses an http webhook and a header without a name', async () => {
    const h = await start();
    try {
      const agent = { YOUR_ATTENTION_URL: h.server.url, YOUR_ATTENTION_TOKEN: h.agentToken };
      const plain = await cli(h.home, ['subscribe', '--agent', 'a', '--webhook', 'http://hooks.example.com/abc'], agent);
      assert.equal(plain.code, 1);
      assert.match(plain.err, /https/);
      const bad = await cli(h.home, ['subscribe', '--agent', 'a', '--webhook', 'https://hooks.example.com/abc', '--header', 'Bearer sk-not-a-name'], agent);
      assert.equal(bad.code, 1);
      assert.match(bad.err, /NAME: VALUE/);
      assert.ok(!bad.err.includes('sk-not-a-name'), 'the value of a malformed header stays out of the error');
      const blank = await cli(h.home, ['subscribe', '--agent', 'a', '--webhook', 'https://hooks.example.com/abc', '--header', ' : sk-blank-name'], agent);
      assert.equal(blank.code, 1);
      assert.match(blank.err, /has no name/);
      assert.ok(!blank.err.includes('sk-blank-name'));
      const missing = await cli(h.home, ['subscribe', '--agent', 'a', '--webhook', 'https://hooks.example.com/abc', '--header-file', path.join(h.home, 'no-such-file')], agent);
      assert.equal(missing.code, 1);
      assert.match(missing.err, /Could not read the headers in \S+no-such-file/);
      assert.doesNotMatch(missing.err, /at \S+\.ts:\d+/, 'no stack trace');
    } finally {
      await h.stop();
    }
  });
});

describe('a child process of these tests', { timeout: TEST_MS }, () => {
  it('that never exits fails within seconds, and the failure names its command', async () => {
    const began = Date.now();
    await assert.rejects(run(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 1000 }), /setInterval.*did not exit within 1000 ms/);
    assert.ok(Date.now() - began < 10_000, `it took ${Date.now() - began} ms`);
  });
});
