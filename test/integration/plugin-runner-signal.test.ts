// The plugin runs each hook through bin/claude-plugin-runner.js, which starts the CLI. When Claude Code kills the hook
// at its timeout, the child must die with it: an orphan still holds the hook's stdout, so the harness waits for output
// that never comes, and a session stalls past the timeout it set.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { describe, it } from 'node:test';

const RUNNER = path.join(import.meta.dirname, '..', '..', 'bin', 'claude-plugin-runner.js');

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const dead = (pid: number): boolean => {
  try { process.kill(pid, 0); return false; } catch { return true; }
};

describe('the plugin runner when its hook is killed', { skip: process.platform === 'win32' }, () => {
  it('takes the command it started with it, leaving no process holding the hook open', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-runner-'));
    const pidFile = path.join(dir, 'child.pid');
    let runner: ChildProcess | undefined;
    let started = 0;
    try {
      const fake = path.join(dir, 'your-attention');
      fs.writeFileSync(fake, `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nsleep 30\n`);
      fs.chmodSync(fake, 0o755);
      runner = spawn(process.execPath, [RUNNER, 'claude-hook', 'ask-cancel'], {
        env: { ...process.env, PATH: `${dir}:${process.env['PATH'] ?? ''}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      // Drain both pipes: a failed case must not wait on a stream that a live process keeps open.
      runner.stdout?.resume();
      runner.stderr?.resume();
      // Wait until the runner has started its command, then kill the hook the way Claude Code does at its timeout.
      for (let i = 0; i < 100 && !fs.existsSync(pidFile); i += 1) await wait(50);
      assert.ok(fs.existsSync(pidFile), 'the runner started the command');
      started = Number(fs.readFileSync(pidFile, 'utf8').trim());
      const at = Date.now();
      runner.kill('SIGTERM');
      const code = await new Promise<number | null>((resolve) => { runner!.on('exit', (c) => resolve(c)); });
      assert.notEqual(code, null, 'the runner exited');
      assert.ok(Date.now() - at < 3000, 'the runner exited promptly');
      // The command it started is gone, not merely reparented.
      await wait(200);
      assert.ok(dead(started), `the command ${started} outlived the runner`);
    } finally {
      runner?.kill('SIGKILL');
      // The pid file is the only handle on the command, so read it even when the case failed before it did.
      if (!started) { try { started = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch { /* never started */ } }
      if (started) { try { process.kill(started, 'SIGKILL'); } catch { /* already gone */ } }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
