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
    assert.equal(unit.length, 2, 'the unit suite runs in the ubuntu and macOS job and in the Windows shards');
    assert.equal(integration.length, 1, 'one job runs the integration suite');
    for (const [job, block] of jobs) {
      assert.ok(!(block.includes('npm run test:unit') && block.includes('npm run test:integration')),
        `${job} runs both suites, so the slower one decides whether the other gets a budget`);
    }
    assert.match(unit[0]![1], /os: \[ubuntu-latest, macos-latest\]/, 'the first unit job covers ubuntu and macOS');
    assert.match(unit[1]![1], /runs-on: windows-latest/, 'the sharded unit job covers Windows');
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

  it('splits the Windows unit suite into a stable number of shards that each take a name of their own', () => {
    const [job, shards] = jobsRunning('test:unit').find(([name]) => name === 'test-unit-windows') ?? ['', ''];
    assert.ok(job, 'no job shards the Windows unit suite');
    assert.match(line(shards, 'name'), /^test \(unit, windows-latest\) shard \$\{\{ matrix\.shard \}\}\/3$/, 'each shard is named by its number out of three');
    assert.match(shards, /shard: \[1, 2, 3\]/, 'the shard count is the same on every run');
    assert.match(shards, /YOUR_ATTENTION_SHARD: \$\{\{ matrix\.shard \}\}\/3/, 'the runner is told which shard it runs');
  });

  it('probes the Windows runner beside the unit shards and keeps the readings, to tell a slow machine from a slow test process', () => {
    const [, shards] = jobsRunning('test:unit').find(([name]) => name === 'test-unit-windows') ?? ['', ''];
    const run = commands(shards);
    assert.match(run, /scripts\/windows-probe\.ts/, 'no step runs the probe');
    assert.match(run, /Stop-Process -Id/, 'the probe is never stopped by its pid');
    assert.match(run, /name: windows-probe-\$\{\{ matrix\.shard \}\}/, 'the readings are not kept');
  });

  it('runs the files of the slow Windows shard as eight groups of their own, each with the event-loop delay recorded', () => {
    const [, groups] = jobs.find(([name]) => name === 'test-unit-windows-groups') ?? ['', ''];
    assert.match(groups, /group: \[1, 2, 3, 4, 5, 6, 7, 8\]/, 'the diagnostic does not cut the slow shard into eight groups');
    assert.match(commands(groups), /scripts\/windows-group\.ts \$\{\{ matrix\.group \}\} 8/, 'a group does not name its files');
    assert.match(commands(groups), /--import \.\/scripts\/loop-delay\.ts/, 'a group does not record the event-loop delay');
    assert.match(commands(groups), /name: windows-group-\$\{\{ matrix\.group \}\}/, 'the readings are not kept');
  });
});

// Issue #379: the ubuntu cell of the integration job logged `ok 57 - your-attention secret age # SKIP age, age-keygen,
// script or mkfifo is missing`, because its image holds no age, so the suite tested nothing there. The image installs
// age, and a check reads the run's TAP report and fails the job when that suite skips again.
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
