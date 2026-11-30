// The harness that starts `your-attention serve` for a test. When the inbox does not come up, the failure has to say why:
// the first test of a Windows run failed with a bare "timed out", and nothing it left said which step the inbox was on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { serveForTest, until } from './harness.ts';

describe('starting an inbox for a test', () => {
  it('fails at once with the exit code and what the inbox printed when it exits before it writes server.json', async () => {
    const started = Date.now();
    // A folder where the database file goes makes the store fail to open, so the inbox exits during its start.
    const failure = await serveForTest('ya-dies-', async (_env, yaHome) => { fs.mkdirSync(path.join(yaHome, 'inbox.sqlite'), { recursive: true }); })
      .then(() => undefined, (e: unknown) => e as Error);
    assert.ok(failure, 'the start fails');
    assert.match(failure.message, /your-attention serve exited with code 1 before it wrote .*server\.json/);
    assert.match(failure.message, /It printed: [\s\S]*\S/, 'the message carries what the inbox printed');
    assert.ok(Date.now() - started < 4000, `the failure comes when the inbox exits, not at the deadline: ${Date.now() - started} ms`);
  });

  it('names the file, the deadline, the running process and the files of its home when a live inbox writes no server.json', async () => {
    // A module loaded ahead of the CLI that blocks the thread it starts on, so the inbox never reaches its start. The
    // file URL keeps a space out of NODE_OPTIONS, which splits on one.
    const failure = await serveForTest('ya-stalls-', async (env, yaHome) => {
      const stall = path.join(yaHome, 'stall.mjs');
      fs.mkdirSync(yaHome, { recursive: true });
      fs.writeFileSync(stall, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);\n');
      env['NODE_OPTIONS'] = `--import=${pathToFileURL(stall).href}`;
    }, { startMs: 1000 })
      .then(() => undefined, (e: unknown) => e as Error);
    assert.ok(failure, 'the start fails');
    assert.match(failure.message, /your-attention serve wrote no .*server\.json in 1000 ms/);
    assert.match(failure.message, /still running as pid \d+/);
    assert.match(failure.message, /The inbox's home .* does not exist|Its home holds/, 'the message says what the inbox left in its home');
  });
});

describe('waiting for a condition', () => {
  it('names what it waited for and for how long', async () => {
    const failure = await until(() => undefined, 100, 'the answer line').then(() => undefined, (e: unknown) => e as Error);
    assert.match(failure?.message ?? '', /timed out after \d+ ms of 100 ms waiting for the answer line/);
    const unnamed = await until(() => (false as boolean) || undefined, 100).then(() => undefined, (e: unknown) => e as Error);
    assert.match(unnamed?.message ?? '', /timed out after \d+ ms of 100 ms waiting for \(\) => \(false/, 'an unnamed wait shows its check');
  });
});
