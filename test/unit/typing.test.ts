// The carrier's journal rule, the built-in machine client of your own inbox, and how approvals reach a carrier.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { describeAnswer } from '../../src/client.ts';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { APPROVAL_MAX_MS } from '../../src/core/approval-payload.ts';
import { carrier, memoryJournal, requestId, type TypeRequest } from '../../src/core/typing.ts';
import type { ApprovalResult } from '../../src/core/types.ts';
import { herdrTyper } from '../../src/integrations/herdr/approve.ts';
import { builtinTyping, fileJournal } from '../../src/node/typing.ts';
// @ts-expect-error The page's module is plain JavaScript.
import { approvalResult } from '../../web/answers.js';
import { agent, owner } from './fixture.ts';
import { typing } from './typing-fixture.ts';

const request: TypeRequest = { id: 'c1@1#0/k1', card: 'c1', version: 1, index: 0, pane: 'w6P:p2', text: 'Yes, push it.' };
const approval = { pane: 'w6P:p2', text: 'Yes, push it.' };

/** A herdr that shows `box` in the pane's input box and records each call. */
function herdr(box: string, calls: string[][] = [], prompt: () => void = () => {}) {
  return async (...args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === 'pane' && args[1] === 'get') return JSON.stringify({ result: { pane: { agent: 'claude' } } });
    if (args[0] === 'pane' && args[1] === 'read') return `──────\r\n❯ ${box}\r\n──────`;
    if (args[0] === 'agent') prompt();
    return '{}';
  };
}
const prompts = (calls: string[][]) => calls.filter((c) => c[0] === 'agent').length;

/** A clock a test moves, so an entry ages without waiting for one. */
function clock(at: number) {
  let now = at;
  return { now: () => now, set: (to: number) => { now = to; } };
}
/** The lines the journal file holds, as a reader would find them. */
const lines = (file: string): unknown[] => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));

describe('a carrier and its journal', () => {
  it('writes started before it types and sent after, and never types a sent id again', async () => {
    const journal = memoryJournal();
    const calls: string[][] = [];
    const seen: (string | undefined)[] = [];
    const c = carrier(herdrTyper(herdr('', calls, () => seen.push(journal.read(request.id)?.state))), journal, () => 7);
    assert.deepEqual(await c.type(request), { type: 'type-sent', id: request.id, at: 7 });
    assert.deepEqual(seen, ['started']);
    assert.equal(journal.read(request.id)?.state, 'sent');
    assert.deepEqual(await c.type(request), { type: 'type-sent', id: request.id, at: 7 });
    assert.equal(prompts(calls), 1);
  });

  it('reports an id it started and never finished as uncertain, and does not type it', async () => {
    const journal = memoryJournal();
    journal.write(request.id, 'started', 5);
    const calls: string[][] = [];
    const out = await carrier(herdrTyper(herdr('', calls)), journal).type(request);
    assert.equal(out.type, 'type-failed');
    assert.equal(out.type === 'type-failed' && out.reason, 'uncertain');
    assert.match(out.type === 'type-failed' ? out.detail : '', /may have been typed.*check the pane/);
    assert.equal(prompts(calls), 0);
  });

  it('reports a prompt that failed as uncertain, since the text may have reached the pane', async () => {
    const journal = memoryJournal();
    const c = carrier(herdrTyper(herdr('', [], () => { throw new Error('timed out'); })), journal);
    const out = await c.type(request);
    assert.equal(out.type === 'type-failed' && out.reason, 'uncertain');
    assert.equal(journal.read(request.id)?.state, 'started');
  });

  it('reports busy for a box that holds any text, even the sentence itself, and may try that id again', async () => {
    const journal = memoryJournal();
    const calls: string[][] = [];
    const busy = await carrier(herdrTyper(herdr(request.text, calls), { pause: async () => {} }), journal).type(request);
    assert.equal(busy.type === 'type-failed' && busy.reason, 'busy');
    assert.equal(prompts(calls), 0);
    assert.equal(journal.read(request.id), undefined);
    assert.equal((await carrier(herdrTyper(herdr('', calls)), journal).type(request)).type, 'type-sent');
  });

  it('names why it could not start: no-pane, wrong-harness or error', async () => {
    const reason = async (run: (...args: string[]) => Promise<string>) => {
      const out = await carrier(herdrTyper(run), memoryJournal()).type(request);
      return out.type === 'type-failed' ? out.reason : out.type;
    };
    assert.equal(await reason(async () => { throw new Error('pane not found'); }), 'no-pane');
    assert.equal(await reason(async (...a) => (a[1] === 'get' ? '{"result":{"pane":{}}}' : 'a shell prompt $')), 'wrong-harness');
    assert.equal(await reason(async (...a) => { if (a[1] === 'get') return '{"result":{"pane":{}}}'; throw new Error('read failed'); }), 'error');
  });

  it('types once for two requests of one id that run at the same time', async () => {
    const calls: string[][] = [];
    const c = carrier(herdrTyper(herdr('', calls)), memoryJournal());
    const [a, b] = await Promise.all([c.type(request), c.type(request)]);
    assert.deepEqual([a.type, b.type], ['type-sent', 'type-sent']);
    assert.equal(prompts(calls), 1);
  });

  it('skips a line of the journal file that is JSON and not an entry', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ya-typed-')), 'typed.jsonl');
    fs.writeFileSync(file, ['123', 'null', '"a string"', '{}', '{"id":7,"state":"sent","at":1}', '{"id":"c1@1#0/x","state":"gone","at":1}', '{"id":"c1@1#0/a","state":"sent","at":2}', ''].join('\n'));
    const journal = fileJournal(file, () => 10);
    assert.equal(journal.find('a')?.at, 2);
    assert.equal(journal.find('nobody'), undefined);
    assert.equal(journal.read('c1@1#0/x'), undefined);
  });

  it('keeps its journal in a file only its user reads, across restarts', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ya-typed-')), 'typed.jsonl');
    const now = () => 10;
    const first = fileJournal(file, now);
    first.write('c1@1#0/a', 'started', 1);
    first.write('c1@1#0/a', 'sent', 2);
    first.write('c1@1#1/b', 'started', 3);
    fs.appendFileSync(file, '{"id":"torn');
    const again = fileJournal(file, now);
    assert.deepEqual(again.read('c1@1#0/a'), { id: 'c1@1#0/a', state: 'sent', at: 2 });
    assert.equal(again.find('b')?.state, 'started');
    assert.equal(again.find('nobody'), undefined);
    again.write('c1@1#2/c', 'started', 4);
    assert.equal(fileJournal(file, now).read('c1@1#2/c')?.at, 4, 'a torn line does not swallow the next one');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('keeps the last line for one id when it writes, and leaves the other lines alone', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ya-typed-')), 'typed.jsonl');
    const time = clock(1_000_000);
    const journal = fileJournal(file, time.now);
    journal.write('c1@1#0/a', 'started', time.now());
    journal.write('c1@1#0/a', 'sent', time.now() + 1_000);
    journal.write('c1@1#1/b', 'started', time.now() + 2_000);
    assert.deepEqual(lines(file), [
      { id: 'c1@1#0/a', state: 'sent', at: 1_001_000 },
      { id: 'c1@1#1/b', state: 'started', at: 1_002_000 },
    ], 'one line for the id, and it is the last one');
    assert.equal(journal.find('a')?.state, 'sent', 'a retry still finds what it needs');
  });

  it('sweeps the journal through the client a carrier builds, so a start can call it', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ya-typed-')), 'typed.jsonl');
    const time = clock(2_000);
    const journal = fileJournal(file, time.now);
    journal.write('c1@1#0/settled', 'sent', time.now());
    time.set(2_000 + APPROVAL_MAX_MS + 1);
    carrier(herdrTyper(herdr('', [])), journal).prune?.(new Set(), APPROVAL_MAX_MS);
    assert.deepEqual(lines(file), [], 'the settled line past the life is gone');
  });

  it('drops a settled line past the longest claim life when it prunes, and keeps a recent one', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ya-typed-')), 'typed.jsonl');
    const time = clock(1_000_000);
    const journal = fileJournal(file, time.now);
    journal.write('c1@1#0/a', 'sent', time.now());
    journal.write('c1@1#1/b', 'sent', time.now() + 30_000);
    journal.write('c1@1#2/c', 'sent', time.now() + 60_000);
    // The inbox settles every claim before it prunes, and the clock has moved past the life of the first two lines.
    time.set(1_060_000 + APPROVAL_MAX_MS);
    journal.prune(new Set(), APPROVAL_MAX_MS);
    assert.deepEqual(lines(file), [{ id: 'c1@1#2/c', state: 'sent', at: 1_060_000 }], 'the settled lines past the life go, and the recent one stays');
    assert.equal(journal.find('a'), undefined, 'no line of a settled claim past its life is left');
    assert.equal(journal.find('c')?.state, 'sent', 'a line inside the life keeps the outcome it recorded');
  });
});

describe('the built-in machine client', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-client-'));
  const client = builtinTyping({ home, host: 'vandenberg.local', machine: () => 'a'.repeat(32) });

  it('lets the machine key decide when a card carries one, whatever the host is called', () => {
    assert.ok(client.serves({ host: 'renamed-since', machine: 'a'.repeat(32) }));
    assert.ok(!client.serves({ host: 'vandenberg', machine: 'b'.repeat(32) }), 'a short host name repeats, and so does a pane id');
    assert.ok(!client.serves({ machine: 'b'.repeat(32) }));
    assert.ok(!client.serves({ host: 'hawthorne', machine: 'b'.repeat(32) }));
  });

  it('falls back to the host name for a card without a key, and takes a card with neither as its own', () => {
    assert.ok(client.serves({ host: 'Vandenberg' }));
    assert.ok(!client.serves({ host: 'hawthorne' }));
    assert.ok(client.serves(undefined));
    assert.ok(client.serves({}));
  });

  it('refuses at the post a card whose host matches and whose key does not', () => {
    const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { typing: client });
    const post = () => inbox.postCard(agent, { agent: 's1', title: 'Push?', approvals: [approval], origin: { host: 'vandenberg', machine: 'b'.repeat(32) } });
    assert.throws(post, (e: Error & { status?: number }) => e.status === 400 && /w6P:p2 on vandenberg/.test(e.message) && /copy/.test(e.message));
  });
});

describe('approvals reach a carrier', () => {
  const post = (inbox: Inbox, host?: string) => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval], ...(host ? { origin: { host } } : {}) });
  const answer = (inbox: Inbox) => inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
  const result = (inbox: Inbox) => inbox.cardDetail('c1').answer?.approvalResults?.[0] as ApprovalResult & Record<string, unknown>;
  const make = (client: ReturnType<typeof typing>, store = new MemoryStorage(), now = Date.now) => new Inbox(store, now, new MemoryBlobs(), { typing: client });

  it('refuses a card from a machine no client serves, naming the host, the pane and the copy step', () => {
    const inbox = make(typing({ serves: (o) => o?.host !== 'hawthorne' }));
    assert.throws(() => post(inbox, 'hawthorne'), (e: Error & { status?: number }) => e.status === 400 && /w6P:p2 on hawthorne/.test(e.message) && /copy/.test(e.message));
    assert.doesNotThrow(() => post(inbox, 'vandenberg'));
  });

  it('asks the carrier with the card, the version, the index and the claim in the id', async () => {
    const asked: TypeRequest[] = [];
    const inbox = make(typing({ type: async (r) => { asked.push(r); return { type: 'type-sent', id: r.id, at: 99 }; } }));
    post(inbox);
    await answer(inbox);
    const [r] = asked;
    assert.match(r!.id, /^c1@1#0\/[\w-]+$/);
    assert.deepEqual({ ...r, id: '' }, { id: '', card: 'c1', version: 1, index: 0, pane: approval.pane, text: approval.text });
  });

  it('records when the person approved apart from when the carrier typed', async () => {
    const inbox = make(typing({ type: async (r) => ({ type: 'type-sent', id: r.id, at: 5000 }) }), new MemoryStorage(), () => 1000);
    post(inbox);
    await answer(inbox);
    assert.deepEqual(result(inbox), { approvedAt: 1000, sentAt: 5000, version: 1 });
  });

  it('tells the agent an uncertain send apart from a refused one', async () => {
    const inbox = make(typing({ type: async (r) => ({ type: 'type-failed', id: r.id, reason: 'uncertain', detail: 'it may have been typed: check the pane' }) }));
    post(inbox);
    const saved = await answer(inbox);
    assert.equal(result(inbox)['reason'], 'uncertain');
    const line = describeAnswer(inbox.getCard('c1'), saved);
    assert.match(line, /approved, and it may or may not have been typed, so check the pane\./);
    assert.doesNotMatch(line, /not sent/, 'a send that may have happened is not reported as one that did not');
  });

  describe('a claim left by an inbox that stopped', () => {
    async function stopped(journalled: 'started' | 'sent' | undefined) {
      const store = new MemoryStorage();
      let id = '';
      // The first inbox never hears an outcome, as one that stopped mid-send.
      const first = make(typing({ type: (r) => { id = r.id; return new Promise(() => {}); } }), store, () => 1000);
      post(first);
      void answer(first);
      await new Promise((r) => setImmediate(r));
      const journal = memoryJournal();
      if (journalled) journal.write(id, journalled, 2000);
      const calls: string[][] = [];
      const next = make({ serves: () => true, ...carrier(herdrTyper(herdr('', calls)), journal) }, store, () => 3000);
      next.recoverActs();
      assert.equal(prompts(calls), 0, 'recovery types nothing');
      return { next, result: result(next) };
    }

    it('is sent when the journal says sent', async () => {
      assert.deepEqual((await stopped('sent')).result, { approvedAt: 1000, sentAt: 2000, version: 1 });
    });

    it('is uncertain when the journal says only started', async () => {
      assert.equal((await stopped('started')).result['reason'], 'uncertain');
    });

    it('is uncertain for a claim stored before the carrier kept a journal, which may already be typed', () => {
      const store = new MemoryStorage();
      const inbox = make({ serves: () => true, ...carrier(herdrTyper(herdr('', [])), memoryJournal()) }, store);
      post(inbox);
      // As the version before this one stored it: a claim with no time of approval.
      store.put('answers', 'c1', { card: 'c1', version: 1, values: { approval_0: true }, comment: '', delivery: 'default', savedAt: 1, deliveredAt: null, readAt: null, forcedAt: null, previous: [], approvalResults: [{ sendingAt: 5, claim: 'old', version: 1 }] });
      inbox.recoverActs();
      assert.equal(result(inbox)['reason'], 'uncertain');
      assert.match(String(result(inbox)['error']), /may have been typed/);
    });

    it('was not typed when the journal never heard of it, so the person can approve again', async () => {
      const { next, result: r } = await stopped(undefined);
      assert.equal(r['reason'], 'error');
      assert.match(String(r['error']), /stopped before/);
      await next.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
      assert.ok('sentAt' in result(next)!);
    });

    it('keeps the line of a claim no start settled, however old, and drops a settled one', () => {
      const store = new MemoryStorage();
      // The card went, so recovery has nothing to settle this claim against, and it stays on its way. Its result names
      // version 2, as a revision re-stamps a live claim, while the send wrote its line under version 1: the sweep goes by
      // the claim, not by the whole id.
      store.put('answers', 'gone', { card: 'gone', version: 2, values: {}, comment: '', delivery: 'default', savedAt: 1, deliveredAt: null, readAt: null, forcedAt: null, previous: [], approvalResults: [{ approvedAt: 1_000, sendingAt: 1_000, claim: 'k', version: 2 }] });
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ya-typed-')), 'typed.jsonl');
      const time = clock(2_000);
      const journal = fileJournal(file, time.now);
      const live = requestId('gone', 1, 0, 'k');
      journal.write(live, 'started', time.now());
      journal.write(requestId('c1', 1, 0, 'settled'), 'sent', time.now());
      time.set(2_000 + APPROVAL_MAX_MS + 1);
      const inbox = make({ serves: () => true, ...carrier(herdrTyper(herdr('', [])), journal) }, store, time.now);
      inbox.recoverActs();
      journal.prune(inbox.sendingClaims(), APPROVAL_MAX_MS);
      assert.deepEqual(lines(file), [{ id: live, state: 'started', at: 2_000 }], 'the claim no start settled keeps its line, and the settled one goes');
      assert.equal(journal.find('k')?.state, 'started', 'a later start still reads it');
    });

    it('settles a crash inside the send window after more than the claim life as uncertain, since its line stays', async () => {
      const store = new MemoryStorage();
      let id = '';
      const first = make(typing({ type: (r) => { id = r.id; return new Promise(() => {}); } }), store, () => 1000);
      post(first);
      void answer(first);
      await new Promise((r) => setImmediate(r));
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ya-typed-')), 'typed.jsonl');
      const time = clock(2_000);
      const journal = fileJournal(file, time.now);
      journal.write(id, 'started', time.now());
      // The next start comes more than the longest claim life later. Nothing settled the claim while the inbox was down,
      // so the sweep has not touched its line.
      time.set(2_000 + APPROVAL_MAX_MS + 1);
      const reopened = fileJournal(file, time.now);
      const next = make({ serves: () => true, ...carrier(herdrTyper(herdr('', [])), reopened) }, store, time.now);
      next.recoverActs();
      assert.equal(result(next)['reason'], 'uncertain', 'the line says the sentence may be in the pane, not that it never was');
      // The claim is settled now, so the sweep drops its old line.
      reopened.prune(next.sendingClaims(), APPROVAL_MAX_MS);
      assert.equal(reopened.find(id.slice(id.lastIndexOf('/') + 1)), undefined);
    });
  });

  it('says on the page to check the pane after an uncertain send, not that nothing was sent', () => {
    assert.equal(approvalResult(approval, { error: 'it may have been typed', reason: 'uncertain' }), 'Maybe sent to w6P:p2: it may have been typed');
  });

  it('builds a request id from all four parts', () => {
    assert.equal(requestId('c1', 2, 1, 'k'), 'c1@2#1/k');
  });
});
