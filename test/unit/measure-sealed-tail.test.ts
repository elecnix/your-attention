// The tail is the only record of why a staging request failed, and the Worker is deleted minutes later. These tests run
// the workflow's own commands against a stand-in wrangler, so a step that fails right after the tail attaches still
// leaves the tail's lines in the folder the workflow uploads.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseTail } from '../../scripts/measure-sealed-lib.ts';
import { parseTailRequests } from '../../scripts/measure-sealed-socket.ts';

const SCRIPT = fileURLToPath(new URL('../../scripts/measure-sealed.ts', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-tail-'));
const temp = path.join(dir, 'runner-temp');
const INVITE = 'invite-0123456789';
const OWNER = 'o'.repeat(43);

const EVENT = {
  outcome: 'ok', cpuTime: 7, eventTimestamp: 1,
  event: { request: { method: 'POST', url: 'https://x.example.workers.dev/i/abc/v1/key?q=1', headers: { 'x-measure-id': 'seal-1' } }, response: { status: 500 } },
  exceptions: [{ name: 'Error', message: `sealing broke for ${INVITE} and ${OWNER}: a brace } and a quote " in the text` }],
  logs: [{ level: 'error', message: ['row 3', { n: 1 }] }],
};

const env = {
  ...process.env, RUNNER_TEMP: temp, GITHUB_SHA_MEASURED: 'a'.repeat(40), WORKERS_SUBDOMAIN: 'example', GITHUB_STEP_SUMMARY: '',
  MEASURE_WRANGLER: path.join(dir, 'wrangler'), MEASURE_TAIL_SETTLE_MS: '0', MEASURE_TAIL_DRAIN_MS: '500',
};
const step = (command: string, more: Record<string, string> = {}) => spawnSync(process.execPath, [SCRIPT, command], { cwd: dir, env: { ...env, ...more }, encoding: 'utf8', timeout: 20_000 });
const uploaded = (): string => path.join(temp, 'tail-out', 'events.jsonl');
const read = (file: string): string => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await delay(50);
}

// The workflow runs on Ubuntu. The stand-in wrangler is a script with a shebang, in a process group, and Windows has neither.
describe('the tail of the staging Worker', { skip: process.platform === 'win32' }, () => {
  before(() => {
    fs.mkdirSync(temp, { recursive: true });
    fs.writeFileSync(path.join(dir, 'wrangler.jsonc'), fs.readFileSync(new URL('../../wrangler.jsonc', import.meta.url)));
    fs.writeFileSync(path.join(dir, 'wrangler.measure.jsonc'), JSON.stringify({ name: 'your-attention-measure-1', main: 'measured/dist/worker.js', assets: { directory: 'measured/assets' } }));
    fs.writeFileSync(path.join(temp, 'measure-state.json'), JSON.stringify({ runId: '1', name: 'your-attention-measure-1', kv: 'k', invite: INVITE, inboxIdSecret: 's'.repeat(64), key: 'k'.repeat(43), swept: [] }));
    // As wrangler 4 prints it: each event as JSON indented over many lines. It stays attached until it is killed.
    fs.writeFileSync(env.MEASURE_WRANGLER, `#!/usr/bin/env node\nconsole.log(JSON.stringify(${JSON.stringify(EVENT)}, null, 4));\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  });
  after(() => {
    // With no tail.pid, the number is 0, and a kill of -0 would signal this test's own process group.
    const pid = Number(read(path.join(temp, 'tail.pid')));
    try { if (pid > 1) process.kill(-pid, 'SIGKILL'); } catch { /* it already ended */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('leaves its lines in the uploaded folder when the seal step fails within 2 seconds of the attach', async () => {
    const started = step('tail-start');
    assert.equal(started.status, 0, started.stderr);
    const attached = Date.now();
    // The real seal step, which fails at once here because the socket job published no public key.
    const seal = step('socket-box');
    assert.notEqual(seal.status, 0, 'the seal step fails');
    assert.ok(Date.now() - attached < 2000, 'within 2 seconds of the attach');
    await until(() => read(uploaded()).includes('\n'));
    assert.ok(read(uploaded()).includes('"status":500'), 'the line is on disk while the tail still runs, with no later step');

    assert.equal(step('tail-stop').status, 0);
    const [line] = read(uploaded()).trim().split('\n');
    const kept = JSON.parse(line!);
    assert.deepEqual([kept.method, kept.path, kept.id, kept.status, kept.outcome, kept.cpuMs], ['POST', '/i/abc/v1/key', 'seal-1', 500, 'ok', 7]);
    assert.match(kept.exceptions[0].message, /sealing broke for \*\*\* and \*\*\*: a brace \} and a quote "/);
    assert.match(kept.logs[0].message, /row 3/);
    assert.ok(!read(uploaded()).includes(INVITE) && !read(uploaded()).includes(OWNER), 'no secret reaches the artifact');
  });

  it('keeps one event on each line of the raw file, which is what the parsers read', () => {
    const raw = read(path.join(temp, 'tail.jsonl'));
    assert.deepEqual(parseTail(raw), [{ id: 'seal-1', cpuMs: 7, outcome: 'ok' }]);
    assert.equal(parseTailRequests(raw)[0]!.path, '/i/abc/v1/key');
  });

  it('has nothing to stop, and waits for nothing, once the tail has ended', () => {
    const from = Date.now();
    // A drain far above the bound, so a stop that sleeps it cannot pass.
    assert.equal(step('tail-stop', { MEASURE_TAIL_DRAIN_MS: '15000' }).status, 0);
    assert.ok(Date.now() - from < 5000);
  });
});
