// The reference carrier and your own inbox, each as their own process: a card from a machine the inbox does not type
// for is accepted because a carrier serves it, the person's answer carries the page's signed value, and the carrier
// types it. SPEC.md, "Delivering to a carrier".
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { signApproval } from '../../web/approval-seal.js';
import { APPROVAL, setup, signWith } from '../unit/approval-fixture.ts';
import { ROOT, spawnerRows, start, until, type Harness } from './harness.ts';

const SPAWNER = path.join(ROOT, 'examples', 'spawner', 'spawner.ts');
const WINDOWS = process.platform === 'win32';
/** A machine this computer is not, so the inbox's own client types for none of its cards. */
const HOST = 'far-box-7';
const TEXT = 'Yes, push the tag v1.2.0 now.';

let h: Harness;
let dir: string;
let carrier: ChildProcess | undefined;
let log = '';
let r: Awaited<ReturnType<typeof setup>>;

const typed = (): string[] => {
  try { return fs.readFileSync(path.join(dir, 'herdr.log'), 'utf8').split('\n').filter((l) => l.startsWith('agent prompt ')); } catch { return []; }
};
const card = (id: string) => h.postAsAgent({ id, agent: 'claude:8d93', title: 'Push it?', origin: { harness: 'claude', session: '8d93', host: HOST, name: 'fix-login' }, approvals: [{ pane: APPROVAL.pane, text: TEXT }] });
const answerOf = async (id: string) => ((await (await h.owner('GET', `/v1/cards/${id}`)).json()) as { answer?: { approvalResults?: ({ sentAt?: number; digest?: string; typedDigest?: string; error?: string; reason?: string } | null)[] } }).answer;
const sealedFor = (id: string) => signApproval({ ...APPROVAL, card: id, version: 1, text: TEXT }, { carrierKey: r.keys.publicKey, passkey: r.passkey }, { sign: signWith(r.auth), now: () => Date.now() });

before(async () => {
  if (WINDOWS) return;
  r = await setup();
  h = await start();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-deliver-inbox-'));
  fs.writeFileSync(path.join(dir, 'herdr'), `#!/bin/sh
printf '%s\\n' "$*" >> "${dir}/herdr.log"
case "$1 $2" in
  "pane get") echo '{"result":{"pane":{"agent":"claude"}}}';;
  "pane read") printf '%s\\n' '❯ ';;
esac
`, { mode: 0o755 });
  const res = await fetch(`${h.server.url}/v1/pair`, { method: 'POST', body: JSON.stringify({ name: 'reference carrier', role: 'spawner', hosts: [HOST], carrierKey: r.keys.publicKey }) });
  const { id } = (await res.json()) as { id: string };
  await h.owner('POST', `/v1/cards/pair-${id}/answer`, { values: { choice: 'approve' } });
  const token = ((await (await fetch(`${h.server.url}/v1/pair/${id}`)).json()) as { token: string }).token;
  const home = path.join(dir, 'state');
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'spawner.json'), JSON.stringify({ url: h.server.url, token, id: 'car-1', hosts: [HOST], self: HOST }), { mode: 0o600 });
  fs.writeFileSync(path.join(home, 'carrier.json'), JSON.stringify({ key: { publicKey: r.keys.publicKey, privateKey: await crypto.subtle.exportKey('jwk', r.keys.privateKey) }, trust: { pinned: r.pins.passkey } }), { mode: 0o600 });
  carrier = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SPAWNER, 'run'], { env: { ...process.env, YOUR_ATTENTION_SPAWNER_HOME: home, HERDR_BIN_PATH: path.join(dir, 'herdr') }, stdio: ['ignore', 'pipe', 'pipe'] });
  carrier.stdout?.on('data', (d) => { log += String(d); });
  carrier.stderr?.on('data', (d) => { log += String(d); });
});

after(async () => {
  if (WINDOWS) return;
  if (carrier && carrier.exitCode === null && carrier.signalCode === null) {
    const exited = new Promise((res) => carrier?.once('exit', res));
    carrier.kill();
    await exited;
  }
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  await h?.stop();
});

describe('a carrier and your own inbox', { skip: WINDOWS ? 'the stand-in herdr is a shell script' : false }, () => {
  it('serves a card from a machine the inbox does not type for, once the carrier said hello with type', async () => {
    await until(async () => (await spawnerRows<{ id: string; connected: boolean; capabilities: string[]; passkey?: string }>(h)).find((s) => s.id === 'car-1' && s.connected && s.capabilities.includes('type')), 15_000, () => `the carrier to connect; its log: ${log}`);
    assert.equal((await card('c1')).status, 201);
  });

  it('refuses the answer with a 400 that names the field when the page sent no signed value, and types nothing', async () => {
    const res = await h.owner('POST', '/v1/cards/c1/answer', { values: { approval_0: true }, version: 1 });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /sealed\.0/);
    assert.deepEqual(typed(), []);
  });

  it('types the signed sentence through the carrier, and the answer says it was sent', async () => {
    const res = await h.owner('POST', '/v1/cards/c1/answer', { values: { approval_0: true }, version: 1, sealed: { 0: { spawner: 'car-1', ...await sealedFor('c1') } } });
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok(!(await res.text()).includes(TEXT.slice(0, 12)), 'the answer holds neither the sentence nor the sealed bytes');
    const sent = await until(async () => { const a = await answerOf('c1'); return a?.approvalResults?.[0]?.sentAt ? a : undefined; }, 15_000, () => `the carrier's report; its log: ${log}`);
    assert.ok(sent.approvalResults?.[0]?.sentAt);
    assert.match(String(sent.approvalResults[0].digest), /^[\w-]{43}$/);
    assert.equal(sent.approvalResults[0].typedDigest, sent.approvalResults[0].digest, 'the carrier process reports the digest of what the page signed');
    assert.deepEqual(typed(), [`agent prompt ${APPROVAL.pane} ${TEXT}`]);
  });
});
