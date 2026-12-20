// The runner of #534 against an in-memory inbox that locks after ten idle seconds on a fake clock.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HOSTED_SHOWN_CARDS } from '../../src/core/summary.ts';
import { CARDS } from '../../scripts/measure-sealed-lib.ts';
import { createInbox, measure, seed, type Deps, type Options } from '../../scripts/measure-sealed-run.ts';

const KEY = 'K'.repeat(43);
const INVITE = 'i'.repeat(32);

/** An inbox on a clock the test moves: it forgets the key ten seconds after its last request, as the platform's eviction does. */
function world(opts: { evicts?: boolean; cap?: number } = {}) {
  let clock = 0;
  const log: string[] = [];
  const seen: { method: string; path: string; id: string | null; auth: string | null; body: string; at: number }[] = [];
  const inboxes = new Map<string, { sealed: boolean; open: boolean; last: number; cards: Set<string>; answered: Set<string> }>();
  const json = (status: number, body?: unknown): Response => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : '';
    seen.push({ method, path: url.pathname, id: headers.get('x-measure-id'), auth: headers.get('authorization'), body, at: clock });
    if (url.pathname === '/new') {
      const id = `${inboxes.size}`.padStart(32, '0');
      inboxes.set(id, { sealed: false, open: true, last: clock, cards: new Set(), answered: new Set() });
      return json(201, { url: `https://staging.example/i/${id}/`, login: `https://staging.example/i/${id}/#token=owner-${id}` });
    }
    const m = /^\/i\/(\d{32})\/(v1\/.*)$/.exec(url.pathname)!;
    const box = inboxes.get(m[1]!)!;
    if (opts.evicts !== false && box.sealed && clock - box.last > 10000) box.open = false;
    box.last = clock;
    const route = `${method} /${m[2]!.split('?')[0]}`;
    if (route === 'GET /v1/info') return json(200, { sealed: box.sealed, locked: box.sealed && !box.open });
    if (route === 'POST /v1/key') { box.sealed = true; box.open = true; return json(204); }
    if (route === 'POST /v1/key/open') { if (JSON.parse(body).key !== KEY) return json(403); box.open = true; return json(204); }
    if (box.sealed && !box.open) return json(428, { need: 'key' });
    if (route === 'POST /v1/cards') {
      const id = JSON.parse(body).id;
      // A hosted inbox shows at most `cap` cards and refuses the next one, as src/core/inbox.ts does with a 507.
      if (opts.cap !== undefined && !box.cards.has(id) && box.cards.size >= opts.cap) return json(507, { error: 'the inbox shows its most cards' });
      box.cards.add(id);
      return json(201, {});
    }
    if (/^POST \/v1\/cards\/[^/]+\/answer$/.test(route)) { box.answered.add(m[2]!); return json(200, {}); }
    if (route === 'GET /v1/state' || route === 'GET /v1/search') return json(200, {});
    return json(404);
  }) as typeof fetch;
  const deps: Deps = { fetch: fetchFake, sleep: async (ms) => { clock += ms; }, now: () => clock, log: (l) => log.push(l) };
  return { deps, log, seen, inboxes };
}
const options: Options = { base: 'https://staging.example', invite: INVITE, key: KEY, cards: 40, reps: 2, idleMs: 12000 };

describe('seeding', () => {
  it('posts every card and answers every other one', async () => {
    const w = world();
    const inbox = await createInbox(w.deps, options, 'plain');
    await seed(inbox, w.deps, 40);
    const box = [...w.inboxes.values()][0]!;
    assert.equal(box.cards.size, 40);
    assert.equal(box.answered.size, 20);
  });
});

describe('measuring at the hosted card ceiling', () => {
  it('seeds and posts the measured cards without one answer of 507 from an inbox that shows at most HOSTED_SHOWN_CARDS', async () => {
    const w = world({ cap: HOSTED_SHOWN_CARDS });
    const opts: Options = { base: 'https://staging.example', invite: INVITE, key: KEY, idleMs: 12000 };
    const sealed = await createInbox(w.deps, opts, 'sealed');
    await seed(sealed, w.deps, CARDS);
    assert.equal((await sealed.call('POST', '/v1/key', { key: KEY })).status, 204);
    await measure(sealed, w.deps, opts, true);
    const refused = [...sealed.ids.values()].filter((x) => x.status >= 300);
    assert.deepEqual(refused, []);
    assert.equal([...w.inboxes.values()][0]!.cards.size, HOSTED_SHOWN_CARDS, 'the last measured post fills the inbox to its ceiling');
  });
});

describe('the ids an inbox sent', () => {
  it('hold every request of the job, the opens before each sealed operation included, so the socket judge can leave them out', async () => {
    const w = world();
    const sealed = await createInbox(w.deps, options, 'sealed');
    await seed(sealed, w.deps, 6);
    assert.equal((await sealed.call('POST', '/v1/key', { key: KEY })).status, 204);
    await measure(sealed, w.deps, options, true);
    const ids = w.seen.filter((r) => r.id !== null).map((r) => r.id!);
    assert.ok(ids.some((id) => /^sealed-open-state-\d$/.test(id)), 'the run sent an open named for its operation');
    for (const id of ids) assert.ok(sealed.sent.has(id), `${id} is among the ids the inbox sent`);
  });
});

describe('measuring a sealed inbox', () => {
  async function run() {
    const w = world();
    const sealed = await createInbox(w.deps, options, 'sealed');
    await seed(sealed, w.deps, 40);
    assert.equal((await sealed.call('POST', '/v1/key', { key: KEY })).status, 204);
    await measure(sealed, w.deps, options, true);
    return { w, sealed };
  }
  it('times each operation the stated number of times, and each request after a lock sees the platform answer, never a 428', async () => {
    const { sealed } = await run();
    const samples = [...sealed.ids.values()];
    for (const op of ['open', 'state', 'post', 'answer', 'search']) assert.equal(samples.filter((s) => s.op === op).length, 2, op);
    assert.ok(samples.every((s) => s.status < 300), JSON.stringify(samples.filter((s) => s.status >= 300)));
  });
  it('names the open before each sealed operation, so its CPU counts with the operation', async () => {
    const { sealed, w } = await run();
    const withOpen = [...sealed.ids.values()].filter((x) => x.op !== 'open');
    assert.ok(withOpen.length > 0 && withOpen.every((x) => x.openRequest), 'each sealed operation names its open');
    for (const [id, x] of [...sealed.ids.entries()].filter(([, v]) => v.op !== 'open')) {
      const open = w.seen.findIndex((r) => r.id === x.openRequest);
      const timed = w.seen.findIndex((r) => r.id === id);
      assert.ok(open >= 0 && w.seen[open]!.method === 'POST' && w.seen[open]!.path.endsWith('/v1/key/open'), `${x.op}: the named request is an open`);
      assert.ok(timed > open, `${x.op}: the open comes before the timed request`);
    }
    assert.ok([...sealed.ids.values()].filter((x) => x.op === 'open').every((x) => !x.openRequest));
  });
  it('sends the owner token of its inbox with every request except the one that makes it', async () => {
    const { w } = await run();
    const calls = w.seen.filter((r) => r.path !== '/new');
    assert.ok(calls.length > 0);
    for (const r of calls) assert.equal(r.auth, `Bearer owner-${/^\/i\/(\d{32})\//.exec(r.path)![1]}`, `${r.method} ${r.path}`);
  });
  it('sends each measured request with an id of its own', async () => {
    const { w } = await run();
    // The call that creates the inbox is the only one without an id.
    const calls = w.seen.filter((r) => r.path !== '/new');
    assert.ok(calls.length > 0);
    assert.ok(calls.every((r) => r.id), 'every request carries an id');
    assert.equal(new Set(calls.map((r) => r.id)).size, calls.length);
  });
  it('proves the lock with GET /v1/info before it times a request', async () => {
    const { w } = await run();
    const timed = w.seen.findIndex((r) => r.path.endsWith('/v1/state'));
    assert.ok(timed > 0, 'a state request was timed');
    const proof = w.seen.slice(0, timed).filter((r) => r.path.endsWith('/v1/info')).at(-1);
    assert.ok(proof, 'the lock was proved before the first timed request');
    // The proof woke the object, so the runner waits the idle time again before it times anything.
    const open = w.seen.slice(0, timed).filter((r) => r.path.endsWith('/v1/key/open')).at(-1)!;
    assert.ok(open.at - proof.at >= options.idleMs!, `the open came ${open.at - proof.at} ms after the proof`);
  });
  it('waits the idle time before every sealed request, the timed opens included, not only the first', async () => {
    const { w, sealed } = await run();
    let operations = 0;
    let opens = 0;
    for (const [id, x] of sealed.ids) {
      // An operation waits before the open that precedes it. A timed open is itself the first request after the lock.
      const first = x.openRequest ? w.seen.findIndex((r) => r.id === x.openRequest) : w.seen.findIndex((r) => r.id === id);
      const timed = w.seen.findIndex((r) => r.id === id);
      const proof = w.seen.slice(0, first).filter((r) => r.path.endsWith('/v1/info')).at(-1);
      assert.ok(proof && first > 0 && timed >= first, `${x.op} ${x.rep}: a proof, then the first request`);
      assert.ok(w.seen[first]!.at - proof.at >= options.idleMs!, `${x.op} ${x.rep}: the first request came ${w.seen[first]!.at - proof.at} ms after its proof`);
      if (x.openRequest) operations++; else opens++;
    }
    assert.ok(operations >= 6 && opens >= 2, `${operations} operations and ${opens} opens were checked`);
  });
  it('fails closed when the inbox never says it is locked', async () => {
    const w = world({ evicts: false });
    const sealed = await createInbox(w.deps, options, 'sealed');
    await sealed.call('POST', '/v1/key', { key: KEY });
    await assert.rejects(measure(sealed, w.deps, options, true), /never said "locked": true/);
  });
  it('writes the key and the tokens into no log line', async () => {
    const { w } = await run();
    const text = w.log.join('\n');
    assert.ok(!text.includes(KEY) && !text.includes(INVITE) && !/owner-0/.test(text));
  });
});

describe('measuring an inbox that is not sealed', () => {
  it('times the four operations that need no key, and never sends a key', async () => {
    const w = world();
    const plain = await createInbox(w.deps, options, 'plain');
    await seed(plain, w.deps, 40);
    await measure(plain, w.deps, options, false);
    const samples = [...plain.ids.values()];
    assert.deepEqual([...new Set(samples.map((s) => s.op))], ['state', 'post', 'answer', 'search']);
    for (const op of ['state', 'post', 'answer', 'search']) assert.equal(samples.filter((s) => s.op === op).length, 2, op);
    assert.ok(samples.every((s) => s.status < 300), JSON.stringify(samples.filter((s) => s.status >= 300)));
    assert.ok(!w.seen.some((r) => r.path.includes('/v1/key')));
  });
});
