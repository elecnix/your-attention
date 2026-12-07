// release.yml publishes the package to npm through trusted publishing: npm trusts this workflow file, in the npm
// environment, and takes the job's OIDC token in place of a stored token. A publish that way needs nobody to approve a
// stage, so these tests keep the parts that the trust and the release order depend on.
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

  it('publishes directly with an npm that speaks OIDC, and reads no token', () => {
    // npm 11.5.1 is the first release that publishes through trusted publishing. A stage would wait for approval.
    assert.match(run, /npx -y npm@12 publish\b/);
    assert.doesNotMatch(run, /stage publish/);
    assert.doesNotMatch(WORKFLOW, /secrets\.NPM_TOKEN|NODE_AUTH_TOKEN/);
  });

  it('restores no cache into the build it publishes', () => {
    assert.doesNotMatch(commands(job), /^\s+cache:/m);
  });

  it('refuses a tag that disagrees with either copy of the version', () => {
    assert.match(run, /package\.json/);
    assert.match(run, /\.claude-plugin\/plugin\.json/);
    assert.ok(run.indexOf('.claude-plugin/plugin.json') < run.indexOf('npm@12 publish'), 'the check runs before the publish');
  });

  it('creates the GitHub release only once npm serves the version', () => {
    assert.match(run, /gh release view "\$GITHUB_REF_NAME"/, 'a rerun finds the release it made last time');
    const served = run.lastIndexOf('npm view');
    const release = run.indexOf('gh release create');
    assert.ok(run.indexOf('npm@12 publish') < served, 'the read of npm follows the publish');
    assert.ok(served < release, 'the GitHub release follows the read of npm');
  });
});
