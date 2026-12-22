// The helper that starts the hosted build for the other tests.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, it } from 'node:test';
import { untilReady } from './wrangler-dev.ts';

describe('waiting for wrangler dev', () => {
  // A process that a signal ended has a signalCode, and its exitCode stays null.
  for (const [how, script] of [['exits', 'process.exit(1)'], ['is killed by a signal', "process.kill(process.pid, 'SIGKILL')"]] as const) {
    it(`fails at once when wrangler ${how}, with what it printed`, { timeout: 10_000 }, async () => {
      const dev = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
      await assert.rejects(untilReady(dev, () => 'its last words'), /did not start:\nits last words/);
    });
  }
});
