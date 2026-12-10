// The staging measurement of #534: the pure parts of scripts/measure-sealed-lib.ts. The deploy, the eviction and the
// tail of a real Worker run only in the workflow, so everything that can be decided on this machine is decided here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import {
  BUDGET_EXTRA_MS, cardBody, joinCpu, parseTail, productionNames, redact, stagingConfig, summarize, verdict,
  tailArgs, type Sample,
} from '../../scripts/measure-sealed-lib.ts';

const base = JSON.parse(fs.readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''));

describe('the staging configuration', () => {
  const config = stagingConfig(base, { runId: '4242', kvNamespaceId: 'abc123' });
  it('names a Worker of its own and shares no production resource', () => {
    assert.equal(config.name, 'your-attention-measure-4242');
    const text = JSON.stringify(config);
    for (const name of productionNames(base)) assert.ok(!text.includes(JSON.stringify(name).slice(1, -1)) || name === config.name, `the staging config names ${name}`);
    assert.equal(config.r2_buckets, undefined);
    assert.equal(config.analytics_engine_datasets, undefined);
    assert.equal(config.kv_namespaces[0].id, 'abc123');
    assert.notEqual(config.migrations[0].tag, base.migrations[0].tag);
  });
  it('gives the rate limiters namespaces of their own and room for 2,000 posts', () => {
    for (const r of config.ratelimits) {
      assert.ok(!base.ratelimits.some((p: { namespace_id: string }) => p.namespace_id === r.namespace_id));
      assert.ok(r.simple.limit >= 10000);
    }
  });
  it('refuses a run id that would build the production name', () => {
    assert.throws(() => stagingConfig(base, { runId: '', kvNamespaceId: 'x' }), /run id/);
    assert.throws(() => stagingConfig(base, { runId: '../app', kvNamespaceId: 'x' }), /run id/);
    assert.throws(() => stagingConfig(base, { runId: '1', kvNamespaceId: '' }), /namespace/);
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

describe('the tail', () => {
  const event = (id: string, cpu: number, outcome = 'ok') => JSON.stringify({ outcome, cpuTime: cpu, wallTime: cpu + 3, event: { request: { url: 'https://x/i/a/v1/state', headers: { 'X-Measure-Id': id } } } });
  it('reads one event per line, whatever the case of the header, and skips a line that is no event', () => {
    const events = parseTail(`${event('a', 12)}\nnot json\n${event('b', 3, 'exceededCpu')}\n`);
    assert.deepEqual(events.map((e) => [e.id, e.cpuMs, e.outcome]), [['a', 12, 'ok'], ['b', 3, 'exceededCpu']]);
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

describe('the verdict', () => {
  const ok = [sample('state', true, 0, { cpuMs: 30 }), sample('state', false, 0, { cpuMs: 10 })];
  it('passes when the state costs at most 50 ms more than the baseline', () => {
    assert.equal(verdict(ok).pass, true);
    assert.equal(verdict([sample('state', true, 0, { cpuMs: 10 + BUDGET_EXTRA_MS }), sample('state', false, 0, { cpuMs: 10 })]).pass, true);
  });
  it('fails over the budget, and says by how much', () => {
    const v = verdict([sample('state', true, 0, { cpuMs: 61 }), sample('state', false, 0, { cpuMs: 10 })]);
    assert.equal(v.pass, false);
    assert.match(v.reasons.join(' '), /51\.0 ms/);
  });
  it('compares the medians of the repetitions, so one slow run does not decide', () => {
    const s = [1, 2, 3, 4, 5].map((r) => sample('state', true, r, { cpuMs: r === 1 ? 400 : 20 }));
    const b = [1, 2, 3, 4, 5].map((r) => sample('state', false, r, { cpuMs: 10 }));
    assert.equal(verdict([...s, ...b]).pass, true);
  });
  it('fails on a kill, on a 5xx, and on a request that has no CPU figure', () => {
    assert.equal(verdict([...ok, sample('search', true, 0, { killed: true })]).pass, false);
    assert.equal(verdict([...ok, sample('post', true, 0, { status: 503 })]).pass, false);
    assert.match(verdict([...ok, sample('post', true, 0, { cpuMs: undefined })]).reasons.join(' '), /no CPU figure/);
  });
  it('fails when the state was never measured', () => {
    assert.equal(verdict([sample('open', true, 0)]).pass, false);
  });
  it('lets a 428 count as a wrong lock and fails it', () => {
    assert.match(verdict([...ok, sample('post', true, 0, { status: 428 })]).reasons.join(' '), /428/);
  });
});

describe('the summary', () => {
  const samples = [sample('open', true, 0, { cpuMs: 8 }), sample('state', true, 0, { cpuMs: 30 }), sample('state', false, 0, { cpuMs: 10 })];
  const md = summarize({ samples, source: 'wrangler tail', plan: 'unread', cpuLimitMs: undefined, cards: 2000, deleted: ['the Worker', 'the KV namespace'], verdict: verdict(samples) });
  it('has a table row for each operation and each kind of inbox, and says where the CPU came from', () => {
    assert.match(md, /\| state \| sealed \|/);
    assert.match(md, /\| state \| not sealed \|/);
    assert.match(md, /source: wrangler tail/);
    assert.match(md, /2,000 cards/);
    assert.match(md, /Teardown deleted: the Worker, the KV namespace/);
    assert.match(md, /\*\*(pass|fail)\*\*/i);
  });
  it('says the platform plan and the CPU limit were not readable when they were not', () => {
    assert.match(md, /limits\.cpu_ms: not readable/);
  });
});

describe('redaction', () => {
  it('removes each secret, and its URL-encoded and base64 forms, from a line', () => {
    const key = 'k'.repeat(43);
    const token = 'a1b2c3d4e5f6.' + 'f'.repeat(64);
    const out = redact(`key=${key} bearer ${token} q=${encodeURIComponent(key)}`, [key, token]);
    assert.ok(!out.includes(key) && !out.includes(token));
    assert.match(out, /\*\*\*/);
  });
  it('ignores an empty secret instead of blanking every character', () => {
    assert.equal(redact('abc', ['']), 'abc');
  });
});

describe('the tail', () => {
  it('tails only a Worker of this measurement', () => {
    assert.deepEqual(tailArgs('your-attention-measure-7'), ['wrangler', 'tail', 'your-attention-measure-7', '--format', 'json']);
    for (const name of ['app', 'telemetry', 'your-attention-measure-', 'your-attention-measure-1 app']) assert.throws(() => tailArgs(name), /refusing/, name);
  });
  it('writes its output to a file and drops its errors, never to the job log', () => {
    const src = fs.readFileSync(new URL('../../scripts/measure-sealed.ts', import.meta.url), 'utf8');
    assert.match(src, /stdio: \['ignore', fs\.openSync\(tailLog, 'w'\), 'ignore'\]/);
    assert.doesNotMatch(src, /console\.log\([^)]*(tailLog|readFileSync\(tailLog)/);
  });
});
