// Measures the CPU time of the hosted inbox's request paths on the largest inputs it accepts, against the 10 ms that the
// Workers Free plan gives each request. It runs the Durable Object's inbox, with its storage adapter on node:sqlite, and
// each path in a fresh process, so the first request pays for compiling the code as it would in a new isolate.
// Run it with `npm run cpu-budget`. It exits with 1 when a case gives no figure or the warm median of a path goes over
// the budget. With --figures-only, which CI passes, only a case that gives no figure makes it exit with 1. The first request
// prints for information only: in Node it also compiles the JavaScript fetch classes, which workerd implements natively.
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { DurableSqlStorage } from '../src/cloudflare/storage.ts';
import { createHandler } from '../src/core/http.ts';
import { Inbox, MAX_CARD_BYTES, PURGE_AFTER_MS, PURGE_BATCH } from '../src/core/inbox.ts';
import { newPinKey, pinKey } from '../src/core/pin.ts';
import { type CardSummary, HOSTED_SHOWN_CARDS } from '../src/core/summary.ts';
import { MemoryBlobs } from '../src/core/storage.ts';
import { dataPoint } from '../src/core/telemetry.ts';

export const BUDGET_MS = 10;
/** Warm runs after the first request, to read the median. */
const RUNS = 15;

/** The Durable Object's SqlStorage, on node:sqlite. */
function durableStorage(): DurableSqlStorage {
  const db = new DatabaseSync(':memory:');
  return new DurableSqlStorage({ exec: (q, ...b) => { const rows = db.prepare(q).all(...(b as never[])) as Record<string, unknown>[]; return { toArray: () => rows }; } });
}

/** The inbox as src/cloudflare/inbox-object.ts builds it, with no storage limit so the setup can fill it. */
async function hosted() {
  const store = durableStorage();
  const inbox = new Inbox(store, Date.now, new MemoryBlobs(), { keepPresence: true, clientChecks: true, usageAlwaysOn: true, shownCardLimit: HOSTED_SHOWN_CARDS });
  const handle = createHandler(inbox, { heartbeatMs: 2000, streams: false, telemetry: { source: 'hosted', destination: 'the operator', blocked: () => undefined } });
  const owner = (await inbox.createToken('owner', 'owner', { pinExempt: true })).secret;
  const agent = (await inbox.createToken('agents', 'agent')).secret;
  const call = (method: string, path: string, token: string, body?: unknown) =>
    handle(new Request(`https://inbox.test${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { inbox, store, call, owner, agent };
}

/** A body that draws whole, with a diagram the draw-fault report names, as large as a card at the limit can hold. */
const BIG_BODY = (() => {
  const lines = ['d = Mermaid("flowchart TD\\n  A --> B")'];
  const names = ['d'];
  // Each statement is about 120 bytes as JSON, and the root lists every name, so stop with room for the root and the other fields.
  for (let i = 0, size = 0; size < MAX_CARD_BYTES - 12_000; i++) {
    const line = `t${i} = TextContent(${JSON.stringify(`Line ${i}: ${'x'.repeat(100)}`)})`;
    lines.push(line);
    names.push(`t${i}`);
    size += JSON.stringify(line).length + `t${i}, `.length;
  }
  return [`root = Card([${names.join(', ')}])`, ...lines].join('\n');
})();

/** A card as large as the inbox takes. */
const maxCard = (id: string) => ({ id, agent: 'budget', title: `Card ${id}`, text: 'Pick one.\n\n```mermaid\nflowchart TD\n  A --> B\n```', body: BIG_BODY });

/** The tag keys and values of the tagged cases are this long, past the 64 characters an inbox starts with. */
const TAG_CHARS = 100;

/** The [[links]] in each card of the largest summaries, which is the most a summary keeps. */
const LINKS = 20;

type Run = { prepare?: () => Promise<void>; run: () => Promise<Response> };
type Path = { name: string; setup: () => Promise<Run> };

const PATHS: Path[] = [
  { name: 'POST /v1/cards, a card at the 256 KB limit', setup: async () => {
    const h = await hosted();
    let n = 0;
    return { run: () => h.call('POST', '/v1/cards', h.agent, maxCard(`c${n++}`)) };
  } },
  { name: 'POST /v1/preview, the same card', setup: async () => {
    const h = await hosted();
    return { run: () => h.call('POST', '/v1/preview', h.agent, { card: maxCard('p') }) };
  } },
  { name: 'POST /v1/cards/<id>/draw-fault, on that card', setup: async () => {
    const h = await hosted();
    let n = 0;
    return {
      // Each report sends a fresh card back, so each run posts one first.
      prepare: async () => { await h.inbox.postCardWithFiles({ token: 'budget', role: 'agent' }, maxCard(`f${++n}`)); },
      run: () => h.call('POST', `/v1/cards/f${n}/draw-fault`, h.owner, { version: 1, renderer: '12.4.0', diagrams: [{ source: 'flowchart TD\n  A --> B', error: 'Parse error' }], body: ['`x` is used but never defined.'] }),
    };
  } },
  { name: 'POST /v1/unlock, a right key', setup: async () => {
    const h = await hosted();
    await h.inbox.pin.setKey(await newPinKey('2468'));
    const s = h.inbox.pin.status();
    const key = await pinKey('2468', s.salt ?? '', s.iterations);
    const link = (await h.inbox.createToken('link', 'owner')).secret;
    return { run: () => h.call('POST', '/v1/unlock', link, { key }) };
  } },
  { name: 'GET /v1/state, 20 MB of cards at the size limit', setup: async () => {
    const h = await hosted();
    for (let i = 0; h.store.bytes() < 20 * 1024 * 1024; i++) await h.inbox.postCardWithFiles({ token: 'budget', role: 'agent' }, maxCard(`s${i}`));
    return { run: () => h.call('GET', '/v1/state', h.owner) };
  } },
  { name: `GET /v1/state, ${HOSTED_SHOWN_CARDS} cards, the most it shows, each with the largest summary`, setup: async () => {
    const h = await hosted();
    h.inbox.setSettings({ maxTagChars: TAG_CHARS });
    const long = (n: number, i: number) => `${i} ${'w'.repeat(n)}`.slice(0, n);
    for (let i = 0; i < HOSTED_SHOWN_CARDS; i++) {
      const links = Array.from({ length: LINKS }, (_, j) => `[[${long(78, i * LINKS + j).replace(' ', '-')}]]`).join(' ');
      h.inbox.postCard({ token: 'budget', role: 'agent' }, {
        id: `m${i}`, agent: `a${i % 50}`, title: long(300, i), text: `${links} ${'x'.repeat(4000)}`, status: long(200, i), from: long(80, i),
        tags: Object.fromEntries(Array.from({ length: 10 }, (_, j) => [long(TAG_CHARS, j), long(TAG_CHARS, i)])), origin: { name: long(200, i), harness: 'claude-code' },
        options: [{ id: 'y', label: 'Yes' }, { id: 'n', label: 'No' }],
      });
    }
    const full = h.store.list<CardSummary>('summaries').filter((c) => c.links?.length === LINKS).length;
    if (full !== HOSTED_SHOWN_CARDS) throw new Error(`${full} of ${HOSTED_SHOWN_CARDS} summaries have their ${LINKS} links`);
    return { run: () => h.call('GET', '/v1/state', h.owner) };
  } },
  { name: `GET /v1/guidance, ${HOSTED_SHOWN_CARDS} tagged cards and ${PURGE_BATCH} cleared inside the window, the most it counts`, setup: async () => {
    const h = await hosted();
    h.inbox.setSettings({ maxTagChars: TAG_CHARS });
    const long = (n: number, i: number) => `${i} ${'w'.repeat(n)}`.slice(0, n);
    const tags = (i: number) => Object.fromEntries(Array.from({ length: 10 }, (_, j) => [long(TAG_CHARS, j), long(TAG_CHARS, i)]));
    // The cleared cards come first: posted after the others, they would be past the most cards the inbox shows.
    for (let i = 0; i < PURGE_BATCH; i++) {
      h.inbox.postCard({ token: 'budget', role: 'agent' }, { id: `c${i}`, agent: 'budget', title: `Card ${i}`, tags: tags(i) });
      await h.inbox.answer(`c${i}`, {});
      h.inbox.archive({ token: 'owner', role: 'owner' });
    }
    for (let i = 0; i < HOSTED_SHOWN_CARDS; i++) h.inbox.postCard({ token: 'budget', role: 'agent' }, { id: `m${i}`, agent: 'budget', title: `Card ${i}`, tags: tags(i) });
    return { run: () => h.call('GET', '/v1/guidance', h.owner) };
  } },
  { name: 'GET /v1/cards/<id>, a card at the 256 KB limit', setup: async () => {
    const h = await hosted();
    await h.inbox.postCardWithFiles({ token: 'budget', role: 'agent' }, maxCard('big'));
    return { run: () => h.call('GET', '/v1/cards/big', h.owner) };
  } },
  { name: `one purge pass, ${PURGE_BATCH} of 20 MB of cleared cards past their 30 days`, setup: async () => {
    let now = Date.UTC(2026, 9, 1);
    const store = durableStorage();
    const inbox = new Inbox(store, () => now, new MemoryBlobs(), { keepPresence: true, clientChecks: true, usageAlwaysOn: true, storageLimitBytes: 20 * 1024 * 1024 });
    inbox.postCard({ token: 'budget', role: 'agent' }, { id: 'p', agent: 'budget', title: 'Card', text: 'x'.repeat(500) });
    await inbox.answer('p', {});
    inbox.archive({ token: 'owner', role: 'owner' });
    const card = inbox.getCard('p');
    const answer = inbox.cardDetail('p').answer;
    // Small cards make the most rows in 20 MB, and the purge reads every row. Copies of one cleared card fill the
    // storage faster than posting each, whose cost grows with the cards already there.
    for (let i = 0; store.bytes() < 20 * 1024 * 1024; i++) {
      store.put('cards', `p${i}`, { ...card, id: `p${i}`, title: `Card ${i}` });
      store.put('answers', `p${i}`, { ...answer, card: `p${i}` });
      store.put('cleared', `p${i}`, { id: `p${i}`, archivedAt: card.archivedAt });
      store.index(`p${i}`, `Card ${i} ${card.text}`);
    }
    now += PURGE_AFTER_MS;
    // What InboxObject.alarm does after its sweep.
    return { run: async () => { await inbox.purge(); return new Response(null, { status: 204 }); } };
  } },
  { name: 'GET /v1/telemetry', setup: async () => {
    const h = await hosted();
    return { run: () => h.call('GET', '/v1/telemetry', h.owner) };
  } },
  { name: 'the daily usage report, a week of days with 1,000 distinct keys each', setup: async () => {
    let day = Date.UTC(2026, 9, 1);
    const store = durableStorage();
    const inbox = new Inbox(store, () => day, new MemoryBlobs(), { keepPresence: true, clientChecks: true, usageAlwaysOn: true });
    for (let d = 0; d < 7; d++, day += 86_400_000) {
      for (let i = 0; i < 1000; i++) { inbox.usage.saw('agents', `agent-${d}-${i}`); inbox.usage.saw('tokens', `token-${d}-${i}`); inbox.usage.saw('instances', `inst-${d}-${i}`); inbox.usage.saw('pages', `page-${d}-${i}`); }
      inbox.usage.record('cards');
    }
    // A run reports the week and forgets it, so each run starts from the record as the fill left it: the last day still
    // holds its keys, which the first request after that day turns into counts.
    const week = store.get<{ today?: { sets: Record<string, string[]> } }>('meta', 'telemetry');
    const keys = Object.values(week?.today?.sets ?? {}).map((k) => k.length);
    if (keys.join() !== '1000,1000,1000,1000') throw new Error(`the last day holds [${keys}] distinct keys, where each of its 4 sets takes 1000`);
    // What InboxObject.sendUsage does at the next request after the days end.
    return { prepare: async () => { store.put('meta', 'telemetry', structuredClone(week)); }, run: async () => {
      const due = inbox.usage.due();
      if (due.length !== 7) throw new Error(`${due.length} days wait to be reported, where a week is 7`);
      for (const d of due) { dataPoint(inbox.usage.report(d, 'hosted')); inbox.usage.done(d.day); }
      return new Response(null, { status: 204 });
    } };
  } },
];

/** CPU milliseconds of this process, every thread, across one request. */
async function cpu(run: () => Promise<Response>): Promise<number> {
  const start = process.cpuUsage();
  const res = await run();
  const body = await res.arrayBuffer();
  const d = process.cpuUsage(start);
  if (res.status >= 400) throw new Error(`the request answered ${res.status}: ${new TextDecoder().decode(body)}`);
  return (d.user + d.system) / 1000;
}

/** One path in this process: the first request, then the median of the warm ones. */
async function measure(path: Path): Promise<{ first: number; median: number }> {
  const { prepare, run } = await path.setup().catch((e: unknown) => { throw new Error(`the setup failed: ${e instanceof Error ? e.message : String(e)}`); });
  const once = async () => { await prepare?.(); return cpu(run); };
  const first = await once();
  const warm: number[] = [];
  for (let i = 0; i < RUNS; i++) warm.push(await once());
  warm.sort((a, b) => a - b);
  return { first, median: warm[Math.floor(warm.length / 2)] ?? 0 };
}

/** CI runs the script to see that every case still gives a figure. A shared runner's CPU time says little about the budget. */
const figuresOnly = process.argv[2] === '--figures-only';

if (process.argv[2] !== undefined && !figuresOnly) {
  // The reason goes on a line of its own, so the parent can put it beside the case's name.
  const result = await measure(PATHS[Number(process.argv[2])]!).catch((e: unknown) => { process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`); process.exit(1); });
  process.stdout.write(JSON.stringify(result));
} else {
  let over = false;
  let failed = false;
  console.log(`CPU time per request, budget ${BUDGET_MS} ms (Workers Free plan). First request in a fresh process, then the warm median of ${RUNS}.`);
  for (const [i, path] of PATHS.entries()) {
    const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', import.meta.filename, String(i)], { encoding: 'utf8' });
    if (child.status !== 0) { console.log(`${path.name}: failed: ${child.stderr?.trim() || child.error?.message || `the process ended with ${child.signal ?? child.status}`}`); failed = true; continue; }
    const { first, median } = JSON.parse(child.stdout) as { first: number; median: number };
    const fits = median <= BUDGET_MS;
    over ||= !fits;
    console.log(`${fits ? 'fits' : 'OVER'}  ${median.toFixed(2).padStart(7)} ms warm  ${first.toFixed(2).padStart(7)} ms first  ${path.name}`);
  }
  process.exitCode = failed || (over && !figuresOnly) ? 1 : 0;
}
