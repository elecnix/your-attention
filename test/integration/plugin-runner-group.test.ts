// The runner starts the hook's command, and on a machine without the CLI on PATH that command is `npx`, which starts the
// CLI itself. A signal sent only to npx leaves that grandchild holding the hook's stdout, so the harness waits on a pipe
// nobody will close. The runner signals its command's whole process group for this.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

const RUNNER = path.join(import.meta.dirname, '..', '..', 'bin', 'claude-plugin-runner.js');

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Wait up to five seconds for `ready`. */
async function until(ready: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!ready()) {
    assert.ok(Date.now() < deadline, what);
    await wait(20);
  }
}

describe('the plugin runner on the pinned-package path', { skip: process.platform === 'win32' }, () => {
  let dir: string;
  let runner: ChildProcess | undefined;
  /** Every process that can hold the hook's stdout has ended: the runner exited and its pipes reached their end. */
  let released: boolean;

  const file = (name: string): string => path.join(dir, name);
  /** The fake npx and the child it starts, once both have written their pid.
   *  An empty file reads as 0, which `kill` takes as this test's own group. */
  const started = (): number[] => {
    try { return fs.readFileSync(file('pids'), 'utf8').trim().split('\n').map(Number).filter((n) => n > 0); } catch { return []; }
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-group-'));
    runner = undefined;
    released = false;
    // A fake npx that starts a child with the same stdout and never forwards a signal, as npm exec may not.
    const pids = JSON.stringify(file('pids'));
    fs.writeFileSync(file('npx'), `#!/bin/sh\necho $$ >> ${pids}\nsleep 30 &\necho $! >> ${pids}\nwait\n`);
    fs.chmodSync(file('npx'), 0o755);
  });

  afterEach(() => {
    runner?.kill('SIGKILL');
    // A released pipe means they are gone, and their pids may already belong to other processes.
    if (!released) for (const pid of started()) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Start the runner with no `your-attention` on its PATH, so it falls through to npx. */
  const start = (nodeArgs: string[] = []): void => {
    const mine = spawn(process.execPath, [...nodeArgs, RUNNER, 'claude-hook', 'ask-cancel'], {
      // npx is ours alone; the shell builtins and sleep come from the system.
      env: { ...process.env, PATH: `${dir}:/bin:/usr/bin` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // The end of the pipe is what the harness waits for. A pid check asks another question: it also finds a process that
    // has ended and that init has not reaped yet, which holds nothing.
    // A failed case's runner closes only after its cleanup, so its event must not count for the next case.
    mine.once('close', () => { if (runner === mine) released = true; });
    mine.stdout.resume();
    mine.stderr.resume();
    runner = mine;
  };

  /** Start the runner and hold it inside its `spawn` of `command`, until the file `go` exists. */
  const startHeld = async (command: string): Promise<void> => {
    fs.writeFileSync(file('hold.mjs'), `
      import cp from 'node:child_process';
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { spawn } = cp;
      cp.spawn = (...args) => {
        const child = spawn(...args);
        if (args[0] === ${JSON.stringify(command)}) {
          fs.writeFileSync(${JSON.stringify(file('held'))}, '');
          const deadline = Date.now() + 10000;
          while (!fs.existsSync(${JSON.stringify(file('go'))}) && Date.now() < deadline) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
          }
        }
        return child;
      };
      syncBuiltinESMExports();
    `);
    start(['--import', pathToFileURL(file('hold.mjs')).href]);
    await until(() => fs.existsSync(file('held')), `the runner spawned ${command}`);
  };

  it('kills the command npx started, not only npx', async () => {
    start();
    await until(() => started().length === 2, 'npx started the package command');
    runner!.kill('SIGTERM');
    await until(() => released, 'a process that npx started still holds the hook\'s stdout');
  });

  it('kills the command when the signal arrives while the runner is still starting it', async () => {
    await startHeld('npx');
    await until(() => started().length === 2, 'npx started the package command');
    runner!.kill('SIGTERM');
    fs.writeFileSync(file('go'), '');
    await until(() => released, 'a process that npx started still holds the hook\'s stdout');
  });

  it('starts no npx when the signal arrives while it looks for the CLI', async () => {
    await startHeld('your-attention');
    runner!.kill('SIGTERM');
    fs.writeFileSync(file('go'), '');
    await until(() => released, 'the runner ignored the signal');
    assert.deepEqual(started(), [], 'the runner started npx after the signal');
  });
});
