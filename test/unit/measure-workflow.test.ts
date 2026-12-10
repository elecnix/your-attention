// measure-sealed.yml deploys a Worker to the production account for a measurement (#534). These tests keep it from
// touching production, from running on its own, and from leaving its resources behind.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { assertGeneratedConfig, productionNames, readJsonc } from '../../scripts/measure-sealed-lib.ts';
import { commands, workflowJobs } from './workflow.ts';

/** Asserts both strings exist and the first comes before the second, so a removed one fails and does not pass as -1. */
function before(text: string, a: string, b: string, last = false): void {
  const i = last ? text.lastIndexOf(a) : text.indexOf(a);
  const j = text.indexOf(b);
  assert.ok(i >= 0, `missing: ${a}`);
  assert.ok(j >= 0, `missing: ${b}`);
  assert.ok(i < j, `${a} must come before ${b}`);
}

const WORKFLOW = fs.readFileSync(new URL('../../.github/workflows/measure-sealed.yml', import.meta.url), 'utf8');
const WRANGLER = fs.readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8');
const job = (): string => workflowJobs(WORKFLOW).get('measure')!;
const triggers = (): string => WORKFLOW.slice(WORKFLOW.indexOf('\non:\n'), WORKFLOW.indexOf('\npermissions:'));

describe('the triggers', () => {
  it('is workflow_dispatch alone, with a ref input', () => {
    assert.match(triggers(), /workflow_dispatch:/);
    assert.match(triggers(), /\n {6}ref:\n/);
    const events = [...triggers().matchAll(/^ {2}([\w-]+):/gm)].map((m) => m[1]);
    assert.deepEqual(events, ['workflow_dispatch'], 'no other event may start the job');
  });
  it('cancels a run it replaces, and runs in the cloudflare environment', () => {
    assert.match(WORKFLOW, /concurrency:\n {2}group: measure-sealed\n {2}cancel-in-progress: true/);
    assert.match(job(), /environment: cloudflare/);
  });
  it('only reads the repository', () => {
    assert.match(WORKFLOW, /permissions:\n {2}contents: read\n/);
    assert.doesNotMatch(job(), /\n\s*permissions:/, 'a job-level block would override the workflow\'s');
  });
});

describe('production', () => {
  const names = productionNames(readJsonc(WRANGLER));
  it('knows the names it must keep away from', () => {
    for (const n of ['app', 'your-attention-files', 'your_attention_usage', 'REPLACE_WITH_KV_NAMESPACE_ID']) assert.ok(names.includes(n), n);
  });
  it('is never named, or reached through its secrets, in any step of the job', () => {
    const run = commands(job());
    for (const n of names.filter((x) => x !== 'REPLACE_WITH_KV_NAMESPACE_ID')) assert.ok(!new RegExp(`(^|[^\\w-])${n}([^\\w-]|$)`).test(run), `the job names ${n}`);
    for (const secret of ['secrets.CLOUDFLARE_API_TOKEN', 'secrets.INBOX_ID_SECRET', 'secrets.OWNER_TOKEN', 'vars.KV_NAMESPACE_ID', 'wrangler.jsonc']) assert.ok(!run.includes(secret), `the job uses ${secret}`);
  });
  it('gives wrangler the generated file, in every call that deploys or sets a secret', () => {
    const run = commands(job());
    const calls = [...run.matchAll(/"\$MEASURE_WRANGLER" (deploy|secret put|delete)[^\n]*/g)];
    assert.equal(calls.length, 2, 'a deploy and a secret put');
    for (const m of calls) assert.match(m[0], /-c wrangler\.measure\.jsonc/, m[0]);
    assert.doesNotMatch(run, /sed -i/);
  });
  it('checks the generated file before each wrangler call', () => {
    const run = commands(job());
    before(run, 'measure-sealed.ts check', 'MEASURE_WRANGLER" deploy');
    // A check of its own sits between the deploy and the secret put, so deleting it from the secret step fails here.
    const between = run.slice(run.indexOf('MEASURE_WRANGLER" deploy'), run.indexOf('MEASURE_WRANGLER" secret put'));
    assert.match(between, /measure-sealed\.ts check/);
  });
  it('uses the measurement\'s own token and no other', () => {
    assert.match(job(), /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_MEASURE_TOKEN \}\}/);
    assert.equal([...job().matchAll(/secrets\.(\w+)/g)].map((m) => m[1]).filter((n, i, a) => a.indexOf(n) === i).sort().join(), 'CLOUDFLARE_ACCOUNT_ID,CLOUDFLARE_MEASURE_TOKEN');
  });
});

describe('the generated file', () => {
  const prod = productionNames(readJsonc(WRANGLER));
  const good = JSON.stringify({ name: 'your-attention-measure-12', kv_namespaces: [{ binding: 'INVITES', id: 'x' }] });
  it('passes when it names a staging Worker', () => assertGeneratedConfig(good, prod));
  it('refuses the production name, a name off the pattern, and a bucket or route', () => {
    for (const bad of [{ name: 'app' }, { name: 'your-attention-measure-' }, { name: 'your-attention-measure-1', r2_buckets: [] }, { name: 'your-attention-measure-1', routes: ['x'] }, { name: 'your-attention-measure-1', x: 'your-attention-files' }]) {
      assert.throws(() => assertGeneratedConfig(JSON.stringify(bad), prod), /refusing|names|binds/, JSON.stringify(bad));
    }
  });
});

describe('the token', () => {
  const steps = (): string[] => job().split(/\n {6}- /).slice(1);
  it('is on no job-level env, and on no step that installs or builds the ref', () => {
    const jobEnv = job().slice(job().indexOf('    env:\n'), job().indexOf('    steps:'));
    assert.doesNotMatch(jobEnv, /CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|CLOUDFLARE_MEASURE_TOKEN/);
    for (const step of steps()) {
      if (/npm ci|npm run|npm install/.test(commands(step))) assert.doesNotMatch(step, /CLOUDFLARE_|secrets\./, step.split('\n')[0]);
    }
  });
  it('is on the steps that call Cloudflare', () => {
    for (const name of ['delete what an earlier run left, and prepare the staging resources', 'deploy the staging Worker', 'set the inbox address key of the staging Worker', 'measure', 'delete the staging resources']) {
      const step = steps().find((x) => x.split('\n')[0] === `name: ${name}`)!;
      assert.ok(step, name);
      assert.match(step, /CLOUDFLARE_API_TOKEN: \$\{\{ secrets\.CLOUDFLARE_MEASURE_TOKEN \}\}/, name);
    }
  });
  it('runs wrangler from this workflow\'s own checkout, never the ref\'s node_modules', () => {
    const run = commands(job());
    assert.doesNotMatch(run, /\bnpx\b/);
    assert.match(job(), /MEASURE_WRANGLER: \$\{\{ github\.workspace \}\}\/tool\/node_modules\/\.bin\/wrangler/);
    for (const m of run.matchAll(/wrangler\b[^\n]*/g)) assert.ok(/MEASURE_WRANGLER|measure-sealed|MEASURE/.test(m[0]) || !/^wrangler (deploy|secret|tail)/.test(m[0]), m[0]);
  });
  it('installs the tools of the workflow before it installs the ref', () => {
    const run = job();
    before(run, 'working-directory: tool', 'name: install the ref');
  });
  it('builds the ref before anything writes a secret to the runner', () => {
    const run = job();
    before(run, 'npm run cloudflare:build', 'measure-sealed.ts prepare');
  });
});

describe('where the scripts come from', () => {
  it('runs the measuring scripts from the workflow\'s own commit and builds the Worker from the ref, in two checkouts', () => {
    const checkouts = [...job().matchAll(/uses: actions\/checkout@[^\n]*\n\s+with:\n((?:\s{10}[^\n]*\n)+)/g)].map((m) => m[1]!);
    assert.equal(checkouts.length, 2);
    const tool = checkouts.find((c) => /path: tool/.test(c))!;
    const target = checkouts.find((c) => /path: target/.test(c))!;
    assert.doesNotMatch(tool, /ref:/, 'the tool checkout takes the commit the workflow runs from');
    assert.match(target, /ref: \$\{\{ inputs\.ref \}\}/);
    assert.match(job(), /working-directory: target/);
  });
  it('names a script only under tool/, never in the ref\'s tree', () => {
    const run = commands(job());
    for (const m of run.matchAll(/node (\S*measure-sealed\.ts)/g)) assert.equal(m[1], '../tool/scripts/measure-sealed.ts');
  });
  it('prints both commits in the summary', () => {
    assert.match(fs.readFileSync(new URL('../../scripts/measure-sealed-lib.ts', import.meta.url), 'utf8'), /Measuring scripts from commit/);
    assert.match(fs.readFileSync(new URL('../../scripts/measure-sealed.ts', import.meta.url), 'utf8'), /toolCommit: process\.env\['GITHUB_SHA'\]/);
  });
});

describe('the end of the run', () => {
  it('deletes what it made in a step that runs after a failure, as the last step', () => {
    const steps = job().split(/\n {6}- /);
    const last = steps[steps.length - 1]!;
    assert.match(last, /if: always\(\)/);
    assert.match(last, /measure-sealed\.ts teardown/);
  });
  it('prints a token or key nowhere', () => {
    assert.doesNotMatch(commands(job()), /echo[^\n]*(TOKEN|SECRET|KEY)/);
    assert.doesNotMatch(commands(job()), /set -x|--debug/);
  });
});
