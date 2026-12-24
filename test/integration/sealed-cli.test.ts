// The command line and the terminal client against a sealed inbox: `login` keeps the key, `login-url` carries it, a
// pairing brings it sealed to the session, an approval from the terminal client seals it to the session that asked,
// and a machine with a token and no key hears how to get one.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { KEY_LEFT_OUT, KEY_MISSING, LOGIN_ARGV, OPEN_SEALED } from '../../src/inbox-key.ts';
import { InboxApi } from '../../src/tui/api.ts';
import { sealedStub, type SealedStub } from '../sealed-stub.ts';
import { fakeBrowser } from './fake-browser.ts';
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

test('login-url, qr and open --link say to log in when this machine has no key, never that the inbox did not answer', async () => {
  const m = machine({ 'owner.json': { url: stub.url, token: h.server.ownerToken } });
  try {
    stub.lock();
    for (const args of [['login-url'], ['qr'], ['open', '--link']]) {
      const r = await m.run(...args);
      assert.notEqual(r.code, 0, args.join(' '));
      assert.equal(r.stderr.trim(), KEY_MISSING, args.join(' '));
      assert.doesNotMatch(r.stderr, /did not answer/, args.join(' '));
    }
  } finally {
    stub.lock();
    m.done();
  }
});

test('login-url prints the link when the info body is null, without a stack', async () => {
  // The real inbox answers every other route; only the info body is the odd one this tests. Its own inbox keeps the
  // sign-in codes this file already asks for from piling up on the shared one.
  const fresh = await start();
  const odd = await sealedStub({ key: KEY, upstream: fresh.server.url, infoNull: true });
  const m = machine({ 'owner.json': { url: odd.url, token: fresh.server.ownerToken, key: KEY } });
  try {
    odd.locked = false;
    const r = await m.run('login-url', '--with-key');
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout.trim(), new RegExp(`^${odd.url}/#signin=[^&\\s]+&k=${KEY}$`));
    assert.equal(r.stderr.includes('TypeError'), false);
  } finally {
    await odd.close();
    await fresh.stop();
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

test('the README recipe writes the key to a file of mode 0600, even over one that existed at 0644', { skip: process.platform === 'win32' ? 'no mode bits' : false }, async () => {
  const m = machine({ 'owner.json': { url: stub.url, token: h.server.ownerToken, key: KEY } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-sealed-recipe-'));
  try {
    // A `your-attention` on the PATH runs this checkout's command, as an installed one would.
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'your-attention'), `#!/bin/sh\nexec "${process.execPath}" --disable-warning=ExperimentalWarning "${path.join(ROOT, 'src/cli.ts')}" "$@"\n`, { mode: 0o755 });
    const link = path.join(dir, 'link.txt');
    fs.writeFileSync(link, 'an old link\n', { mode: 0o644 });
    fs.chmodSync(link, 0o644);
    const sh = spawn('sh', ['-c', 'rm -f link.txt; (umask 077; your-attention login-url --with-key > link.txt)'], { cwd: dir, env: { ...m.env, PATH: `${bin}:${process.env.PATH ?? ''}` }, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    sh.stderr.on('data', (c: Buffer) => { err += c.toString(); });
    const code = await new Promise<number>((r) => sh.on('close', (c) => r(c ?? 1)));
    assert.equal(code, 0, err);
    assert.equal(fs.statSync(link).mode & 0o777, 0o600, 'the documented command leaves the file for this user alone');
    assert.match(fs.readFileSync(link, 'utf8').trim(), new RegExp(`^${stub.url}/#signin=[^&\\s]+&k=${KEY}$`));
  } finally {
    m.done();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a pairing approved in the terminal client brings the key, sealed to the session, into client.json', async () => {
  const approver = await sealedStub({ key: KEY });
  // A page holds the inbox open while the machine asks to pair.
  approver.locked = false;
  const m = machine();
  const child = spawn(process.execPath, [...CLI, 'pair', approver.url, '--name', 'sealed-session'], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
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
    child?.kill('SIGTERM');
    await approver.close();
    m.done();
  }
});

test('a re-pairing without a key keeps the key the pairing file already held for that inbox', async () => {
  const approver = await sealedStub({ key: KEY });
  approver.locked = false;
  const m = machine({ 'client.json': { url: approver.url, token: 'old-token', key: KEY } });
  const child = spawn(process.execPath, [...CLI, 'pair', approver.url, '--name', 'again'], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let out = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    const exited = new Promise<number | null>((r) => child.on('close', r));
    const [id] = await until(() => [...approver.pairings.entries()].find(([, p]) => p.name === 'again'), 10_000, 'the pairing request');
    await new InboxApi({ url: approver.url, token: 'owner' }).post(`/v1/cards/pair-${id}/answer`, { values: { choice: 'approve' }, comment: '' });
    assert.equal(await exited, 0, out);
    const saved = m.file('client.json');
    assert.equal(saved['token'], `token-${id}`, 'the new token replaced the old one');
    assert.equal(saved['key'], KEY, 'the key the inbox already had stays');
  } finally {
    child?.kill('SIGTERM');
    await approver.close();
    m.done();
  }
});

test('a pairing approved without the key brings the token alone, and the session says how to get the key', async () => {
  const approver = await sealedStub({ key: KEY });
  approver.locked = false;
  const m = machine();
  const child = spawn(process.execPath, [...CLI, 'pair', approver.url, '--name', 'old-owner'], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let out = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    const exited = new Promise<number | null>((r) => child.on('close', r));
    const [id] = await until(() => [...approver.pairings.entries()].find(([, p]) => p.name === 'old-owner'), 10_000, 'the pairing request');
    await new InboxApi({ url: approver.url, token: 'owner' }).post(`/v1/cards/pair-${id}/answer`, { values: { choice: 'approve' }, comment: '' });
    assert.equal(await exited, 0, out);
    assert.equal(m.file('client.json')['key'], undefined);
    assert.match(out, /sealed and its approval sent no key, so run `your-attention login`/);
  } finally {
    child?.kill('SIGTERM');
    await approver.close();
    m.done();
  }
});

test('a pairing on a locked inbox waits for it to open, says so once, and pairs', async () => {
  const approver = await sealedStub({ key: KEY });
  const m = machine();
  const child = spawn(process.execPath, [...CLI, 'pair', approver.url, '--name', 'waits'], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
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
    child?.kill('SIGTERM');
    await approver.close();
    m.done();
  }
});

test('a wait that fails still ends the pairing child, so its pipes never hold the test open', async () => {
  const approver = await sealedStub({ key: KEY });
  approver.locked = false;
  const m = machine();
  const child = spawn(process.execPath, [...CLI, 'pair', approver.url, '--name', 'never-approved'], { env: m.env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => child.on('close', (code, signal) => r({ code, signal })));
  try {
    // A wait that gives up on purpose, as a short deadline would.
    await assert.rejects(until(() => undefined, 300, 'a pairing that never comes'));
  } finally {
    child.kill('SIGTERM');
    await approver.close();
    m.done();
  }
  // What matters is that `close` arrives, so no pipe is left holding the test: Windows ends a killed child with a null
  // code and no signal, so there the fact of the close is the whole assertion, and elsewhere the signal is read as well.
  let timer: NodeJS.Timeout | undefined;
  const closed = await Promise.race([exited.then(() => 'closed' as const), new Promise<'waiting'>((r) => { timer = setTimeout(() => r('waiting'), 8_000); })]);
  // The timer that lost is cleared, so it cannot hold the process open after the test.
  if (timer !== undefined) clearTimeout(timer);
  assert.equal(closed, 'closed', 'the child ended with the test, so its pipes let go');
  if (process.platform !== 'win32') assert.equal((await exited).signal, 'SIGTERM');
});

test('the terminal client keeps its socket through a lock, opens the inbox on the locked frame, and gets the change', async () => {
  const api = new InboxApi({ url: stub.url, token: h.server.ownerToken, key: KEY });
  const seen: { type: string; event?: Record<string, unknown> }[] = [];
  const stop = api.live((type, event) => { seen.push({ type, ...(event ? { event } : {}) }); }, () => {}, { viewer: false, onOpen: () => {} });
  try {
    const count = (method: string): number => stub.calls.filter((x) => x.method === method && x.route.startsWith('/v1/ws')).length;
    await until(() => count('UPGRADE') > 0 || undefined, 10_000, 'the socket');
    await new Promise((r) => setTimeout(r, 300));
    const upgrades = count('UPGRADE');
    stub.lock();
    const posted = await h.postAsAgent({ id: 'sealed-tui-1', agent: 'sealed-tui', title: 'Seen through the lock?' });
    assert.equal(posted.status, 201);
    await until(() => seen.find((s) => JSON.stringify(s.event ?? {}).includes('sealed-tui-1')), 10_000, () => `the change after the lock; saw ${seen.map((s) => s.type).join(', ')}`);
    assert.ok(count('LOCKED') >= 1, 'the inbox said it was locked');
    assert.equal(stub.locked, false, 'the frame opened the inbox');
    assert.equal(count('UPGRADE'), upgrades, 'the same socket carried the change');
    assert.equal(seen.some((s) => s.type === 'locked'), false, 'the frame is not a page event');
  } finally {
    stop();
  }
});

test('open launches the browser without the key, and names the way to the key for a sealed inbox only', { skip: process.platform === 'win32' ? 'the launcher there is explorer, which a test cannot stand in for on PATH' : false }, async () => {
  // A launcher on PATH that writes down its arguments and follows the address, in place of the browser.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-open-'));
  const browser = fakeBrowser(bin);
  const plain = await sealedStub({ key: KEY, sealed: false, upstream: h.server.url });
  const sealedMachine = machine({ 'owner.json': { url: stub.url, token: h.server.ownerToken, key: KEY } });
  const plainMachine = machine({ 'owner.json': { url: plain.url, token: h.server.ownerToken } });
  const open = (m: ReturnType<typeof machine>) => runCli({ ...m.env, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}` }, 'open');
  /** What the launcher received, and the address its browser reached. */
  const launched = async (): Promise<{ args: string; reached: string }> => {
    const reached = await until(browser.reached, 10_000, 'the launcher');
    const args = browser.args() ?? '';
    browser.forget();
    assert.doesNotMatch(args, /signin=/, 'the sign-in code is in the arguments of the opener');
    return { args, reached };
  };
  try {
    const s = await open(sealedMachine);
    assert.equal(s.code, 0, s.stderr);
    const { args, reached } = await launched();
    assert.match(reached, /#signin=/);
    assert.doesNotMatch(`${args}${reached}`, /k=/, 'the key stays out of the launcher\'s arguments and of the address');
    assert.equal(s.stdout.split('\n').filter((l) => l === OPEN_SEALED).length, 1);
    assert.equal(`${s.stdout}${s.stderr}`.includes(KEY), false);
    const p = await open(plainMachine);
    assert.equal(p.code, 0, p.stderr);
    assert.match((await launched()).reached, /#signin=/);
    assert.equal(`${p.stdout}${p.stderr}`.includes(OPEN_SEALED), false, 'an inbox that is not sealed gets no such line');
  } finally {
    sealedMachine.done();
    plainMachine.done();
    await plain.close();
    fs.rmSync(bin, { recursive: true, force: true });
  }
});
