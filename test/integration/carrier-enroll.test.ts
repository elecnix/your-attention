// Enrolling the reference carrier, run as its own process against your own inbox. It reaches the inbox through a proxy
// that can put another key in the passkey offer, as a hostile inbox would on the way.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { offerFingerprint, type PasskeyOffer } from '../../src/core/carrier-enroll.ts';
import type { CreationOptions } from '../../src/core/passkey.ts';
import { pinKey } from '../../src/core/pin.ts';
import { spawnerSocket } from '../../src/core/spawners.ts';
import { newSealKeys } from '../../src/core/sealed.ts';
import { checkOwnPasskey } from '../../web/approval-seal.js';
import { credentialsGet, pinPage } from '../unit/approval-fixture.ts';
import { FakeAuthenticator } from '../unit/passkey-fixture.ts';
import { ROOT, spawnerRows, start, until, type Harness } from './harness.ts';

const SPAWNER = path.join(ROOT, 'examples', 'spawner', 'spawner.ts');

let h: Harness;
let home: string;
let proxy: WebSocketServer;
let carrier: ChildProcess;
let log = '';
/** When set, the public key the proxy puts in each passkey offer. */
let substitute: JsonWebKey | undefined;
let carrierKey: JsonWebKey;
/** The person's passkey, and the origin it was made on. */
let mine: FakeAuthenticator;
let pageOrigin: string;

const env = () => ({ ...process.env, YOUR_ATTENTION_SPAWNER_HOME: home });
const run = (...args: string[]) => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SPAWNER, ...args], { env: env(), stdio: ['pipe', 'pipe', 'pipe'] });
const file = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(home, name), 'utf8')) as T;
interface Kept { trust: { pinned?: PasskeyOffer; offered?: PasskeyOffer } }
const trust = () => file<Kept>('carrier.json').trust;
const spawners = () => spawnerRows<{ id: string; connected: boolean; carrierKey?: JsonWebKey }>(h);
const passkeys = async () => ((await (await h.owner('GET', '/v1/passkeys')).json()) as { passkeys: (PasskeyOffer & { id: string })[] }).passkeys;

/** Run the `trust` command as the person would, and give it what they type. */
async function typed(answer: string): Promise<{ code: number | null; out: string }> {
  const child = run('trust');
  let out = '';
  child.stdout?.on('data', (d) => { out += String(d); });
  child.stderr?.on('data', (d) => { out += String(d); });
  child.stdin?.end(answer);
  const code = await new Promise<number | null>((r) => child.once('close', r));
  return { code, out };
}

/** Enrol a passkey on the inbox, as the page does at its localhost address. */
async function enrol(): Promise<void> {
  const origin = pageOrigin = h.server.url.replace('127.0.0.1', 'localhost');
  const post = async <T>(route: string, body: unknown): Promise<T> => {
    const res = await fetch(`${h.server.url}${route}`, { method: 'POST', headers: { authorization: `Bearer ${h.server.ownerToken}`, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const got = (await res.json()) as T & { error?: string };
    assert.equal(res.status, 200, got.error);
    return got;
  };
  const current = () => pinKey('2468', h.server.inbox.pin.status().salt ?? '', h.server.inbox.pin.status().iterations);
  await h.server.inbox.pin.set('2468');
  const auth = mine = await FakeAuthenticator.make();
  const options = await post<CreationOptions>('/v1/passkeys/options', { current: await current() });
  await post('/v1/passkeys', { ...(await auth.create(origin, options)), current: await current() });
}

/** Offer the first passkey to the carrier, as the Passkeys panel does: check it, then send it with the proof. */
async function offer() {
  const [passkey] = await passkeys();
  assert.ok(passkey);
  const { fingerprint, proof } = await checkOwnPasskey(passkey, carrierKey, { sign: async (bytes, key) => (await pinPage(credentialsGet(mine, { origin: pageOrigin }))).signEnrollment(bytes, key) });
  return { fingerprint, passkey, res: await h.owner('POST', '/v1/spawners/carrier-1/passkey', { passkey: passkey.id, proof }) };
}

before(async () => {
  h = await start();
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-carrier-'));
  await enrol();

  // Pair the carrier with its own command, and approve the card.
  const pairing = run('pair', h.server.url, '--hosts', 'hawthorne', '--carrier');
  let out = '';
  pairing.stdout?.on('data', (d) => { out += String(d); });
  pairing.stderr?.on('data', (d) => { out += String(d); });
  const card = await until(async () => (await h.stored()).cards.find((c) => c.id.startsWith('pair-')), 30_000, () => `the pairing card; the carrier said: ${out}`);
  assert.match(card.text ?? '', /sentences you approve/);
  // The card can reach the inbox before the carrier has read the answer to its request and printed the code.
  const fingerprint = await until(() => /key fingerprint ([0-9a-f-]+)\./.exec(out)?.[1], 10_000, () => `the printed fingerprint; the carrier said: ${out}`);
  assert.ok(card.text?.includes(fingerprint), `the card shows the fingerprint the carrier printed: ${out}`);
  await h.owner('POST', `/v1/cards/${card.id}/answer`, { values: { choice: 'approve' } });
  await new Promise((r) => pairing.once('exit', r));

  proxy = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  proxy.on('connection', (down, req) => {
    const up = new WebSocket(`${h.server.url.replace('http', 'ws')}${req.url}`, { headers: { authorization: req.headers.authorization ?? '' } });
    const early: string[] = [];
    // A socket that fails closes both sides, and the case that needs them fails on its own assertion.
    up.on('error', () => down.terminate());
    down.on('error', () => up.terminate());
    up.on('open', () => early.splice(0).forEach((m) => up.send(m)));
    down.on('message', (d) => (up.readyState === WebSocket.OPEN ? up.send(String(d)) : early.push(String(d))));
    up.on('message', (d) => {
      const frame = JSON.parse(String(d)) as { type?: string; passkey?: PasskeyOffer };
      if (substitute && frame.type === 'passkey-offer' && frame.passkey) frame.passkey.publicKey = substitute;
      down.send(JSON.stringify(frame));
    });
    up.on('close', () => down.close());
    down.on('close', () => up.close());
  });
  await new Promise((r) => proxy.once('listening', r));
  const config = file<Record<string, unknown>>('spawner.json');
  fs.writeFileSync(path.join(home, 'spawner.json'), JSON.stringify({ ...config, id: 'carrier-1', url: `http://127.0.0.1:${(proxy.address() as { port: number }).port}` }), { mode: 0o600 });
  carrier = run('run');
  carrier.stdout?.on('data', (d) => { log += String(d); });
  carrier.stderr?.on('data', (d) => { log += String(d); });
  const row = await until(async () => (await spawners()).find((s) => s.id === 'carrier-1' && s.connected), 30_000, () => `the carrier to connect; its log: ${log}`);
  assert.ok(row.carrierKey, 'the owner reads the key the person approved');
  carrierKey = row.carrierKey;
});

after(async () => {
  carrier?.kill();
  for (const c of proxy?.clients ?? []) c.terminate();
  proxy?.close();
  await h.stop();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('enrolling the reference carrier', () => {
  it('pins nothing when the key was substituted on the way, since the person\'s passkey did not sign it', async () => {
    substitute = (await (await FakeAuthenticator.make()).pinned()).publicKey;
    const { res, fingerprint } = await offer();
    assert.equal(res.status, 200);
    await until(() => trust().offered, 10_000, () => `the offer; carrier log: ${log}`);
    const { code, out } = await typed('yes\n');
    assert.equal(code, 1, out);
    assert.match(out, /did not sign this offer/);
    assert.ok(!out.includes(fingerprint), 'the terminal shows another fingerprint than the page');
    assert.doesNotMatch(out, /fingerprint here/i, 'no fingerprint to compare for a record the passkey never signed');
    assert.equal(trust().pinned, undefined);
  });

  it('pins the passkey once the person confirms the fingerprint both show', async () => {
    substitute = undefined;
    const { res, fingerprint, passkey } = await offer();
    assert.equal(res.status, 200);
    await until(() => trust().offered?.publicKey.x === passkey.publicKey.x, 10_000, () => `the offer; carrier log: ${log}`);
    assert.match((await typed('')).out, /nothing is pinned/);
    assert.equal(trust().pinned, undefined);
    const { code, out } = await typed('yes\n');
    assert.equal(code, 0, out);
    assert.ok(out.includes(fingerprint), out);
    assert.equal(trust().pinned?.publicKey.x, passkey.publicKey.x);
    assert.equal(fs.statSync(path.join(home, 'carrier.json')).mode & 0o777, process.platform === 'win32' ? 0o666 : 0o600);
  });

  it('refuses and logs a key change that nobody confirmed', async () => {
    const pinned = trust().pinned;
    substitute = (await (await FakeAuthenticator.make()).pinned()).publicKey;
    assert.equal((await offer()).res.status, 200);
    await until(() => log.includes('refused a passkey that differs from the pinned one'), 10_000, () => `the refusal; carrier log: ${log}`);
    assert.deepEqual(trust().pinned, pinned);
    assert.equal((await typed('yes\n')).code, 1);
    assert.deepEqual(trust().pinned, pinned);
  });

  it('sends a passkey from a full inbox, since the offer stores nothing', async () => {
    substitute = undefined;
    const box = h.server.inbox;
    const full = box.storageFull;
    box.storageFull = () => true;
    try { assert.equal((await offer()).res.status, 200); } finally { box.storageFull = full; }
    // The pinned passkey offered again drops the one that waited. Seeing that here leaves no write under way for the next case.
    await until(() => !trust().offered, 10_000, () => `the offer to reach the carrier; its log: ${log}`);
  });

  it('keeps an offer that arrives while `trust` waits for the answer', async () => {
    // Back to a carrier that pinned nothing, so `trust` asks about the person's own passkey.
    fs.writeFileSync(path.join(home, 'carrier.json'), JSON.stringify({ ...file<object>('carrier.json'), trust: {} }), { mode: 0o600 });
    substitute = undefined;
    const { res, passkey } = await offer();
    assert.equal(res.status, 200);
    await until(() => trust().offered, 10_000, () => `the offer; carrier log: ${log}`);
    const child = run('trust');
    let out = '';
    child.stdout?.on('data', (d) => { out += String(d); });
    child.stderr?.on('data', (d) => { out += String(d); });
    const closed = new Promise<number | null>((r) => child.once('close', r));
    try {
      await until(() => out.includes('Type yes'), 10_000, () => `the question; trust said: ${out}`);
      substitute = (await (await FakeAuthenticator.make()).pinned()).publicKey;
      const later = substitute.x;
      await offer();
      await until(() => trust().offered?.publicKey.x === later, 10_000, () => `the later offer; carrier log: ${log}`);
      child.stdin?.end('yes\n');
      assert.equal(await closed, 0, out);
      assert.equal(trust().pinned?.publicKey.x, passkey.publicKey.x);
      assert.equal(trust().offered?.publicKey.x, later);
    } finally { child.kill(); }
  });

  it('stays up and logs it when carrier.json cannot be written', async () => {
    substitute = undefined;
    // A folder where the carrier writes its next copy makes that write fail.
    const next = path.join(home, `carrier.json.${carrier.pid}`);
    fs.mkdirSync(next);
    try {
      assert.equal((await offer()).res.status, 200);
      await until(() => log.includes('could not keep a passkey offer'), 10_000, () => `the failed write; carrier log: ${log}`);
      assert.equal(carrier.exitCode, null);
    } finally { fs.rmdirSync(next); }
  });

  it('answers 409 for a connected spawner that did not pair as a carrier', async () => {
    const box = h.server.inbox;
    const { token } = await box.createToken('plain', 'spawner', { hosts: ['hawthorne'] });
    const frames: string[] = [];
    const conn = spawnerSocket(box, 'plain-1', { send: (text: string) => { frames.push(text); }, close: () => {} }, { token: token.id, role: token.role });
    await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: 'hawthorne', hosts: ['hawthorne'], harnesses: ['claude'], capabilities: ['resume'] }));
    const [passkey] = await passkeys();
    const proof = { id: 'x', clientDataJSON: 'x', authenticatorData: 'x', signature: 'x' };
    assert.equal((await h.owner('POST', '/v1/spawners/plain-1/passkey', { passkey: passkey?.id, proof })).status, 409);
    assert.ok(!frames.some((f) => f.includes('passkey-offer')));
  });

  it('pairs a carrier only for a spawner, and only with a public RSA key', async () => {
    const ask = async (role: string, carrierKey: unknown) => (await fetch(`${h.server.url}/v1/pair`, { method: 'POST', body: JSON.stringify({ name: 'x', role, ...(role === 'spawner' ? { hosts: ['hawthorne'] } : {}), carrierKey }) })).status;
    const ec = (await (await FakeAuthenticator.make()).pinned()).publicKey;
    const { publicKey } = await newSealKeys();
    for (const bad of [null, 'k', ec, { ...publicKey, d: 'private' }]) assert.equal(await ask('spawner', bad), 400);
    assert.equal(await ask('agent', publicKey), 400);
    assert.equal(await ask('spawner', publicKey), 201);
  });

  it('answers 404 for an unknown passkey or spawner, 400 without a proof, and 403 to an agent', async () => {
    const [passkey] = await passkeys();
    const proof = { id: 'x', clientDataJSON: 'x', authenticatorData: 'x', signature: 'x' };
    assert.equal((await h.owner('POST', '/v1/spawners/carrier-1/passkey', { passkey: 'nope', proof })).status, 404);
    assert.equal((await h.owner('POST', '/v1/spawners/nope/passkey', { passkey: passkey?.id, proof })).status, 404);
    assert.equal((await h.owner('POST', '/v1/spawners/carrier-1/passkey', { passkey: passkey?.id })).status, 400);
    const agent = await fetch(`${h.server.url}/v1/spawners/carrier-1/passkey`, { method: 'POST', headers: { authorization: `Bearer ${h.agentToken}` }, body: '{}' });
    assert.equal(agent.status, 403);
  });
});
