// A sealed inbox on workerd itself, where node:crypto's synchronous AES-256-GCM, HMAC and HKDF seal and open each row:
// seal, then restart wrangler dev on the same storage so the object starts without its key, then open and read back.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { encodeKey } from '../../src/core/store-seal.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const WRANGLER = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler');
const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-sealed-'));
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' };
const shell = process.platform === 'win32';
let dev: ChildProcess | undefined;

const freePort = (): Promise<number> => new Promise((r) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); });
});

/** Start wrangler dev on the shared storage folder, and return its address once it answers. */
async function start(): Promise<string> {
  const port = await freePort();
  let out = '';
  dev = spawn(WRANGLER, ['dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--var', 'MODE:hosted', '--var', 'INBOX_ID_SECRET:test-address-key', '--persist-to', persist, '--show-interactive-dev-session=false'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], shell });
  dev.stdout?.on('data', (d) => { out += String(d); });
  dev.stderr?.on('data', (d) => { out += String(d); });
  const end = Date.now() + 90_000;
  while (!/Ready on/.test(out)) {
    if (Date.now() > end || dev.exitCode !== null) throw new Error(`wrangler dev did not start:\n${out}`);
    await new Promise((r) => setTimeout(r, 300));
  }
  return `http://127.0.0.1:${port}`;
}

async function stop(): Promise<void> {
  const d = dev;
  dev = undefined;
  if (!d || d.exitCode !== null) return;
  const gone = new Promise((r) => d.once('exit', r));
  d.kill();
  await gone;
}

after(async () => {
  await stop();
  fs.rmSync(persist, { recursive: true, force: true });
});

describe('a sealed inbox on workerd', () => {
  it('seals with node:crypto, starts locked after a restart, and opens to read back what it sealed', async () => {
    const seed = spawnSync(WRANGLER, ['kv', 'key', 'put', 'invite:sealed-code-0123456789ab', '1 2099-01-01T00:00:00Z', '--binding', 'INVITES', '--local', '--persist-to', persist], { cwd: ROOT, env, encoding: 'utf8', shell });
    assert.equal(seed.status, 0, seed.stderr);
    let base = await start();
    const made = (await (await fetch(`${base}/new`, { method: 'POST', body: JSON.stringify({ invite: 'sealed-code-0123456789ab' }) })).json()) as { url: string; login: string };
    const token = decodeURIComponent(made.login.split('#token=')[1] ?? '');
    const at = (b: string) => made.url.replace(/^http:\/\/[^/]+/, b);
    const call = (b: string, method: string, route: string, body?: unknown) => fetch(`${at(b)}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'x-your-attention': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const key = encodeKey(crypto.getRandomValues(new Uint8Array(32)));
    assert.equal((await call(base, 'POST', 'v1/key', { key })).status, 204);
    assert.equal((await call(base, 'POST', 'v1/cards', { id: 'w1', agent: 's1', title: 'sealed on workerd', options: [{ id: 'o1', label: 'Yes' }] })).status, 201);
    assert.equal((await call(base, 'POST', 'v1/cards/w1/answer', { values: { choice: 'o1' } })).status, 200);
    await stop();
    base = await start();
    const info = (await (await call(base, 'GET', 'v1/info')).json()) as { sealed: boolean; locked: boolean };
    assert.deepEqual([info.sealed, info.locked], [true, true]);
    assert.equal((await call(base, 'GET', 'v1/cards/w1')).status, 428);
    assert.equal((await call(base, 'POST', 'v1/key/open', { key: encodeKey(crypto.getRandomValues(new Uint8Array(32))) })).status, 403);
    assert.equal((await call(base, 'POST', 'v1/key/open', { key })).status, 204);
    const detail = (await (await call(base, 'GET', 'v1/cards/w1')).json()) as { card: { title: string }; answer?: { values?: { choice?: string } } };
    assert.equal(detail.card.title, 'sealed on workerd');
    assert.equal(detail.answer?.values?.choice, 'o1');
    const hits = (await (await call(base, 'GET', 'v1/search?q=workerd')).json()) as { card: { id: string } }[];
    assert.deepEqual(hits.map((h) => h.card.id), ['w1']);
  });
});
