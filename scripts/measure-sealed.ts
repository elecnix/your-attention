// The staging measurement of #534, in the steps of .github/workflows/measure-sealed.yml.
//   prepare    makes the KV namespace and the invite, writes wrangler.measure.jsonc and a state file
//   check      refuses a wrangler.measure.jsonc that names production, and runs before each wrangler call
//   secret     prints the staging Worker's INBOX_ID_SECRET, for `wrangler secret put`
//   run        times the inboxes, reads the CPU from the Worker's tail, writes the summary and sets the exit code
//   teardown   deletes the Worker and the KV namespace, and runs after a failure too
// The Cloudflare token reaches this process as CLOUDFLARE_API_TOKEN. Nothing here prints it, a key or an owner token.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { cpuLimit, createNamespace, deleteNamespace, deleteWorker, plan, putInvite, sweep, type Account } from './measure-sealed-cf.ts';
import { assertGeneratedConfig, CARDS, joinCpu, parseTail, productionNames, readJsonc, redact, stagingConfig, summarize, tailArgs, verdict, type Sample } from './measure-sealed-lib.ts';
import { createInbox, measure, seed, type Deps, type Options } from './measure-sealed-run.ts';
import { clientHandlesFrame, judgeSocket, notRun, parseTailRequests, runSocketChecks, socketTable, type SocketFacts } from './measure-sealed-socket.ts';
import { loadClient, socketWorld } from './measure-sealed-world.ts';

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const mask = (v: string): void => console.log(`::add-mask::${v}`);
const STATE = (): string => `${env('RUNNER_TEMP')}/measure-state.json`;
const CONFIG = 'wrangler.measure.jsonc';
/** In `run`, the token moves here and leaves the environment before the ref's client loads. */
let held: string | undefined;
const account = (): Account => ({ fetch, accountId: env('CLOUDFLARE_ACCOUNT_ID'), token: held ?? env('CLOUDFLARE_API_TOKEN') });
const production = (): string[] => productionNames(readJsonc(fs.readFileSync('wrangler.jsonc', 'utf8')));
const state = (): { runId: string; name: string; kv: string; invite: string; inboxIdSecret: string; key: string; swept: string[] } => JSON.parse(fs.readFileSync(STATE(), 'utf8'));
const summary = (md: string): void => { if (process.env['GITHUB_STEP_SUMMARY']) fs.appendFileSync(process.env['GITHUB_STEP_SUMMARY'], `${md}\n`); else console.log(md); };

async function prepare(): Promise<void> {
  // A cancelled or crashed run leaves its Worker and namespace behind, so every run starts by deleting what it finds.
  const swept = await sweep(account());
  summary(`Leftovers of earlier runs: ${swept.deleted.length ? `deleted ${swept.deleted.join(', ')}` : 'none found'}${swept.left.length ? `. Left alone, since the name guard refuses them: ${swept.left.join(', ')}` : ''}.`);
  const runId = `${env('GITHUB_RUN_ID')}${process.env['GITHUB_RUN_ATTEMPT'] ?? '1'}`.replace(/[^a-z0-9]/g, '');
  const name = `your-attention-measure-${runId}`;
  const kv = await createNamespace(account(), name);
  const invite = randomBytes(16).toString('hex');
  const inboxIdSecret = randomBytes(32).toString('hex');
  const key = randomBytes(32).toString('base64url');
  for (const s of [invite, inboxIdSecret, key]) mask(s);
  // State first, so a failure after this point still has its namespace named for the teardown.
  fs.writeFileSync(STATE(), JSON.stringify({ runId, name, kv, invite, inboxIdSecret, key, swept: swept.deleted }), { mode: 0o600 });
  await putInvite(account(), kv, invite, Date.now());
  const config = stagingConfig(readJsonc(fs.readFileSync('wrangler.jsonc', 'utf8')), { runId, kvNamespaceId: kv });
  fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
  check();
  console.log(`staging Worker ${name}`);
}

function check(): void {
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
  // The wrangler of the workflow's own checkout, and the only child that holds the token. The environment loses the token
  // before the ref's client loads, so the ref's code finds none in it.
  held = env('CLOUDFLARE_API_TOKEN');
  delete process.env['CLOUDFLARE_API_TOKEN'];
  const tail = spawn(env('MEASURE_WRANGLER'), tailArgs(s.name), { env: { ...process.env, CLOUDFLARE_API_TOKEN: held }, stdio: ['ignore', fs.openSync(tailLog, 'w'), 'ignore'] });
  await delay(15000);

  const sealed = await createInbox(d, o, 'sealed');
  const plain = await createInbox(d, o, 'plain');
  await Promise.all([seed(sealed, d, CARDS), seed(plain, d, CARDS)]);
  const sealedRes = await sealed.call('POST', '/v1/key', { key: s.key });
  if (sealedRes.status !== 204) throw new Error(`sealing the inbox answered ${sealedRes.status}`);
  d.log('sealed one inbox of 2,000 cards');
  await Promise.all([measure(sealed, d, o, true), measure(plain, d, o, false)]);

  // Criteria 15 and 16 need the shared client of the measured ref, which handles the locked frame only on a ref that has it.
  const clientSource = fs.readFileSync('src/client.ts', 'utf8');
  const frames = clientHandlesFrame(clientSource);
  let facts: SocketFacts[] = [];
  if (frames) {
    const Client = await loadClient('src/client.ts');
    await sealed.call('POST', '/v1/key/open', { key: s.key });
    facts = await runSocketChecks(socketWorld(d, sealed, o, Client));
  }

  await delay(15000);
  tail.kill();
  const cpu = joinCpu(parseTail(fs.readFileSync(tailLog, 'utf8')));
  const samples: Sample[] = [];
  for (const inbox of [sealed, plain]) {
    for (const [id, sample] of inbox.ids) {
      const c = cpu.get(id);
      const open = sample.openRequest ? cpu.get(sample.openRequest) : undefined;
      // The open before a sealed operation counts with it. A missing figure for either leaves the sample without one.
      const missing = !c || (sample.openRequest !== undefined && !open);
      samples.push({ ...sample, cpuMs: missing ? undefined : (c?.cpuMs ?? 0) + (open?.cpuMs ?? 0), killed: (c?.killed ?? false) || (open?.killed ?? false) });
    }
  }
  const acct = account();
  const result = verdict(samples);
  summary(summarize({
    samples, source: 'wrangler tail, the cpuTime of each invocation event', plan: await plan(acct), cpuLimitMs: await cpuLimit(acct, s.name), cards: CARDS,
    swept: s.swept, commit: process.env['GITHUB_SHA_MEASURED'] ?? '', toolCommit: process.env['GITHUB_SHA'] ?? '', ref: process.env['MEASURE_REF'] ?? '', verdict: result,
  }));
  const requests = parseTailRequests(fs.readFileSync(tailLog, 'utf8'));
  const socketResults = frames ? judgeSocket(facts, requests) : notRun("not run: the ref's client does not handle the frame");
  const sockets = socketTable(socketResults, process.env['GITHUB_SHA_MEASURED'] ?? 'unknown', process.env['GITHUB_SHA_MEASURED'] ?? 'unknown', process.env['MEASURE_REF'] ?? '');
  summary(sockets);
  const socketFailed = socketResults.some((r) => r.status === 'fail');
  if (socketFailed) console.log(`::error::${socketResults.filter((r) => r.status === 'fail').map((r) => `${r.name}: ${r.why}`).join('; ')}`);
  if (!result.pass || socketFailed) { console.log(`::error::${result.reasons.join('; ')}`); process.exitCode = 1; }
}

async function teardown(): Promise<void> {
  if (!fs.existsSync(STATE())) { summary('Teardown: nothing was made, so nothing was deleted.'); return; }
  const s = state();
  const done: string[] = [];
  const problems: string[] = [];
  for (const step of [() => deleteWorker(account(), s.name), () => deleteNamespace(account(), s.name)]) {
    try { done.push(await step()); } catch (e) { problems.push((e as Error).message); }
  }
  summary(`Teardown deleted: ${done.join(', ') || 'nothing'}.${problems.length ? `\n\nTeardown failed: ${problems.join('; ')}. Delete the Worker and the KV namespace named ${s.name} by hand.` : ''}`);
  if (problems.length) process.exitCode = 1;
}

const command = process.argv[2];
if (command === 'prepare') await prepare();
else if (command === 'check') check();
else if (command === 'secret') process.stdout.write(state().inboxIdSecret);
else if (command === 'run') await run();
else if (command === 'teardown') await teardown();
else { console.error('usage: measure-sealed.ts prepare|check|secret|run|teardown'); process.exitCode = 2; }
