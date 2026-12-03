// An answer to a session with no connection asks the spawner on its machine to start it, and the session it starts
// receives the answer once (docs/spawners.md, "The answer route"). The spawner is the reference one in examples/spawner,
// run as its own process, and a stand-in tmux starts a stand-in session.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { StartRequest } from '../../src/core/types.ts';
import { ROOT, start, until, type Harness } from './harness.ts';

const posixOnly = process.platform === 'win32' ? 'the stand-in tmux is a shell script' : false;
const SESSION = '8d93aa';
const AGENT = `claude:${SESSION}`;

let h: Harness;
let dir: string;
let spawner: ChildProcess | undefined;

/** The commands the stand-in tmux received, one per line. */
const tmuxCalls = (): string[] => (fs.existsSync(path.join(dir, 'tmux.log')) ? fs.readFileSync(path.join(dir, 'tmux.log'), 'utf8').trim().split('\n').filter(Boolean) : []);
const answers = (): { card: string; comment: string }[] => (fs.existsSync(path.join(dir, 'answers.jsonl')) ? fs.readFileSync(path.join(dir, 'answers.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { card: string; comment: string }) : []);
const starts = async (card: string): Promise<StartRequest[]> => ((await (await h.owner('GET', `/v1/starts?card=${card}`)).json()) as { starts: StartRequest[] }).starts;

before(async () => {
  if (posixOnly) return;
  h = await start();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-spawner-'));
  const home = path.join(dir, 'home');
  const bin = path.join(dir, 'bin');
  // The transcript the spawner looks for, where Claude Code keeps it, and a claude on PATH so the hello names the harness.
  fs.mkdirSync(path.join(home, '.claude', 'projects', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'projects', 'demo', `${SESSION}.jsonl`), `{"cwd":"${dir}"}\n`);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // The stand-in tmux: it records each command, says no session of that name runs, and starts the stand-in session.
  const fixture = path.join(ROOT, 'test/integration/spawned-session-fixture.ts');
  fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh
printf '%s\\n' "$*" >> '${dir}/tmux.log'
case "$1" in
  has-session) exit 1 ;;
  new-session)
    for last; do :; done
    nohup '${process.execPath}' --disable-warning=ExperimentalWarning '${fixture}' "$last" '${dir}' > '${dir}/session.out' 2>&1 &
    exit 0 ;;
esac
`, { mode: 0o755 });
  const { secret } = await h.server.inbox.createToken('reference spawner', 'spawner', { hosts: ['hawthorne'] });
  const spawnerHome = path.join(dir, 'spawner');
  fs.mkdirSync(spawnerHome, { mode: 0o700 });
  fs.writeFileSync(path.join(spawnerHome, 'spawner.json'), JSON.stringify({ url: h.server.url, token: secret, id: 'spawner-test', hosts: ['hawthorne'], self: 'hawthorne' }), { mode: 0o600 });
  spawner = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'examples/spawner/spawner.ts'), 'run'], {
    env: { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}`, YOUR_ATTENTION_SPAWNER_HOME: spawnerHome, YOUR_ATTENTION_SPAWNER_TMUX: path.join(bin, 'tmux'), YOUR_ATTENTION_URL: h.server.url, YOUR_ATTENTION_TOKEN: h.agentToken },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  await until(async () => ((await (await h.owner('GET', '/v1/spawners')).json()) as { spawners: { connected: boolean }[] }).spawners.find((s) => s.connected), 10_000, 'the reference spawner connects');
});

after(async () => {
  if (posixOnly) return;
  spawner?.kill();
  const pid = fs.existsSync(path.join(dir, 'session.pid')) ? Number(fs.readFileSync(path.join(dir, 'session.pid'), 'utf8')) : 0;
  if (pid) { try { process.kill(pid); } catch { /* it already ended */ } }
  await h.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('an answer to a session with no connection', { skip: posixOnly }, () => {
  it('starts it through the reference spawner, once, and the session receives the answer once', async () => {
    const post = await h.postAsAgent({ id: 'resume-1', agent: AGENT, title: 'Which branch?', origin: { harness: 'claude', session: SESSION, host: 'hawthorne', name: 'fix-login' } });
    assert.equal(post.status, 201);
    await h.owner('POST', '/v1/cards/resume-1/answer', { comment: 'take the release branch' });
    await until(() => tmuxCalls().find((c) => c.startsWith('new-session')), 10_000, 'the spawner starts the session');
    const [first] = await starts('resume-1');
    assert.equal(first?.key, 'resume-1:1');
    assert.equal(first?.why, 'answer');
    // The request carries no answer text, and neither does anything the spawner ran.
    assert.doesNotMatch(JSON.stringify(first), /release branch/);
    assert.doesNotMatch(tmuxCalls().join('\n'), /release branch/);
    assert.match(tmuxCalls().find((c) => c.startsWith('new-session')) ?? '', new RegExp(`claude --resume ${SESSION}$`));

    // A second answer before the session connects asks no second start: the card's open request keeps its key.
    await h.owner('POST', '/v1/cards/resume-1/answer', { comment: 'no, take main' });
    await new Promise((r) => setTimeout(r, 300));
    const again = await starts('resume-1');
    assert.equal(again.length, 1);
    assert.equal(again[0]?.key, 'resume-1:1');
    assert.equal(tmuxCalls().filter((c) => c.startsWith('new-session')).length, 1);
    assert.equal(again[0]?.state, 'started');

    // The session the spawner started connects, and receives the answer once, in its latest version.
    fs.writeFileSync(path.join(dir, 'go'), '');
    await until(() => answers().length || undefined, 10_000, 'the started session receives the answer');
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(answers().map((a) => [a.card, a.comment]), [['resume-1', 'no, take main']]);
    const done = await starts('resume-1');
    assert.ok(done[0]?.connectedAt, 'the request ended when its session connected');
  });
});
