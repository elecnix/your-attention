// How the example triage agent runs its checks: how many PR-verdict commands run at once, which checks share one, and
// what a check that cannot run does to a card. Each command is a function here, so a test says when it ends.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { checkCard, DEFAULTS, loadConfig, type CheckOptions, type CommandResult, type ExampleConfig, type RunCommand } from '../../examples/triage-agent/checks.ts';
import { outageCard, type Outage } from '../../examples/triage-agent/outage.ts';
import { TriageState } from '../../examples/triage-agent/state.ts';
import type { Card } from '../../src/core/types.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-triage-runs-'));
let n = 0;
const card: Card = {
  id: 'c1', agent: 's1', kind: 'ask', priority: 'soon', deliver: 'stream', version: 1, createdAt: 1, updatedAt: 1, replies: [],
  title: 'Retry the nightly export once', text: 'The nightly export pages the on-call person on its first failure.',
};
const about = (id: string, numbers: number[]): Card => ({ ...card, id, text: `${card.text}\n\n${numbers.map((k) => `[acme/api#${k}](https://github.com/acme/api/pull/${k})`).join(', ')}`, pullRequests: numbers.map((number) => ({ owner: 'acme', repo: 'api', number })) });
const ok = (value: unknown): CommandResult => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
const ACCEPT = ok({ verdict: 'ACCEPT', confidence_accept: 0.9 });
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const quiet = (): void => {};

function config(over: Partial<ExampleConfig> = {}): ExampleConfig {
  return { ...DEFAULTS, vale: ['vale'], classifier: ['classifier'], logFile: path.join(dir, `rulings-${n++}.jsonl`), prStatus: false, prVerdict: { command: ['verdict'], acceptVerdicts: ['ACCEPT'], timeoutMs: 5_000 }, ...over };
}
/** Vale and the classifier pass each card, unless `over` answers for one of them, and `verdict` answers for a pull request. */
function runner(verdict: RunCommand = async () => ACCEPT, over: Record<string, RunCommand> = {}): RunCommand {
  return (argv, input, timeoutMs, signal) => {
    const program = argv[0]!;
    const own = over[program];
    if (own) return own(argv, input, timeoutMs, signal);
    if (program === 'vale') return Promise.resolve(ok({ 'stdin.md': [] }));
    if (program === 'classifier') return Promise.resolve(ok({ verdict: 'COMPLETE', rationale: 'It states the goal.', clarifyingQuestions: [] }));
    return verdict(argv, input, timeoutMs, signal);
  };
}
const enoent: RunCommand = () => Promise.reject(new Error('could not run (spawn vale ENOENT)'));
const rulings = (cfg: ExampleConfig): string[] => fs.existsSync(cfg.logFile) ? fs.readFileSync(cfg.logFile, 'utf8').trim().split('\n') : [];

describe('PR-verdict commands', () => {
  /** A verdict command that holds each run until `release`, and keeps how many ran at once. */
  function held() {
    const urls: string[] = [];
    const ends: (() => void)[] = [];
    const s = { urls, now: 0, most: 0, killed: 0, release: () => { for (const end of ends.splice(0)) end(); } };
    const run: RunCommand = (argv, _input, _ms, signal) => new Promise((resolve, reject) => {
      urls.push(argv[1]!);
      s.most = Math.max(s.most, ++s.now);
      ends.push(() => { s.now--; resolve(ACCEPT); });
      signal?.addEventListener('abort', () => { s.now--; s.killed++; reject(new Error('stopped')); }, { once: true });
    });
    return Object.assign(s, { run });
  }
  const finish = async <T>(s: { release: () => void }, work: Promise<T>): Promise<T> => {
    const tick = setInterval(s.release, 5);
    try { return await work; } finally { clearInterval(tick); }
  };

  it('run at most four at once across cards, and each pull request still gets its verdict', async () => {
    const s = held();
    const cfg = config();
    const numbers = Array.from({ length: 14 }, (_, i) => i + 1);
    await finish(s, Promise.all([checkCard(about('a', numbers), cfg, quiet, { run: runner(s.run) }), checkCard(about('b', [20, 21]), cfg, quiet, { run: runner(s.run) })]));
    assert.equal(s.most, 4);
    assert.equal(s.urls.length, 16);
  });

  it('run as many at once as prVerdict.concurrency says', async () => {
    const s = held();
    const cfg = config({ prVerdict: { command: ['verdict'], acceptVerdicts: ['ACCEPT'], timeoutMs: 5_000, concurrency: 2 } });
    await finish(s, checkCard(about('a', [1, 2, 3, 4, 5]), cfg, quiet, { run: runner(s.run) }));
    assert.equal(s.most, 2);
  });

  it('refuse a concurrency that is no positive whole number', () => {
    for (const [value, good] of [[3, true], [0, false], [1.5, false], ['4', false]] as const) {
      const file = path.join(dir, `config-${n++}.json`);
      fs.writeFileSync(file, JSON.stringify({ prVerdict: { command: ['verdict'], concurrency: value } }));
      if (good) assert.equal(loadConfig(file, quiet).prVerdict?.concurrency, value);
      else assert.throws(() => loadConfig(file, quiet), /prVerdict\.concurrency must be a positive whole number/);
    }
  });

  it('run once for two overlapping checks of one card, and again for a later check', async () => {
    const s = held();
    const cfg = config();
    const opts = { run: runner(s.run) };
    const both = await finish(s, Promise.all([checkCard(about('a', [1, 2]), cfg, quiet, opts), checkCard(about('a', [1, 2]), cfg, quiet, opts)]));
    assert.deepEqual(both.map((r) => r.verdict), ['pass', 'pass']);
    assert.equal(s.urls.length, 2);
    await finish(s, checkCard(about('a', [1, 2]), cfg, quiet, opts));
    assert.equal(s.urls.length, 4);
  });

  it('keep running for a second check when the first one stops, and stop with the last', async () => {
    const s = held();
    const cfg = config();
    const [one, two] = [new AbortController(), new AbortController()];
    const checks = [one, two].map((c) => checkCard(about('a', [1]), cfg, quiet, { run: runner(s.run), signal: c.signal }).then(() => 'ruled', () => 'stopped'));
    await wait(20);
    one.abort();
    assert.equal(await checks[0], 'stopped');
    assert.equal(s.killed, 0);
    two.abort();
    assert.equal(await checks[1], 'stopped');
    assert.equal(s.killed, 1);
    // A check that starts after that gets a run of its own, not the stopped one.
    await finish(s, checkCard(about('a', [1]), cfg, quiet, { run: runner(s.run) }));
    assert.equal(s.urls.length, 2);
  });
});

describe('a check of the triage example that stops', () => {
  it('gives no ruling, writes no log line and uses none of the card\'s returns', async () => {
    const cfg = config();
    const state = new TriageState(undefined);
    const stop = new AbortController();
    // Vale has a finding that would send the card back, and the classifier never answers.
    const run = runner(undefined, {
      vale: async () => ({ ...ok({ 'stdin.md': [{ Line: 1, Check: 'Cards.Placeholders', Message: 'TODO', Severity: 'error' }] }), code: 1 }),
      classifier: (_a, _i, _ms, signal) => new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(new Error('stopped'))); }),
    });
    setTimeout(() => stop.abort(), 20);
    await assert.rejects(checkCard(card, cfg, quiet, { run, state, signal: stop.signal }), /stopped/);
    assert.equal(state.returnsOf(card), 0);
    assert.deepEqual(rulings(cfg), []);
  });
});

describe('a check of the triage example that cannot run', () => {
  const soon = (over: Partial<CheckOptions> = {}): CheckOptions => ({ deadline: Date.now() + 10_000, retryPausesMs: [1, 1, 1], ...over });

  it('runs again before the deadline, and a try that works leaves no mark', async () => {
    let tries = 0;
    const run = runner(undefined, { vale: (...a) => ++tries < 3 ? enoent(...a) : Promise.resolve(ok({ 'stdin.md': [] })) });
    const ruling = await checkCard(card, config(), quiet, soon({ run }));
    assert.equal(tries, 3);
    assert.deepEqual(ruling, { verdict: 'pass', reason: 'Every check that ran passed the card.' });
  });

  it('runs alone: the checks that answered do not run again, nor do the pull requests that have a verdict', async () => {
    const ran: string[] = [];
    let failed = false;
    const run = runner(async (argv) => {
      ran.push(argv[1]!.split('/').pop()!);
      if (argv[1]!.endsWith('/2') && !failed) { failed = true; throw new Error('could not run (busy)'); }
      return ACCEPT;
    }, { classifier: async () => { ran.push('classifier'); return ok({ verdict: 'COMPLETE' }); } });
    await checkCard(about('a', [1, 2, 3]), config(), quiet, soon({ run }));
    assert.deepEqual(ran.sort(), ['1', '2', '2', '3', 'classifier']);
  });

  it('lets the card through with a mark that names each check, and never says it found nothing', async () => {
    const lines: string[] = [];
    const run = runner(undefined, { vale: enoent });
    const one = await checkCard(card, config(), (...a) => lines.push(a.join(' ')), soon({ run }));
    assert.deepEqual(one, { verdict: 'pass', reason: 'Every check that ran passed the card. Vale failed to run, so triage checked this card without it.' });
    assert.match(lines.join('\n'), /ENOENT\), so this check did not run in full/);
    assert.doesNotMatch(lines.join('\n'), /ENOENT.*found nothing/);
    const two = await checkCard(card, config(), quiet, soon({ run: runner(undefined, { vale: enoent, classifier: enoent }) }));
    assert.match(two.reason, /Vale and Card classifier failed to run, so triage checked this card without them\.$/);
  });

  it('marks a card when only one of its pull requests got no verdict', async () => {
    const run = runner(async (argv) => { if (argv[1]!.endsWith('/2')) throw new Error('could not run (busy)'); return ACCEPT; });
    assert.match((await checkCard(about('a', [1, 2]), config(), quiet, soon({ run }))).reason, /PR verdict failed to run/);
  });

  it('does not keep the findings of the other checks from sending the card back', async () => {
    const run = runner(undefined, { vale: enoent, classifier: async () => ok({ verdict: 'MISSING_CONTEXT', rationale: 'No goal.', clarifyingQuestions: ['What is the goal?'] }) });
    assert.equal((await checkCard(card, config(), quiet, soon({ run }))).verdict, 'return');
  });

  it('gives up shortly before the deadline, so the findings of the other checks still count', async (t) => {
    // The test owns the clock, so a busy machine cannot make the deadline pass while the checks run.
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    let stop: AbortSignal | undefined;
    const run = runner(undefined, {
      vale: (_a, _i, _ms, signal) => new Promise((_, reject) => { stop = signal; signal?.addEventListener('abort', () => reject(new Error(String(signal.reason)))); }),
      classifier: async () => ok({ verdict: 'MISSING_CONTEXT', rationale: 'No goal.', clarifyingQuestions: [] }),
    });
    const working = checkCard(card, config(), quiet, soon({ run, deadline: Date.now() + 10_000 }));
    t.mock.timers.tick(5_000);
    assert.equal(stop?.aborted, false, 'Vale still runs halfway to the deadline');
    t.mock.timers.tick(4_999);
    assert.equal(stop.aborted, true, 'Vale is told to stop before the deadline');
    assert.match(String(stop.reason), /the deadline of the card is near/);
    const ruling = await working;
    assert.equal(ruling.verdict, 'return');
    assert.match(ruling.reason, /No goal\./);
  });

  it('is not one that is off or has nothing to check', async () => {
    const ruling = await checkCard(card, config({ prVerdict: undefined }), quiet, soon({ run: runner() }));
    assert.equal(ruling.reason, 'Every check that ran passed the card.');
  });
});

describe('a check of the triage example that fails on card after card', () => {
  /** Rule on a card per id, in order, with the vale each entry gives, and keep each outage the agent reports. */
  function outages(state = new TriageState(undefined), report?: (o: Outage) => Promise<void>) {
    const seen: Outage[] = [];
    const tries: Record<string, number> = {};
    const rule = async (id: string, vale?: RunCommand, of: Partial<Card> = {}): Promise<void> => {
      const run = runner(undefined, vale ? { vale: (...a) => { tries[id] = (tries[id] ?? 0) + 1; return vale(...a); } } : {});
      await checkCard({ ...card, id, title: `Card ${id}`, ...of }, config(), quiet, { run, state, deadline: Date.now() + 10_000, retryPausesMs: [1], reportOutage: async (o) => { await report?.(o); seen.push(o); } });
      await wait(5);
    };
    return { seen, tries, rule };
  }
  const broken: RunCommand = () => Promise.reject(new Error('could not run (EACCES)'));

  it('is reported once, on the third card, and then runs once per card', async () => {
    const o = outages();
    for (const id of ['a', 'b']) await o.rule(id, enoent);
    assert.equal(o.seen.length, 0);
    for (const id of ['c', 'd', 'e']) await o.rule(id, enoent);
    assert.deepEqual(o.seen.map((x) => [x.check, x.cards]), [['Vale', 3]]);
    assert.match(o.seen[0]!.reason, /ENOENT/);
    assert.deepEqual(o.tries, { a: 2, b: 2, c: 2, d: 1, e: 1 });
  });

  it('starts its count again when the check works, and is reported again after that', async () => {
    const o = outages();
    for (const id of ['a', 'b']) await o.rule(id, enoent);
    await o.rule('ok');
    for (const id of ['c', 'd']) await o.rule(id, enoent);
    assert.equal(o.seen.length, 0);
    await o.rule('e', enoent);
    await o.rule('ok2');
    for (const id of ['f', 'g', 'h']) await o.rule(id, enoent);
    assert.equal(o.seen.length, 2);
  });

  it('counts a different failure on its own, and a revision of one card once', async () => {
    const o = outages();
    await o.rule('a', enoent);
    await o.rule('b', enoent);
    await o.rule('c', broken);
    await o.rule('c', broken);
    await o.rule('c', broken);
    assert.equal(o.seen.length, 0);
  });

  it('is the same failure when only the numbers or the pull request in its message differ', async () => {
    const o = outages();
    let ms = 100;
    const slow: RunCommand = () => Promise.reject(new Error(`took longer than ${ms++} ms on acme/api#${ms}`));
    for (const id of ['a', 'b', 'c']) await o.rule(id, slow);
    assert.equal(o.seen.length, 1);
  });

  it('is not reported again after a restart', async () => {
    const file = path.join(dir, `state-${n++}.json`);
    const first = outages(new TriageState(file));
    for (const id of ['a', 'b', 'c']) await first.rule(id, enoent);
    const second = outages(new TriageState(file));
    await second.rule('d', enoent);
    assert.deepEqual([first.seen.length, second.seen.length], [1, 0]);
    assert.equal(second.tries['d'], 1);
  });

  it('is reported with the next card when the inbox refused the report', async () => {
    let refuse = true;
    const o = outages(undefined, async () => { if (refuse) throw new Error('403'); });
    for (const id of ['a', 'b', 'c']) await o.rule(id, enoent);
    refuse = false;
    await o.rule('d', enoent);
    assert.equal(o.seen.length, 1);
  });

  it('is reported on a card that says what failed, needs no answer, and skips triage once', async () => {
    const state = new TriageState(undefined);
    const posted = outageCard({ check: 'Vale', reason: 'vale could not run (spawn vale ENOENT)', cards: 3 }, 'triage-example', state, '/home/me/triage.json');
    assert.equal(posted.agent, 'triage-example');
    assert.equal(posted.deliver, 'none');
    assert.match(posted.text!, /spawn vale ENOENT/);
    const ruling = await checkCard({ ...card, ...posted, id: posted.id! } as Card, config(), quiet, { run: runner(undefined, { vale: enoent }), state });
    assert.equal(ruling.bypass, true);
  });
});
