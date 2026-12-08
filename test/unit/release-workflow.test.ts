// release.yml publishes the package to npm through trusted publishing: npm trusts this workflow file, in the npm
// environment, and takes the job's OIDC token in place of a stored token. The trusted publisher allows stage publishes
// and not direct publishes, so the run stages the version for the owner's approval; a rerun after approval finishes the
// release. These tests keep the parts that the trust and that two-step order depend on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { commands, workflowJobs } from './workflow.ts';

// A Windows checkout may turn the line ends into CRLF.
const WORKFLOW = fs.readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const header = WORKFLOW.slice(0, WORKFLOW.indexOf('\njobs:\n'));
const job = workflowJobs(WORKFLOW).get('release') ?? '';
const run = commands(job);

describe('the release workflow', () => {
  it('runs on a pushed v* tag and nothing else', () => {
    assert.match(header, /\non:\n {2}push:\n {4}tags: \['v\*'\]\n/);
    assert.doesNotMatch(header, /branches|pull_request|workflow_dispatch|workflow_call/);
  });

  it('can mint the OIDC token that npm trusts', () => {
    assert.match(header, /\n {2}id-token: write\n/);
  });

  it('runs on a GitHub-hosted runner in the npm environment that the trust names', () => {
    // npm's trusted publishing refuses a self-hosted runner.
    assert.match(job, /\n {4}runs-on: ubuntu-latest\n/);
    assert.match(job, /\n {4}environment: npm\n/);
  });

  it('never lets a second run cancel a publish halfway', () => {
    assert.doesNotMatch(WORKFLOW, /cancel-in-progress: true/);
  });

  it('stages with an npm that speaks OIDC, and reads no token', () => {
    // npm 11.15 is the first release with staged publishing, and the trust allows the staged command.
    assert.match(run, /npx -y npm@12 stage publish/);
    assert.doesNotMatch(WORKFLOW, /secrets\.NPM_TOKEN|NODE_AUTH_TOKEN/);
  });

  it('restores no cache into the build it publishes', () => {
    assert.doesNotMatch(commands(job), /^\s+cache:/m);
  });

  it('refuses a tag that disagrees with either copy of the version', () => {
    assert.match(run, /package\.json/);
    assert.match(run, /\.claude-plugin\/plugin\.json/);
    assert.ok(run.indexOf('.claude-plugin/plugin.json') < run.indexOf('npm@12 stage publish'), 'the check runs before the stage');
  });

  it('passes a staged version, and names where to approve it', () => {
    // The stage is what the trust allows: a run that ends red because npm does not serve the version
    // yet would report a working release as a failure.
    const serve = commands(job.slice(job.indexOf('name: wait until npm serves')));
    assert.match(serve, /served=false/);
    assert.doesNotMatch(serve, /exit 1/);
    assert.match(serve, /https:\/\/www\.npmjs\.com\/settings\/elecnix\/staged-packages/);
    assert.match(serve, /gh run rerun \$GITHUB_RUN_ID/);
  });

  it('creates the GitHub release only once npm serves the version', () => {
    assert.match(job, /if: steps\.serve\.outputs\.served == 'true'/);
    assert.match(run, /gh release view "\$GITHUB_REF_NAME"/, 'a rerun finds the release it made last time');
    const served = run.lastIndexOf('npm view');
    const release = run.indexOf('gh release create');
    assert.ok(run.indexOf('npm@12 stage publish') < served, 'the read of npm follows the stage');
    assert.ok(served < release, 'the GitHub release follows the read of npm');
  });
});
