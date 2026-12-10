// The staging measurement of #534, in the steps of .github/workflows/measure-sealed.yml.
//   prepare    makes the KV namespace and the invite, writes wrangler.measure.jsonc and a state file
//   check      refuses a wrangler.measure.jsonc that names production, and runs before each wrangler call
//   secret     prints the staging Worker's INBOX_ID_SECRET, for `wrangler secret put`
//   run        times the inboxes, reads the CPU from the Worker's tail, writes the summary and sets the exit code
//   teardown   deletes the Worker and the KV namespace, from the run id alone, so it runs in a job of its own
// The Cloudflare token reaches this process as CLOUDFLARE_API_TOKEN, in a job that checks out only this workflow's own
// commit and runs nothing from the measured ref: the ref's Worker arrives built, in measured/. Nothing here prints the
// token, a key or an owner token.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { cpuLimit, createNamespace, deleteNamespace, deleteWorker, plan, putInvite, sweep, type Account } from './measure-sealed-cf.ts';
import { assertGeneratedConfig, CARDS, STAGING_PREFIX, joinCpu, parseTail, productionNames, readJsonc, redact, stagingConfig, summarize, tailArgs, verdict, type Sample } from './measure-sealed-lib.ts';
import { createInbox, measure, seed, type Deps, type Options } from './measure-sealed-run.ts';

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const mask = (v: string): void => console.log(`::add-mask::${v}`);
const STATE = (): string => `${env('RUNNER_TEMP')}/measure-state.json`;
const CONFIG = 'wrangler.measure.jsonc';
const account = (): Account => ({ fetch, accountId: env('CLOUDFLARE_ACCOUNT_ID'), token: env('CLOUDFLARE_API_TOKEN') });
const runName = (): string => `${STAGING_PREFIX}${`${env('GITHUB_RUN_ID')}${process.env['GITHUB_RUN_ATTEMPT'] ?? '1'}`.replace(/[^a-z0-9]/g, '')}`;
const production = (): string[] => productionNames(readJsonc(fs.readFileSync('wrangler.jsonc', 'utf8')));
const state = (): { runId: string; name: string; kv: string; invite: string; inboxIdSecret: string; key: string; swept: string[] } => JSON.parse(fs.readFileSync(STATE(), 'utf8'));
const summary = (md: string): void => { if (process.env['GITHUB_STEP_SUMMARY']) fs.appendFileSync(process.env['GITHUB_STEP_SUMMARY'], `${md}\n`); else console.log(md); };

async function prepare(): Promise<void> {
  // A cancelled or crashed run leaves its Worker and namespace behind, so every run starts by deleting what it finds.
  const swept = await sweep(account());
  summary(`Leftovers of earlier runs: ${swept.deleted.length ? `deleted ${swept.deleted.join(', ')}` : 'none found'}${swept.left.length ? `. Left alone, since the name guard refuses them: ${swept.left.join(', ')}` : ''}.`);
  const name = runName();
  const runId = name.slice(STAGING_PREFIX.length);
  const kv = await createNamespace(account(), name);
  const invite = randomBytes(16).toString('hex');
  const inboxIdSecret = randomBytes(32).toString('hex');
  const key = randomBytes(32).toString('base64url');
  for (const s of [invite, inboxIdSecret, key]) mask(s);
  // State first, so a failure after this point still has its namespace named for the teardown.
  fs.writeFileSync(STATE(), JSON.stringify({ runId, name, kv, invite, inboxIdSecret, key, swept: swept.deleted }), { mode: 0o600 });
  await putInvite(account(), kv, invite, Date.now());
  // The fields come from the ref's own wrangler.jsonc, which the build job uploaded as data, and the allow-list keeps only
  // the ones the measurement needs. The bundle and the assets are the build job's, in measured/.
  const config = stagingConfig(readJsonc(fs.readFileSync('measured/wrangler.jsonc', 'utf8')), { runId, kvNamespaceId: kv, main: 'measured/dist/worker.js', assetsDirectory: 'measured/assets' });
  fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
  check();
  console.log(`staging Worker ${name}`);
}

function check(): void {
  // A re-run of failed jobs skips `build`, and this value is the only record of what was measured.
  if (!/^[0-9a-f]{40}$/.test(process.env['GITHUB_SHA_MEASURED'] ?? '')) throw new Error("GITHUB_SHA_MEASURED is not a commit id: the build job's output did not reach this job. Run the workflow again from the start.");
  assertGeneratedConfig(fs.readFileSync(CONFIG, 'utf8'), production());
  console.log(`${CONFIG} names ${readJsonc(fs.readFileSync(CONFIG, 'utf8')).name} and no production resource`);
}

async function run(): Promise<void> {
  check();
  const s = state();
  const sub = env('WORKERS_SUBDOMAIN');
  const o: Options = { base: `https://${s.name}.${sub}.workers.dev`, invite: s.invite, key: s.key };
  const secrets = [s.invite, s.inboxIdSecret, s.key, process.env['CLOUDFLARE_API_TOKEN'] ?? ''];
  const d: Deps = { fetch, sleep: (ms) => delay(ms), now: () => performance.now(), log: (l) => console.log(redact(l, secrets)) };

  // The tail starts first, so it holds an event for every request below. Its output goes to a file and never to the log,
  // since an event can hold a request address, and stderr is dropped for the same reason.
  const tailLog = `${env('RUNNER_TEMP')}/tail.jsonl`;
  const tail = spawn(env('MEASURE_WRANGLER'), tailArgs(s.name), { stdio: ['ignore', fs.openSync(tailLog, 'w'), 'ignore'] });
  await delay(15000);

  const sealed = await createInbox(d, o, 'sealed');
  const plain = await createInbox(d, o, 'plain');
  await Promise.all([seed(sealed, d, CARDS), seed(plain, d, CARDS)]);
  const sealedRes = await sealed.call('POST', '/v1/key', { key: s.key });
  if (sealedRes.status !== 204) throw new Error(`sealing the inbox answered ${sealedRes.status}`);
  d.log('sealed one inbox of 2,000 cards');
  await Promise.all([measure(sealed, d, o, true), measure(plain, d, o, false)]);

  await delay(15000);
  tail.kill();
  const cpu = joinCpu(parseTail(fs.readFileSync(tailLog, 'utf8')));
  const samples: Sample[] = [];
  for (const inbox of [sealed, plain]) {
    for (const [id, sample] of inbox.ids) {
      const c = cpu.get(id);
      const open = sample.openRequest ? cpu.get(sample.openRequest) : undefined;
      // The open before a sealed operation counts with it. A missing figure for either leaves the sample without one.
      // parseTail keeps only events that carry a numeric cpuTime, so an entry here always has a figure.
      const cpuMs = c && (sample.openRequest === undefined || open) ? c.cpuMs + (open?.cpuMs ?? 0) : undefined;
      samples.push({ ...sample, cpuMs, killed: (c?.killed ?? false) || (open?.killed ?? false) });
    }
  }
  const acct = account();
  const result = verdict(samples);
  summary(summarize({
    samples, source: 'wrangler tail, the cpuTime of each invocation event', plan: await plan(acct), cpuLimitMs: await cpuLimit(acct, s.name), cards: CARDS,
    swept: s.swept, commit: process.env['GITHUB_SHA_MEASURED'] ?? '', toolCommit: process.env['GITHUB_SHA'] ?? '', ref: process.env['MEASURE_REF'] ?? '', verdict: result,
  }));
  if (!result.pass) { console.log(`::error::${result.reasons.join('; ')}`); process.exitCode = 1; }
}

async function teardown(): Promise<void> {
  // From the run id alone: this job holds no state of the measure job, and a cancelled run may never have written any.
  const name = runName();
  const done: string[] = [];
  const problems: string[] = [];
  for (const step of [() => deleteWorker(account(), name), () => deleteNamespace(account(), name)]) {
    try { done.push(await step()); } catch (e) { problems.push((e as Error).message); }
  }
  summary(`Teardown deleted: ${done.join(', ') || 'nothing'}.${problems.length ? `\n\nTeardown failed: ${problems.join('; ')}. Delete the Worker and the KV namespace named ${name} by hand.` : ''}`);
  if (problems.length) process.exitCode = 1;
}

const command = process.argv[2];
if (command === 'prepare') await prepare();
else if (command === 'check') check();
else if (command === 'secret') process.stdout.write(state().inboxIdSecret);
else if (command === 'run') await run();
else if (command === 'teardown') await teardown();
else { console.error('usage: measure-sealed.ts prepare|check|secret|run|teardown'); process.exitCode = 2; }
