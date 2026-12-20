// Criteria 15 and 16 of #534, driven by a fake world: a clock the test moves, an inbox that locks, a socket observer that
// counts frames, and a client that opens on a frame.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { clientHandlesFrame, judgeSocket as judge, notPassing, notRun, parseFactsFile, parseRequestsFile, parseTailRequests, runSocketChecks, withoutIds, socketTable, type SocketFacts, type TailRequest, type World } from '../../scripts/measure-sealed-socket.ts';

/** The judge takes the file the socket job writes, so a test passes the facts as that file. */
const judgeSocket = (facts: SocketFacts[], tail: TailRequest[]) => judge({ frames: true, facts }, tail);

function fake(opts: { clientOpens?: boolean; originLost?: boolean } = {}) {
  let clock = 1_000_000;
  let locked = false;
  const cards = new Map<string, { expiresAt?: number; closedAt?: number }>();
  const observers: { frames: number; closed: boolean }[] = [];
  const tail: TailRequest[] = [];
  const delivered: ((c: string) => void)[] = [];
  let clients = 0;
  let told = false;
  const origins: string[] = [];
  let step = 0;
  const expire = (): void => {
    for (const c of cards.values()) {
      if (c.expiresAt !== undefined && c.expiresAt <= clock && c.closedAt === undefined) {
        if (locked) {
          if (!told) { told = true; for (const o of observers) if (!o.closed) o.frames++; if (clients > 0 && opts.clientOpens !== false) { tail.push({ method: 'POST', path: '/i/x/v1/key/open', upgrade: false }); open(); } }
        } else c.closedAt = c.expiresAt;
      }
    }
  };
  const open = (): void => { locked = false; told = false; for (const c of cards.values()) if (c.expiresAt !== undefined && c.expiresAt <= clock && c.closedAt === undefined) c.closedAt = c.expiresAt; };
  const w: World = {
    now: () => clock,
    sleep: async (ms) => { for (let i = 0; i < ms; i += 500) { clock += Math.min(500, ms - i); expire(); } },
    lock: async () => { await w.sleep(30_000); locked = true; },
    open: async () => { open(); },
    info: async () => ({ locked }),
    mark: async (id) => { tail.push({ method: 'GET', path: '/i/x/v1/info', id, upgrade: false }); },
    originSeen: async (name) => origins.includes(name),
    postCard: async (id, _a, expiresAt) => { cards.set(id, { ...(expiresAt === undefined ? {} : { expiresAt }) }); },
    answer: async (id) => { for (const d of delivered) d(id); },
    card: async (id) => cards.get(id),
    observer: async () => { const o = { frames: 0, closed: false }; observers.push(o); return { lockedFrames: () => o.frames, close: () => { o.closed = true; } }; },
    attachClient: (onEvent) => {
      clients++;
      delivered.push((c) => onEvent({ type: 'answer', card: c }));
      return {
        changeOrigin: () => { step++; const name = `measure-origin-${step}`; if (locked && opts.clientOpens !== false) { tail.push({ method: 'POST', path: '/i/x/v1/key/open', upgrade: false }); open(); if (opts.originLost !== true) origins.push(name); } return name; },
        ended: () => false,
        stop: () => { clients--; },
      };
    },
  };
  return { w, tail, observers };
}

/**
 * What the real tail shows. A request to the staged Worker is two invocations with the same id: the Worker's, on its public
 * route /i/<inbox>/..., and the inbox object's behind it, on the bare route. That is one request seen through two routes. The
 * measure job runs on the same Worker at the same time, so its own opens fall into the windows of the socket checks.
 */
function realTail(tail: TailRequest[], stray: (n: number) => TailRequest): TailRequest[] {
  const out: TailRequest[] = [];
  let n = 0;
  const both = (r: TailRequest): void => { out.push(r); if (r.path.startsWith('/i/x/')) out.push({ ...r, path: r.path.slice('/i/x'.length) }); };
  for (const r of tail) {
    both(r);
    if (r.id?.endsWith('-start')) both(stray(++n));
  }
  return out;
}
const measureOpen = (n: number): TailRequest => ({ method: 'POST', path: '/i/x/v1/key/open', id: `sealed-${700 + n}`, upgrade: false });

describe('the real tail', () => {
  it('counts a request once when it shows on the Worker route and on the inbox object behind it', async () => {
    const f = fake();
    const facts = await runSocketChecks(f.w);
    const tail = realTail(f.tail, measureOpen).filter((r) => !r.id?.startsWith('sealed-'));
    assert.ok(tail.length > f.tail.length, 'the tail now holds the object route as well');
    assert.deepEqual(judgeSocket(facts, tail).map((r) => r.status), ['pass', 'pass', 'pass']);
  });
  it('leaves out the opens of the measure job by the ids it created, and keeps every other request', async () => {
    const f = fake();
    const facts = await runSocketChecks(f.w);
    const tail = realTail(f.tail, measureOpen);
    const own = new Set([701, 702, 703].map((n) => `sealed-${n}`));
    assert.ok(judgeSocket(facts, tail).some((r) => r.status === 'fail'), 'with the strays in, a window holds an open too many');
    assert.deepEqual(judgeSocket(facts, withoutIds(tail, own)).map((r) => r.status), ['pass', 'pass', 'pass']);
    // An id that merely looks like the job's is no reason to drop a request: only the ids it created count.
    const kept = withoutIds([{ method: 'POST', path: '/i/x/v1/key/open', id: 'sealed-9', upgrade: false }, { method: 'POST', path: '/i/x/v1/key/open', upgrade: false }], own);
    assert.equal(kept.length, 2);
  });
  it('still fails a window that holds a second open of the client', async () => {
    const f = fake();
    const facts = await runSocketChecks(f.w);
    const twice = f.tail.flatMap((r) => (r.method === 'POST' && r.path.endsWith('/v1/key/open') ? [r, r] : [r]));
    const results = judgeSocket(facts, realTail(twice, measureOpen).filter((r) => !r.id?.startsWith('sealed-')));
    assert.ok(results.some((r) => r.status === 'fail' && /POST \/v1\/key\/open in the window/.test(r.why)), JSON.stringify(results));
  });
});

describe('the frame checks', () => {
  it('pass when the client opens on a frame, the frame comes once, and cards close at their expiry', async () => {
    const f = fake();
    const facts = await runSocketChecks(f.w);
    assert.deepEqual(facts.map((x) => x.name), ['15', '16', '16']);
    const results = judgeSocket(facts, f.tail);
    assert.deepEqual(results.map((r) => r.status), ['pass', 'pass', 'pass'], JSON.stringify(results));
  });
  it('fail when the client never opens the inbox', async () => {
    const f = fake({ clientOpens: false });
    const results = judgeSocket(await runSocketChecks(f.w), f.tail);
    assert.equal(results[0]!.status, 'fail');
    assert.match(results[0]!.why, /still locked/);
    assert.equal(results[2]!.status, 'fail');
  });
  it('fail when the tail shows no open, or a socket that reconnected', async () => {
    const f = fake();
    const facts = await runSocketChecks(f.w);
    assert.match(judgeSocket(facts, []).map((r) => r.why).join(' '), /lacks the marker requests/);
    assert.match(judgeSocket(facts, f.tail.filter((r) => r.method !== 'POST')).map((r) => r.why).join(' '), /shows 0 POST \/v1\/key\/open/);
    const at = f.tail.findIndex((r) => r.id === facts[0]!.window.start);
    const reconnect: TailRequest = { method: 'GET', path: '/i/x/v1/ws', upgrade: true };
    assert.match(judgeSocket(facts, [...f.tail.slice(0, at + 1), reconnect, ...f.tail.slice(at + 1)])[0]!.why, /1 socket upgrades/);
  });
  it('fail when the origin the client reported is not shown after the open', async () => {
    const f = fake({ originLost: true });
    const results = judgeSocket(await runSocketChecks(f.w), f.tail);
    assert.equal(results[0]!.status, 'fail');
    assert.match(results[0]!.why, /repeated message did not arrive/);
  });
  it('count by the order of the tail, so a clock that disagrees changes nothing', async () => {
    const f = fake();
    const facts = await runSocketChecks(f.w);
    assert.equal(JSON.stringify(f.tail).includes('"at"'), false);
    assert.deepEqual(judgeSocket(facts, f.tail).map((r) => r.status), ['pass', 'pass', 'pass']);
  });
  it('fail when the frame comes twice for two expiries', async () => {
    const f = fake();
    const w = f.w;
    const facts = await runSocketChecks({ ...w, observer: async () => ({ lockedFrames: () => 2, close() {} }) });
    assert.match(facts[1]!.problems.join(' '), /2 times for two expiries/);
  });
});

describe('the summary table', () => {
  it('keeps text the ref wrote on one cell, so it cannot add a passing row', () => {
    const forged = 'x\n| 15 | a client message on a locked inbox | pass | as expected';
    const out = socketTable([{ name: '15', check: 'c', status: 'fail', why: forged }], 'abc', 'abc');
    const rows = out.split('\n').filter((l) => l.startsWith('| 15 '));
    assert.equal(rows.length, 1);
    assert.match(rows[0]!, /\\\|/);
    assert.ok(!out.split('\n').some((l) => /^\| 15 \|[^|]*\| pass \|/.test(l)));
  });
});

describe('the gate', () => {
  it('fails a facts file with frames: false, since a ref without the locked-frame client is the case the gate exists to catch', () => {
    const results = judge({ frames: false, facts: [] }, []);
    assert.ok(results.every((r) => r.status === 'not run'));
    assert.equal(notPassing(results).length, results.length);
  });
  it('lets only the status pass through, whatever else a result says', () => {
    const base = { name: '15', check: 'x', why: 'ok' };
    for (const status of ['fail', 'not run', 'skipped', '', 'PASS', 'passed'] as const) assert.equal(notPassing([{ ...base, status: status as 'fail' }]).length, 1, status);
    assert.equal(notPassing([{ ...base, status: 'pass' }]).length, 0);
    assert.equal(notPassing([]).length, 0);
  });
  it('fails every criterion, with the module named, when the ref\'s client does not load', () => {
    const file = parseFactsFile(JSON.stringify({ frames: true, facts: [], loadError: "Cannot find package 'ws' imported from target/src/client.ts" }));
    const results = judge(file, []);
    assert.deepEqual(results.map((r) => r.status), ['fail', 'fail', 'fail']);
    assert.ok(results.every((r) => /installs no dependency.*Cannot find package 'ws'/.test(r.why)));
  });
  it('exits non-zero on any result that is not a pass, in the command the workflow runs', () => {
    const src = fs.readFileSync(new URL('../../scripts/measure-sealed.ts', import.meta.url), 'utf8');
    const judge = src.slice(src.indexOf('function judge()'), src.indexOf('async function teardown'));
    assert.match(judge, /notPassing\(results\)/);
    assert.doesNotMatch(judge, /status === 'fail'/);
    assert.match(judge, /process\.exitCode = 1/);
  });
  it('refuses a load error that is not text', () => {
    assert.throws(() => parseFactsFile(JSON.stringify({ frames: true, facts: [], loadError: 3 })), /wrong shape/);
  });
});

describe('the judge', () => {
  const win = (tag: string, name: string) => ({ name: '15' as const, window: { name, start: `${tag}-start`, end: `${tag}-end` }, problems: [] });
  const marks = (tag: string, inside: TailRequest[] = []): TailRequest[] => [{ method: 'GET', path: '/i/x/v1/info', id: `${tag}-start`, upgrade: false }, ...inside, { method: 'GET', path: '/i/x/v1/info', id: `${tag}-end`, upgrade: false }];
  it('reports a window that the facts lack as a failure, so a file that omits a criterion cannot pass', () => {
    const out = judge({ frames: true, facts: [] }, []);
    assert.deepEqual(out.map((r) => r.status), ['fail', 'fail', 'fail']);
    assert.match(out[0]!.why, /reported no such window/);
  });
  it('takes the expected counts from the judge, so a fact cannot ask for a count it can meet', () => {
    const open: TailRequest = { method: 'POST', path: '/i/x/v1/key/open', upgrade: false };
    const ok = judge({ frames: true, facts: [win('m15-1', 'a client message on a locked inbox')] }, marks('m15-1', [open]));
    assert.equal(ok[0]!.status, 'pass');
    const two = judge({ frames: true, facts: [{ ...win('m15-1', 'a client message on a locked inbox'), expect: { keyOpens: 2, upgrades: 0 } } as SocketFacts] }, marks('m15-1', [open]));
    assert.equal(two[0]!.status, 'pass', 'an expect field in the facts changes nothing');
    assert.equal(judge({ frames: true, facts: [win('m15-1', 'a client message on a locked inbox')] }, marks('m15-1', [open, open]))[0]!.status, 'fail');
  });
  it('refuses markers that do not belong to the check, so a fact cannot point at an empty window of the tail', () => {
    const empty = marks('m16a-9');
    const bad = judge({ frames: true, facts: [{ ...win('m16a-9', 'a client message on a locked inbox') }] }, empty);
    assert.match(bad[0]!.why, /markers that do not belong/);
  });
  it('lets a fact fail a check that the tail would pass', () => {
    const f = { ...win('m16a-3', 'two expiries while locked, no client'), name: '16' as const, problems: ['the locked inbox sent the frame 2 times'] };
    const r = judge({ frames: true, facts: [f] }, marks('m16a-3'));
    assert.equal(r[1]!.status, 'fail');
  });
  it('reports every check as not run when the ref\'s client lacks the frame handling', () => {
    assert.deepEqual(judge({ frames: false, facts: [] }, []).map((r) => r.status), ['not run', 'not run']);
  });
});

describe('the files between the jobs', () => {
  it('read the facts as data and refuse a wrong shape', () => {
    assert.deepEqual(parseFactsFile(JSON.stringify({ frames: true, facts: [] })), { frames: true, facts: [] });
    for (const bad of [undefined, '', 'not json', '{}', JSON.stringify({ frames: 'yes', facts: [] }), JSON.stringify({ frames: true, facts: [{ name: '17' }] }), JSON.stringify({ frames: true, facts: [{ name: '15', window: { name: 'a', start: 1, end: 'b' }, problems: [] }] })]) {
      assert.throws(() => parseFactsFile(bad as string | undefined), /facts|window/, String(bad));
    }
  });
  it('read the tail as data and refuse a wrong shape', () => {
    assert.deepEqual(parseRequestsFile(JSON.stringify([{ method: 'GET', path: '/x', upgrade: false, id: 'a' }])), [{ method: 'GET', path: '/x', id: 'a', upgrade: false }]);
    for (const bad of [undefined, '', '{}', JSON.stringify([{ method: 'GET' }]), JSON.stringify([{ method: 'GET', path: '/x', upgrade: false, id: 3 }])]) assert.throws(() => parseRequestsFile(bad as string | undefined), /tail|request/, String(bad));
  });
});

describe('what the ref\'s client does', () => {
  it('is detected from its source, and a client without the handling is reported as not run', () => {
    assert.equal(clientHandlesFrame("if (ev?.type === 'locked') { const again = last; sendKept(x); }"), true);
    assert.equal(clientHandlesFrame('if (ev?.type === "locked") { const again = last; sendKept(x); }'), true);
    assert.equal(clientHandlesFrame("if ('locked' === ev.type) { sendKept(x); }"), true);
    assert.equal(clientHandlesFrame('class Client { stream() {} }'), false);
    assert.deepEqual(notRun('x').map((r) => r.status), ['not run', 'not run']);
  });
  it('shows both commits and a row for each criterion', () => {
    const md = socketTable(notRun("not run: the ref's client does not handle the frame"), 'aaa111', 'bbb222');
    assert.match(md, /Client from commit aaa111\. Server from commit bbb222/);
    assert.match(md, /\| 15 \|/);
    assert.match(md, /not run: the ref's client does not handle the frame/);
  });
  it('reads requests from tail events', () => {
    const line = JSON.stringify({ eventTimestamp: 5, event: { request: { url: 'https://x.workers.dev/i/a/v1/key/open', method: 'POST', headers: { Upgrade: 'websocket' } } } });
    assert.deepEqual(parseTailRequests(`${line}\nnot json`), [{ method: 'POST', path: '/i/a/v1/key/open', upgrade: true }]);
  });
});
