// #513's clients against a sealed inbox on the real hosted build: `wrangler dev` runs the Worker, the Durable Objects,
// R2 and KV locally. A restart of `wrangler dev` on the same storage builds an object that has forgotten the key, which
// is how the suite gets a sealed inbox that is locked, without waiting for the object to hibernate.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '../../src/client.ts';
import { newPinKey } from '../../src/core/pin.ts';
import { InboxOpener, KeyMissing, pairWithInbox } from '../../src/inbox-key.ts';
import { InboxApi } from '../../src/tui/api.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const WRANGLER = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler');
const CLI = ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts')];
const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-sealed-clients-'));
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' };
const shell = process.platform === 'win32';
let dev: ChildProcess | undefined;
let port = 0;
let base = '';
let devOut = '';

const freePort = (): Promise<number> => new Promise((r) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); });
});

/** Starts `wrangler dev` on the storage the suite already has, and waits for it to answer. */
async function up(): Promise<void> {
  devOut = '';
  dev = spawn(WRANGLER, ['dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--var', 'MODE:hosted', '--var', 'INBOX_ID_SECRET:test-address-key', '--persist-to', persist, '--show-interactive-dev-session=false'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], shell });
  dev.stdout?.on('data', (d) => { devOut += String(d); });
  dev.stderr?.on('data', (d) => { devOut += String(d); });
  const end = Date.now() + 90_000;
  for (;;) {
    if (/Ready on/.test(devOut)) return;
    if (Date.now() > end || dev.exitCode !== null) throw new Error(`wrangler dev did not start:\n${devOut}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Stops `wrangler dev`, waiting for it to exit when it has not yet. */
async function down(): Promise<void> {
  const d = dev;
  dev = undefined;
  if (!d || d.exitCode !== null || d.signalCode !== null) return;
  // On Windows, wrangler starts workerd as a process of its own, and closing wrangler alone leaves that one holding the
  // port, so the next up() cannot bind it. `taskkill /T` ends the whole tree there. CI runs this file on Ubuntu only.
  if (process.platform === 'win32' && d.pid) spawnSync('taskkill', ['/pid', String(d.pid), '/T', '/F'], { stdio: 'ignore' });
  else d.kill('SIGTERM');
  await new Promise<void>((r) => { if (d.exitCode !== null) { r(); return; } d.once('exit', () => r()); });
}

/** A restart: the next object the platform builds has forgotten the key, so a sealed inbox answers locked. */
async function restart(): Promise<void> {
  await down();
  await up();
}

async function until<T>(check: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const v = await check();
    if (v !== undefined) return v;
    if (Date.now() - started > ms) throw new Error(`timed out after ${Date.now() - started} ms waiting for ${check.toString().replace(/\s+/g, ' ').slice(0, 160)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

let url = '';
let owner = '';
let agentToken = '';
let KEY = '';
const info = async (at = url): Promise<{ sealed?: boolean; locked?: boolean }> => (await (await fetch(`${at}/v1/info`)).json()) as { sealed?: boolean; locked?: boolean };

/** A child process of its own that posts a card with the token and the key it reads on standard input, so the key
 * never reaches an argument list or an environment variable. It prints the card id. */
function postInChild(creds: { url: string; token: string; key: string }, agent: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const script = [
      "// A Windows path starts with a drive letter, which import() does not take as a scheme, so the caller passes a URL.",
      "const { Client } = await import(process.argv[1]);",
      "let input = ''; for await (const c of process.stdin) input += String(c);",
      "const { url, token, key, agent } = JSON.parse(input);",
      "const card = await new Client({ url, token, key }).post({ agent, title: `Together for ${agent}?`, options: [{ id: 'o1', label: 'Yes' }] });",
      'console.log(card.id);',
    ].join('\n');
    const c = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, pathToFileURL(path.join(ROOT, 'src/client.ts')).href], { stdio: ['pipe', 'pipe', 'pipe'] as const });
    let out = '';
    let err = '';
    c.stdout.on('data', (d: Buffer) => { out += String(d); });
    c.stderr.on('data', (d: Buffer) => { err += String(d); });
    c.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`a posting process exited ${code}: ${err.replaceAll(creds.key, '<key>')}`))));
    c.stdin.end(JSON.stringify({ ...creds, agent }));
  });
}

describe('a sealed hosted inbox, and the clients that carry its key', () => {
  before(async () => {
    const seed = spawnSync(WRANGLER, ['kv', 'key', 'put', 'invite:sealed-clients-0123456789ab', '5 2099-01-01T00:00:00Z', '--binding', 'INVITES', '--local', '--persist-to', persist], { cwd: ROOT, env, encoding: 'utf8', shell });
    assert.equal(seed.status, 0, seed.stderr);
    port = await freePort();
    base = `http://127.0.0.1:${port}`;
    await up();
    const made = (await (await fetch(`${base}/new`, { method: 'POST', body: JSON.stringify({ invite: 'sealed-clients-0123456789ab' }) })).json()) as { url: string; login: string };
    url = made.url.replace(/\/$/, '');
    owner = decodeURIComponent(made.login.split('#token=')[1] ?? '');
    KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const sealed = await fetch(`${url}/v1/key`, { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
    assert.equal(sealed.status, 204, await sealed.text());
  });

  after(async () => {
    await down();
    fs.rmSync(persist, { recursive: true, force: true });
  });

  it('pairs a session, seals the key to it, and saves the token and the key in one private write', async () => {
    const ownerApi = new InboxApi({ url, token: owner, key: KEY });
    let saved: { token: string; key?: string } | undefined;
    const pairing = pairWithInbox(url, { name: 'sealed-clients-pair', role: 'agent' }, { say: () => {}, save: (p) => { saved = p; } });
    const card = await until(async () => ((await ownerApi.call('GET', '/v1/state')) as { cards: { id: string; title: string }[] }).cards.find((c) => c.id.startsWith('pair-') && c.title.includes('sealed-clients-pair')));
    const values = { choice: 'approve' };
    const extras = await ownerApi.answerExtras(card.id, values);
    assert.ok(extras.key, 'the pairing card carried the public key, and the approval sealed the key to it');
    await ownerApi.post(`/v1/cards/${card.id}/answer`, { values, comment: '', ...extras });
    const paired = await pairing;
    assert.equal(paired.key, KEY);
    assert.equal(saved?.key, KEY);
    agentToken = paired.token;
  });

  it('opens a locked inbox from a client that has the key, and a client without it hears the one sentence', async () => {
    await restart();
    assert.equal((await info()).locked, true);
    const keyless = new Client({ url, token: agentToken });
    const err = await keyless.list().catch((e: unknown) => e);
    assert.ok(err instanceof KeyMissing, String(err));
    assert.equal((await info()).locked, true, 'a client with no key opens nothing');
    const posted = await new Client({ url, token: agentToken, key: KEY }).post({ agent: 'sealed-clients', title: 'Through the lock?', options: [{ id: 'o1', label: 'Yes' }] });
    assert.match(posted.id, /\S/);
    assert.equal((await info()).locked, false);
  });

  it('two processes that meet one lock open the inbox at once, and all of them post', async () => {
    await restart();
    assert.equal((await info()).locked, true);
    const ids = await Promise.all([postInChild({ url, token: agentToken, key: KEY }, 'together-a'), postInChild({ url, token: agentToken, key: KEY }, 'together-b')]);
    assert.equal(new Set(ids).size, 2);
    assert.equal((await info()).locked, false);
  });

  it('logs in from standard input, keeps the key in owner.json, and prints it with login-url --with-key', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-sealed-clients-home-'));
    const cliEnv = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: home, YOUR_ATTENTION_URL: '', YOUR_ATTENTION_TOKEN: '' };
    try {
      fs.writeFileSync(path.join(home, 'owner.json'), JSON.stringify({ url, token: owner }));
      const login = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
        const c: ChildProcess = spawn(process.execPath, [...CLI, 'login'], { env: cliEnv, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        c.stdout?.on('data', (d: Buffer) => { stdout += String(d); });
        c.stderr?.on('data', (d: Buffer) => { stderr += String(d); });
        c.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
        c.stdin?.end(`${url}#k=${KEY}\n`);
      });
      assert.equal(login.code, 0, login.stderr);
      assert.equal(`${login.stdout}${login.stderr}`.includes(KEY), false, 'the key is not echoed');
      const saved = JSON.parse(fs.readFileSync(path.join(home, 'owner.json'), 'utf8')) as { key?: string };
      assert.equal(saved.key, KEY);
      if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(home, 'owner.json')).mode & 0o777, 0o600);
      const printed = await new Promise<string>((resolve, reject) => {
        const opts: SpawnOptions = { env: cliEnv, stdio: ['ignore', 'pipe', 'pipe'] };
        const c: ChildProcess = spawn(process.execPath, [...CLI, 'login-url', '--with-key'], opts);
        let stdout = '';
        c.stdout?.on('data', (d: Buffer) => { stdout += String(d); });
        c.on('close', (code) => (code === 0 ? resolve(stdout.trim()) : reject(new Error(`login-url exited ${code}`))));
      });
      assert.match(printed, new RegExp(`#signin=[^&\\s]+&k=${KEY}$`));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('hands a PIN-locked inbox to its caller after the key opens it, so the caller unlocks and asks again', async () => {
    await restart();
    const bearer = { authorization: `Bearer ${owner}` };
    // A locked inbox takes no PIN change, since the change reads and writes sealed rows: open it first.
    assert.equal((await fetch(`${url}/v1/state`, { headers: bearer })).status, 428);
    const opened = await fetch(`${url}/v1/key/open`, { method: 'POST', headers: { ...bearer, 'content-type': 'application/json' }, body: JSON.stringify({ key: KEY }) });
    assert.equal(opened.status, 204, await opened.text());
    const pin = await newPinKey('4829', ((await (await fetch(`${url}/v1/pin`, { headers: bearer })).json()) as { newIterations: number }).newIterations);
    const set = await fetch(`${url}/v1/pin`, { method: 'PUT', headers: { ...bearer, 'content-type': 'application/json' }, body: JSON.stringify(pin) });
    assert.equal(set.status, 200, await set.text());
    await restart();
    assert.equal((await fetch(`${url}/v1/state`, { headers: bearer })).status, 428);
    const opener = new InboxOpener(owner, KEY);
    const gated = await opener.fetch(url, '/v1/state', { method: 'GET', headers: bearer });
    assert.equal(gated.status, 423, 'the key opens the inbox, and the PIN gate answers after it');
    assert.equal((await info()).locked, false);
    const unlocked = await fetch(`${url}/v1/unlock`, { method: 'POST', headers: { ...bearer, 'content-type': 'application/json' }, body: JSON.stringify({ key: pin.key }) });
    assert.equal(unlocked.status, 200);
    const token = ((await unlocked.json()) as { unlock: string }).unlock;
    assert.equal((await opener.fetch(url, '/v1/state', { method: 'GET', headers: { ...bearer, 'x-your-attention-unlock': token } })).status, 200);
  });
});
