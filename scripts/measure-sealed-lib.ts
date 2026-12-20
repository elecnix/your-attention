// The parts of the sealed-inbox measurement (#534) that need no network: the staging configuration, the cards, the
// reading of a Worker's tail, the verdict and the summary. scripts/measure-sealed.ts calls them, and
// test/unit/measure-sealed.test.ts decides each one without a deployment.

import { HOSTED_SHOWN_CARDS } from '../src/core/summary.ts';

/** Every Worker and KV namespace this measurement creates starts with this, and every delete refuses any other name. */
export const STAGING_PREFIX = 'your-attention-measure-';
/** The extra CPU, in milliseconds, that the first state read, post and answer after a lock may each cost over an inbox that is not sealed, with the open counted in. */
export const BUDGET_EXTRA_MS = 100;
/** The operations the budget covers. */
export const BUDGET_OPS = ['state', 'post', 'answer'] as const;
/** How many times each operation runs, and so how many cards the 'post' operation adds after the seed. */
export const REPS = 5;
/** The seed leaves room for the measured posts: a hosted inbox refuses the card after HOSTED_SHOWN_CARDS with a 507, so the
 * last measured post fills the inbox to exactly its ceiling, the largest state a hosted user can have. A larger seed would
 * fail the run while it seeds or at its first post, and a lifted cap would measure an inbox that no hosted user can have. */
export const CARDS = HOSTED_SHOWN_CARDS - REPS;

/** A name the measurement may create or delete: the prefix and a run id of digits and letters, nothing else. */
export function assertStagingName(name: string): void {
  if (!new RegExp(`^${STAGING_PREFIX}[a-z0-9]+(-[a-z0-9]+)*$`).test(name)) throw new Error(`refusing "${name}": a name this measurement touches starts with ${STAGING_PREFIX} and holds a run id`);
}

type Json = Record<string, any>;

/** What production calls its own: the Worker, the bucket, the dataset, the namespace and the rate limiters. */
export function productionNames(base: Json): string[] {
  return [
    base.name, ...(base.r2_buckets ?? []).map((b: Json) => b.bucket_name), ...(base.analytics_engine_datasets ?? []).map((d: Json) => d.dataset),
    ...(base.kv_namespaces ?? []).map((k: Json) => k.id), ...(base.ratelimits ?? []).map((r: Json) => r.namespace_id),
  ].filter((s): s is string => typeof s === 'string' && s !== '');
}

/**
 * The bindings of the production Worker that the staging one leaves out on purpose. TELEMETRY: a measured inbox writes
 * no usage count. A test fails when wrangler.jsonc declares a binding that is neither carried over nor listed here.
 */
export const OMITTED_BINDINGS = ['TELEMETRY'];

/**
 * The configuration of the staging Worker, built from an allow-list of fields of the production one. A field that a
 * later change adds to wrangler.jsonc, such as a route, is absent here until someone adds it on purpose. Each R2 bucket
 * binding gets a bucket of the run's own, since the Worker reads its bucket to seal an inbox.
 */
export function stagingConfig(base: Json, o: { runId: string; kvNamespaceId: string; main?: string; assetsDirectory?: string }): Json {
  if (!/^[a-z0-9]+$/.test(o.runId)) throw new Error('the run id must be letters and digits');
  if (!o.kvNamespaceId) throw new Error('the staging config needs the id of its own KV namespace');
  const name = `${STAGING_PREFIX}${o.runId}`;
  assertStagingName(name);
  const config: Json = {
    name,
    // The bundle that the build job made and uploaded, so this job deploys it and runs no build of the ref.
    main: o.main ?? base.main,
    compatibility_date: base.compatibility_date,
    workers_dev: true,
    assets: o.assetsDirectory ? { ...base.assets, directory: o.assetsDirectory } : base.assets,
    durable_objects: { bindings: base.durable_objects.bindings, code_update_strategy: base.durable_objects.code_update_strategy },
    // A tag of its own, so the Worker has its own Durable Object namespace and storage.
    migrations: [{ tag: 'measure-v1', new_sqlite_classes: base.migrations.flatMap((m: Json) => m.new_sqlite_classes ?? []) }],
    kv_namespaces: [{ binding: 'INVITES', id: o.kvNamespaceId }],
    r2_buckets: (base.r2_buckets ?? []).map((b: Json, i: number) => ({ binding: b.binding, bucket_name: i ? `${name}-${i}` : name })),
    // Namespaces of their own, and room for the seeded posts from one address in a few minutes.
    ratelimits: (base.ratelimits ?? []).map((r: Json, i: number) => ({ name: r.name, namespace_id: String(9001 + i), simple: { limit: 100000, period: 60 } })),
    vars: { ...base.vars },
  };
  for (const p of productionNames(base)) if (p !== base.name && JSON.stringify(config).includes(`"${p}"`)) throw new Error(`the staging config names ${p}`);
  if (JSON.stringify(config).includes(`"${base.name}"`)) throw new Error('the staging config names the production Worker');
  return config;
}

// A small deterministic generator, so a rerun posts the same cards. The text is made of words, and holds nothing real.
const WORDS = ['alder', 'basalt', 'cedar', 'delta', 'ember', 'fjord', 'garnet', 'harbor', 'indigo', 'juniper', 'kelp', 'lichen', 'marble', 'nectar', 'onyx', 'pebble', 'quartz', 'reed', 'slate', 'tundra'];
function lcg(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

export function cardBody(i: number): { id: string; agent: string; title: string; text: string; tags: Record<string, string> } {
  const next = lcg(i + 1);
  let text = '';
  while (text.length < 500) text += `${WORDS[Math.floor(next() * WORDS.length)]} `;
  return { id: `measure-${String(i).padStart(4, '0')}`, agent: `measure:${i % 8}`, title: `Measured question ${i}`, text: text.slice(0, 500), tags: { run: 'measure', group: `g${i % 10}` } };
}

export interface TailEvent { id: string; cpuMs: number; outcome: string }

/** One JSON object per line, as `wrangler tail --format json` prints them. A line that is no event is skipped. */
export function parseTail(text: string): TailEvent[] {
  const out: TailEvent[] = [];
  for (const line of text.split('\n')) {
    let e: Json;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    const headers: Json = e.event?.request?.headers ?? {};
    const key = Object.keys(headers).find((h) => h.toLowerCase() === 'x-measure-id');
    const cpu = e.cpuTime ?? e.cpuTimeMs;
    if (!key || typeof cpu !== 'number') continue;
    out.push({ id: String(headers[key]), cpuMs: cpu, outcome: String(e.outcome ?? 'unknown') });
  }
  return out;
}

/** The CPU of each measured request: the sum over the events that carry its id, and whether any was ended. */
export function joinCpu(events: TailEvent[]): Map<string, { cpuMs: number; killed: boolean }> {
  const out = new Map<string, { cpuMs: number; killed: boolean }>();
  for (const e of events) {
    const at = out.get(e.id) ?? { cpuMs: 0, killed: false };
    at.cpuMs += e.cpuMs;
    // Anything the runtime reports other than a normal end is the platform stopping the request: exceededCpu,
    // exceededMemory, canceled, exception, scriptNotFound.
    if (e.outcome !== 'ok') at.killed = true;
    out.set(e.id, at);
  }
  return out;
}

/** `openRequest` is the id of the POST /v1/key/open that came before a sealed operation, whose CPU counts with it. */
export interface Sample { op: string; sealed: boolean; rep: number; status: number; wallMs: number; cpuMs: number | undefined; killed: boolean; openRequest?: string }

const median = (xs: number[]): number => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
const ofOp = (samples: Sample[], op: string, sealed: boolean): Sample[] => samples.filter((s) => s.op === op && s.sealed === sealed);

/**
 * The samples with the CPU the tail recorded. A sealed operation's figure is its own CPU plus that of the POST /v1/key/open
 * that came before it, since a person's first request after a lock pays for both. A missing figure for either leaves the
 * sample without one, and the verdict fails it.
 */
export function withCpu(entries: Iterable<[string, Sample]>, cpu: Map<string, { cpuMs: number; killed: boolean }>): Sample[] {
  const out: Sample[] = [];
  for (const [id, sample] of entries) {
    const c = cpu.get(id);
    const open = sample.openRequest ? cpu.get(sample.openRequest) : undefined;
    const cpuMs = c && (sample.openRequest === undefined || open) ? c.cpuMs + (open?.cpuMs ?? 0) : undefined;
    out.push({ ...sample, cpuMs, killed: (c?.killed ?? false) || (open?.killed ?? false) });
  }
  return out;
}

export function verdict(samples: Sample[]): { pass: boolean; reasons: string[]; extraMs?: number } {
  const reasons: string[] = [];
  for (const s of samples) {
    const who = `${s.op} (${s.sealed ? 'sealed' : 'not sealed'}, run ${s.rep})`;
    if (s.killed) reasons.push(`the platform ended ${who}`);
    // Every operation answers 2xx. A rejection such as 401 costs little CPU, so it would pass the budget unless it fails here.
    if (s.status >= 300 && s.status !== 428) reasons.push(`${who} answered ${s.status}`);
    // A request that still met a locked inbox after its open means the lock was not what the run assumed.
    if (s.status === 428) reasons.push(`${who} answered 428 after the inbox was opened`);
    if (s.cpuMs === undefined) reasons.push(`${who} has no CPU figure, so the run measured nothing for it`);
  }
  let extraMs: number | undefined;
  for (const op of BUDGET_OPS) {
    const sealed = ofOp(samples, op, true).map((x) => x.cpuMs).filter((x): x is number => x !== undefined);
    const plain = ofOp(samples, op, false).map((x) => x.cpuMs).filter((x): x is number => x !== undefined);
    if (!sealed.length || !plain.length) { reasons.push(`the first ${op} after a lock was not measured on both inboxes`); continue; }
    const extra = median(sealed) - median(plain);
    if (op === 'state') extraMs = extra;
    if (extra > BUDGET_EXTRA_MS) reasons.push(`the first ${op} after a lock, with the open counted in, cost ${extra.toFixed(1)} ms of CPU more than the baseline, over the ${BUDGET_EXTRA_MS} ms budget`);
  }
  return { pass: reasons.length === 0, reasons, ...(extraMs === undefined ? {} : { extraMs }) };
}

export function summarize(o: { samples: Sample[]; source: string; plan: string; cpuLimitMs: number | undefined; cards: number; swept: string[]; commit?: string; toolCommit?: string; ref?: string; verdict: ReturnType<typeof verdict> }): string {
  const lines = ['## Sealed inbox measurement', ''];
  if (o.ref || o.commit) lines.push(`Measured ref: ${o.ref ?? ''} at commit ${o.commit ?? 'unknown'}. Measuring scripts from commit ${o.toolCommit ?? 'unknown'}.`, '');
  lines.push(`Plan: ${o.plan}. limits.cpu_ms: ${o.cpuLimitMs === undefined ? 'not readable with this token, the first dispatch shows which the platform applies' : o.cpuLimitMs}.`, '');
  lines.push(`Each inbox held ${o.cards.toLocaleString('en-US')} cards of 500 characters of generated text with tags, half answered. No file was attached, so file sealing was not measured.`, '');
  lines.push(`CPU time source: ${o.source}, one event per request, joined by a request id the client sent. Each row is the median of its runs, each the first request after a fresh lock.`, '');
  lines.push('| operation | inbox | runs | status | wall ms | CPU ms | ended by the platform |', '| -- | -- | -- | -- | -- | -- | -- |');
  const ops = [...new Set(o.samples.map((s) => s.op))];
  for (const op of ops) {
    for (const sealed of [true, false]) {
      const rows = ofOp(o.samples, op, sealed);
      if (!rows.length) continue;
      const cpu = rows.map((r) => r.cpuMs).filter((x): x is number => x !== undefined);
      lines.push(`| ${op} | ${sealed ? 'sealed' : 'not sealed'} | ${rows.length} | ${[...new Set(rows.map((r) => r.status))].join(', ')} | ${median(rows.map((r) => r.wallMs)).toFixed(0)} | ${cpu.length ? median(cpu).toFixed(1) : 'none'} | ${rows.some((r) => r.killed) ? 'yes' : 'no'} |`);
    }
  }
  lines.push('');
  lines.push(`Budget: no request ended by the platform or answered 5xx, and the first GET /v1/state, the first card post and the first answer after a lock each at most ${BUDGET_EXTRA_MS} ms of CPU over the unsealed baseline, with the POST /v1/key/open before it counted in. A sealed row below includes that open.`);
  if (o.verdict.extraMs !== undefined) lines.push(`Extra CPU for the first GET /v1/state: ${o.verdict.extraMs.toFixed(1)} ms.`);
  lines.push('', `Result: **${o.verdict.pass ? 'pass' : 'fail'}**${o.verdict.reasons.map((r) => `\n- ${r}`).join('')}`, '');
  if (o.swept.length) lines.push(`Leftovers of earlier runs, deleted at the start: ${o.swept.join(', ')}.`);
  return lines.join('\n');
}

/** A line with every secret removed, in the forms a log could show it: as given, URL-encoded and in base64. */
export function redact(line: string, secrets: string[]): string {
  let out = line;
  for (const s of secrets) {
    if (!s) continue;
    for (const form of new Set([s, encodeURIComponent(s), Buffer.from(s).toString('base64')])) out = out.split(form).join('***');
  }
  return out;
}

/** wrangler.jsonc has whole-line comments and no other JSONC feature this reads. */
export function readJsonc(text: string): Json {
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, ''));
}

/** The check that runs right before each wrangler call: the file names a Worker of this measurement and nothing else. */
export function assertGeneratedConfig(text: string, production: string[]): void {
  const config = readJsonc(text);
  assertStagingName(String(config.name));
  for (const p of production) if (text.includes(`"${p}"`)) throw new Error(`wrangler.measure.jsonc names ${p}`);
  // The deploy step publishes the downloaded bundle, never a path in a checkout of the ref.
  if (!/^measured\/dist\/[\w.-]+\.js$/.test(String(config.main))) throw new Error(`wrangler.measure.jsonc main is ${String(config.main)}, not a bundle under measured/dist`);
  if (config.assets?.directory !== 'measured/assets') throw new Error('wrangler.measure.jsonc takes its assets from somewhere other than measured/assets');
  // A bucket is the run's own, never one that something else reads or writes.
  const own = new RegExp(`^${String(config.name)}(-\\d+)?$`);
  if (config.r2_buckets && !(config.r2_buckets.length && config.r2_buckets.every((b: Json) => own.test(String(b.bucket_name)) && !b.preview_bucket_name))) throw new Error('wrangler.measure.jsonc binds an R2 bucket that is not of this run');
  if (config.routes || config.route || config.analytics_engine_datasets) throw new Error('wrangler.measure.jsonc binds a resource the measurement never makes');
}

/** The arguments after the wrangler binary, for `wrangler tail`: only a Worker this measurement deployed, and JSON that the job writes to a file. */
export function tailArgs(name: string): string[] {
  assertStagingName(name);
  return ['tail', name, '--format', 'json'];
}
