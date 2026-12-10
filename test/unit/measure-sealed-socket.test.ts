// Criteria 15 and 16 of #534, driven by a fake world: a clock the test moves, an inbox that locks, a socket observer that
// counts frames, and a client that opens on a frame.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { clientHandlesFrame, judgeSocket, notRun, parseTailRequests, runSocketChecks, socketTable, type TailRequest, type World } from '../../scripts/measure-sealed-socket.ts';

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
