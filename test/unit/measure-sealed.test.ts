// The staging measurement of #534: the pure parts of scripts/measure-sealed-lib.ts. The deploy, the eviction and the
// tail of a real Worker run only in the workflow, so everything that can be decided on this machine is decided here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { HOSTED_SHOWN_CARDS } from '../../src/core/summary.ts';
import {
  BUDGET_EXTRA_MS, CARDS, OMITTED_BINDINGS, REPS, assertGeneratedConfig, cardBody, joinCpu, parseTail, productionNames, redact, stagingConfig, summarize, verdict, withCpu,
  tailArgs, type Sample,
} from '../../scripts/measure-sealed-lib.ts';

const base = JSON.parse(fs.readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));

describe('the staging configuration', () => {
  const config = stagingConfig(base, { runId: '4242', kvNamespaceId: 'abc123' });
  it('names a Worker of its own and shares no production resource', () => {
    assert.equal(config.name, 'your-attention-measure-4242');
    const text = JSON.stringify(config);
    for (const name of productionNames(base)) assert.ok(!text.includes(JSON.stringify(name)), `the staging config names ${name}`);
    assert.deepEqual(config.r2_buckets, [{ binding: 'FILES', bucket_name: 'your-attention-measure-4242' }]);
    assert.equal(config.analytics_engine_datasets, undefined);
    assert.equal(config.kv_namespaces[0].id, 'abc123');
    assert.notEqual(config.migrations[0].tag, base.migrations[0].tag);
  });
  it('seeds the hosted ceiling less its measured posts, and keeps the staging cap as production has it', () => {
    // A hosted inbox refuses the card after HOSTED_SHOWN_CARDS with a 507, so a larger seed fails the run while it seeds,
    // and a lifted cap would measure an inbox that no hosted user can have.
    assert.equal(CARDS + REPS, HOSTED_SHOWN_CARDS);
    assert.equal(Number(config.vars.SHOWN_CARDS_LIMIT), HOSTED_SHOWN_CARDS);
    assert.equal(config.vars.SHOWN_CARDS_LIMIT, base.vars.SHOWN_CARDS_LIMIT);
  });
  it('gives the rate limiters namespaces of their own and room for the seeded posts', () => {
    assert.ok(config.ratelimits.length > 0, 'the staging config keeps its rate limiters, so the loop below checks something');
    assert.ok(base.ratelimits.length > 0);
    for (const r of config.ratelimits) {
      assert.ok( base.ratelimits.every((p: { namespace_id: unknown }) => String(p.namespace_id) !== ''));
      assert.ok(String(r.namespace_id ?? '') !== '', 'the staging rate limiter has a namespace id of its own');
      assert.ok(!base.ratelimits.some((p: { namespace_id: unknown }) => String(p.namespace_id) === String(r.namespace_id)));
      assert.ok(r.simple.limit >= 10000);
    }
  });
  it('deploys the bundle and the assets the build job made, when it is given their paths', () => {
    const c = stagingConfig(base, { runId: '4242', kvNamespaceId: 'abc123', main: 'measured/dist/worker.js', assetsDirectory: 'measured/assets' });
    assert.equal(c.main, 'measured/dist/worker.js');
    assert.equal(c.assets.directory, 'measured/assets');
    assert.equal(c.assets.binding, base.assets.binding);
  });
  it('refuses a run id that would build the production name', () => {
    assert.throws(() => stagingConfig(base, { runId: '', kvNamespaceId: 'x' }), /run id/);
    assert.throws(() => stagingConfig(base, { runId: '../app', kvNamespaceId: 'x' }), /run id/);
    assert.throws(() => stagingConfig(base, { runId: '1', kvNamespaceId: '' }), /namespace/);
  });
});

/** Every name the Worker's code can read from `env`, as a wrangler config declares it, in any section. */
function bindings(node: unknown, key = ''): string[] {
  if (Array.isArray(node)) return node.flatMap((n) => bindings(n, key));
  if (!node || typeof node !== 'object') return [];
  const o = node as Record<string, unknown>;
  const named = typeof o['binding'] === 'string' ? o['binding'] : ['bindings', 'ratelimits', 'send_email'].includes(key) ? o['name'] : undefined;
  return [...(typeof named === 'string' ? [named] : []), ...(key === 'vars' ? Object.keys(o) : []), ...Object.entries(o).flatMap(([k, v]) => bindings(v, k))];
}
const missing = (production: unknown): string[] => {
  const staged = bindings(stagingConfig(production as typeof base, { runId: '4242', kvNamespaceId: 'abc123' }));
  return bindings(production).filter((b) => !staged.includes(b) && !OMITTED_BINDINGS.includes(b)).sort();
};

describe('the bindings of the staging configuration', () => {
  it('include every binding wrangler.jsonc declares, except the ones left out by name', () => {
    for (const b of ['ASSETS', 'INBOX', 'REGISTRY', 'FILES', 'INVITES', 'TELEMETRY', 'LIMITER', 'ANON_LIMITER', 'MODE']) assert.ok(bindings(base).includes(b), `the walk misses ${b}`);
    assert.deepEqual(missing(base), []);
    for (const b of OMITTED_BINDINGS) assert.ok(bindings(base).includes(b), `${b} is listed as left out, and wrangler.jsonc no longer declares it`);
  });
  it('would report a binding that a later change adds and the staging config drops', () => {
    assert.deepEqual(missing({ ...base, d1_databases: [{ binding: 'DB', database_id: 'x' }], send_email: [{ name: 'MAIL' }] }), ['DB', 'MAIL']);
  });
  it('give each R2 binding a bucket of the run\'s own, which the check before wrangler accepts', () => {
    const two = { ...base, r2_buckets: [...base.r2_buckets, { binding: 'MORE', bucket_name: 'other-files' }] };
    const c = stagingConfig(two, { runId: '4242', kvNamespaceId: 'abc123', main: 'measured/dist/worker.js', assetsDirectory: 'measured/assets' });
    assert.deepEqual(c.r2_buckets, [{ binding: 'FILES', bucket_name: 'your-attention-measure-4242' }, { binding: 'MORE', bucket_name: 'your-attention-measure-4242-1' }]);
    assertGeneratedConfig(JSON.stringify(c), productionNames(two));
  });
});

describe('the cards', () => {
  it('are 500 characters of generated text, with tags, and the same for the same index', () => {
    const a = cardBody(7);
    assert.equal(a.text.length, 500);
    assert.deepEqual(a, cardBody(7));
    assert.notEqual(a.text, cardBody(8).text);
    assert.ok(Object.keys(a.tags).length >= 2);
    assert.match(a.id, /^measure-0007$/);
  });
});

describe('the measured commit', () => {
  it('is checked as a commit id before any call, since a re-run of failed jobs skips the build job that supplies it', () => {
    const src = fs.readFileSync(new URL('../../scripts/measure-sealed.ts', import.meta.url), 'utf8');
    const check = src.slice(src.indexOf('function check()'), src.indexOf('function check()') + 500);
    assert.match(check, /\^\[0-9a-f\]\{40\}\$.*GITHUB_SHA_MEASURED|GITHUB_SHA_MEASURED.*\^\[0-9a-f\]\{40\}\$/s);
    assert.match(check, /throw new Error/);
  });
});

describe('the run', () => {
  it('ends the tail in a finally, after its last events arrive, so a failed measurement keeps them and leaves no process', () => {
    const src = fs.readFileSync(new URL('../../scripts/measure-sealed.ts', import.meta.url), 'utf8');
    const from = src.indexOf('async function run()');
    const run = src.slice(from, src.indexOf('\n}\n', from));
    assert.match(run, /try \{[\s\S]*await Promise\.all\(\[measure\([\s\S]*\} finally \{\s*await tailStop\(\);\s*\}/);
    // A kill without the wait would lose the event of the request that just failed.
    assert.doesNotMatch(run, /stopTail\(\)/);
  });
});

describe('the tail', () => {
  const event = (id: string, cpu: number, outcome = 'ok') => JSON.stringify({ outcome, cpuTime: cpu, wallTime: cpu + 3, event: { request: { url: 'https://x/i/a/v1/state', headers: { 'X-Measure-Id': id } } } });
  it('reads one event per line, whatever the case of the header, and skips a line that is no event', () => {
    const lower = event('c', 5).replace('X-Measure-Id', 'x-measure-id');
    const events = parseTail(`${event('a', 12)}\nnot json\n${event('b', 3, 'exceededCpu')}\n${lower}\n`);
    assert.deepEqual(events.map((e) => [e.id, e.cpuMs, e.outcome]), [['a', 12, 'ok'], ['b', 3, 'exceededCpu'], ['c', 5, 'ok']]);
  });
  it('adds the CPU of every event that carries one request id', () => {
    const cpu = joinCpu(parseTail(`${event('a', 4)}\n${event('a', 9)}\n${event('b', 1)}`));
    assert.equal(cpu.get('a')?.cpuMs, 13);
    assert.equal(cpu.get('b')?.cpuMs, 1);
  });
  it('calls an outcome other than ok a kill by the platform', () => {
    const cpu = joinCpu(parseTail(`${event('a', 4, 'exceededCpu')}\n${event('b', 4, 'exceededMemory')}\n${event('c', 4, 'canceled')}\n${event('d', 4, 'ok')}`));
    assert.deepEqual(['a', 'b', 'c', 'd'].map((k) => cpu.get(k)?.killed), [true, true, true, false]);
  });
});

const sample = (op: string, sealed: boolean, rep: number, over: Partial<Sample> = {}): Sample => ({ op, sealed, rep, status: 200, wallMs: 40, cpuMs: 5, killed: false, ...over });

/** A sealed and an unsealed sample of each operation the budget covers, with the sealed CPU and the baseline given. */
const pairs = (sealed: Record<string, number>, plain = 10): Sample[] => ['state', 'post', 'answer'].flatMap((op) => [sample(op, true, 0, { cpuMs: sealed[op] ?? 30 }), sample(op, false, 0, { cpuMs: plain })]);

describe('the CPU of a sealed operation', () => {
  const cpu = (o: Record<string, number>) => new Map(Object.entries(o).map(([k, v]) => [k, { cpuMs: v, killed: false }]));
  const entries = (sealedOp: number): [string, Sample][] => [['s-open', sample('open', true, 0)], ['s-state', sample('state', true, 0, { openRequest: 's-open' })], ['p-state', sample('state', false, 0)]];
  it('adds the CPU of the open before it, so the open counts toward the budget', () => {
    const out = withCpu(entries(0), cpu({ 's-open': 90, 's-state': 30, 'p-state': 10 }));
    assert.equal(out.find((x) => x.sealed && x.op === 'state')!.cpuMs, 120);
    assert.equal(out.find((x) => !x.sealed)!.cpuMs, 10);
    assert.equal(verdict([...out.filter((x) => x.op === 'state'), ...pairs({}).filter((x) => x.op !== 'state')]).pass, false, '110 over the baseline of 10');
    const small = withCpu(entries(0), cpu({ 's-open': 20, 's-state': 30, 'p-state': 10 }));
    assert.equal(verdict([...small.filter((x) => x.op === 'state'), ...pairs({}).filter((x) => x.op !== 'state')]).pass, true, '50 over');
  });
  it('leaves a sample without a figure when the open has none, so the verdict fails it', () => {
    const out = withCpu(entries(0), cpu({ 's-state': 30, 'p-state': 10 }));
    assert.equal(out.find((x) => x.sealed && x.op === 'state')!.cpuMs, undefined);
    assert.equal(withCpu(entries(0), cpu({ 's-open': 5, 'p-state': 10 })).find((x) => x.sealed && x.op === 'state')!.cpuMs, undefined);
  });
  it('marks a sample killed when its open was killed', () => {
    const m = cpu({ 's-open': 5, 's-state': 30, 'p-state': 10 });
    m.set('s-open', { cpuMs: 5, killed: true });
    assert.equal(withCpu(entries(0), m).find((x) => x.sealed && x.op === 'state')!.killed, true);
  });
});

describe('the verdict', () => {
  const ok = pairs({});
  it('passes when the first state read, post and answer each cost at most 100 ms more than the baseline, the open counted in', () => {
    assert.equal(verdict(ok).pass, true);
    assert.equal(verdict(pairs({ state: 10 + BUDGET_EXTRA_MS, post: 10 + BUDGET_EXTRA_MS, answer: 10 + BUDGET_EXTRA_MS })).pass, true);
    assert.equal(BUDGET_EXTRA_MS, 100);
  });
  it('fails when any one of the three goes over, and names it with the excess', () => {
    for (const op of ['state', 'post', 'answer']) {
      const v = verdict(pairs({ [op]: 111 }));
      assert.equal(v.pass, false, op);
      assert.match(v.reasons.join(' '), new RegExp(`first ${op} after a lock.*101\\.0 ms`));
    }
  });
  it('compares the medians of the repetitions, so one slow run does not decide and a mean would fail', () => {
    const others = pairs({}).filter((x) => x.op !== 'state');
    const run = (sealed: number[]): boolean => verdict([...sealed.map((c, r) => sample('state', true, r, { cpuMs: c })), ...[0, 1, 2, 3, 4].map((r) => sample('state', false, r, { cpuMs: 10 })), ...others]).pass;
    // The mean of these is 196, 186 over the baseline, and the median is 20.
    assert.equal(run([900, 20, 20, 20, 20]), true);
    // The median is 150, and the mean is 90, which a regression to the mean would pass.
    assert.equal(run([150, 150, 150, 0, 0]), false);
  });
  it('fails on a kill, on a 5xx, and on a request that has no CPU figure', () => {
    assert.equal(verdict([...ok, sample('search', true, 0, { killed: true })]).pass, false);
    assert.equal(verdict([...ok, sample('post', true, 0, { status: 503 })]).pass, false);
    assert.match(verdict([...ok, sample('post', true, 0, { cpuMs: undefined })]).reasons.join(' '), /no CPU figure/);
  });
  it('fails when an operation of the budget was never measured on both inboxes', () => {
    assert.equal(verdict([sample('open', true, 0)]).pass, false);
    assert.match(verdict(ok.filter((x) => x.op !== 'answer')).reasons.join(' '), /first answer after a lock was not measured/);
  });
  it('lets a 428 count as a wrong lock and fails it', () => {
    for (const status of [301, 401, 403, 404]) assert.equal(verdict([...ok, sample('post', true, 0, { status })]).pass, false, String(status));
    const wrong = verdict([...ok, sample('post', true, 0, { status: 428 })]);
    assert.equal(wrong.pass, false);
    assert.match(wrong.reasons.join(' '), /428/);
  });
});

describe('the summary', () => {
  const samples = [sample('open', true, 0, { cpuMs: 8 }), ...pairs({})];
  const md = summarize({ samples, source: 'wrangler tail', plan: 'unread', cpuLimitMs: undefined, cards: 2000, swept: ['the Worker', 'the KV namespace'], verdict: verdict(samples) });
  it('has a table row for each operation and each kind of inbox, and says where the CPU came from', () => {
    assert.match(md, /\| state \| sealed \|/);
    assert.match(md, /\| state \| not sealed \|/);
    assert.match(md, /source: wrangler tail/);
    assert.match(md, /2,000 cards/);
    assert.match(md, /Leftovers of earlier runs, deleted at the start: the Worker, the KV namespace/);
    assert.match(md, /\*\*(pass|fail)\*\*/i);
  });
  it('states the budget of the three operations and that a sealed row includes its open', () => {
    assert.match(md, /first GET \/v1\/state, the first card post and the first answer/);
    assert.match(md, /100 ms of CPU over the unsealed baseline/);
    assert.match(md, /A sealed row below includes that open/);
  });
  it('says the platform plan and the CPU limit were not readable when they were not', () => {
    assert.match(md, /limits\.cpu_ms: not readable/);
    assert.match(md, /Plan: unread\./);
  });
});

describe('redaction', () => {
  it('removes each secret, and its URL-encoded and base64 forms, from a line', () => {
    // Characters that change when encoded, so each form differs from the plain one.
    const key = `ab+/${'k'.repeat(39)}=`;
    const token = `a b&c.${'f'.repeat(64)}`;
    for (const s of [key, token]) { assert.notEqual(encodeURIComponent(s), s); assert.notEqual(Buffer.from(s).toString('base64'), s); }
    for (const form of [key, encodeURIComponent(key), Buffer.from(key).toString('base64'), token, encodeURIComponent(token), Buffer.from(token).toString('base64')]) {
      const out = redact(`line ${form} end`, [key, token]);
      assert.ok(!out.includes(form), `${form} was left in the line`);
      assert.match(out, /line \*\*\* end/);
    }
  });
  it('ignores an empty secret instead of blanking every character', () => {
    assert.equal(redact('abc', ['']), 'abc');
  });
});

describe('the tail', () => {
  it('tails only a Worker of this measurement', () => {
    assert.deepEqual(tailArgs('your-attention-measure-7'), ['tail', 'your-attention-measure-7', '--format', 'json']);
    for (const name of ['app', 'telemetry', 'your-attention-measure-', 'your-attention-measure-1 app']) assert.throws(() => tailArgs(name), /refusing/, name);
  });
  it('writes its output to a file and drops its errors, never to the job log', () => {
    const src = fs.readFileSync(new URL('../../scripts/measure-sealed.ts', import.meta.url), 'utf8');
    assert.match(src, /\[process\.argv\[1\]!?, 'tail-relay'\][^\n]*stdio: 'ignore'/);
    assert.match(src, /tailArgs\([^\n]*stdio: \['ignore', 'pipe', 'ignore'\]/);
    assert.doesNotMatch(src, /console\.log\([^)]*(tailLog|TAIL_LOG|readFileSync\(tailLog)/);
  });
});
