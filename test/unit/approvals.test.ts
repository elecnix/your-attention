import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHandler } from '../../src/core/http.ts';
import { describeAnswer } from '../../src/client.ts';
import { Inbox, type TypingClient } from '../../src/core/inbox.ts';
import { carrier, memoryJournal, type TypeFailure } from '../../src/core/typing.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { AgentEvent, Answer } from '../../src/core/types.ts';
import { boxState, herdrTyper } from '../../src/integrations/herdr/approve.ts';
import { agent, owner, postAs } from './fixture.ts';
import { sending, typing } from './typing-fixture.ts';

/** A client that records each send, or fails a check with `fail` when it is set. */
function stub(fail?: string, reason: TypeFailure = 'busy'): TypingClient & { sent: [string, string][] } {
  const list: [string, string][] = [];
  return {
    sent: list,
    ...sending(async (pane, text) => { list.push([pane, text]); }, fail ? { reason, message: fail } : undefined),
    describe: async (pane) => (pane === 'w6P:p2' ? { agent: 'claude', title: 'release', tab: 'login fix', workspace: 'DevEx' } : {}),
  };
}

/** A client whose sends wait for the test, to answer the card again while one is in flight. */
function held(): TypingClient & { sent: [string, string][]; release: () => void } {
  const list: [string, string][] = [];
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  return { sent: list, ...sending(async (pane, text) => { await gate; list.push([pane, text]); }), release: () => open() };
}

/** A result without the time the person approved, which a test with a real clock cannot name. */
const timeless = (r: unknown) => { const { approvedAt, ...rest } = r as Record<string, unknown>; assert.equal(typeof approvedAt, 'number'); return rest; };

/** Wait until the inbox reached the state a test acts on, rather than guessing a moment it cannot see. */
async function until<T>(read: () => T | undefined): Promise<T> {
  for (let n = 0; n < 10_000; n++) {
    const seen = read();
    if (seen) return seen;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('the inbox never reached the state the test waits for');
}

const approval = { pane: 'w6P:p2', text: 'Yes, push the tag v1.2.0.' };

/** A client whose requests the test ends one at a time, each as typed or refused. */
function byHand(): TypingClient & { typed: string[]; calls: { ok: () => void; fail: (message: string) => void }[] } {
  const typed: string[] = [];
  const calls: { ok: () => void; fail: (message: string) => void }[] = [];
  return {
    typed,
    calls,
    ...typing({
      type: (r) => new Promise((resolve) => {
        calls.push({
          ok: () => { typed.push(r.text); resolve({ type: 'type-sent', id: r.id, at: Date.now() }); },
          fail: (message) => resolve({ type: 'type-failed', id: r.id, reason: 'busy', detail: message }),
        });
      }),
    }),
  };
}

function inboxWith(client?: TypingClient): Inbox {
  return new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), client ? { typing: client } : {});
}

describe('approvals on a card', () => {
  it('takes at most five, each with a herdr pane id and a text of at most 1,000 characters', () => {
    const inbox = inboxWith(stub());
    const post = (approvals: unknown) => () => inbox.postCard(agent, { agent: 's1', title: 'Push?', approvals } as never);
    assert.doesNotThrow(post([approval, { ...approval, label: 'Push the tag' }]));
    assert.throws(post(Array(6).fill(approval)), /at most 5/);
    assert.throws(post([{ ...approval, text: 'x'.repeat(1001) }]), /1,000 characters/);
    assert.throws(post([{ ...approval, text: '  ' }]), /text/);
    assert.throws(post([{ ...approval, text: '-x' }]), /dash/);
    for (const pane of ['w6P', 'w6P:p2; rm -rf', '-w6P:p2', 'p2', '']) assert.throws(post([{ ...approval, pane }]), /herdr pane id/, pane);
    assert.throws(post('w6P:p2'), /list/);
    assert.throws(post([{ ...approval, label: 'x'.repeat(121) }]), /label/);
  });

  it('is refused by an inbox that cannot type into a pane, such as the hosted inbox', () => {
    assert.throws(() => inboxWith().postCard(agent, { agent: 's1', title: 'Push?', approvals: [approval] }), (e: Error & { status?: number }) => e.status === 400 && /approvals/.test(e.message));
  });

  it('is refused on a card that is not an ask card', () => {
    const inbox = inboxWith(stub());
    assert.throws(() => inbox.postCard(agent, { agent: 's1', title: 'Blocked', kind: 'blocked', approvals: [approval] }), /approvals/);
  });

  it('names the pane\'s agent and tab, which the inbox looks up and an agent cannot set', async () => {
    const inbox = inboxWith(stub());
    const card = await inbox.postCardWithFiles(agent, { agent: 's1', title: 'Push?', approvals: [{ ...approval, place: { tab: 'forged' } }, { pane: 'w9:p1', text: 'Go.' }] } as never);
    assert.deepEqual(card.approvals, [{ ...approval, place: { agent: 'claude', title: 'release', tab: 'login fix', workspace: 'DevEx' } }, { pane: 'w9:p1', text: 'Go.' }]);
  });

  it('keeps that place when the agent revises the card, and drops it for a pane it changes', async () => {
    const inbox = inboxWith(stub());
    const card = await inbox.postCardWithFiles(agent, { agent: 's1', title: 'Push?', text: 'The release is tagged.', approvals: [approval] } as never);
    const revised = await inbox.patchCardChecked(agent, card.id, [{ old: 'tagged', new: 'built' }]);
    assert.deepEqual(revised.approvals?.[0]?.place, { agent: 'claude', title: 'release', tab: 'login fix', workspace: 'DevEx' });
    // A repost that moves the approval to another pane carries no place, because herdr has not answered for that pane.
    const moved = await inbox.postCard(agent, { id: card.id, agent: 's1', title: 'Push?', text: 'The release is built.', approvals: [{ pane: 'w9:p1', text: 'Yes, push it.' }] } as never);
    assert.deepEqual(moved.approvals, [{ pane: 'w9:p1', text: 'Yes, push it.' }]);
  });
});

describe('the send rule', () => {
  async function answered(sender: TypingClient, values: Record<string, unknown>, caller = owner): Promise<{ inbox: Inbox; answer: Answer | undefined }> {
    const inbox = inboxWith(sender);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval, { pane: 'w7:p3', text: 'Yes, delete the branch.' }] });
    return { inbox, answer: await inbox.answer('c1', { values, version: 1, by: caller }) };
  }

  it('sends each approval the owner turned on, and records when', async () => {
    const s = stub();
    const { answer } = await answered(s, { approval_0: true, approval_1: false });
    assert.deepEqual(s.sent, [['w6P:p2', 'Yes, push the tag v1.2.0.']]);
    assert.equal(typeof (answer?.approvalResults?.[0] as { sentAt: number }).sentAt, 'number');
    assert.equal(answer?.approvalResults?.[1], null);
  });

  it('writes what the send did on the answer before the agent reads it', async () => {
    const s = stub();
    const inbox = inboxWith(s);
    const events: AgentEvent[] = [];
    inbox.connect(agent, 's1', (ev) => events.push(ev));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    const saved = await inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    assert.ok('sentAt' in (saved.approvalResults?.[0] ?? {}));
    const read = events.filter((e) => e.type === 'answer').at(-1);
    assert.ok(read && read.type === 'answer');
    assert.ok('sentAt' in (read.answer.approvalResults?.[0] ?? {}), JSON.stringify(read.answer.approvalResults));
    assert.match(describeAnswer(read.card, read.answer), /approved, and your sentence was typed into the pane at \d\d:\d\d UTC\./);
    assert.deepEqual(s.sent, [['w6P:p2', 'Yes, push the tag v1.2.0.']]);
  });

  it('writes the reason a refused send gives on the answer before the agent reads it', async () => {
    const inbox = inboxWith(stub('the input box in w6P:p2 holds a draft'));
    const events: AgentEvent[] = [];
    inbox.connect(agent, 's1', (ev) => events.push(ev));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    await inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    const read = events.filter((e) => e.type === 'answer').at(-1);
    assert.ok(read && read.type === 'answer');
    assert.deepEqual(timeless(read.answer.approvalResults?.[0]), { error: 'the input box in w6P:p2 holds a draft', reason: 'busy', version: 1 });
    assert.match(describeAnswer(read.card, read.answer), /but not sent: the input box held text\./);
  });

  it('keeps the claim when a second answer to the same version arrives while the send runs', async () => {
    const s = held();
    const inbox = inboxWith(s);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    const first = inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    await until(() => inbox.cardDetail('c1').answer?.approvalResults?.some(Boolean));
    const second = inbox.answer('c1', { values: { approval_0: true }, comment: 'again', version: 1, by: owner });
    // The second answer keeps the claim, so it sends nothing and the release frees only the first send.
    s.release();
    await Promise.all([first, second]);
    const latest = inbox.cardDetail('c1').answer!;
    assert.ok('sentAt' in (latest.approvalResults?.[0] ?? {}), JSON.stringify(latest.approvalResults));
    assert.equal(s.sent.length, 1);
  });

  it('records the send once when the agent revises the card while the send runs', async () => {
    const s = held();
    const inbox = inboxWith(s);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    const first = inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    await until(() => inbox.cardDetail('c1').answer?.approvalResults?.some(Boolean));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', text: 'Now with more detail.', approvals: [approval] });
    const second = inbox.answer('c1', { values: { approval_0: true }, version: 2, by: owner });
    // The answer to the new version carries the claim while the sentence and pane are the same, so it sends nothing.
    await until(() => inbox.cardDetail('c1').answer?.version === 2);
    s.release();
    await Promise.all([first, second]);
    const latest = inbox.cardDetail('c1').answer!;
    assert.equal(latest.version, 2);
    assert.ok('sentAt' in (latest.approvalResults?.[0] ?? {}), JSON.stringify(latest.approvalResults));
    assert.equal(latest.approvalResults?.[0]?.version, 2);
    await inbox.answer('c1', { values: { approval_0: true }, version: 2, by: owner });
    assert.equal(s.sent.length, 1);
  });

  it('gives a claim the result of its own send, never that of a send before a revision', async () => {
    const s = byHand();
    const logged: string[] = [];
    const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { typing: s, notice: (line) => logged.push(line) });
    const result = () => inbox.cardDetail('c1').answer?.approvalResults?.[0];
    const claim = () => { const r = result(); return r && 'sendingAt' in r ? r.claim : undefined; };
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    const first = inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    await until(() => s.calls[0]);
    const earlier = claim();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [{ ...approval, text: 'Yes, push v2.' }] });
    const second = inbox.answer('c1', { values: { approval_0: true }, version: 2, by: owner });
    await until(() => s.calls[1]);
    const later = claim();
    assert.ok(earlier && later && earlier !== later, `${earlier} ${later}`);
    s.calls[0]!.ok();
    await first;
    assert.equal(claim(), later);
    assert.ok(logged.some((line) => /claim moved on/.test(line)), logged.join('\n'));
    s.calls[1]!.fail('the input box holds a draft');
    await second;
    assert.deepEqual(timeless(result()), { error: 'the input box holds a draft', reason: 'busy', version: 2 });
    assert.deepEqual(s.typed, [approval.text]);
  });

  it('carries a claim to a new version with its id, so it takes the result of its send', async () => {
    const s = byHand();
    const inbox = inboxWith(s);
    const claim = () => { const r = inbox.cardDetail('c1').answer?.approvalResults?.[0]; return r && 'sendingAt' in r ? r.claim : undefined; };
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    const first = inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    await until(() => s.calls[0]);
    const mine = claim();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push now?', approvals: [approval] });
    const second = inbox.answer('c1', { values: { approval_0: true }, version: 2, by: owner });
    await until(() => inbox.cardDetail('c1').answer?.version === 2);
    assert.equal(claim(), mine);
    s.calls[0]!.ok();
    await Promise.all([first, second]);
    const result = inbox.cardDetail('c1').answer?.approvalResults?.[0];
    assert.ok(result && 'sentAt' in result && result.version === 2, JSON.stringify(result));
    assert.equal(s.calls.length, 1);
  });

  it('tells the agent a send only when one was recorded', () => {
    const card = { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] } as never;
    const said = (a: Record<string, unknown>) => describeAnswer(card, a as never);
    assert.match(said({ values: { approval_0: true }, approvalResults: [{ sentAt: Date.UTC(2026, 11, 12, 7, 12) }] }), /Approval 1 for pane w6P:p2: approved, and your sentence was typed into the pane at 07:12 UTC\.$/m);
    assert.match(said({ values: { approval_0: true }, approvalResults: [{ error: 'the input box holds a draft' }] }), /but not sent: the inbox could not type it\./);
    assert.match(said({ values: { approval_0: true }, approvalResults: [{ sendingAt: 1793760000000 }] }), /typing it into the pane now/);
    assert.doesNotMatch(said({ values: { approval_0: true }, approvalResults: [{ sendingAt: 1793760000000 }] }), /recorded no send/);
    assert.match(said({ values: { approval_0: true } }), /recorded no send/);
    assert.match(said({ values: { approval_0: false } }), /not approved/);
  });

  it('names each approval by its number and pane, with neither its sentence nor its label', () => {
    const sentAt = Date.UTC(2026, 11, 12, 7, 12);
    const label = 'push #574';
    const card = { id: 'c1', agent: 's1', title: 'Push?', approvals: [{ ...approval, label }] } as never;
    // A failure of herdr itself quotes the command it ran, sentence included.
    const outcomes = [
      [{ values: { approval_0: true }, approvalResults: [{ sentAt }] }, 'approved, and your sentence was typed into the pane at 07:12 UTC'],
      [{ values: { approval_0: true }, approvalResults: [{ error: `Command failed: herdr agent prompt w6P:p2 ${approval.text} ${label}` }] }, 'approved, but not sent: the inbox could not type it'],
      [{ values: { approval_0: true }, approvalResults: [{ sendingAt: sentAt }] }, 'approved, and the inbox is typing it into the pane now'],
      [{ values: { approval_0: true } }, 'approved, but the inbox recorded no send'],
      [{ values: { approval_0: false } }, 'not approved'],
      [{ values: {}, late: { kind: 'retracted', outcome: 'Done.', at: sentAt } }, 'not sent, because the card was closed when the person answered'],
    ] as const;
    for (const [answer, done] of outcomes) {
      const said = describeAnswer(card, answer as never);
      assert.ok(!said.includes(approval.text) && !said.includes(label), said);
      assert.ok(said.split('\n').some((line) => line.endsWith(`Approval 1 for pane w6P:p2: ${done}.`)), said);
    }
  });

  it('says why a send failed in a fixed clause, and gives the raw message to the log and the result alone', async () => {
    // Each reason a carrier gives, with a message that quotes the sentence, respaced and cut.
    const failures = [
      ['no-pane', 'no pane'],
      ['busy', 'the input box held text'],
      ['wrong-harness', 'the inbox could not read the input box of that pane'],
      ['error', 'the inbox could not type it'],
    ] as const;
    for (const [reason, clause] of failures) {
      const message = 'Command failed: herdr agent prompt w6P:p2 Yes,  push the tag';
      const logged: string[] = [];
      const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { typing: stub(message, reason), notice: (line) => logged.push(line) });
      inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
      const answer = await inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
      assert.deepEqual(timeless(answer.approvalResults?.[0]), { error: message, reason, version: 1 });
      assert.ok(logged.some((line) => line.includes(message)), logged.join('\n'));
      assert.equal(describeAnswer(inbox.getCard('c1'), answer).split('\n').find((l) => l.includes('Approval 1'))?.replace(/^\[\S+\] /, ''), `Approval 1 for pane w6P:p2: approved, but not sent: ${clause}.`);
    }
  });

  it('sends nothing for an approval that is off', async () => {
    const s = stub();
    const { answer } = await answered(s, { approval_0: false, approval_1: false });
    assert.deepEqual(s.sent, []);
    assert.equal(answer?.approvalResults, undefined);
  });

  it('never sends for an agent\'s token', async () => {
    const s = stub();
    const { inbox } = await answered(s, { approval_0: true }, agent);
    assert.deepEqual(s.sent, []);
    assert.equal(inbox.cardDetail('c1').answer?.approvalResults, undefined);
  });

  it('records the error when herdr refuses, and sends on the next answer', async () => {
    const failing = stub('the input box in w6P:p2 holds a draft');
    const { answer } = await answered(failing, { approval_0: true });
    assert.deepEqual(timeless(answer?.approvalResults?.[0]), { error: 'the input box in w6P:p2 holds a draft', reason: 'busy', version: 1 });
    assert.deepEqual(failing.sent, []);
  });

  it('never sends twice for the same card version, and sends again after a revision', async () => {
    const s = stub();
    const { inbox } = await answered(s, { approval_0: true });
    const again = await inbox.answer('c1', { values: { approval_0: true }, comment: 'again', version: 1, by: owner });
    assert.equal(s.sent.length, 1);
    assert.ok(again?.approvalResults?.[0] && 'sentAt' in again.approvalResults[0]);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    await inbox.answer('c1', { values: { approval_0: true }, version: 2, by: owner });
    assert.equal(s.sent.length, 2);
  });

  it('keeps no send from an older sentence when a stale tab answers its version again', async () => {
    const s = stub();
    const inbox = inboxWith(s);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    await inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [{ ...approval, text: 'Yes, push v2.' }] });
    const answer = await inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    assert.match((answer.approvalResults?.[0] as { error: string }).error, /the card changed after you answered it/);
    assert.equal(s.sent.length, 1);
    const said = describeAnswer(inbox.getCard('c1'), answer);
    assert.doesNotMatch(said, /was typed into the pane/);
  });

  it('sends once when a stale tab answers between two answers to the card as it is', async () => {
    const s = stub();
    const inbox = inboxWith(s);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [{ ...approval, text: 'Yes, push v2.' }] });
    await inbox.answer('c1', { values: { approval_0: true }, version: 2, by: owner });
    const stale = await inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    assert.equal(stale.approvalResults?.[0]?.version, 2, 'the result still says which sentence it is about');
    await inbox.answer('c1', { values: { approval_0: true }, version: 2, by: owner });
    assert.deepEqual(s.sent, [['w6P:p2', 'Yes, push v2.']]);
  });

  it('counts a stored result with no version under the version of the answer that holds it', async () => {
    const stored = (version: number): Answer => ({ card: 'c1', version, values: { approval_0: true }, comment: '', delivery: 'default', savedAt: 1, deliveredAt: null, readAt: null, forcedAt: null, previous: [], approvalResults: [{ sentAt: 5 }] });
    const answerAfter = async (revise: boolean) => {
      const s = stub();
      const store = new MemoryStorage();
      const inbox = new Inbox(store, Date.now, new MemoryBlobs(), { typing: s });
      inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
      store.put('answers', 'c1', stored(1));
      if (revise) inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [{ ...approval, text: 'Yes, push v2.' }] });
      const answer = await inbox.answer('c1', { values: { approval_0: true }, version: revise ? 2 : 1, by: owner });
      return { sent: s.sent.length, result: answer.approvalResults?.[0] };
    };
    assert.deepEqual(await answerAfter(false), { sent: 0, result: { sentAt: 5, version: 1 } });
    const revised = await answerAfter(true);
    assert.equal(revised.sent, 1, 'the new sentence is typed');
    assert.equal(revised.result?.version, 2);
  });

  it('sends nothing when the answer is for an older version of the card', async () => {
    const s = stub();
    const inbox = inboxWith(s);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [{ ...approval, text: 'Yes, push v2.' }] });
    const answer = await inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    assert.deepEqual(s.sent, []);
    assert.match((answer?.approvalResults?.[0] as { error: string }).error, /changed/);
  });

  it('sends when the owner answers over HTTP, and an agent cannot answer at all', async () => {
    const s = stub();
    const inbox = inboxWith(s);
    const handle = createHandler(inbox);
    const ownerToken = (await inbox.createToken('page', 'owner')).secret;
    const agentToken = (await inbox.createToken('agents', 'agent')).secret;
    const call = (path: string, token: string, body: unknown) => postAs(handle, path, token, body);
    assert.equal((await call('/v1/cards', agentToken, { id: 'h1', agent: 's1', title: 'Push?', approvals: [approval] })).status, 201);
    assert.equal((await call('/v1/cards/h1/answer', agentToken, { values: { approval_0: true }, version: 1 })).status, 403);
    assert.deepEqual(s.sent, []);
    const res = await call('/v1/cards/h1/answer', ownerToken, { values: { approval_0: true }, version: 1 });
    assert.equal(res.status, 200);
    assert.ok('sentAt' in (((await res.json()) as Answer).approvalResults?.[0] ?? {}));
    assert.deepEqual(s.sent, [['w6P:p2', 'Yes, push the tag v1.2.0.']]);
  });
});

describe('typing an approval into a herdr pane', () => {
  /** The carrier over a herdr, as a send that rejects with the reason a request failed. */
  const herdrClient = (run: Parameters<typeof herdrTyper>[0], opts?: Parameters<typeof herdrTyper>[1]) => {
    const c = carrier(herdrTyper(run, opts), memoryJournal());
    let n = 0;
    return {
      describe: c.describe!,
      client: { serves: () => true, ...c } as TypingClient,
      send: async (pane: string, text: string): Promise<void> => {
        const out = await c.type({ id: `c1@1#0/${n++}`, card: 'c1', version: 1, index: 0, pane, text });
        if (out.type === 'type-failed') throw new Error(out.detail);
      },
    };
  };
  const SCREEN = (box: string) => `\x1b[38;2;136;136;136m──────\x1b[0m\r\n❯ earlier message\r\n  done.\r\n\x1b[38;2;136;136;136m──────\r\n❯ ${box}\r\n──────\r\n  ⏵⏵ auto mode on`;
  function herdr(screen: string | (() => string), calls: string[][], panes = ['w6P:p2'], paneAgent = 'claude') {
    return async (...args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === 'pane' && args[1] === 'get') {
        if (!panes.includes(args[2] ?? '')) throw new Error('pane not found');
        return JSON.stringify({ result: { pane: { pane_id: args[2], agent: paneAgent, terminal_title_stripped: 'release', tab_id: 'w6P:t2', workspace_id: 'w6P' } } });
      }
      if (args[0] === 'pane' && args[1] === 'read') return typeof screen === 'function' ? screen() : screen;
      if (args[0] === 'tab') return JSON.stringify({ result: { tab: { label: 'login fix' } } });
      if (args[0] === 'workspace') return JSON.stringify({ result: { workspace: { label: 'DevEx' } } });
      return '{}';
    };
  }

  /** A pi pane: the composer sits between two rules, and pi draws no glyph, only the cursor block. */
  const RULE_LINE = '─'.repeat(60);
  const STATUS = '── ⠸ Retrying (7/100) in 1s... '.padEnd(60, '─');
  const PI = (box: string) => `\x1b[38;2;108;118;123m${RULE_LINE}\x1b[0m\r\n\x1b[38;2;108;118;123m${STATUS}\x1b[0m\r\n${box}\r\n\x1b[38;2;108;118;123m${RULE_LINE}\x1b[0m\r\n\x1b[38;2;126;136;142m~/tmp\x1b[0m\r\n\x1b[38;2;126;136;142m0.0%/1.0M (auto)   glm-5.3-flash:cloud\x1b[0m`;
  const CURSOR = '\x1b[0m\x1b[7m \x1b[0m';

  it('reads pi\'s box, which sits between two rules and draws no glyph', () => {
    assert.equal(boxState(PI(CURSOR.padEnd(40)), 'pi').state, 'EMPTY');
    assert.equal(boxState(PI('wait, do not push' + CURSOR), 'pi').state, 'DRAFT');
    assert.equal(boxState(PI('line one' + CURSOR + '\r\nline two'), 'pi').text, 'line one\nline two');
    // The same screen with no agent named is the Claude Code reader, which finds no box there.
    assert.equal(boxState(PI(CURSOR), undefined).state, 'NO-BOX');
    assert.equal(boxState(PI(''), 'pi').state, 'EMPTY');
    // A line of dashes narrower than the composer's borders is text, not a border, so the draft under it is still read.
    assert.equal(boxState(PI(`------------${CURSOR}\r\nand the rest`), 'pi').state, 'DRAFT');
    assert.equal(boxState(PI(`------------${CURSOR}\r\nand the rest`), 'pi').text, '------------\nand the rest');
  });

  it('reads an empty box, a dim suggestion, and a draft the person typed', () => {
    assert.equal(boxState(SCREEN('')).state, 'EMPTY');
    assert.equal(boxState(SCREEN('\x1b[2mtry "fix the tests"\x1b[0m')).state, 'GHOST');
    assert.equal(boxState(SCREEN('\x1b[2;38;5;8mtry this\x1b[0m')).state, 'GHOST');
    assert.equal(boxState(SCREEN('wait, do not push')).state, 'DRAFT');
    // 38;2;r;g;b is a color, not the faint attribute.
    assert.equal(boxState(SCREEN('\x1b[38;2;2;2;2mmine\x1b[0m')).state, 'DRAFT');
    assert.equal(boxState('no box here').state, 'NO-BOX');
  });

  it('checks the pane, reads its box, then submits the text as the person\'s message', async () => {
    const calls: string[][] = [];
    await herdrClient(herdr(SCREEN('\x1b[2msuggestion\x1b[0m'), calls)).send('w6P:p2', 'Yes, push the tag.');
    assert.deepEqual(calls, [
      ['pane', 'get', 'w6P:p2'],
      ['pane', 'read', 'w6P:p2', '--lines', '40', '--source', 'visible', '--format', 'ansi'],
      ['agent', 'prompt', 'w6P:p2', 'Yes, push the tag.'],
    ]);
  });

  it('sends into a pi pane, and sends nothing over the draft a person typed there', async () => {
    const calls: string[][] = [];
    await herdrClient(herdr(PI(CURSOR.padEnd(40)), calls, ['w6P:p2'], 'pi')).send('w6P:p2', 'Yes, push the tag.');
    assert.deepEqual(calls.at(-1), ['agent', 'prompt', 'w6P:p2', 'Yes, push the tag.']);
    const draft: string[][] = [];
    await assert.rejects(herdrClient(herdr(PI('wait, do not push' + CURSOR), draft, ['w6P:p2'], 'pi')).send('w6P:p2', 'Yes.'), /draft/);
    assert.ok(!draft.some((c) => c[0] === 'agent'), 'a pi draft takes no agent prompt');
  });

  it('sends nothing over the person\'s draft, to a pane herdr does not know, or without an input box', async () => {
    for (const [screen, panes, error] of [
      [SCREEN('wait, do not push'), ['w6P:p2'], /draft/],
      [SCREEN(''), [], /no pane w6P:p2/],
      ['a shell prompt $', ['w6P:p2'], /input box/],
    ] as const) {
      const calls: string[][] = [];
      await assert.rejects(herdrClient(herdr(screen, calls, [...panes])).send('w6P:p2', 'Yes.'), error);
      assert.ok(!calls.some((c) => c[0] === 'agent'), String(error));
    }
  });

  /** A pane whose box still shows each sent text for `echo` more reads after `agent prompt` returns, as Claude Code does
   * while it takes the message in. `type` puts a draft in the box, as the person typing there. */
  function echoingPane(calls: string[][], echo: number) {
    let box = '';
    let left = 0;
    const run = async (...args: string[]): Promise<string> => {
      calls.push(args);
      if (args[0] === 'pane' && args[1] === 'get') return JSON.stringify({ result: { pane: { pane_id: args[2] } } });
      if (args[0] === 'agent' && args[1] === 'prompt') { box = args[3] ?? ''; left = echo; return '{}'; }
      if (args[0] === 'pane' && args[1] === 'read') {
        const shown = SCREEN(box);
        if (left > 0 && --left === 0) box = '';
        return shown;
      }
      return '{}';
    };
    return { run, type: (text: string) => { box = text; left = 0; } };
  }
  const noWait = { pause: async () => {} };
  const prompts = (calls: string[][]) => calls.filter((c) => c[0] === 'agent').map((c) => c[3]);

  it('sends a second approval to the same pane once the box has taken in the first one', async () => {
    const calls: string[][] = [];
    const inbox = inboxWith(herdrClient(echoingPane(calls, 3).run, noWait).client);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Go?', approvals: [approval, { pane: 'w6P:p2', text: 'Then delete the branch.' }] });
    const answer = await inbox.answer('c1', { values: { approval_0: true, approval_1: true }, version: 1, by: owner });
    assert.deepEqual(answer?.approvalResults?.map((r) => (r && 'sentAt' in r ? 'sent' : r)), ['sent', 'sent']);
    assert.deepEqual(prompts(calls), ['Yes, push the tag v1.2.0.', 'Then delete the branch.']);
  });

  it('still refuses a draft the person typed after a send to the same pane', async () => {
    const calls: string[][] = [];
    const pane = echoingPane(calls, 1);
    const approvals = herdrClient(pane.run, noWait);
    await approvals.send('w6P:p2', 'Yes.');
    pane.type('wait, do not tag');
    await assert.rejects(approvals.send('w6P:p2', 'And tag it.'), /draft you typed/);
    assert.deepEqual(prompts(calls), ['Yes.']);
  });

  it('sends nothing when the box never takes in the text sent before', async () => {
    const calls: string[][] = [];
    const approvals = herdrClient(echoingPane(calls, Infinity).run, noWait);
    await approvals.send('w6P:p2', 'Yes.');
    await assert.rejects(approvals.send('w6P:p2', 'And tag it.'), /still shows the approval sent before/);
    assert.deepEqual(prompts(calls), ['Yes.']);
  });

  it('names the agent, session, tab and workspace of a pane, and nothing when herdr fails', async () => {
    const approvals = herdrClient(herdr('', []));
    assert.deepEqual(await approvals.describe?.('w6P:p2'), { agent: 'claude', title: 'release', tab: 'login fix', workspace: 'DevEx' });
    assert.deepEqual(await approvals.describe?.('w9:p9'), {});
  });
});
