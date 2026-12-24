#!/usr/bin/env node
// The Claude Code plugin runs this for its channel server and for each hook
// call. A machine that already has the CLI on PATH uses that one: a hook runs
// up to six times per AskUserQuestion, and a download per call would be slow.
// Without the CLI, the plugin runs the package version its manifest pins.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { legacySecretsDir, secretsDir } from './secrets-dir.js';

const args = process.argv.slice(2);

// The secret hooks run on every tool call, and they have nothing to do unless a channel of this user holds a grant,
// which is when it opens its socket. Checking the folder costs far less than starting the CLI. A channel before 0.2.5
// opened its socket in another folder, and a session that started before an upgrade still runs one, so both count.
if (args[0] === 'claude-hook' && (args[1] === 'secret-pre' || args[1] === 'secret-post')) {
  const holdsSocket = (dir) => { try { return fs.readdirSync(dir).some((f) => f.endsWith('.sock')); } catch { return false; } };
  if (![...new Set([secretsDir(), legacySecretsDir()])].some(holdsSocket)) process.exit(0);
}

// Its own process group, so a signal reaches every process the command starts. The pinned-package path runs `npx`,
// which starts the CLI as its own child; signalling only npx would leave that child holding the hook's stdout.
const detached = process.platform !== 'win32';
let child;
let stopped = false;

// Claude Code signals a hook that runs past its timeout. The handlers are in place before the first command starts,
// because a signal that lands between a start and its handler ends this process alone and leaves the command running.
// Node calls a handler only after `spawn` has returned, so `child` is then the command to stop.
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => {
    stopped = true;
    try {
      if (detached && child?.pid !== undefined) process.kill(-child.pid, signal);
      else child?.kill(signal);
    } catch { /* already gone */ }
  });
}

/**
 * Run one command and become its exit status, forwarding the signals above. `spawnSync` would leave the child alive
 * after this process dies, still holding the hook's stdout, so the harness would keep waiting for output that an orphan
 * holds open: a hook that times out must take its child with it.
 */
const run = (command, args, options = {}) => new Promise((resolve, reject) => {
  child = spawn(command, args, { stdio: 'inherit', detached, ...options });
  child.on('error', reject);
  child.on('exit', (code) => resolve(code ?? 1));
});

let status;
try {
  status = await run('your-attention', args);
} catch (e) {
  if (e.code !== 'ENOENT') {
    console.error(`claude-plugin-runner: ${e.message}`);
    process.exit(1);
  }
}

if (status === undefined) {
  // One turn of the event loop lets a signal that is waiting reach its handler. It found no command to stop, and it still
  // ends the hook, so npx does not start after it.
  await new Promise((resolve) => { setImmediate(resolve); });
  if (stopped) process.exit(1);
  const root = path.join(import.meta.dirname, '..');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
  // npm resolves a local package name before the published one, so npx runs from
  // a neutral directory rather than the plugin checkout.
  try {
    status = await run('npx', ['-y', `your-attention@${manifest.version}`, ...args], { cwd: os.tmpdir() });
  } catch (e) {
    console.error(`claude-plugin-runner: cannot start npx: ${e.message}`);
    process.exit(1);
  }
}
process.exit(status);
