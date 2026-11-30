// `your-attention otp enroll` against a hosted inbox deployed before it sealed keys under an opening secret: its
// GET /v1/otp/keys answers no mode. The CLI reads the inbox's kind from GET /v1/info before it asks for anything, and
// refuses that one with a sentence that says to redeploy. A build from before the kind field is hosted when its info
// says it checks neither diagrams nor bodies, so the refusal reaches the inboxes #312 names. Your own inbox of that age
// takes a plain key on its own file and never sees the refusal.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ROOT } from './harness.ts';

const CLI = ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts')];

/** What one stand-in inbox answers, and the requests it received. */
interface StandIn {
  url: string;
  /** The routes the CLI called, in order, as `METHOD /path`. */
  calls: string[];
  /** The bodies of every PUT to a key route. */
  puts: { path: string; body: Record<string, unknown> }[];
  close(): Promise<void>;
}

/** An inbox that answers `GET /v1/info` and `GET /v1/otp/keys` with the bodies given, and accepts a PUT of a key.
 * It serves no card and no stream, so it answers 404 to everything else. */
async function standIn(info: Record<string, unknown>, keys: Record<string, unknown>): Promise<StandIn> {
  const calls: string[] = [];
  const puts: StandIn['puts'] = [];
  const server = http.createServer((req, res) => {
    const route = `${req.method} ${new URL(req.url ?? '/', 'http://x').pathname}`;
    calls.push(route);
    let raw = '';
    req.on('data', (c: Buffer) => { raw += c.toString('utf8'); });
    req.on('end', () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (route === 'GET /v1/info') return send(200, { name: 'your-attention', id: 'stand-in', ...info });
      if (route === 'GET /v1/otp/keys') return send(200, keys);
      if (req.method === 'PUT' && route.startsWith('PUT /v1/otp/keys/')) {
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
        puts.push({ path: route, body });
        // As your own inbox answers a key it cannot read.
        if (typeof body['key'] !== 'string' || body['key'].length < 10) return send(400, { error: 'the key is shorter than 10 bytes' });
        return send(201, { label: path.basename(route.split(' ')[1] ?? ''), allow: [], enrolledAt: Date.now() });
      }
      return send(404, { error: 'the stand-in serves no other route' });
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    calls,
    puts,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

/** A machine home paired with `url` as the owner, and the CLI run there with `input` on its standard input. */
function run(home: string, url: string, input: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  fs.writeFileSync(path.join(home, 'owner.json'), JSON.stringify({ url, token: 'owner-of-the-stand-in' }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: home };
  delete env['YOUR_ATTENTION_URL'];
  delete env['YOUR_ATTENTION_TOKEN'];
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [...CLI, ...args], { env, encoding: 'utf8' });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: string) => { stdout += c; });
    child.stderr?.on('data', (c: string) => { stderr += c; });
    child.on('error', (e) => resolve({ code: 1, stdout, stderr: `${stderr}the CLI did not start: ${e.message}` }));
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

describe('otp enroll against an inbox from before the sealed keys', () => {
  let home: string;
  before(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-otp-mode-')); });
  after(() => { fs.rmSync(home, { recursive: true, force: true }); });

  it('refuses a hosted inbox whose key list has no mode, before it asks for a key, and says to redeploy', async () => {
    // The build of a hosted inbox deployed before #307: no kind, no mode, and checks it leaves to the client.
    const stand = await standIn({ checks: { diagrams: false, body: false } }, { holder: 'the hosted inbox', keys: [] });
    try {
      const r = await run(home, stand.url, '', 'otp', 'enroll', 'npm');
      assert.notEqual(r.code, 0, `the command exited 0: ${r.stdout}`);
      assert.match(r.stderr, /is a hosted inbox deployed before it sealed one-time code keys under an opening secret: its GET \/v1\/otp\/keys answers no mode, so redeploy it before you enroll a key here\. Nothing was enrolled\./);
      // The refusal comes first: the person typed no key, and the inbox received none.
      assert.doesNotMatch(r.stderr, /Key \(hidden\): /);
      assert.deepEqual(stand.puts, []);
      assert.ok(stand.calls.includes('GET /v1/otp/keys'), stand.calls.join(', '));
    } finally { await stand.close(); }
  });

  it('refuses a hosted inbox that says so in its info, with no mode in its key list', async () => {
    const stand = await standIn({ kind: 'hosted', checks: { diagrams: false, body: false } }, { holder: 'the hosted inbox', keys: [] });
    try {
      const r = await run(home, stand.url, '', 'otp', 'enroll', 'npm');
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /redeploy it before you enroll a key here\. Nothing was enrolled\./);
      assert.deepEqual(stand.puts, []);
    } finally { await stand.close(); }
  });

  it('asks your own inbox of that age, whose info says it checks diagrams and bodies, for the key', async () => {
    const stand = await standIn({ checks: { diagrams: true, body: true } }, { holder: 'your own inbox', keys: [] });
    try {
      const r = await run(home, stand.url, '', 'otp', 'enroll', 'npm');
      assert.notEqual(r.code, 0);
      assert.doesNotMatch(r.stderr, /redeploy/);
      // The questions came first, and the plain key went to the inbox that takes one.
      assert.match(r.stderr, /Key \(hidden\): /);
      assert.match(r.stderr, /the key is shorter than 10 bytes/);
      assert.equal(stand.puts.length, 1);
      assert.equal(stand.puts[0]?.body['kek'], undefined);
    } finally { await stand.close(); }
  });
});
