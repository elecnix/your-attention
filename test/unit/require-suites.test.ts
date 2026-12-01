// Issue #379: CI's integration job skipped the whole `your-attention secret age` suite, because the runner had no age,
// and the job stayed green. scripts/require-suites.ts reads the TAP report of a run and fails when a suite it names
// skipped, held a skipped test, or did not run at all.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { suiteCounts, suiteProblems } from '../../scripts/require-suites.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const script = path.join(ROOT, 'scripts', 'require-suites.ts');

// The shapes `node --test --test-reporter=tap` writes, with the YAML blocks cut to the lines that matter here.
const ran = [
  'TAP version 13',
  '# Subtest: your-attention secret source',
  '    # Subtest: refuses a GitHub or https origin',
  '    ok 1 - refuses a GitHub or https origin',
  '    1..1',
  'ok 1 - your-attention secret source',
  '# Subtest: your-attention secret age',
  '    # Subtest: makes the key through age-plugin-se',
  '    ok 1 - makes the key through age-plugin-se',
  '      ---',
  "      type: 'test'",
  '      ...',
  '    # Subtest: keeps the passphrase from stdin',
  '    ok 2 - keeps the passphrase from stdin',
  '    1..2',
  'ok 2 - your-attention secret age',
  '  ---',
  "  type: 'suite'",
  '  ...',
  '1..2',
  '',
].join('\n');
const skipped = ran.replace(/# Subtest: your-attention secret age\n[\s\S]*?\nok 2 - your-attention secret age\n/,
  '# Subtest: your-attention secret age\nok 2 - your-attention secret age # SKIP age, age-keygen, script or mkfifo is missing\n');
const innerSkip = ran.replace('    ok 2 - keeps the passphrase from stdin', "    ok 2 - keeps the passphrase from stdin # SKIP this computer's script cannot be handed a passphrase from a pipe");
const failed = ran.replace('    ok 2 - keeps the passphrase from stdin', '    not ok 2 - keeps the passphrase from stdin').replace('ok 2 - your-attention secret age', 'not ok 2 - your-attention secret age');

// A suite that holds another suite: TAP writes the inner result inside the outer one, one indent deeper.
const nested = [
  'TAP version 13',
  '# Subtest: your-attention secret age',
  '    # Subtest: a nested suite',
  '        ok 1 - a test inside it',
  '    1..1',
  '    ok 1 - a nested suite',
  '    1..1',
  'ok 1 - your-attention secret age',
  '1..1',
  '',
].join('\n');

describe('the check that a named suite ran', () => {
  it('passes a suite whose tests all ran', () => {
    assert.deepEqual(suiteProblems(ran, ['your-attention secret age']), []);
  });

  it('names a suite that skipped, with the reason the run gave', () => {
    assert.deepEqual(suiteProblems(skipped, ['your-attention secret age']),
      ['the suite "your-attention secret age" skipped: age, age-keygen, script or mkfifo is missing']);
  });

  it('names a test inside the suite that skipped', () => {
    assert.deepEqual(suiteProblems(innerSkip, ['your-attention secret age']),
      ['the test "keeps the passphrase from stdin" in the suite "your-attention secret age" skipped: this computer\'s script cannot be handed a passphrase from a pipe']);
  });

  it('names a suite the report does not hold', () => {
    assert.deepEqual(suiteProblems(ran, ['your-attention secret vault']),
      ['the suite "your-attention secret vault" is not in the report, so it did not run']);
  });

  it('leaves a failed test to the run that reported it, since that run already fails', () => {
    assert.deepEqual(suiteProblems(failed, ['your-attention secret age']), []);
  });

  it('counts the tests of the suite, and not those of a suite inside it', () => {
    assert.deepEqual(suiteProblems(nested, ['your-attention secret age']), []);
    assert.deepEqual(suiteCounts(nested, ['your-attention secret age']), ['the suite "your-attention secret age" ran 1 test']);
  });

  it('reads a report written on Windows, whose lines end in CRLF', () => {
    assert.deepEqual(suiteProblems(skipped.replace(/\n/g, '\r\n'), ['your-attention secret age']),
      ['the suite "your-attention secret age" skipped: age, age-keygen, script or mkfifo is missing']);
  });

  it('exits 1 and prints each problem, 0 when every suite ran, and 2 without a report and a suite', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-require-suites-'));
    try {
      const report = path.join(dir, 'report.tap');
      const run = (...args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], { encoding: 'utf8' });
      fs.writeFileSync(report, skipped);
      const bad = run(report, 'your-attention secret age');
      assert.equal(bad.status, 1, bad.stderr);
      assert.match(bad.stderr, /^require-suites: the suite "your-attention secret age" skipped: age, age-keygen/m);
      fs.writeFileSync(report, ran);
      const good = run(report, 'your-attention secret age');
      assert.equal(good.status, 0, good.stderr);
      assert.match(good.stdout, /the suite "your-attention secret age" ran 2 tests/);
      // A link that names the script runs it too, so a job step reaches the check whatever path it uses. A Windows
      // account without the privilege to make one skips this case with a sentence, and the direct run above still ran.
      const link = path.join(dir, 'require-suites-link.ts');
      let linked = true;
      try { fs.symlinkSync(script, link); } catch { linked = false; }
      if (!linked) t.skip('this account cannot make a symbolic link, so a link to the check cannot be made here');
      else {
        const viaLink = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', link, report, 'your-attention secret age'], { encoding: 'utf8' });
        assert.equal(viaLink.status, 0, viaLink.stderr);
        assert.match(viaLink.stdout, /ran 2 tests/, 'the check exits 0 without reading the report when it is reached by a link');
      }

      assert.equal(run(report).status, 2);
      const missing = run(path.join(dir, 'no-such-report.tap'), 'your-attention secret age');
      assert.equal(missing.status, 2);
      assert.match(missing.stderr, /cannot read/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
