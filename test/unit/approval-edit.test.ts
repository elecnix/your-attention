// The person edits an approval sentence before approving it (#684). What they typed is what the pane gets, under the rules
// the agent's own sentence obeys, and the answer keeps both texts when they differ. SPEC.md, "Approvals".
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeAnswer } from '../../src/client.ts';
import { PayloadRefusal, openApproval } from '../../src/core/approval-payload.ts';
import { createHandler } from '../../src/core/http.ts';
import { Inbox, InboxError } from '../../src/core/inbox.ts';
import { openSealed } from '../../src/core/sealed.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { signApproval } from '../../web/approval-seal.js';
import { APPROVAL_CHARS, approvalValues, describe as summary } from '../../web/answers.js';
import { MAX_APPROVAL_CHARS } from '../../src/core/approval-text.ts';
import { APPROVAL, PLACE, setup, signWith } from './approval-fixture.ts';
import { agent, owner } from './fixture.ts';
import { held, sending, until } from './typing-fixture.ts';

const ASKED = 'I authorize this session to push every branch.';
const EDITED = 'I authorize this session to push the release branch only.';
const PANE = 'w6P:p2';

function rig(fail?: string) {
  const typed: string[] = [];
  const failing = { on: fail };
  const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { typing: sending(async (_pane, text) => {
    if (failing.on) throw new Error(failing.on);
    typed.push(text);
  }) });
  const post = (text = ASKED) => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [{ pane: PANE, text, label: 'Push' }] });
  const answer = (value: unknown, version = 1, extra: Record<string, unknown> = {}) => inbox.answer('c1', { values: { approval_0: value, ...extra }, version, by: owner });
  return { inbox, typed, post, answer, failing };
}

/** The 400 an act draws, as its message. */
async function refusal(run: () => unknown): Promise<string> {
  try { await run(); } catch (e) {
    assert.ok(e instanceof InboxError && e.status === 400, String(e));
    return e.message;
  }
  return assert.fail('the inbox refused nothing');
}

describe('guard a: an edit obeys the rules of the agent\'s sentence', () => {
  for (const [why, text] of [['over the limit', 'x'.repeat(MAX_APPROVAL_CHARS + 1)], ['opening with a dash', '--session other']] as const) {
    it(`refuses an edit ${why} exactly as it refuses the agent's`, async () => {
      const r = rig();
      r.post();
      const agents = await refusal(() => r.inbox.postCard(agent, { id: 'c2', agent: 's1', title: 'Push?', approvals: [{ pane: PANE, text }] }));
      assert.equal(await refusal(() => r.answer(text)), agents);
      assert.deepEqual(r.typed, []);
      assert.equal(r.inbox.cardDetail('c1').answer, undefined, 'a refused answer stores nothing');
    });
  }

  it('types an edit of exactly the limit, whole', async () => {
    const r = rig();
    r.post();
    const text = 'y'.repeat(MAX_APPROVAL_CHARS);
    await r.answer(text);
    assert.deepEqual(r.typed, [text]);
  });

  it('counts to the same limit on the page', () => {
    assert.equal(APPROVAL_CHARS, MAX_APPROVAL_CHARS);
  });
});

describe('guard b: a sealed approval carries the edited bytes', () => {
  const edited = { ...APPROVAL, text: EDITED };
  const sign = async (r: Awaited<ReturnType<typeof setup>>, approval = edited) => (await signApproval(approval, { carrierKey: r.keys.publicKey, passkey: r.passkey }, { sign: signWith(r.auth), now: r.now })).sealed;
  const open = (r: Awaited<ReturnType<typeof setup>>, sealed: Awaited<ReturnType<typeof sign>>) => openApproval(sealed, r.pins, { expected: PLACE, nonces: r.nonces, now: r.now });

  it('opens to the edited sentence, and refuses it when the signed bytes differ', async () => {
    const r = await setup();
    assert.equal((await open(r, await sign(r))).text, EDITED);
    const { seal } = await import('../../web/sealed.js');
    const envelope = JSON.parse(await openSealed(r.keys.privateKey, await sign(r))) as { payload: string };
    const swapped = { ...envelope, payload: envelope.payload.replace(EDITED, ASKED) };
    assert.notEqual(swapped.payload, envelope.payload);
    await assert.rejects(open(r, await seal(r.keys.publicKey, JSON.stringify(swapped))), (e: unknown) => e instanceof PayloadRefusal && /not for this payload/.test(e.message));
  });

  it('refuses a signed sentence that breaks the rules, since the inbox cannot read it', async () => {
    const r = await setup();
    for (const text of ['x'.repeat(MAX_APPROVAL_CHARS + 1), '--session other', '   ']) {
      await assert.rejects(open(r, await sign(r, { ...APPROVAL, text })), PayloadRefusal, text.slice(0, 12));
    }
  });
});

describe('guard c: an emptied field approves nothing', () => {
  for (const blank of ['', ' \n ']) {
    it(`stores ${JSON.stringify(blank)} as not approved, and types nothing`, async () => {
      const r = rig();
      const card = r.post();
      const saved = await r.answer(blank);
      assert.deepEqual(r.typed, []);
      assert.deepEqual(saved.values, { approval_0: false });
      assert.match(describeAnswer(card, saved), /Approval 1 for pane w6P:p2: not approved\./);
    });
  }

  it('sends an emptied field as off from the page, whatever the toggle said', () => {
    const card = { approvals: [{ pane: PANE, text: ASKED }] } as never;
    assert.deepEqual(approvalValues(card, { 0: true }, { 0: { pane: PANE, text: '  ' } }), { approval_0: false });
  });
});

describe('guard d: a sentence the agent changed mid-edit', () => {
  it('refuses the edit as changed, types nothing, and keeps the person\'s words beside what they were asked', async () => {
    const r = rig();
    r.post();
    r.post('I authorize this session to delete every branch.');
    const saved = await r.answer(EDITED, 1);
    assert.deepEqual(r.typed, []);
    const result = saved.approvalResults?.[0];
    assert.ok(result && 'error' in result, 'the refusal is recorded');
    assert.match(result.error, /^the card changed after you answered it/);
    assert.deepEqual(saved.values, { approval_0: EDITED });
    assert.deepEqual([result.edited, result.text, result.asked], [true, EDITED, ASKED]);
  });
});

describe('the record of an edited approval', () => {
  it('types the edit exactly as typed, and keeps both texts on its result', async () => {
    const r = rig();
    r.post();
    const text = `  ${EDITED}\nNothing else. `;
    const saved = await r.answer(text);
    assert.deepEqual(r.typed, [text]);
    assert.deepEqual(saved.values, { approval_0: text });
    const { approvedAt: _a, sentAt: _s, ...rest } = saved.approvalResults![0] as unknown as Record<string, unknown>;
    assert.deepEqual(rest, { edited: true, text, asked: ASKED, version: 1 });
  });

  it('keeps today\'s shape for an unedited one, as true or as the same text', async () => {
    for (const value of [true, ASKED]) {
      const r = rig();
      const card = r.post();
      const saved = await r.answer(value);
      assert.deepEqual(r.typed, [ASKED]);
      assert.deepEqual(saved.values, { approval_0: true });
      assert.deepEqual(Object.keys(saved.approvalResults![0]!).sort(), ['approvedAt', 'sentAt', 'version']);
      assert.ok(!describeAnswer(card, saved).includes(ASKED));
    }
  });

  it('keeps the text that was typed when a later answer brings another, since it types once', async () => {
    const r = rig();
    r.post();
    await r.answer(EDITED);
    for (const later of ['Something else.', true, false]) {
      assert.deepEqual((await r.answer(later)).values, { approval_0: EDITED }, String(later));
    }
    assert.deepEqual(r.typed, [EDITED]);
  });

  it('states the edit on its way to the pane when an answer to a new version brings another', async () => {
    const client = held();
    const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { typing: client });
    const post = (title: string) => inbox.postCard(agent, { id: 'c1', agent: 's1', title, approvals: [{ pane: PANE, text: ASKED }] });
    post('Push?');
    const first = inbox.answer('c1', { values: { approval_0: EDITED }, version: 1, by: owner });
    await until(() => inbox.cardDetail('c1').answer?.approvalResults?.some(Boolean));
    post('Push now?');
    const second = inbox.answer('c1', { values: { approval_0: 'Something else.' }, version: 2, by: owner });
    await until(() => inbox.cardDetail('c1').answer?.version === 2);
    client.release();
    await Promise.all([first, second]);
    const answer = inbox.cardDetail('c1').answer!;
    assert.deepEqual(client.sent, [[PANE, EDITED]]);
    assert.deepEqual(answer.values, { approval_0: EDITED });
    const result = answer.approvalResults![0]!;
    assert.ok('sentAt' in result);
    assert.equal(result.text, EDITED);
  });

  it('types a new edit after a send that failed', async () => {
    const r = rig('herdr stopped');
    r.post();
    await r.answer(EDITED);
    r.failing.on = undefined;
    await r.answer('Second try.');
    assert.deepEqual(r.typed, ['Second try.']);
  });

});

/** Each place in a JSON value whose string holds `text`, as a dotted path. */
function pathsOf(value: unknown, text: string, at = ''): string[] {
  if (typeof value === 'string') return value.includes(text) ? [at] : [];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) => pathsOf(v, text, at ? `${at}.${k}` : k));
}

describe('what a reader of the answer is told', () => {
  const MINUTE = Date.UTC(2026, 11, 22, 7, 12);
  const card = { id: 'c1', agent: 's1', title: 'Push?', approvals: [{ pane: PANE, text: ASKED }] } as never;
  const line = (value: unknown, result?: Record<string, unknown>) => describeAnswer(card, { values: { approval_0: value }, ...(result ? { approvalResults: [result] } : {}) } as never).replace(/^\[[^\]]*\] /, '');

  it('says an edit in one fixed clause, and quotes neither sentence', () => {
    const edit = { edited: true, text: EDITED, asked: ASKED };
    const head = 'Approval 1 for pane w6P:p2: approved with your sentence edited';
    assert.equal(line(EDITED, { ...edit, sentAt: MINUTE }), `${head}, and the edited sentence was typed into the pane at 07:12 UTC.`);
    assert.equal(line(EDITED, { ...edit, error: `herdr agent prompt ${EDITED}`, reason: 'busy' }), `${head}, but not sent: the input box held text.`);
    assert.equal(line(EDITED, { ...edit, error: 'x', reason: 'uncertain' }), `${head}, and it may or may not have been typed, so check the pane.`);
    assert.equal(line(EDITED, { ...edit, sendingAt: MINUTE }), `${head}, and it is being typed into the pane now.`);
    assert.equal(line(EDITED), `${head}, but the inbox recorded no send.`);
  });

  it('says an unedited one exactly as before', () => {
    const head = 'Approval 1 for pane w6P:p2: ';
    assert.equal(line(true, { sentAt: MINUTE }), `${head}approved, and your sentence was typed into the pane at 07:12 UTC.`);
    assert.equal(line(true, { error: 'x', reason: 'busy' }), `${head}approved, but not sent: the input box held text.`);
    assert.equal(line(true, { error: 'x', reason: 'uncertain' }), `${head}approved, and it may or may not have been typed, so check the pane.`);
    assert.equal(line(true, { sendingAt: MINUTE }), `${head}approved, and it is being typed into the pane now.`);
    assert.equal(line(true), `${head}approved, but the inbox recorded no send.`);
    assert.equal(line(false), `${head}not approved.`);
  });

  it('keeps an edit out of the text when a revision took the approvals off the card', async () => {
    const r = rig();
    r.post();
    const now = r.inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', text: 'Never mind.' });
    const said = describeAnswer(now, await r.answer(EDITED));
    assert.ok(!said.includes(EDITED) && !said.includes(ASKED), said);
    assert.match(said, /Approval 1: approved with your sentence edited, but not sent: the card changed/);
    assert.ok(!summary(now, await r.answer(EDITED)).includes(EDITED));
  });

  it('says an edit was typed when a later revision took the approvals off the card', async () => {
    const r = rig();
    r.post();
    await r.answer(EDITED);
    r.inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', text: 'No approval any more.' });
    const detail = r.inbox.cardDetail('c1');
    const said = describeAnswer(detail.card, detail.answer!);
    assert.match(said, /Approval 1: approved with your sentence edited, and the edited sentence was typed into the pane at \d\d:\d\d UTC\./);
    assert.doesNotMatch(said, /not sent/);
    assert.ok(!said.includes(EDITED) && !said.includes(ASKED), said);
  });

  it('fills a widget response with a yes, never with the edit', async () => {
    const r = rig();
    r.inbox.saveWidget('repeat', 'root = TextContent("Push?")', undefined, { response: 'The person said {{approval_0}}.' });
    const c = r.inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', body: 'root = Card([w])\nw = widget repeat {}', approvals: [{ pane: PANE, text: ASKED }] });
    const saved = await r.answer(EDITED);
    assert.deepEqual(saved.responses, ['The person said true.']);
    assert.ok(!describeAnswer(c, saved).includes(EDITED));
  });

  it('says neither sentence in the summary the terminal client prints', async () => {
    const r = rig();
    const c = r.post();
    const text = summary(c, await r.answer(EDITED));
    assert.ok(!text.includes(EDITED) && !text.includes(ASKED), text);
    assert.match(text, /Approval 1: Approved with your edit/);
  });

  it('gives both sentences to a webhook and to an agent that reads the card in data fields alone', async () => {
    const bodies: unknown[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return new Response(null, { status: 200 }); }) as typeof fetch;
    const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { fetch: fetcher, typing: sending(async () => {}) });
    const { secret } = await inbox.createToken('agents', 'agent');
    const token = await inbox.authenticate(secret);
    const me = { token: token!.id, role: token!.role };
    const sub = inbox.subscribe(me, { agent: 's1', kind: 'system', title: 'Subscribe', system: { type: 'subscribe', webhook: { url: 'https://example.com/hook', headers: {} }, events: ['answer'] } } as never);
    await inbox.answer(sub.card.id, { values: { choice: 'approve' }, by: owner });
    inbox.postCard(me, { id: 'c1', agent: 's1', title: 'Push?', approvals: [{ pane: PANE, text: ASKED }] });
    await inbox.answer('c1', { values: { approval_0: EDITED }, version: 1, by: owner });
    while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]);
    const res = await createHandler(inbox)(new Request('http://x/v1/cards/c1', { headers: { authorization: `Bearer ${secret}` } }));
    assert.equal(bodies.length, 1);
    assert.equal(res.status, 200, await res.clone().text());
    for (const read of [bodies[0], await res.json()]) {
      assert.deepEqual(pathsOf(read, ASKED).sort(), ['answer.approvalResults.0.asked', 'card.approvals.0.text']);
      assert.deepEqual(pathsOf(read, EDITED).sort(), ['answer.approvalResults.0.text', 'answer.values.approval_0']);
    }
  });
});

describe('what the page sends', () => {
  const card = { approvals: [{ pane: PANE, text: ASKED }, { pane: 'w7:p3', text: 'Yes.' }] } as never;
  it('sends the edit of an approval that is on, true for one left as asked, and false for one that is off', () => {
    assert.deepEqual(approvalValues(card, { 0: true }, { 0: { pane: PANE, text: EDITED }, 1: { pane: 'w7:p3', text: 'No.' } }), { approval_0: EDITED, approval_1: false });
    assert.deepEqual(approvalValues(card, { 0: true, 1: true }, { 0: { pane: PANE, text: ASKED } }), { approval_0: true, approval_1: true });
  });

  it('drops an edit written for another pane', () => {
    assert.deepEqual(approvalValues(card, { 0: true }, { 0: { pane: 'w9:p9', text: EDITED } }), { approval_0: true, approval_1: false });
  });
});
