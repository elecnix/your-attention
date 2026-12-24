// The hosted inbox's alarm never re-arms for a past or immediate deadline in a tight loop. From 7 to 24 November a
// Durable Object ran 310,000 to 538,000 alarms a day, because `schedule()` re-armed for `now + 50` whenever a deadline
// that had already passed was still reported: a socket the platform keeps listing after `close()`, and `needsRoom()`
// pushing `now` while an earlier stage of the alarm threw. This file simulates the platform: it fires each alarm the
// inbox sets, ticks a fake clock to it, and counts the runs over a simulated minute.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, it, type TestContext } from 'node:test';
import { call, FakeSocket, init, openSocket, runtime } from './object-harness.ts';

const { InboxObject } = await import('../../src/cloudflare/inbox-object.ts');
const { SENT_KEEP_MS, STORAGE_HEADROOM } = await import('../../src/core/inbox.ts');

type Rt = ReturnType<typeof runtime>;

/** Fire each alarm the inbox sets until `ms` of simulated time passes, and count them, as the platform does. */
async function runFor(obj: InstanceType<typeof InboxObject>, rt: Rt, t: TestContext, ms: number): Promise<{ runs: number; threw: number; last: number | undefined }> {
  const timers = t.mock.timers as unknown as { tick: (ms: number) => void };
  const end = Date.now() + ms;
  let runs = 0;
  let threw = 0;
  let last: number | undefined;
  for (let guard = 0; guard < 200_000; guard++) {
    const at = rt.take();
    if (at === undefined || at > end) { last = at; break; }
    if (at > Date.now()) timers.tick(at - Date.now());
    runs++;
    // An alarm that throws is a run the platform retries, so it counts here rather than ending the simulation.
    try { await obj.alarm(); } catch { threw++; }
  }
  return { runs, threw, last };
}

/** Arm the alarm as a request does, then fire each one the inbox sets until `ms` of simulated time passes. */
async function wakeAndRun(obj: InstanceType<typeof InboxObject>, rt: Rt, t: TestContext, ms: number, token: string) {
  await call(obj, 'GET', '/v1/state', token);
  return runFor(obj, rt, t, ms);
}

/** An inbox on a fake clock with one card whose expiry the sweep cannot reach: a row that does not parse makes every
 * sweep throw, so the card's deadline stays in the past after every run. */
async function stuckInbox(t: TestContext): Promise<{ rt: Rt; obj: InstanceType<typeof InboxObject>; owner: string }> {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
  const rt = runtime();
  const obj = rt.make();
  const owner = await init(obj);
  await call(obj, 'POST', '/v1/cards', owner, { id: 'e1', agent: 's1', title: 'waiting', expiresAt: Date.now() + 500 });
  rt.db.prepare("INSERT INTO docs (collection, id, value) VALUES ('messages', 'bad', '{')").run();
  return { rt, obj, owner };
}

/** Capture what the object logs as JSON lines, and restore the console. */
function logged(): { lines: Record<string, unknown>[]; restore: () => void } {
  const real = console.log;
  const lines: Record<string, unknown>[] = [];
  console.log = (...args: unknown[]) => {
    if (typeof args[0] !== 'string') return;
    try { const parsed = JSON.parse(args[0]) as unknown; if (parsed && typeof parsed === 'object') lines.push(parsed as Record<string, unknown>); } catch { /* not a JSON line */ }
  };
  return { lines, restore: () => { console.log = real; } };
}

/** The storage bytes the object counts, as DurableSqlStorage does. */
function bytesOf(rt: Rt): number {
  const row = rt.db.prepare('SELECT (SELECT COALESCE(SUM(length(value)), 0) FROM docs) + (SELECT COALESCE(SUM(length(text)), 0) FROM search) AS n').get() as { n: number };
  return Number(row.n);
}

describe('the alarm of the Durable Object', () => {
  it('closes a socket once, however long the platform keeps listing it as closing', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    // The platform lists a socket the object closed until the client answers the close. A closed socket is no deadline.
    const rt = runtime({}, { listClosing: true });
    const obj = rt.make();
    const owner = await init(obj);
    // A socket that never signs in: its deadline is the 10 seconds it has to, not the heartbeat a signed-in one has.
    await openSocket(obj, 'agent=s1&instance=i1');
    const server = rt.sockets[0]! as FakeSocket;
    t.mock.timers.tick(11_000);
    const { runs, threw } = await runFor(obj, rt, t, 60_000);
    assert.equal(threw, 0, 'an alarm run threw');
    assert.equal(server.closes, 1, `the socket was closed ${server.closes} times`);
    assert.ok(rt.alarm() === undefined || rt.alarm()! > Date.now(), `the alarm waits for ${(rt.alarm() ?? 0) - Date.now()} ms`);
    assert.ok(runs <= 2, `the inbox woke ${runs} times in a simulated minute for one closed socket`);
    // Hibernation drops the object's own clock but not the platform's socket or its stored deadlines.
    const woken = rt.make();
    const after = await wakeAndRun(woken, rt, t, 60_000, owner);
    assert.equal(server.closes, 1, 'the socket stays closed through the wake');
    assert.ok(after.runs <= 2, `the woken object woke ${after.runs} times in a simulated minute`);
  });

  it('fires a due deadline though a client sends a message faster than the floor', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const timers = t.mock.timers as unknown as { tick: (ms: number) => void };
    const rt = runtime();
    const obj = rt.make();
    await init(obj);
    // A socket whose sign-in deadline has passed, and a client that asks the inbox something every 400 ms.
    await openSocket(obj, 'agent=s1&instance=i1');
    const server = rt.sockets[0]! as FakeSocket;
    timers.tick(11_000);
    let runs = 0;
    for (let i = 0; i < 150; i++) {
      timers.tick(400);
      await call(obj, 'GET', '/v1/info');
      // The platform fires the alarm as soon as its moment arrives, between two requests.
      const at = rt.alarm();
      if (at !== undefined && at <= Date.now()) { runs++; await obj.alarm(); }
    }
    assert.equal(server.closes, 1, 'the late socket closed though the client kept sending requests');
    assert.ok(runs >= 1, `the inbox woke ${runs} times in a simulated minute of requests`);
  });

  it('drains a full inbox in one run, though the sweep throws before it, instead of waking every 50 ms', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const extra: Record<string, unknown> = {};
    const rt = runtime(extra);
    const obj = rt.make();
    const owner = await init(obj);
    for (const id of ['a1', 'a2', 'a3']) await call(obj, 'POST', '/v1/cards', owner, { id, agent: 's1', title: `card ${id}`, text: 'x'.repeat(4_000) });
    // A row whose value does not parse makes every sweep throw, so only the purge that follows it can free room.
    rt.db.prepare("INSERT INTO docs (collection, id, value) VALUES ('messages', 'bad', '{')").run();
    // The inbox is over its limit less the headroom, and its cards are all it may delete.
    extra['STORAGE_LIMIT_BYTES'] = String(Math.floor(bytesOf(rt) / (1 - STORAGE_HEADROOM)) - 1);
    const woken = rt.make();
    const log = logged();
    try {
      const { runs } = await wakeAndRun(woken, rt, t, 60_000, owner);
      assert.ok(runs <= 2, `the inbox woke ${runs} times in a simulated minute to free room`);
      assert.equal((await call(woken, 'GET', '/v1/cards/a1', owner)).status, 404, 'the purge freed the room in the first run, though the sweep threw');
      assert.equal((await call(woken, 'GET', '/v1/cards/a3', owner)).status, 200, 'a card the room did not need stays its 30 days');
      assert.ok(log.lines.some((l) => l['event'] === 'alarm-stage-failed' && l['stage'] === 'sweep'), 'the failed stage is logged');
    } finally { log.restore(); }
  });

  it('deletes the image of an old sent card in the run its 30 days set, with nothing else due', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    const sent = await call(obj, 'POST', '/v1/send', owner, { agent: 'gone', text: 'look', images: [{ src: 'data:image/png;base64,AA==' }] });
    assert.equal(sent.status, 201);
    assert.equal(rt.blobs.size, 1);
    const due = Date.now() + SENT_KEEP_MS;
    await runFor(obj, rt, t, SENT_KEEP_MS - 1);
    assert.deepEqual([rt.blobs.size, rt.alarm()], [1, undefined]);
    await call(obj, 'GET', '/v1/state', owner);
    assert.equal(rt.alarm(), due, 'the sent card sets the alarm');
    await runFor(obj, rt, t, due - Date.now());
    assert.equal(rt.blobs.size, 0);
  });

  it('retries a deadline that stays overdue on a slow clock, and counts the overdue runs', async (t) => {
    const { rt, obj, owner } = await stuckInbox(t);
    t.mock.timers.tick(1_000);
    const log = logged();
    try {
      const { runs } = await wakeAndRun(obj, rt, t, 5 * 60_000, owner);
      assert.ok(runs >= 2 && runs <= 6, `the inbox woke ${runs} times in five simulated minutes for one overdue deadline`);
      const overdue = log.lines.filter((l) => l['event'] === 'alarm-overdue');
      assert.ok(overdue.length >= 1, 'the overdue deadline is logged');
      assert.ok(JSON.stringify(overdue[0]).includes('expiry'), `the log names the kind: ${JSON.stringify(overdue[0])}`);
    } finally { log.restore(); }
  });

  it('keeps a stuck deadline on its slow retry though requests keep arriving, and never arms a past moment', async (t) => {
    const { rt, obj, owner } = await stuckInbox(t);
    const timers = t.mock.timers as unknown as { tick: (ms: number) => void };
    timers.tick(1_000);
    const log = logged();
    try {
      let runs = 0;
      const past: number[] = [];
      // A page that asks for the state every 2 seconds for five minutes, and a platform that fires each alarm that is due.
      for (let i = 0; i < 150; i++) {
        await call(obj, 'GET', '/v1/state', owner);
        const at = rt.alarm();
        if (at !== undefined && at < Date.now()) past.push(Date.now() - at);
        if (at !== undefined && at <= Date.now()) { rt.take(); runs++; await obj.alarm(); }
        timers.tick(2_000);
      }
      assert.deepEqual(past, [], `a request armed the alarm in the past, by ${past.slice(0, 3).join(', ')} ms`);
      assert.ok(runs >= 4 && runs <= 7, `the inbox woke ${runs} times in five minutes of requests for one stuck deadline`);
    } finally { log.restore(); }
  });

  it('keeps a stuck deadline on its retry through hibernation, so a request does not arm it for now', async (t) => {
    const { rt, obj } = await stuckInbox(t);
    const timers = t.mock.timers as unknown as { tick: (ms: number) => void };
    timers.tick(1_000);
    const log = logged();
    try {
      const failed = Date.now();
      await obj.alarm();
      timers.tick(5_000);
      await call(rt.make(), 'GET', '/v1/info');
      assert.ok((rt.alarm() ?? 0) - failed >= 60_000, `the alarm is ${(rt.alarm() ?? 0) - failed} ms after the failed run`);
    } finally { log.restore(); }
  });

  it('arms at once for a new deadline already past, though a retry waits, after hibernation too', async (t) => {
    const { rt, obj } = await stuckInbox(t);
    const timers = t.mock.timers as unknown as { tick: (ms: number) => void };
    timers.tick(1_000);
    const log = logged();
    try {
      await obj.alarm();
      timers.tick(5_000);
      // A socket that never signs in: a deadline of its own, newer than the failed run, and past once 11 seconds went.
      await openSocket(obj, 'agent=s1&instance=i1');
      timers.tick(11_000);
      await call(rt.make(), 'GET', '/v1/info');
      assert.ok((rt.alarm() ?? Infinity) <= Date.now(), `the alarm waits ${(rt.alarm() ?? 0) - Date.now()} ms`);
    } finally { log.restore(); }
  });

  it('tries at once, after an open, what came due while the inbox was locked', async (t) => {
    const { rt, obj, owner } = await stuckInbox(t);
    const timers = t.mock.timers as unknown as { tick: (ms: number) => void };
    const key = randomBytes(32).toString('base64url');
    timers.tick(1_000);
    const log = logged();
    try {
      await obj.alarm();
      rt.db.prepare("DELETE FROM docs WHERE collection = 'messages'").run();
      assert.equal((await call(obj, 'POST', '/v1/key', owner, { key })).status, 204);
      // A socket that never signs in comes due after the failed run, and the locked alarm does not close it.
      await openSocket(obj, 'agent=s1&instance=i1');
      timers.tick(15_000);
      const locked = rt.make();
      await locked.alarm();
      timers.tick(200);
      assert.equal((await call(locked, 'POST', '/v1/key/open', owner, { key })).status, 204);
      assert.ok((rt.alarm() ?? Infinity) <= Date.now() + 1_000, `the alarm waits ${(rt.alarm() ?? 0) - Date.now()} ms`);
    } finally { log.restore(); }
  });

  it('forgets the stored retry once a run leaves nothing stuck', async (t) => {
    const { rt, obj } = await stuckInbox(t);
    const timers = t.mock.timers as unknown as { tick: (ms: number) => void };
    const stored = () => rt.db.prepare("SELECT v FROM seal WHERE k = 'awake-retry'").all().length;
    timers.tick(1_000);
    const log = logged();
    try {
      await obj.alarm();
      assert.equal(stored(), 1);
      rt.db.prepare("DELETE FROM docs WHERE collection = 'messages'").run();
      timers.tick(60_000);
      await rt.make().alarm();
      assert.equal(stored(), 0);
    } finally { log.restore(); }
  });

  it('logs a storm when the platform fires the alarm again and again without time passing', async (t) => {
    // One deadline that stays overdue, so every run has work and none advances the clock: the platform retrying a run.
    const { obj } = await stuckInbox(t);
    const log = logged();
    try {
      for (let i = 0; i < 40; i++) { try { await obj.alarm(); } catch { /* the run still counts */ } }
      assert.ok(log.lines.some((l) => l['event'] === 'alarm-storm'), `a storm is logged: ${JSON.stringify(log.lines.slice(0, 3))}`);
    } finally { log.restore(); }
  });

  it('arms no alarm when nothing waits', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const rt = runtime();
    const obj = rt.make();
    await init(obj);
    await obj.alarm();
    assert.equal(rt.alarm(), undefined);
  });
});
