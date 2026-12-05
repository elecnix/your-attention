// The plugin runs each hook through bin/claude-plugin-runner.js, which starts the CLI. When Claude Code kills the hook
// at its timeout, the child must die with it: an orphan still holds the hook's stdout, so the harness waits for output
// that never comes, and a session stalls past the timeout it set (issue #443).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it } from 'node:test';

const RUNNER = path.join(import.meta.dirname, '..', '..', 'bin', 'claude-plugin-runner.js');

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('the plugin runner when its hook is killed', { skip: process.platform === 'win32' }, () => {
  it('takes the command it started with it, leaving no process holding the hook open', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-runner-'));
    try {
      const pidFile = path.join(dir, 'child.pid');
      const fake = path.join(dir, 'your-attention');
      fs.writeFileSync(fake, `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nsleep 30\n`);
      fs.chmodSync(fake, 0o755);
      const child = spawn(process.execPath, [RUNNER, 'claude-hook', 'ask-cancel'], {
        env: { ...process.env, PATH: `${dir}:${process.env['PATH'] ?? ''}` },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      // Wait until the runner has started its command, then kill the hook the way Claude Code does at its timeout.
      for (let i = 0; i < 100 && !fs.existsSync(pidFile); i += 1) await wait(50);
      assert.ok(fs.existsSync(pidFile), 'the runner started the command');
      const started = Date.now();
      child.kill('SIGTERM');
      const code = await new Promise<number | null>((resolve) => { child.on('exit', (c) => resolve(c)); });
      assert.notEqual(code, null, 'the runner exited');
      assert.ok(Date.now() - started < 3000, 'the runner exited promptly');
      // The command it started is gone, not merely reparented.
      const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      await wait(200);
      assert.throws(() => process.kill(pid, 0), `the command ${pid} outlived the runner`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
