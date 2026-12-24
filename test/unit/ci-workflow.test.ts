// Issue #259: on Windows the test job spent 12m22s of its 15-minute ceiling in the unit suite, so the integration
// suite started with 3m18s and the job was cancelled. The suites run as separate jobs, so neither one's duration
// decides whether the other gets a budget.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { commands, workflowJobs } from './workflow.ts';

const CI = fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
const jobs = [...workflowJobs(CI)];

// Run 46196732013, in whole minutes, the Windows job: 1m40s of integration tests, and 12m22s of unit tests after 52s
// of checkout, setup-node and npm ci. A ceiling keeps half again as much time as its suite measured, and the two
// suites no longer share it.
const measuredMinutes = { unit: 13, integration: 3 };
const margin = 1.5;

const jobsRunning = (script: string): [string, string][] => jobs.filter(([, block]) => block.includes(`npm run ${script}`));
const line = (block: string, key: string): string => new RegExp(`^ {4}${key}: (.+)$`, 'm').exec(block)?.[1] ?? '';

describe('the jobs that run the test suites', () => {
  it('runs the unit suite and the integration suite as separate jobs, on every system', () => {
    const unit = jobsRunning('test:unit');
    const integration = jobsRunning('test:integration');
    assert.equal(unit.length, 3, 'the unit suite runs in the ubuntu job, in the macOS shards and in the Windows shards');
    assert.equal(integration.length, 1, 'one job runs the integration suite');
    for (const [job, block] of jobs) {
      assert.ok(!(block.includes('npm run test:unit') && block.includes('npm run test:integration')),
        `${job} runs both suites, so the slower one decides whether the other gets a budget`);
    }
    assert.match(unit[0]![1], /os: \[ubuntu-latest\]/, 'the first unit job covers ubuntu');
    assert.match(unit[1]![1], /runs-on: macos-latest/, 'the first sharded unit job covers macOS');
    assert.match(unit[2]![1], /runs-on: windows-latest/, 'the second sharded unit job covers Windows');
    assert.equal(integration.length, 1);
    for (const [job, block] of integration) {
      assert.match(block, /os: \[ubuntu-latest, macos-latest, windows-latest\]/, `${job} covers the three systems`);
    }
  });

  it('gives each suite a ceiling that keeps half again as much time as it measured', () => {
    for (const [job, block] of jobsRunning('test:unit')) {
      assert.ok(Number(line(block, 'timeout-minutes')) >= measuredMinutes.unit * margin,
        `${job} leaves no room over the ${measuredMinutes.unit} minutes the unit suite measured`);
    }
    for (const [job, block] of jobsRunning('test:integration')) {
      assert.ok(Number(line(block, 'timeout-minutes')) >= measuredMinutes.integration * margin,
        `${job} leaves no room over the ${measuredMinutes.integration} minutes the integration suite measured`);
    }
  });

  it('cancels an older run of a pull request only, so a merge commit keeps its verdict', () => {
    assert.match(CI, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/, 'a push to main cancels the run of the merge before it, which the release tags');
    assert.match(CI, /group: \$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}-\$\{\{ github\.event_name == 'push' && github\.run_id \|\| 'pull-request' \}\}/, 'a pending run of main waits behind a newer one in the same group, and GitHub cancels it');
  });

  it('names each job by the context the ruleset of main requires', () => {
    // A renamed job goes on reporting, under a name the ruleset does not list, so it drops out of protection with no
    // check turning red. The name and the required checks change in the same commit, so the Windows shards keep a gate
    // job under the required name.
    assert.equal(line(jobsRunning('test:unit')[0]![1], 'name'), 'test (unit, ${{ matrix.os }})');
    assert.equal(line(jobsRunning('test:integration')[0]![1], 'name'), 'test (integration, ${{ matrix.os }})');
    const gate = jobs.find(([job]) => job === 'test-unit-windows-gate')?.[1] ?? '';
    assert.equal(line(gate, 'name'), 'test (unit, windows-latest)', 'the gate carries the required Windows context');
    assert.equal(line(gate, 'needs'), 'test-unit-windows', 'the gate depends on every shard');
    // A job whose needs failed is skipped unless it says `always()`, and a skipped required check never turns red.
    assert.equal(line(gate, 'if'), 'always()', 'the gate is skipped when a shard fails, so it cannot report it');
    assert.match(commands(gate), /test "\$\{\{ needs\.test-unit-windows\.result \}\}" = success/, 'the gate has no step that fails on a failed shard');
  });

  it('splits the Windows unit suite into many small groups, each its own job under a name of its own', () => {
    // A process of 65 files ran four to seven minutes slow on one shard of three, on a different shard in each run, and
    // eight processes of about nine files never did (#561, #567). Groups of about sixteen files keep each process short,
    // so the count has a floor, and the name, the matrix and the environment must agree on it.
    const [job, shards] = jobsRunning('test:unit').find(([name]) => name === 'test-unit-windows') ?? ['', ''];
    assert.ok(job, 'no job shards the Windows unit suite');
    const listed = /shard: \[([\d, ]+)\]/.exec(shards)?.[1]?.split(',').map(Number) ?? [];
    const count = listed.length;
    assert.ok(count >= 12, `the Windows unit suite runs in ${count} groups, so a group is longer than the processes that stayed quick`);
    assert.deepEqual(listed, Array.from({ length: count }, (_, i) => i + 1), 'the groups count from 1 without a gap');
    assert.equal(line(shards, 'name'), `test (unit, windows-latest) shard \${{ matrix.shard }}/${count}`, 'each group is named by its number out of the count');
    assert.match(shards, new RegExp(`YOUR_ATTENTION_SHARD: \\$\\{\\{ matrix\\.shard \\}\\}/${count}\\b`), 'the runner is told which group it runs, out of the same count');
  });

  it('splits the browser suite into a stable number of shards behind a gate that carries the required name', () => {
    const [job, shards] = jobsRunning('test:browser')[0] ?? ['', ''];
    assert.equal(jobsRunning('test:browser').length, 1, 'one job runs the browser suite, in shards');
    assert.match(line(shards, 'name'), /^browser shard \$\{\{ matrix\.shard \}\}\/3$/, 'each shard is named by its number out of three');
    assert.match(shards, /shard: \[1, 2, 3\]/, 'the shard count is the same on every run');
    assert.match(commands(shards), /npm run test:browser -- --shard=\$\{\{ matrix\.shard \}\}\/3/, 'Playwright is told which shard it runs, so the shards together run every spec once');
    const gate = jobs.find(([, block]) => line(block, 'name') === 'browser')?.[1] ?? '';
    assert.ok(gate, 'no job carries the required context `browser`, so the ruleset would wait for a check that never reports');
    assert.equal(line(gate, 'needs'), job, 'the gate depends on every shard');
    assert.equal(line(gate, 'if'), 'always()', 'the gate is skipped when a shard fails, so it cannot report it');
    assert.match(commands(gate), new RegExp(`test "\\$\\{\\{ needs\\.${job}\\.result \\}\\}" = success`), 'the gate has no step that fails on a failed shard');
  });
});

// Issue #379: the ubuntu cell of the integration job logged `ok 57 - your-attention secret age # SKIP age, age-keygen,
// script or mkfifo is missing`, because its image holds no age, so the suite tested nothing there. The image installs
// age, and a check reads the run's TAP report and fails the job when that suite skips again.
describe('the macOS unit suite', () => {
  const [job, shards] = jobsRunning('test:unit').find(([name]) => name === 'test-unit-macos') ?? ['', ''];

  it('splits into a stable number of shards that each take a name of their own', () => {
    assert.ok(job, 'no job shards the macOS unit suite');
    assert.match(line(shards, 'name'), /^test \(unit, macos-latest\) shard \$\{\{ matrix\.shard \}\}\/2$/, 'each shard is named by its number out of two');
    assert.match(shards, /shard: \[1, 2\]/, 'the shard count is the same on every run');
    assert.match(shards, /YOUR_ATTENTION_SHARD: \$\{\{ matrix\.shard \}\}\/2/, 'the runner is told which shard it runs');
  });

  it('reports under the context the ruleset requires, and only when every shard passed', () => {
    const gate = jobs.find(([name]) => name === 'test-unit-macos-gate')?.[1] ?? '';
    assert.equal(line(gate, 'name'), 'test (unit, macos-latest)', 'the gate carries the required macOS context');
    assert.equal(line(gate, 'needs'), 'test-unit-macos', 'the gate depends on every shard');
    assert.equal(line(gate, 'if'), 'always()', 'the gate is skipped when a shard fails, so it cannot report it');
    assert.match(commands(gate), /test "\$\{\{ needs\.test-unit-macos\.result \}\}" = success/, 'the gate has no step that fails on a failed shard');
  });

  it('proves the secret age suites ran in some shard, because a shard holds only some of the files', () => {
    const gate = jobs.find(([name]) => name === 'test-unit-macos-gate')?.[1] ?? '';
    assert.match(commands(shards), /uses: \.\/\.github\/actions\/setup-age\n/, 'a shard without age would skip the passphrase tests');
    assert.match(commands(shards), /--test-reporter=tap --test-reporter-destination=.*unit\.tap/, 'a shard writes no TAP report, so nothing can read whether a suite skipped');
    assert.match(commands(shards), /uses: actions\/upload-artifact@[0-9a-f]{40}[\s\S]*unit-tap-macos-\$\{\{ matrix\.shard \}\}/, 'a shard does not keep its report for the gate');
    // Artifacts belong to the whole run and v4 refuses a name that exists, so `gh run rerun --failed` would fail this upload
    // on a shard that passed before. The gate's pattern then still finds one report per shard.
    assert.match(commands(shards), /unit-tap-macos-\$\{\{ matrix\.shard \}\}[\s\S]*?overwrite: true/, 'a rerun of a failed shard conflicts with the report of the first attempt');
    assert.match(commands(gate), /uses: actions\/download-artifact@[0-9a-f]{40}/, 'the gate does not read the reports of the shards');
    assert.match(commands(gate), /scripts\/require-suites\.ts .*unit\.tap" "reading an age file" "the age source"/, 'no step fails the macOS unit check when an age suite skips or never ran');
  });
});

describe('the unit suite runs once in a locale other than the runners\' own', () => {
  it('sets en_CA on the ubuntu test step alone, and stops there when Node did not take it', () => {
    // A runner's default is en-US, so a test that expects its spelling of a time passes in CI and fails elsewhere (#677).
    const unit = jobsRunning('test:unit')[0]![1];
    const step = unit.split(/\n(?= {6}- )/).find((s) => s.includes('- name: unit tests\n')) ?? '';
    assert.match(step, /\n {8}env:\n {10}LC_ALL: en_CA\.UTF-8\n/);
    assert.equal(commands(CI).match(/^\s*(?:LC_ALL|LANG):/gm)?.length, 1, 'no job and no other step sets a locale');
    assert.ok(step.indexOf("includes('p.m.')") > 0 && step.indexOf("includes('p.m.')") < step.indexOf('npm run test:unit'), 'the check runs before the tests');
  });
});

describe('the secret age suites run on ubuntu and macOS rather than skipping', () => {
  const integration = jobsRunning('test:integration')[0]![1];
  const unit = jobsRunning('test:unit')[0]![1];

  // A step may name a file on the dash line, on the line after `run:`, or inside a `run: |` block, so the check reads
  // every line that is not a comment.
  it('reads a step written three ways, and skips the lines that only talk about one', () => {
    for (const block of ["      - run: cp age-plugin-se /usr/local/bin", "        run: |\n          cp age-plugin-se /usr/local/bin", "        env:\n          PLUGIN: age-plugin-se"]) {
      assert.match(commands(block), /age-plugin-se/, block);
    }
    const commented = '      # no age-plugin-se on the PATH here\n      # --test-reporter=tap requires-suites.ts\n      - run: npm ci';
    assert.doesNotMatch(commands(commented), /age-plugin-se|--test-reporter=tap|require-suites/);
    assert.match(commented, /age-plugin-se/);
  });

  it('installs age 1.3 or later with age-plugin-batchpass on ubuntu and macOS, and no stand-in plugin, which the suite makes for itself', () => {
    // #334: the passphrase path needs age-plugin-batchpass, which no image holds, so both cells install it. The unit
    // job runs on ubuntu and macOS only, so the step needs no condition there.
    assert.match(commands(unit), /uses: \.\/\.github\/actions\/setup-age\n/, 'the unit job does not install age with age-plugin-batchpass, so its passphrase tests skip there');
    assert.match(commands(integration), /if: matrix\.os != 'windows-latest'\n {8}uses: \.\/\.github\/actions\/setup-age\n/,
      'the integration job does not install age with age-plugin-batchpass on ubuntu and macOS, so its passphrase tests skip there');
    // A plugin on the PATH would let the suite pass wherever the machine has one, which is the state #379 fixed.
    assert.doesNotMatch(commands(integration), /age-plugin-se/,
      'a step puts a stand-in age-plugin-se on the PATH, so the suite stops proving it brings its own');
  });

  it('pins age by version and by the checksum of each archive it installs', () => {
    const action = fs.readFileSync(new URL('../../.github/actions/setup-age/action.yml', import.meta.url), 'utf8');
    assert.match(action, /default: '1\.4\.0'/);
    for (const platform of ['linux-amd64', 'darwin-arm64']) {
      assert.match(action, new RegExp(`sha256-${platform}:\\n(?: {4}.*\\n)*? {4}default: '[0-9a-f]{64}'`), platform);
    }
    assert.match(action, /uses: actions\/cache@[0-9a-f]{40}/, 'a warm run downloads nothing');
  });

  it('writes the TAP report, and fails the job when the suite skips in it', () => {
    assert.match(commands(unit), /scripts\/require-suites\.ts "\$\{\{ runner\.temp \}\}\/unit\.tap" "reading an age file" "the age source"/,
      'no step fails the unit job when a secret age suite skips');
    assert.match(commands(integration), /--test-reporter=tap --test-reporter-destination=\S*integration\.tap/,
      'the integration run writes no TAP report, so nothing can read whether the suite skipped');
    assert.match(commands(integration), /scripts\/require-suites\.ts "\$\{\{ runner\.temp \}\}\/integration\.tap" "your-attention secret age"/,
      'no step fails the job when the secret age suite skips');
  });
});

/** Whether a workflow's `on:` block names `pull_request` or `pull_request_target`, written as a key, as a list on the
 * `on:` line, or as a block sequence. Only the `on:` block counts, so a later step that mentions the word does not. */
function runsOn(workflow: string, event: 'push' | 'pull_request' | 'pull_request_target'): boolean {
  const block = /^on:(.*(?:\n(?:[ \t-].*)?)*)/m.exec(workflow.replace(/\r\n/g, '\n'))?.[1] ?? '';
  return new RegExp(`(?:^|[\\s\\[,-])${event}\\b(?!_)`, 'm').test(block);
}

describe('the trigger of a workflow', () => {
  it('is read from a key, a list on the on: line and a block sequence, and from nothing below the on: block', () => {
    assert.ok(runsOn('on:\n  push:\n  pull_request:\n\njobs:\n', 'pull_request'));
    assert.ok(runsOn('on: [push, pull_request]\n\njobs:\n', 'pull_request'));
    assert.ok(runsOn('on:\n  - push\n  - pull_request\n\njobs:\n', 'pull_request'));
    assert.ok(runsOn('on: [push, pull_request]\n', 'push') && runsOn('on:\n  - push\n', 'push') && runsOn('on:\n  push:\n', 'push'), 'push is read in every form');
    assert.ok(!runsOn('on:\n  pull_request:\n', 'push'));
    assert.ok(runsOn('on:\n  pull_request_target:\n', 'pull_request_target'));
    assert.ok(!runsOn('on:\n  pull_request_target:\n', 'pull_request'), 'the target event is not the plain one');
    assert.ok(runsOn('on:\n- pull_request\n\njobs:\n', 'pull_request'), 'a sequence at the key\'s own column counts');
    assert.ok(!runsOn('on:\n  push:\n\njobs:\n  a:\n    steps:\n      - run: echo pull_request\n', 'pull_request'));
  });
});

describe('every workflow of a pull request', () => {
  it('names a concurrency group that cancels the older run, so a push does not pay for the run it replaced', () => {
    const dir = new URL('../../.github/workflows/', import.meta.url);
    for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.yml'))) {
      const workflow = fs.readFileSync(new URL(name, dir), 'utf8').replace(/\r\n/g, '\n');
      if (!runsOn(workflow, 'pull_request') && !runsOn(workflow, 'pull_request_target')) continue;
      // A workflow that also runs on push takes only the expression ci.yml uses, which cancels on a pull request and keeps
      // a push to main, because `true` would cancel the run of the merge before it. One on `pull_request_target` takes
      // only `true`, since the expression is false on that event. Any other value could cancel the wrong event, and
      // `false` turns the cancel off.
      const expression = "\\$\\{\\{ github\\.event_name == 'pull_request' \\}\\}";
      const targetExpression = "\\$\\{\\{ github\\.event_name == 'pull_request_target' \\}\\}";
      // One on both push and `pull_request_target` needs a value that is true on the target event and false on a push.
      const value = runsOn(workflow, 'pull_request_target')
        ? runsOn(workflow, 'push') ? targetExpression : 'true'
        : runsOn(workflow, 'push') ? expression : `(?:true|${expression})`;
      const accepted = new RegExp(`^concurrency:\\n(?: {2}.*\\n)*? {2}cancel-in-progress: ${value}$`, 'm');
      assert.match(workflow, accepted, `${name} runs on a pull request and does not cancel the older run of a push`);
    }
  });
});
