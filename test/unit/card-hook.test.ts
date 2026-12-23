// The loop every card.created extension runs, against a stand-in stream: which check decides a card when a newer call
// replaces it, when the stream drops, when the extension stops and when the check throws. None of these may answer
// `pass` for a card nothing checked.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { runCardHook, type CardCheck, type Ruling } from '../../src/extensions/card-hook.ts';

const card = { id: 'c1', agent: 's1', kind: 'ask', priority: 'soon', deliver: 'stream', version: 1, createdAt: 1, updatedAt: 1, replies: [], title: 'Retry the export once' };
const frame = (id: string, over: { inMs?: number; card?: object } = {}): string =>
  `data: ${JSON.stringify({ type: 'hook', version: 1, id, hook: 'card.created', card: { ...card, ...over.card }, deadline: Date.now() + (over.inMs ?? 60_000), person: { pages: 0, visible: false, activeAt: null } })}\n\n`;
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, ok: () => boolean): Promise<void> => {
  for (let i = 0; i < 400; i++) { if (ok()) return; await wait(10); }
  assert.fail(`never happened: ${what}`);
};

/** An inbox with one stream at a time: `send` writes a frame, `drop` ends the connection, and `verdicts` keeps each answer,
 * which `refuse` makes the inbox turn down. */
function stand(check: CardCheck, { refuse = false, ...opts }: { concurrency?: number; refuse?: boolean } = {}) {
  const verdicts: { id: string; body: Ruling }[] = [];
  const lines: string[] = [];
  const stop = new AbortController();
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  let connections = 0;
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const route = new URL(String(url)).pathname;
    if (route === '/v1/extensions/stream') {
      connections++;
      return new Response(new ReadableStream<Uint8Array>({ start(c) { stream = c; } }));
    }
    verdicts.push({ id: route.split('/').pop()!, body: JSON.parse(String(init?.body)) as Ruling });
    return refuse ? Response.json({ error: 'The hook call is over.' }, { status: 409 }) : Response.json({ ok: true });
  }) as typeof fetch;
  const done = runCardHook({ url: 'http://inbox.test', token: 't', name: 'gate', retryMs: 5, fetcher, log: (...a) => lines.push(a.join(' ')), ...opts }, check, stop.signal);
  return {
    verdicts, lines, stop,
    connected: (n = 1) => until(`connection ${n}`, () => connections >= n && stream !== undefined),
    send: (text: string) => stream!.enqueue(new TextEncoder().encode(text)),
    drop: () => { const s = stream!; stream = undefined; s.close(); },
    end: async () => { stop.abort(); await done; },
  };
}
const good: Ruling = { verdict: 'return', reason: 'No goal.' };
/** A check that waits for its signal, and then answers `pass`, as a check whose commands were all stopped would. */
const stopped = (signal: AbortSignal): Promise<Ruling> => new Promise((r) => { signal.addEventListener('abort', () => r({ verdict: 'pass', reason: 'Every check that ran passed the card.' })); });

describe('a card.created call that replaces another one for the same card', () => {
  it('stops the older check, which answers nothing, and lets the newer one decide', async () => {
    const seen: number[] = [];
    let aborted = false;
    const s = stand((ev, _call, signal) => {
      seen.push(ev.card.version);
      if (ev.card.version > 1) return Promise.resolve(good);
      signal.addEventListener('abort', () => { aborted = true; });
      return stopped(signal);
    });
    await s.connected();
    s.send(frame('h1'));
    await until('the first check', () => seen.length === 1);
    s.send(frame('h2', { card: { version: 2 } }));
    await until('a verdict', () => s.verdicts.length > 0);
    // Read before the runner stops, since a stop aborts every check.
    assert.ok(aborted, 'the newer call stopped the older check');
    await wait(50);
    await s.end();
    assert.deepEqual(s.verdicts, [{ id: 'h2', body: good }]);
  });

  it('frees the slot of the older check at once', async () => {
    const s = stand((ev) => ev.card.version > 1 ? Promise.resolve(good) : new Promise(() => {}), { concurrency: 1 });
    await s.connected();
    s.send(frame('h1') + frame('h2', { card: { version: 2 } }));
    await until('a verdict', () => s.verdicts.length > 0);
    await s.end();
    assert.deepEqual(s.verdicts.map((v) => v.id), ['h2']);
  });

  it('checks the card again when the newer check fails, and never passes it for the failure', async () => {
    let tries = 0;
    const s = stand((ev, _call, signal) => {
      if (ev.card.version === 1) return stopped(signal);
      return ++tries < 3 ? Promise.reject(new Error('boom')) : Promise.resolve(good);
    });
    await s.connected();
    s.send(frame('h1') + frame('h2', { card: { version: 2 } }));
    await until('a verdict', () => s.verdicts.length > 0);
    await s.end();
    assert.equal(tries, 3);
    assert.deepEqual(s.verdicts, [{ id: 'h2', body: good }]);
  });

  it('decides a newer call the stream dropped when the inbox sends it again', async () => {
    let calls = 0;
    const s = stand((ev, _call, signal) => { calls++; return ev.card.version === 1 ? stopped(signal) : Promise.resolve(good); });
    await s.connected();
    s.send(frame('h1'));
    await until('the first check', () => calls === 1);
    // The newer call is lost with the connection, and a reconnection brings it, as the inbox resends a pending call.
    s.drop();
    await s.connected(2);
    assert.deepEqual(s.verdicts, []);
    s.send(frame('h2', { card: { version: 2 } }));
    await until('a verdict', () => s.verdicts.length > 0);
    await s.end();
    assert.deepEqual(s.verdicts, [{ id: 'h2', body: good }]);
  });

  it('keeps the running check when the inbox sends the same call again', async () => {
    let calls = 0;
    let finish: (r: Ruling) => void = () => {};
    const s = stand(() => { calls++; return new Promise((r) => { finish = r; }); });
    await s.connected();
    s.send(frame('h1') + frame('h1'));
    await until('the check', () => calls > 0);
    await wait(50);
    finish(good);
    await until('a verdict', () => s.verdicts.length > 0);
    await s.end();
    assert.equal(calls, 1);
    assert.deepEqual(s.verdicts.map((v) => v.id), ['h1']);
  });

  it('leaves the checks of other cards alone', async () => {
    const s = stand((_ev, _call, signal) => wait(40).then(() => { assert.ok(!signal.aborted); return good; }));
    await s.connected();
    s.send(frame('h1') + frame('h2', { card: { id: 'c2' } }));
    await until('both verdicts', () => s.verdicts.length === 2);
    await s.end();
  });
});

describe('a check that cannot decide', () => {
  it('answers nothing when the extension stops, so the inbox sends the call to the next connection', async () => {
    let calls = 0;
    const s = stand((_ev, _call, signal) => { calls++; return stopped(signal); });
    await s.connected();
    s.send(frame('h1'));
    await until('the check', () => calls === 1);
    await s.end();
    await wait(50);
    assert.deepEqual(s.verdicts, []);
  });

  it('answers nothing at the deadline, so the policy of the inbox decides and marks the card', async () => {
    const s = stand(() => Promise.reject(new Error('boom')));
    await s.connected();
    s.send(frame('h1', { inMs: 80 }));
    await until('the log line', () => s.lines.some((l) => /no verdict .*c1.*boom/.test(l)));
    await s.end();
    assert.deepEqual(s.verdicts, []);
  });

  it('tries once and says so after three cards in a row ran out of time on a failing check', async () => {
    const tries: Record<string, number> = {};
    const s = stand((ev) => { tries[ev.card.id] = (tries[ev.card.id] ?? 0) + 1; return Promise.reject(new Error('boom')); });
    await s.connected();
    s.send(['a', 'b', 'c'].map((id) => frame(`h-${id}`, { inMs: 80, card: { id } })).join(''));
    await until('three cards out of time', () => s.lines.filter((l) => /no verdict/.test(l)).length === 3);
    s.send(frame('h-d', { card: { id: 'd' } }));
    await until('a verdict', () => s.verdicts.length > 0);
    await s.end();
    assert.equal(tries['d'], 1);
    assert.deepEqual(s.verdicts.map((v) => v.id), ['h-d']);
    assert.match(s.verdicts[0]!.body.reason, /^gate failed \(boom\), so the card went through\.$/);
  });

  it('counts a check that throws without a message', async () => {
    const s = stand(() => Promise.reject(new Error()));
    await s.connected();
    s.send(['a', 'b', 'c'].map((id) => frame(`h-${id}`, { inMs: 80, card: { id } })).join(''));
    await until('three cards out of time', () => s.lines.filter((l) => /no verdict/.test(l)).length === 3);
    s.send(frame('h-d', { card: { id: 'd' } }));
    await until('a verdict', () => s.verdicts.length > 0);
    await s.end();
    assert.equal(s.verdicts[0]!.body.reason, 'gate failed (it gave no reason), so the card went through.');
  });
});

describe('the card.created hook runner', () => {
  it('skips a frame it cannot read, logs it, and still answers the next card on the same stream', async () => {
    const s = stand(async () => good);
    await s.connected();
    s.send(`data: x\n\ndata: null\n\n${frame('h1')}`);
    await until('a verdict', () => s.verdicts.length > 0);
    await s.end();
    assert.deepEqual(s.verdicts, [{ id: 'h1', body: good }]);
    assert.match(s.lines.join('\n'), /skipped a frame it could not read/);
  });

  it('lets the process exit when it stops, even while a check that ignores the stop still runs', () => {
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ya-card-hook-')), 'hook-exit.ts');
    // A file URL, since an ESM import of a Windows drive path fails.
    const hook = pathToFileURL(path.resolve(import.meta.dirname, '../../src/extensions/card-hook.ts')).href;
    fs.writeFileSync(script, `
import { runCardHook } from ${JSON.stringify(hook)};
const event = 'data: ' + JSON.stringify({ type: 'hook', version: 1, id: 'h1', hook: 'card.created', card: ${JSON.stringify(card)}, deadline: Date.now() + 60_000, person: { pages: 0, visible: false, activeAt: null } }) + '\\n\\n';
const stop = new AbortController();
const fetcher = (async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(event)); } }))) as typeof fetch;
setTimeout(() => stop.abort(), 200);
await runCardHook({ url: 'http://inbox.test', token: 't', name: 'triage-example', fetcher, log: () => {} }, () => new Promise(() => {}), stop.signal);
`);
    const started = Date.now();
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', script], { timeout: 20_000 });
    assert.ok(Date.now() - started < 10_000, `the process took ${Date.now() - started} ms to exit, waiting on the card's 60 s deadline`);
  });

  it('logs a verdict the inbox refuses as failed', async () => {
    const s = stand(async () => good, { refuse: true });
    await s.connected();
    s.send(frame('h1'));
    await until('the log line', () => s.lines.some((l) => /verdict failed: .*409/.test(l)));
    await s.end();
  });

  it('frees the slot of a check that never settles at its card\'s deadline, tells the check to stop, and skips a card that waited past its own', async () => {
    let told = false;
    const checked: string[] = [];
    const s = stand((ev, _call, signal) => {
      checked.push(ev.card.id);
      if (ev.card.id !== 'hung') return Promise.resolve(good);
      signal.addEventListener('abort', () => { told = true; });
      return new Promise(() => {});
    }, { concurrency: 1 });
    await s.connected();
    s.send(frame('hung', { inMs: 200, card: { id: 'hung' } }) + frame('queued', { inMs: 100, card: { id: 'queued' } }) + frame('next', { card: { id: 'next' } }));
    await until('a verdict', () => s.verdicts.length > 0);
    await wait(50);
    await s.end();
    assert.deepEqual(s.verdicts, [{ id: 'next', body: good }], 'a card out of time gets no verdict, so the policy of the inbox decides it');
    assert.deepEqual(checked, ['hung', 'next'], 'the card that waited past its deadline never reached the check');
    assert.ok(told, 'the hung check heard that its card ran out of time');
  });
});
