// The staging measurement of #534, in the steps of .github/workflows/measure-sealed.yml.
//   prepare    makes the KV namespace and the invite, writes wrangler.measure.jsonc and a state file
//   check      refuses a wrangler.measure.jsonc that names production, and runs before each wrangler call
//   secret     prints the staging Worker's INBOX_ID_SECRET, for `wrangler secret put`
//   run        times the inboxes, reads the CPU from the Worker's tail, writes the summary and sets the exit code
//   tail-start starts the tail of the staging Worker in the background, before anything calls it
//   tail-relay is that background process: it writes each event of `wrangler tail` to disk as it arrives
//   tail-stop  gives the last events time to arrive and ends the tail, after a failed step too
//   socket-box seals the address, owner token and key of a staging inbox to the public key of the socket job
//   socket-holder, socket-run and socket-checks run in the socket job, which holds no Cloudflare token: the holder keeps
//              the private key, the run step streams what the holder prints, and the checks run the ref's client
//   judge      reads the socket job's facts and the measure job's tail, and decides criteria 15 and 16
//   teardown   deletes the Worker, the R2 bucket and the KV namespace, from the run id alone, so it runs in a job of its own
// The Cloudflare token reaches this process as CLOUDFLARE_API_TOKEN, in a job that checks out only this workflow's own
// commit and runs nothing from the measured ref: the ref's Worker arrives built, in measured/. Nothing here prints the
// token, a key or an owner token.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { cpuLimit, createBucket, createNamespace, deleteBucket, deleteNamespace, deleteWorker, plan, putInvite, sweep, type Account } from './measure-sealed-cf.ts';
import { assertGeneratedConfig, CARDS, STAGING_PREFIX, joinCpu, parseTail, productionNames, readJsonc, redact, stagingConfig, summarize, tailArgs, verdict, withCpu, type Sample } from './measure-sealed-lib.ts';
import { createInbox, Inbox, measure, seed, type Deps, type Options } from './measure-sealed-run.ts';
import { readPublicKey, seal } from './measure-sealed-box.ts';
import { holder, stream } from './measure-sealed-holder.ts';
import { clientHandlesFrame, EXPECTED, judgeSocket, notPassing, parseFactsFile, parseRequestsFile, parseTailRequests, withoutIds, runSocketChecks, socketTable, type FactsFile, type SocketResult } from './measure-sealed-socket.ts';
import { tailWriter } from './measure-sealed-tail.ts';
import { loadClient, socketWorld } from './measure-sealed-world.ts';

const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
const mask = (v: string): void => console.log(`::add-mask::${v}`);
const STATE = (): string => `${env('RUNNER_TEMP')}/measure-state.json`;
const CONFIG = 'wrangler.measure.jsonc';
const TAIL_LOG = (): string => `${env('RUNNER_TEMP')}/tail.jsonl`;
const TAIL_PID = (): string => `${env('RUNNER_TEMP')}/tail.pid`;
/** The folder the workflow uploads as the socket-tail artifact. */
const TAIL_OUT = (): string => `${env('RUNNER_TEMP')}/tail-out`;
/** How long the tail gets to attach, and how long the last events get to arrive. A test shortens both. */
const tailSettleMs = (): number => Number(process.env['MEASURE_TAIL_SETTLE_MS'] ?? 15_000);
const tailDrainMs = (): number => Number(process.env['MEASURE_TAIL_DRAIN_MS'] ?? 15_000);
/** How long the timing waits for the socket job's last marker after its own work ends. */
const SOCKET_WAIT_MS = 10 * 60_000;
const account = (): Account => ({ fetch, accountId: env('CLOUDFLARE_ACCOUNT_ID'), token: env('CLOUDFLARE_API_TOKEN') });
const runName = (): string => `${STAGING_PREFIX}${`${env('GITHUB_RUN_ID')}${process.env['GITHUB_RUN_ATTEMPT'] ?? '1'}`.replace(/[^a-z0-9]/g, '')}`;
const production = (): string[] => productionNames(readJsonc(fs.readFileSync('wrangler.jsonc', 'utf8')));
const state = (): { runId: string; name: string; kv: string; invite: string; inboxIdSecret: string; key: string; swept: string[] } => JSON.parse(fs.readFileSync(STATE(), 'utf8'));
// The page of the run is not served by the API, and the CPU table is what the gate decides on, so the log carries it too.
const summary = (md: string): void => { if (process.env['GITHUB_STEP_SUMMARY']) fs.appendFileSync(process.env['GITHUB_STEP_SUMMARY'], `${md}\n`); console.log(md); };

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
  // The run's own bucket, under the run's own name: sealing an inbox reads it, and the sealed files go into it.
  await createBucket(account(), name);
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

  // The tail started in the step before this one, so it holds an event for every request below. Its output goes to a file and
  // never to the log, since an event can hold a request address.
  const tailLog = TAIL_LOG();

  // A failed measurement still ends the tail, so no process keeps streaming into the rest of the job. It waits first, since
  // the event of a request that just failed may still be on its way.
  let sealed!: Inbox;
  let plain!: Inbox;
  try {
    sealed = await createInbox(d, o, 'sealed');
    plain = await createInbox(d, o, 'plain');
    await Promise.all([seed(sealed, d, CARDS), seed(plain, d, CARDS)]);
    const sealedRes = await sealed.call('POST', '/v1/key', { key: s.key });
    if (sealedRes.status !== 204) throw new Error(`sealing the inbox answered ${sealedRes.status}`);
    d.log(`sealed one inbox of ${CARDS.toLocaleString('en-US')} cards`);
    await Promise.all([measure(sealed, d, o, true), measure(plain, d, o, false)]);

    // The socket job runs while the timing does. The tail stays up until its last marker request shows, or the wait ends.
    const sawSocket = await waitForMarker(tailLog, 'socket-done', SOCKET_WAIT_MS);
    summary(sawSocket ? 'The socket job reported that it ended.' : `The socket job's last marker request did not reach the tail within ${SOCKET_WAIT_MS / 60000} minutes, so its checks fail or read as not run.`);
  } finally {
    await tailStop();
  }
  const reduced = TAIL_OUT();
  fs.mkdirSync(reduced, { recursive: true });
  // Only what the judge reads: method, path without its query, the measure id, and whether the request upgrades to a socket.
  // Without the requests of this job's own inboxes, which share the Worker and its tail with the socket job's windows.
  const own = new Set([...sealed.sent, ...plain.sent]);
  fs.writeFileSync(`${reduced}/requests.json`, JSON.stringify(withoutIds(parseTailRequests(fs.readFileSync(tailLog, 'utf8')), own)));
  const cpu = joinCpu(parseTail(fs.readFileSync(tailLog, 'utf8')));
  const samples: Sample[] = withCpu([...sealed.ids, ...plain.ids], cpu);
  const acct = account();
  const result = verdict(samples);
  summary(summarize({
    samples, source: 'wrangler tail, the cpuTime of each invocation event', plan: await plan(acct), cpuLimitMs: await cpuLimit(acct, s.name), cards: CARDS,
    swept: s.swept, commit: process.env['GITHUB_SHA_MEASURED'] ?? '', toolCommit: process.env['GITHUB_SHA'] ?? '', ref: process.env['MEASURE_REF'] ?? '', verdict: result,
  }));
  if (!result.pass) { console.log(`::error::${result.reasons.join('; ')}`); process.exitCode = 1; }
}

/** Starts the tail of the staging Worker in its own process, and leaves it running across the steps of the job. */
async function tailStart(): Promise<void> {
  check();
  const s = state();
  // Both files exist before the first event, so the upload finds its folder whenever the job fails.
  fs.writeFileSync(TAIL_LOG(), '', { mode: 0o600 });
  fs.mkdirSync(TAIL_OUT(), { recursive: true });
  fs.writeFileSync(`${TAIL_OUT()}/events.jsonl`, '');
  const child = spawn(process.execPath, [process.argv[1]!, 'tail-relay'], { stdio: 'ignore', detached: true });
  child.unref();
  fs.writeFileSync(TAIL_PID(), String(child.pid), { mode: 0o600 });
  await delay(tailSettleMs());
  console.log(`tailing ${s.name}`);
}

/** Runs `wrangler tail` for as long as the job wants it, and writes each event down as it arrives. */
function tailRelay(): void {
  const s = state();
  const write = tailWriter(TAIL_LOG(), `${TAIL_OUT()}/events.jsonl`, [s.invite, s.inboxIdSecret, s.key, process.env['CLOUDFLARE_API_TOKEN'] ?? '', process.env['CLOUDFLARE_ACCOUNT_ID'] ?? '']);
  const child = spawn(env('MEASURE_WRANGLER'), tailArgs(s.name), { stdio: ['ignore', 'pipe', 'ignore'] });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', write);
}

/** The process group of the tail this job started: the relay and the wrangler under it. Never found by name. */
function tailGroup(): number | undefined {
  const pid = Number(readOrUndefined(TAIL_PID()));
  return pid > 1 ? -pid : undefined;
}

function stopTail(): void {
  const group = tailGroup();
  try { if (group) process.kill(group); } catch { /* it already ended */ }
}

/** Ends a tail that is still up, after a wait for the events of the step that just ran. */
async function tailStop(): Promise<void> {
  const group = tailGroup();
  try { if (!group) return; process.kill(group, 0); } catch { return; }
  await delay(tailDrainMs());
  stopTail();
}

/** Waits until a request with this measure id shows in the tail file, or the time runs out. */
async function waitForMarker(file: string, id: string, ms: number): Promise<boolean> {
  for (let waited = 0; waited <= ms; waited += 10_000) {
    if (parseTailRequests(fs.readFileSync(file, 'utf8')).some((r) => r.id === id)) return true;
    await delay(10_000);
  }
  return false;
}

/** Makes a small sealed inbox for the socket job, and seals its address, owner token and key to that job's public key. */
async function socketBox(): Promise<void> {
  const s = state();
  const o: Options = { base: `https://${s.name}.${env('WORKERS_SUBDOMAIN')}.workers.dev`, invite: s.invite, key: s.key };
  const d: Deps = { fetch, sleep: (ms) => delay(ms), now: () => performance.now(), log: (l) => console.log(redact(l, [s.invite, s.inboxIdSecret, s.key])) };
  // A missing or odd public key stops the job here, with a sentence, before any inbox exists.
  const publicKey = readPublicKey(readOrUndefined(`${env('RUNNER_TEMP')}/peer/public.pem`));
  const inbox = await createInbox(d, o, 'socket');
  const sealedRes = await inbox.call('POST', '/v1/key', { key: s.key });
  if (sealedRes.status !== 204) throw new Error(`sealing the socket inbox answered ${sealedRes.status}`);
  const { url, token } = inbox.endpoint();
  fs.mkdirSync(`${env('RUNNER_TEMP')}/box`, { recursive: true });
  fs.writeFileSync(`${env('RUNNER_TEMP')}/box/box.json`, JSON.stringify(seal(publicKey, { url, token, key: s.key })));
  console.log('sealed the address, owner token and key of the socket inbox to the public key of the socket job');
}

const readOrUndefined = (file: string): string | undefined => { try { return fs.readFileSync(file, 'utf8'); } catch { return undefined; } };
const SOCKET_DIR = (): string => `${env('RUNNER_TEMP')}/socket`;

/** The socket job's process that holds the private key. Its output goes to a file, and the run step streams what it chooses to send. */
async function socketHolder(): Promise<void> {
  await holder({
    dir: SOCKET_DIR(), connectMs: 70 * 60_000, boxMs: 60_000,
    run: (box, line) => new Promise<number>((resolve) => {
      // The child holds the box and no key. It gets no token of this repository and no variable beyond these.
      const child = spawn(process.execPath, ['scripts/measure-sealed.ts', 'socket-checks'], {
        env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', SOCKET_URL: box.url, SOCKET_TOKEN: box.token, SOCKET_KEY: box.key, SOCKET_DIR: SOCKET_DIR(), TARGET_DIR: 'target' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (b) => line(String(b)));
      child.stderr.on('data', (b) => line(String(b)));
      child.on('close', (code) => resolve(code ?? 1));
      child.on('error', (e) => { line(`the checks did not start: ${e.message}\n`); resolve(1); });
    }),
  });
}

/** The step of the socket job that shows what the holder prints, and fails when the holder or its box is missing. */
async function socketRun(): Promise<void> {
  if (!readOrUndefined(`${SOCKET_DIR()}/peer/box.json`)?.trim()) throw new Error('the measure job published no ciphertext, so the socket checks have no inbox to run against');
  process.exitCode = await stream(SOCKET_DIR(), (l) => console.log(l));
}

/** Runs the ref's shared client against the staging inbox. It holds the box and never the key, and no Cloudflare token exists on this runner. */
async function socketChecks(): Promise<void> {
  const url = env('SOCKET_URL'); const token = env('SOCKET_TOKEN'); const key = env('SOCKET_KEY');
  const dir = env('SOCKET_DIR'); const target = env('TARGET_DIR');
  const d: Deps = { fetch, sleep: (ms) => delay(ms), now: () => performance.now(), log: (l) => console.log(redact(l, [token, key])) };
  const inbox = new Inbox(d, url, token, 'socket', [token, key]);
  const file: FactsFile = { frames: false, facts: [] };
  let failed = false;
  try {
    file.frames = clientHandlesFrame(fs.readFileSync(`${target}/src/client.ts`, 'utf8'));
    if (file.frames) {
      let Client: Awaited<ReturnType<typeof loadClient>>;
      try { Client = await loadClient(`${target}/src/client.ts`); } catch (e) {
        // The socket job runs no npm ci. A dependency the client imports shows here, with its name in the message.
        file.loadError = redact((e as Error).message, [token, key]);
        console.log(`the ref's client failed to load: ${file.loadError}`);
        process.exitCode = 1;
        return;
      }
      const r = await inbox.call('POST', '/v1/key/open', { key });
      if (r.status !== 204) throw new Error(`opening the socket inbox answered ${r.status}`);
      file.facts = await runSocketChecks(socketWorld(d, inbox, { base: url, invite: '', key }, Client));
      failed = file.facts.some((f) => f.problems.length > 0);
      for (const f of file.facts) for (const p of f.problems) console.log(`criterion ${f.name}, ${f.window.name}: ${p}`);
    } else console.log("the ref's client does not handle the locked frame, so the checks did not run");
  } catch (e) {
    failed = true;
    console.log(`the socket checks stopped: ${redact((e as Error).message, [token, key])}`);
  } finally {
    fs.mkdirSync(`${dir}/facts`, { recursive: true });
    fs.writeFileSync(`${dir}/facts/facts.json`, JSON.stringify(file));
    // The measure job keeps its tail up until this request shows.
    await inbox.call('GET', '/v1/info', undefined, undefined, 'socket-done').catch(() => undefined);
  }
  process.exitCode = failed ? 1 : 0;
}

/** Decides criteria 15 and 16: the tail of the measure job counts the opens and the upgrades, and the socket job's facts can only fail a check. */
function judge(): void {
  const commit = process.env['GITHUB_SHA_MEASURED'] ?? 'unknown';
  let results: SocketResult[];
  try {
    const file = parseFactsFile(readOrUndefined('socket-facts/facts.json'));
    results = judgeSocket(file, file.frames ? parseRequestsFile(readOrUndefined('socket-tail/requests.json')) : []);
  } catch (e) {
    results = EXPECTED.map((x) => ({ name: x.name, check: x.check, status: 'fail' as const, why: (e as Error).message }));
  }
  summary(socketTable(results, commit, commit, process.env['MEASURE_REF'] ?? ''));
  const failed = notPassing(results);
  if (failed.length) { console.log(`::error::${failed.map((r) => `criterion ${r.name}, ${r.check} (${r.status}): ${r.why}`).join('; ')}`); process.exitCode = 1; }
}

async function teardown(): Promise<void> {
  // From the run id alone: this job holds no state of the measure job, and a cancelled run may never have written any.
  const name = runName();
  const done: string[] = [];
  const problems: string[] = [];
  // The Worker goes first, so nothing writes to the bucket while it empties.
  for (const step of [() => deleteWorker(account(), name), () => deleteBucket(account(), name), () => deleteNamespace(account(), name)]) {
    try { done.push(await step()); } catch (e) { problems.push((e as Error).message); }
  }
  summary(`Teardown deleted: ${done.join(', ') || 'nothing'}.${problems.length ? `\n\nTeardown failed: ${problems.join('; ')}. Delete the Worker, the R2 bucket and the KV namespace named ${name} by hand.` : ''}`);
  if (problems.length) process.exitCode = 1;
}

const command = process.argv[2];
if (command === 'prepare') await prepare();
else if (command === 'check') check();
else if (command === 'secret') process.stdout.write(state().inboxIdSecret);
else if (command === 'tail-start') await tailStart();
else if (command === 'tail-relay') tailRelay();
else if (command === 'tail-stop') await tailStop();
else if (command === 'socket-box') await socketBox();
else if (command === 'run') await run();
else if (command === 'socket-holder') await socketHolder();
else if (command === 'socket-run') await socketRun();
else if (command === 'socket-checks') await socketChecks();
else if (command === 'judge') judge();
else if (command === 'teardown') await teardown();
else { console.error('usage: measure-sealed.ts prepare|check|secret|tail-start|tail-relay|tail-stop|socket-box|run|socket-holder|socket-run|socket-checks|judge|teardown'); process.exitCode = 2; }
