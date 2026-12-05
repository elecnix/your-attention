// The runner starts the hook's command, and on a machine without the CLI on PATH that command is `npx`, which starts the
// CLI itself. A signal sent only to npx leaves that grandchild holding the hook's stdout, so the harness waits on a pipe
// nobody will close. The runner signals its command's whole process group for this.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { describe, it } from 'node:test';

const RUNNER = path.join(import.meta.dirname, '..', '..', 'bin', 'claude-plugin-runner.js');

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** A deadline whose timer does not hold the test process open when the race is won by the other side. */
const deadline = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms).unref(); });
const dead = (pid: number): boolean => { try { process.kill(pid, 0); return false; } catch { return true; } };

describe('the plugin runner on the pinned-package path', { skip: process.platform === 'win32' }, () => {
  it('kills the command npx started, not only npx', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-group-'));
    let runner: ChildProcess | undefined;
    const started: number[] = [];
    try {
      const inner = path.join(dir, 'grandchild.pid');
      // A fake npx that starts a child with the same stdout and never forwards a signal, as npm exec may not.
      const npx = path.join(dir, 'npx');
      fs.writeFileSync(npx, `#!/bin/sh\necho $$ >> ${JSON.stringify(inner)}\nsleep 30 &\necho $! >> ${JSON.stringify(inner)}\nwait\n`);
      fs.chmodSync(npx, 0o755);
      // No `your-attention` on this PATH, so the runner falls through to the npx path.
      runner = spawn(process.execPath, [RUNNER, 'claude-hook', 'ask-cancel'], {
        // npx is ours alone; the shell builtins and sleep come from the system.
        env: { ...process.env, PATH: `${dir}:/bin:/usr/bin` },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const exited = new Promise<void>((resolve) => { runner!.once('exit', () => resolve()); });
      runner.stdout?.resume();
      runner.stderr?.resume();
      for (let i = 0; i < 100; i += 1) {
        if (fs.existsSync(inner) && fs.readFileSync(inner, 'utf8').trim().split('\n').length >= 2) break;
        await wait(50);
      }
      const pids = fs.readFileSync(inner, 'utf8').trim().split('\n').map(Number).filter((n) => Number.isFinite(n));
      // Recorded before the assertion, so a count that surprises us still leaves nothing running behind the case.
      started.push(...pids);
      assert.equal(pids.length, 2, 'npx started the package command');
      runner.kill('SIGTERM');
      await Promise.race([exited, deadline(5000)]);
      await wait(300);
      for (const pid of started) assert.ok(dead(pid), `process ${pid} outlived the runner`);
    } finally {
      runner?.kill('SIGKILL');
      for (const pid of started) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
