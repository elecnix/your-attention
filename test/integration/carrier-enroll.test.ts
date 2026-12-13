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
import { FakeAuthenticator } from '../unit/passkey-fixture.ts';
import { ROOT, start, until, type Harness } from './harness.ts';

const SPAWNER = path.join(ROOT, 'examples', 'spawner', 'spawner.ts');

let h: Harness;
let home: string;
let proxy: WebSocketServer;
let carrier: ChildProcess;
let log = '';
/** When set, the public key the proxy puts in each passkey offer. */
let substitute: JsonWebKey | undefined;
let carrierKey: JsonWebKey;

const env = () => ({ ...process.env, YOUR_ATTENTION_SPAWNER_HOME: home });
const run = (...args: string[]) => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SPAWNER, ...args], { env: env(), stdio: ['pipe', 'pipe', 'pipe'] });
const file = <T>(name: string): T => JSON.parse(fs.readFileSync(path.join(home, name), 'utf8')) as T;
interface Kept { trust: { pinned?: PasskeyOffer; offered?: PasskeyOffer } }
const trust = () => file<Kept>('carrier.json').trust;
const spawners = async () => ((await (await h.owner('GET', '/v1/spawners')).json()) as { spawners: { id: string; connected: boolean; carrierKey?: JsonWebKey }[] }).spawners;
const passkeys = async () => ((await (await h.owner('GET', '/v1/passkeys')).json()) as { passkeys: (PasskeyOffer & { id: string })[] }).passkeys;

/** Run the `trust` command as the person would, and give it what they type. */
async function typed(answer: string): Promise<{ code: number | null; out: string }> {
  const child = run('trust');
  let out = '';
  child.stdout?.on('data', (d) => { out += String(d); });
  child.stderr?.on('data', (d) => { out += String(d); });
  child.stdin?.end(answer);
  const code = await new Promise<number | null>((r) => child.once('exit', r));
  return { code, out };
}

/** Enrol a passkey on the inbox, as the page does at its localhost address. */
async function enrol(): Promise<void> {
  const origin = h.server.url.replace('127.0.0.1', 'localhost');
  const post = async <T>(route: string, body: unknown): Promise<T> => {
    const res = await fetch(`${h.server.url}${route}`, { method: 'POST', headers: { authorization: `Bearer ${h.server.ownerToken}`, origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const got = (await res.json()) as T & { error?: string };
    assert.equal(res.status, 200, got.error);
    return got;
  };
  const current = () => pinKey('2468', h.server.inbox.pin.status().salt ?? '', h.server.inbox.pin.status().iterations);
  await h.server.inbox.pin.set('2468');
  const auth = await FakeAuthenticator.make();
  const options = await post<CreationOptions>('/v1/passkeys/options', { current: await current() });
  await post('/v1/passkeys', { ...(await auth.create(origin, options)), current: await current() });
}

/** Ask the inbox to offer the first passkey to the carrier, as the Passkeys panel does. */
const offer = async () => h.owner('POST', '/v1/spawners/carrier-1/passkey', { passkey: (await passkeys())[0]?.id });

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
  await h.owner('POST', `/v1/cards/${card.id}/answer`, { values: { choice: 'approve' } });
  await new Promise((r) => pairing.once('exit', r));

  proxy = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  proxy.on('connection', (down, req) => {
    const up = new WebSocket(`${h.server.url.replace('http', 'ws')}${req.url}`, { headers: { authorization: req.headers.authorization ?? '' } });
    const early: string[] = [];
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
  it('pins nothing when the key was substituted on the way, since the fingerprints differ', async () => {
    substitute = (await (await FakeAuthenticator.make()).pinned()).publicKey;
    assert.equal((await offer()).status, 200);
    await until(() => trust().offered, 10_000, () => `the offer; carrier log: ${log}`);
    const [mine] = await passkeys();
    assert.ok(mine);
    const page = await offerFingerprint(mine, carrierKey);
    const { out } = await typed('no\n');
    assert.match(out, /[0-9a-f]{4}(-[0-9a-f]{4}){4}/);
    assert.ok(!out.includes(page), 'the terminal shows another fingerprint than the page');
    assert.equal(trust().pinned, undefined);
  });

  it('pins the passkey once the person confirms the fingerprint both show', async () => {
    substitute = undefined;
    assert.equal((await offer()).status, 200);
    const [mine] = await passkeys();
    assert.ok(mine);
    await until(() => trust().offered?.publicKey.x === mine.publicKey.x, 10_000, () => `the offer; carrier log: ${log}`);
    const { code, out } = await typed('yes\n');
    assert.equal(code, 0, out);
    assert.ok(out.includes(await offerFingerprint(mine, carrierKey)), out);
    assert.equal(trust().pinned?.publicKey.x, mine.publicKey.x);
    assert.equal(fs.statSync(path.join(home, 'carrier.json')).mode & 0o777, process.platform === 'win32' ? 0o666 : 0o600);
  });

  it('refuses and logs a key change that nobody confirmed', async () => {
    const pinned = trust().pinned;
    substitute = (await (await FakeAuthenticator.make()).pinned()).publicKey;
    assert.equal((await offer()).status, 200);
    await until(() => log.includes('refused a passkey that differs from the pinned one'), 10_000, () => `the refusal; carrier log: ${log}`);
    assert.deepEqual(trust().pinned, pinned);
    assert.match((await typed('')).out, /fingerprint/);
    assert.deepEqual(trust().pinned, pinned);
  });

  it('answers 404 for an unknown passkey or spawner, and takes no offer for a spawner that is no carrier', async () => {
    assert.equal((await h.owner('POST', '/v1/spawners/carrier-1/passkey', { passkey: 'nope' })).status, 404);
    assert.equal((await h.owner('POST', '/v1/spawners/nope/passkey', { passkey: (await passkeys())[0]?.id })).status, 404);
    const agent = await fetch(`${h.server.url}/v1/spawners/carrier-1/passkey`, { method: 'POST', headers: { authorization: `Bearer ${h.agentToken}` }, body: '{}' });
    assert.equal(agent.status, 403);
  });
});
