// The command line and the terminal client against a sealed inbox: `login` keeps the key, `login-url` carries it, a
// pairing brings it sealed to the session, an approval from the terminal client seals it to the session that asked,
// and a machine with a token and no key hears how to get one.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { KEY_LEFT_OUT, KEY_MISSING, LOGIN_ARGV } from '../../src/inbox-key.ts';
import { InboxApi } from '../../src/tui/api.ts';
import { sealedStub, type SealedStub } from '../sealed-stub.ts';
import { ROOT, runCli, runCliWithInput, start, until, type Harness } from './harness.ts';

const KEY = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
const CLI = ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts')];
let h: Harness;
let stub: SealedStub;

before(async () => {
  h = await start();
  stub = await sealedStub({ key: KEY, upstream: h.server.url });
});
after(async () => {
  await stub.close();
  await h.stop();
});

/** A machine with no inbox of its own, and the pairing files given. */
function machine(files: Record<string, unknown> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-sealed-cli-'));
  const yaHome = path.join(home, '.your-attention');
  fs.mkdirSync(yaHome, { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(yaHome, name), JSON.stringify(content));
  const env = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: yaHome, YOUR_ATTENTION_URL: '', YOUR_ATTENTION_TOKEN: '' };
  return {
    yaHome,
    env,
    run: (...args: string[]) => runCli(env, ...args),
    runWith: (input: string, ...args: string[]) => runCliWithInput(env, input, ...args),
    file: (name: string) => JSON.parse(fs.readFileSync(path.join(yaHome, name), 'utf8')) as Record<string, unknown>,
    // Windows has no mode bits to read, so there every file answers 0o600 and the check passes.
    mode: (name: string) => (process.platform === 'win32' ? 0o600 : fs.statSync(path.join(yaHome, name)).mode & 0o777),
    done: () => fs.rmSync(home, { recursive: true, force: true }),
  };
}

test('login keeps the key beside the token, and the machine then posts to a locked inbox', async () => {
  const m = machine({ 'client.json': { url: stub.url, token: h.agentToken } });
  try {
    stub.lock();
    const refused = await m.run('post', '--agent', 'cli-a', '--title', 'Before the key?');
    assert.notEqual(refused.code, 0);
    assert.equal(refused.stderr.trim(), KEY_MISSING, 'one sentence, no stack');
    // The address comes on standard input, so the key stays out of the process list and the shell history.
    const r = await m.runWith(`${stub.url}/#k=${KEY}\n`, 'login');
    assert.equal(r.code, 0, r.stderr);
    assert.equal(`${r.stdout}${r.stderr}`.includes(KEY), false, 'the key is not echoed');
    assert.equal(m.file('client.json')['key'], KEY);
    assert.equal(m.mode('client.json'), 0o600);
    stub.lock();
    const posted = await m.run('post', '--agent', 'cli-a', '--title', 'After the key?');
    assert.equal(posted.code, 0, posted.stderr);
    assert.match(posted.stdout, /\S/);
  } finally {
    m.done();
  }
});

test('login refuses an address with its key on the command line, and says how to give it, without the key', async () => {
  const m = machine({ 'client.json': { url: stub.url, token: h.agentToken } });
  try {
    const r = await m.run('login', `${stub.url}/#k=${KEY}`);
    assert.notEqual(r.code, 0);
    assert.equal(r.stderr.trim(), LOGIN_ARGV);
    assert.equal(`${r.stdout}${r.stderr}`.includes(KEY), false);
    assert.equal(m.file('client.json')['key'], undefined, 'nothing is written');
  } finally {
    m.done();
  }
});

test('login-url leaves the key out of a pipe, says so on stderr, and puts it in with --with-key', async () => {
  const m = machine({ 'owner.json': { url: stub.url, token: h.server.ownerToken, key: KEY } });
  try {
    stub.lock();
    const piped = await m.run('login-url');
    assert.equal(piped.code, 0, piped.stderr);
    assert.match(piped.stdout.trim(), new RegExp(`^${stub.url}/#signin=[^&\\s]+$`));
    assert.equal(piped.stderr.trim(), KEY_LEFT_OUT);
    assert.equal(`${piped.stdout}${piped.stderr}`.includes(KEY), false);
    const kept = await m.run('login-url', '--with-key');
    assert.equal(kept.code, 0, kept.stderr);
    assert.match(kept.stdout.trim(), new RegExp(`^${stub.url}/#signin=[^&\\s]+&k=${KEY}$`));
    assert.equal(kept.stderr.trim(), '');
  } finally {
    m.done();
  }
});

test('a pairing approved in the terminal client brings the key, sealed to the session, into client.json', async () => {
  const approver = await sealedStub({ key: KEY });
  // A page holds the inbox open while the machine asks to pair.
  approver.locked = false;
  const m = machine();
  try {
    const child = spawn(process.execPath, [...CLI, 'pair', approver.url, '--name', 'sealed-session'], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { out += c.toString(); });
    const exited = new Promise<number | null>((r) => child.on('close', r));
    const [id, pairing] = await until(() => [...approver.pairings.entries()].find(([, p]) => p.name === 'sealed-session'), 10_000, 'the pairing request');
    assert.equal(typeof pairing.publicKey, 'object', 'the request carries the session public key');
    // The owner approves from the terminal client of another machine, which holds the key; the inbox is locked.
    approver.lock();
    const api = new InboxApi({ url: approver.url, token: 'owner', key: KEY });
    const values = { choice: 'approve' };
    await api.post(`/v1/cards/pair-${id}/answer`, { values, comment: '', ...(await api.answerExtras(`pair-${id}`, values)) });
    assert.equal(await exited, 0, out);
    assert.deepEqual({ token: m.file('client.json')['token'], key: m.file('client.json')['key'] }, { token: `token-${id}`, key: KEY });
    assert.equal(m.mode('client.json'), 0o600);
    assert.equal(out.includes(KEY), false);
    // What the inbox kept on the pairing is ciphertext, never the key.
    assert.equal(JSON.stringify(approver.pairings.get(id)).includes(KEY), false);
  } finally {
    await approver.close();
    m.done();
  }
});

test('a pairing approved without the key brings the token alone, and the session says how to get the key', async () => {
  const approver = await sealedStub({ key: KEY });
  approver.locked = false;
  const m = machine();
  try {
    const child = spawn(process.execPath, [...CLI, 'pair', approver.url, '--name', 'old-owner'], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    const exited = new Promise<number | null>((r) => child.on('close', r));
    const [id] = await until(() => [...approver.pairings.entries()].find(([, p]) => p.name === 'old-owner'), 10_000, 'the pairing request');
    await new InboxApi({ url: approver.url, token: 'owner' }).post(`/v1/cards/pair-${id}/answer`, { values: { choice: 'approve' }, comment: '' });
    assert.equal(await exited, 0, out);
    assert.equal(m.file('client.json')['key'], undefined);
    assert.match(out, /sealed and its approval sent no key, so run `your-attention login`/);
  } finally {
    await approver.close();
    m.done();
  }
});

test('a pairing on a locked inbox waits for it to open, says so once, and pairs', async () => {
  const approver = await sealedStub({ key: KEY });
  const m = machine();
  try {
    const child = spawn(process.execPath, [...CLI, 'pair', approver.url, '--name', 'waits'], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    const exited = new Promise<number | null>((r) => child.on('close', r));
    await until(() => out.includes('Waiting for this inbox to be opened on a device that has its key') || undefined, 10_000, 'the waiting sentence');
    approver.locked = false;
    const [id] = await until(() => [...approver.pairings.entries()].find(([, p]) => p.name === 'waits'), 15_000, 'the retried request');
    await new InboxApi({ url: approver.url, token: 'owner', key: KEY }).post(`/v1/cards/pair-${id}/answer`, { values: { choice: 'approve' }, comment: '', ...(await new InboxApi({ url: approver.url, token: 'owner', key: KEY }).answerExtras(`pair-${id}`, { choice: 'approve' })) });
    assert.equal(await exited, 0, out);
    assert.equal(out.split('Waiting for this inbox').length - 1, 1);
    assert.equal(m.file('client.json')['key'], KEY);
  } finally {
    await approver.close();
    m.done();
  }
});
