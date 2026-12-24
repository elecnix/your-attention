// The ruleset requires the `cite` check, and GitHub counts a skipped required job as passed. A job-level `if` on the
// cite job therefore showed a pull request from a fork as reviewed, although no review ran. The job always runs, and its
// first step fails when no review can run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { commands, workflowJobs } from './workflow.ts';

// A Windows checkout may turn the line ends into CRLF.
const WORKFLOW = fs.readFileSync(new URL('../../.github/workflows/review.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const job = commands(workflowJobs(WORKFLOW).get('cite') ?? '');
const steps = job.slice(job.indexOf('\n    steps:\n')).split(/^ {6}- /m).slice(1);
const [first = '', cite = ''] = steps;
const NO_BASH = process.platform === 'win32' ? 'the step runs on Ubuntu, and Windows runs no bash script' : false;

interface Event { head: string; key: string }
const HERE = 'owner/repo';

/** The value GitHub gives each expression the two steps read. Any other expression fails the test. */
function expression(source: string, event: Event): string {
  const values: Record<string, string> = {
    "secrets.REVIEW_MODEL_API_KEY != ''": String(event.key !== ''),
    'github.event.pull_request.head.repo.full_name': event.head,
    'github.repository': HERE,
  };
  const value = values[source.trim()];
  assert.ok(value !== undefined, `the test knows no value for the expression ${source.trim()}`);
  return value;
}

/** Runs the first step's script as the file holds it, with the environment its `env` map gives for this event. */
function firstStep(event: Event): { status: number | null; output: string } {
  const script = /^ {8}run: \|\n((?:(?: {10}.*)?\n)+)/m.exec(first)?.[1]?.replace(/^ {10}/gm, '');
  assert.ok(script, 'the first step of the cite job has no `run: |` script');
  assert.doesNotMatch(script, /\$\{\{/, 'a value from the event reaches the script through env alone');
  const env = Object.fromEntries([...first.matchAll(/^ {10}(\w+): \$\{\{(.+)\}\}$/gm)]
    .map((m) => [m[1]!, expression(m[2]!, event)]));
  // GitHub's default shell for a run step is `bash -e`. Node gives a child a socket for stdin, which bash takes for a
  // remote shell and reads .bashrc, and the macOS runner's .bashrc prints a Homebrew error with no HOME.
  const r = spawnSync('bash', ['--norc', '-e', '-c', script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  return { status: r.status, output: r.stdout + r.stderr };
}

/** Whether the Cite step runs for this event. Its `if` is one equality of two expressions. */
function citeRuns(event: Event): boolean {
  const condition = /^ {8}if: (.+) == (.+)$/m.exec(cite);
  assert.ok(condition, 'the Cite step has no `if` of the form `a == b`');
  return expression(condition[1]!, event) === expression(condition[2]!, event);
}

const FORK = '::error::No Cite review ran: this pull request comes from a fork, which Cite does not review. After reading the commits, a maintainer can push them to a branch in this repository and open a pull request from it.\n';
const NO_KEY = '::error::No Cite review ran: the repository secret REVIEW_MODEL_API_KEY is missing or empty. The repository owner sets it, then re-run this job.\n';

describe('the review workflow', () => {
  it('always runs the cite job, so GitHub never counts a skipped one as passed', () => {
    assert.ok(job, 'the workflow has a cite job');
    assert.doesNotMatch(job, /^ {4}(if|needs):/m);
    assert.doesNotMatch(job, /continue-on-error/);
    assert.doesNotMatch(first, /^ {8}if:/m, 'the first step runs for every event');
    assert.match(cite, /uses: elecnix\/cite@[0-9a-f]{40} /);
  });

  it('takes the file from the default branch, and checks out nothing from the pull request', () => {
    assert.match(WORKFLOW, /\non:\n {2}pull_request_target:/);
    // The job holds the key on a fork's pull request too, so a third step needs a look at what it runs.
    assert.equal(steps.length, 2);
  });

  it('fails the check of a pull request from a fork, or from a deleted one, and says why', { skip: NO_BASH }, () => {
    // A fork run has the key, since pull_request_target gives it to the base repository's workflow.
    for (const head of ['stranger/repo', '']) {
      const event = { head, key: 'k' };
      assert.deepEqual(firstStep(event), { status: 1, output: FORK });
      assert.equal(citeRuns(event), false);
    }
  });

  it('passes a pull request from this repository on to Cite', { skip: NO_BASH }, () => {
    const event = { head: HERE, key: 'k' };
    assert.deepEqual(firstStep(event), { status: 0, output: '' });
    assert.equal(citeRuns(event), true);
  });

  it('fails the check when the key is missing', { skip: NO_BASH }, () => {
    assert.deepEqual(firstStep({ head: HERE, key: '' }), { status: 1, output: NO_KEY });
  });
});
