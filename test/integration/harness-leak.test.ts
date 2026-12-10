// A server a test file leaves listening keeps that file's process alive, and `node --test` prints a file's results only
// when its process ends, in file order. Three Windows runs held every later report this way until the job limit
// cancelled them. The harness names such a server when the file exits, and fails the file.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ROOT } from './harness.ts';

// The runner prints what a file's process writes to stderr among its results, so the checks read both streams.
// A test process passes NODE_TEST_CONTEXT to its children, which makes a nested `node --test` report to it instead of stdout.
const env = { ...process.env, NODE_TEST_CONTEXT: undefined };
const fixture = (name: string) => path.join(ROOT, 'test', 'fixtures', 'harness', name);
const run = (name: string) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', '--test-force-exit', '--test-timeout=20000', fixture(name)], { cwd: ROOT, encoding: 'utf8', env, timeout: 60_000 });

describe('the harness at the end of a test file', () => {
  it('fails a file that leaves a server listening, and names the server', () => {
    const result = run('leaves-a-server.fixture.ts');
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /leaves-a-server\.fixture\.ts left a server listening at 127\.0\.0\.1:\d+/);
  });

  it('passes a file whose own after hook closes its server, and prints what is still active', () => {
    const result = run('closes-its-server.fixture.ts');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /closes-its-server\.fixture\.ts ends with these resources active: /);
  });
});
