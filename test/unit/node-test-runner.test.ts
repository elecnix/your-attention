// `node --test` reports 0 tests and exits 0 when its pattern selects no file, so every test script goes through
// scripts/node-test.ts, which fails on an empty selection.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { nestedNode } from '../nested-node.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const runner = path.join(ROOT, 'scripts', 'node-test.ts');
const run = (...args: string[]) => nestedNode([runner, ...args]);
const runShard = (shard: string, ...args: string[]) => nestedNode([runner, ...args], undefined, { YOUR_ATTENTION_SHARD: shard });

describe('the test runner', () => {
  it('fails when a pattern selects no test file', () => {
    const result = run('--', 'test/no-such-folder/**/*.test.ts');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /selects no test file/);
  });

  it('fails when one of several patterns selects nothing', () => {
    const result = run('--', 'test/unit/age.test.ts', 'test/no-such-folder/*.test.ts');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no-such-folder/);
  });

  it('refuses patterns that are not after --', () => {
    const result = run('test/unit/age.test.ts');
    assert.equal(result.status, 2);
    assert.match(result.stderr, /after --/);
  });

  it('passes a flag whose value is a separate argument to node --test', () => {
    const result = run('--test-reporter', 'tap', '--', 'test/unit/age.test.ts');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^# pass [1-9]/m);
  });

  it('passes a flag that npm appends after the patterns to node --test', () => {
    const result = run('--test-reporter=tap', '--experimental-test-isolation=none', '--', 'test/unit/age.test.ts', '--test-name-pattern=no test has this name');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^# tests 0/m);
  });

  it('runs the tests a pattern selects', () => {
    const result = run('--test-reporter=tap', '--', 'test/unit/age.test.ts');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^# pass [1-9]/m);
  });

  it('runs only the files of the shard it is given, and the shards add up to the whole', () => {
    const patterns = ['test/unit/age.test.ts', 'test/unit/unit-shards.test.ts'];
    const count = (stdout: string): number => Number(/^# tests (\d+)/m.exec(stdout)?.[1] ?? '0');
    const whole = count(run('--test-reporter=tap', '--', ...patterns).stdout);
    const first = count(runShard('1/2', '--test-reporter=tap', '--', ...patterns).stdout);
    const second = count(runShard('2/2', '--test-reporter=tap', '--', ...patterns).stdout);
    assert.ok(whole > 1, `the two files hold ${whole} tests, too few to split`);
    assert.ok(first > 0 && first < whole, `shard 1/2 ran ${first} of ${whole} tests`);
    assert.ok(second > 0 && second < whole, `shard 2/2 ran ${second} of ${whole} tests`);
    assert.equal(first + second, whole, 'the shards ran a test twice, or left one out');
  });

  it('expands a directory into its test files when it shards', () => {
    const count = (stdout: string): number => Number(/^# tests (\d+)/m.exec(stdout)?.[1] ?? '0');
    const first = runShard('1/2', '--test-reporter=tap', '--', 'test/fixtures/shard');
    const second = runShard('2/2', '--test-reporter=tap', '--', 'test/fixtures/shard');
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(count(first.stdout), 1, 'the first shard runs one file of the folder');
    assert.equal(count(second.stdout), 1, 'the second shard runs the other file');
  });

  it('fails a shard value it cannot read, and a shard that selects no file', () => {
    const malformed = runShard('one of two', '--', 'test/unit/age.test.ts');
    assert.equal(malformed.status, 2);
    assert.match(malformed.stderr, /YOUR_ATTENTION_SHARD must be index\/count/);
    const empty = runShard('3/3', '--', 'test/unit/age.test.ts');
    assert.equal(empty.status, 1);
    assert.match(empty.stderr, /selects no test file/);
  });

  it('takes an empty shard as no shard at all', () => {
    const result = nestedNode([runner, '--test-reporter=tap', '--', 'test/unit/age.test.ts'], undefined, { YOUR_ATTENTION_SHARD: '' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^# pass [1-9]/m);
  });

  it('runs every test script in package.json, never a bare node --test', () => {
    const scripts: Record<string, string> = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
    for (const [name, command] of Object.entries(scripts)) {
      assert.doesNotMatch(command, /node --test/, `${name} runs node --test directly, which passes on an empty selection`);
    }
    for (const name of ['test:unit', 'test:integration', 'test:cloudflare']) {
      assert.match(scripts[name] ?? '', /scripts\/node-test\.ts/, `${name} goes through scripts/node-test.ts`);
    }
  });

  it('ends the integration tier on a named failure, never on the job limit', () => {
    const scripts: Record<string, string> = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
    const integration = scripts['test:integration'] ?? '';
    // A file whose process holds a server or a socket never ends on its own, and `node --test` waits for it.
    assert.match(integration, / --test-force-exit /);
    // A test or a hook that never settles fails after this long, by its name. The slowest suite takes about 47 s.
    const timeout = Number(/ --test-timeout=(\d+) /.exec(integration)?.[1]);
    assert.ok(timeout >= 60_000 && timeout <= 180_000, `the integration tier gives each test ${timeout} ms`);
  });

  it('ends a test that never settles with its name, under the integration flags', () => {
    // The run is killed after 30 seconds, so a runner that the flags no longer end fails this test instead of holding the tier.
    const result = nestedNode([runner, '--test-reporter=tap', '--test-force-exit', '--test-timeout=1000', '--', 'test/fixtures/harness/never-ends.fixture.ts'], 30_000);
    assert.equal(result.signal, null, `the runner did not end within 30 seconds, so it was killed. It printed: ${result.stdout}${result.stderr}`);
    assert.equal(result.status, 1, result.stderr);
    // Node 26 names the test that timed out. Node 22 times out the whole file and names the file by its path, which on
    // Windows TAP writes with each backslash doubled.
    assert.match(result.stdout, /^not ok 1 - (waits on an answer that never comes|test[\\/]+fixtures[\\/]+harness[\\/]+never-ends\.fixture\.ts)\r?$/m);
    assert.match(result.stdout, /test timed out after 1000ms/);
  });

  it('keeps the integration harness out of the unit tier, whose files share one process', () => {
    // The harness fails a process that exits with a server listening. The unit tier runs every file in one process, so
    // a unit file that imports the harness would have it judge the servers of every other unit file.
    // Any quoted specifier that ends at the harness counts, so a static or dynamic import in either quote style is caught.
    // The shared helpers in test/ count too, because a unit file that imports one of them loads what it imports.
    const loadsHarness = (source: string) => /['"`][^'"`]*integration\/harness\.ts['"`]/.test(source);
    for (const form of [`from '../integration/harness.ts'`, `from "../integration/harness.ts"`, `await import('../integration/harness.ts')`, `from './integration/harness.ts'`]) {
      assert.ok(loadsHarness(form), `the check reads ${form} as loading the harness`);
    }
    assert.ok(!loadsHarness(`from '../frames.ts'`));
    const unit = fs.readdirSync(path.join(ROOT, 'test', 'unit'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => path.join('test', 'unit', f));
    const helpers = fs.readdirSync(path.join(ROOT, 'test')).filter((f) => f.endsWith('.ts')).map((f) => path.join('test', f));
    // This file names the harness in the samples above, and doesn't import it.
    const self = path.join('test', 'unit', 'node-test-runner.test.ts');
    const importing = [...unit, ...helpers].filter((f) => f !== self && loadsHarness(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    assert.deepEqual(importing, []);
  });
});
