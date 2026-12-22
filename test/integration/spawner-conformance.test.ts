// The conformance suite of the spawner protocol, run against the reference spawner in examples/spawner/ as its own
// process. A second spawner, written by someone else, serves the same inbox when it passes these: the inbox learns
// nothing of it but a name and its hosts. tmux and claude are stand-ins that record what the spawner ran.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { spawnerRows, start, until, type Harness } from './harness.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SPAWNER = path.join(ROOT, 'examples', 'spawner', 'spawner.ts');
const WINDOWS = process.platform === 'win32';

let h: Harness;
let dir: string;
let token: string;
let proc: ChildProcess | undefined;
let log = '';

/** The stand-in machine: a home with one Claude Code transcript, and a bin folder with tmux and claude. */
function machine(): void {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-spawner-'));
  const project = path.join(dir, 'home', '.claude', 'projects', '-work-fix-login');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(dir, 'work'));
  fs.writeFileSync(path.join(project, '8d93.jsonl'), `${JSON.stringify({ type: 'user', cwd: path.join(dir, 'work'), sessionId: '8d93' })}\n`);
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  // tmux records each call. A session it made answers has-session, as a running copy would. Windows runs a .cmd file,
  // which the spawner finds by PATHEXT and hands to cmd.exe with each argument in quotes.
  if (WINDOWS) {
    fs.writeFileSync(path.join(bin, 'tmux.cmd'), [
      '@echo off',
      `>>"${dir}\\tmux.log" echo %*`,
      'if "%~1"=="has-session" goto has',
      `if "%~1"=="new-session" type nul > "${dir}\\live-%~4"`,
      'exit /b 0',
      ':has',
      'set "n=%~3"',
      `if exist "${dir}\\live-%n:~1%" exit /b 0`,
      'exit /b 1',
      '',
    ].join('\r\n'));
    fs.writeFileSync(path.join(bin, 'claude.cmd'), '@exit /b 0\r\n');
    return;
  }
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
echo "$*" >> "${dir}/tmux.log"
case "$1" in
  has-session) [ -e "${dir}/live-$(echo "$3" | cut -c2-)" ];;
  new-session) touch "${dir}/live-$4";;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // herdr records each command, and refuses the tab w9:t9 as one that closed.
  fs.writeFileSync(path.join(bin, 'herdr'), `#!/bin/sh\necho "$*" >> "${dir}/herdr.log"\n[ "$3" != "w9:t9" ]\n`, { mode: 0o755 });
}

/** What tmux was asked to do, one call a line, without the quotes cmd.exe passes on. */
const tmuxLog = (): string[] => fs.readFileSync(path.join(dir, 'tmux.log'), 'utf8').replaceAll('"', '').split(/\r?\n/).map((l) => l.trim());

function runSpawner(): void {
  proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SPAWNER, 'run'], {
    // The stand-in home is HOME, and USERPROFILE on Windows, where os.homedir() reads that. cmd.exe needs the system
    // folders, so Windows keeps its own PATH after the stand-ins and its SystemRoot and ComSpec.
    env: {
      HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'),
      PATH: [path.join(dir, 'bin'), ...(WINDOWS ? [process.env['PATH'] ?? ''] : ['/usr/bin', '/bin'])].join(path.delimiter),
      ...(WINDOWS ? { PATHEXT: process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD', SystemRoot: process.env['SystemRoot'] ?? 'C:\\Windows', ComSpec: process.env['ComSpec'] ?? 'C:\\Windows\\system32\\cmd.exe' } : {}),
      YOUR_ATTENTION_SPAWNER_HOME: path.join(dir, 'state'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (d) => { log += String(d); });
  proc.stderr?.on('data', (d) => { log += String(d); });
}

async function stopSpawner(): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise((r) => proc?.once('exit', r));
  proc.kill();
  await exited;
}

const spawners = () => spawnerRows<{ id: string; connected: boolean; harnesses: string[]; self: string }>(h);
const startOf = async (card: string) => ((await (await h.owner('GET', `/v1/starts?card=${card}`)).json()) as { starts: { id: string; key: string; state: string; frames: { type: string; reason?: string; place?: string }[]; reported?: { state: string } }[] }).starts;
const card = (id: string, session: string) => h.postAsAgent({ id, agent: `claude:${session}`, title: 'Which one?', origin: { harness: 'claude', session, host: 'hawthorne', cwd: path.join(dir, 'work') } });

before(async () => {
  h = await start();
  machine();
  const res = await fetch(`${h.server.url}/v1/pair`, { method: 'POST', body: JSON.stringify({ name: 'reference spawner', role: 'spawner', hosts: ['hawthorne'] }) });
  const { id } = (await res.json()) as { id: string };
  await h.owner('POST', `/v1/cards/pair-${id}/answer`, { values: { choice: 'approve' } });
  token = ((await (await fetch(`${h.server.url}/v1/pair/${id}`)).json()) as { token: string }).token;
  fs.mkdirSync(path.join(dir, 'state'), { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'state', 'spawner.json'), JSON.stringify({ url: h.server.url, token, id: 'ref-1', hosts: ['hawthorne'], self: 'hawthorne' }), { mode: 0o600 });
  runSpawner();
});

after(async () => {
  await stopSpawner();
  await h.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the reference spawner against your own inbox', () => {
  it('says hello with its hosts, its own machine and the harnesses it has', async () => {
    const row = await until(async () => (await spawners()).find((s) => s.id === 'ref-1' && s.connected), 10_000, () => `the spawner to connect; its log: ${log}`);
    assert.equal(row.self, 'hawthorne');
    assert.ok(row.harnesses.includes('claude'));
  });

  it('focuses a herdr tab on its machine, and reports one it could not', { skip: WINDOWS }, async () => {
    const row = await until(async () => (await spawners()).find((s) => s.id === 'ref-1' && s.connected), 10_000, () => `the spawner to connect; its log: ${log}`);
    assert.ok((row as { capabilities?: string[] }).capabilities?.includes('focus'), JSON.stringify(row));
    assert.equal((await card('f1', 'focus-me')).status, 201);
    const focus = (link: string) => h.server.inbox.focusThroughSpawner('f1', `https://herdr.invalid/v1/${link}`);
    await focus('tab/w7:t3');
    assert.equal(fs.readFileSync(path.join(dir, 'herdr.log'), 'utf8'), 'tab focus w7:t3\n');
    await assert.rejects(focus('tab/w9:t9'), /The spawner on hawthorne could not open that session/);
    await assert.rejects(focus(`${'a'.repeat(64)}/tab/w7:t3`), /another herdr session/);
  });

  it('resumes a session it has the transcript of, and reports each step', async () => {
    assert.equal((await card('c1', '8d93')).status, 201);
    assert.equal((await h.owner('POST', '/v1/cards/c1/start', {})).status, 201);
    const [r] = await until(async () => { const s = await startOf('c1'); return s[0]?.state === 'started' ? s : undefined; }, 10_000, () => `a started request; spawner log: ${log}`);
    assert.deepEqual(r?.frames.map((f) => f.type), ['start-accepted', 'start-started']);
    assert.equal(r?.frames[1]?.place, 'tmux:ya-8d93');
    assert.ok(tmuxLog().includes(`new-session -d -s ya-8d93 -c ${path.join(dir, 'work')} claude --resume 8d93`), tmuxLog().join('\n'));
  });

  it('refuses a session it has no transcript of with no such agent', async () => {
    await card('c2', 'ffff');
    await h.owner('POST', '/v1/cards/c2/start', {});
    const [r] = await until(async () => { const s = await startOf('c2'); return s[0]?.state === 'refused' ? s : undefined; }, 10_000);
    assert.equal(r?.frames[0]?.reason, 'no such agent');
  });

  it('receives a start the inbox stored while it was away, and lists its records after the hello', async () => {
    await stopSpawner();
    await until(async () => (await spawners()).find((s) => s.id === 'ref-1' && !s.connected));
    fs.mkdirSync(path.join(dir, 'home', '.claude', 'projects', '-work-other'));
    fs.writeFileSync(path.join(dir, 'home', '.claude', 'projects', '-work-other', 'a11c.jsonl'), '{}\n');
    await card('c3', 'a11c');
    await h.owner('POST', '/v1/cards/c3/start', {});
    assert.equal((await startOf('c3'))[0]?.state, 'stored');
    runSpawner();
    await until(async () => (await startOf('c3'))[0]?.state === 'started', 10_000, () => `the stored start to go after the reconnect; spawner log: ${log}`);
    const [first] = await until(async () => { const s = await startOf('c1'); return s[0]?.reported ? s : undefined; }, 10_000);
    assert.equal(first?.reported?.state, 'started', 'start-state reports what the spawner has on record');
  });

  it('starts nothing twice for a key it saw: a running copy is already live, and the inbox keeps one request per open card', async () => {
    const again = (await (await h.owner('POST', '/v1/cards/c1/start', {})).json()) as { start: { id: string } };
    assert.equal(again.start.id, (await startOf('c1'))[0]?.id, 'a second command on a started request answers that request');
    const runs = tmuxLog().filter((l) => l.startsWith('new-session') && l.includes('8d93'));
    assert.equal(runs.length, 1);
  });
});
