// The digest of a signed approval. The page states the SHA-256 of the bytes its passkey signed, the inbox checks that
// those bytes say what the answer records, and the carrier reports the SHA-256 of what it verified and typed. An edit
// the page did not sign again is refused before anything is typed. SPEC.md, "The digest of a signed approval".
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { describeAnswer } from '../../src/client.ts';
import { openApproval } from '../../src/core/approval-payload.ts';
import { deliverer, parseTypeFrame, type TypeFrame } from '../../src/core/delivery.ts';
import { InboxError } from '../../src/core/errors.ts';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { openSealed } from '../../src/core/sealed.ts';
import { spawnerSocket } from '../../src/core/spawners.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { memoryJournal, requestId, type Journal } from '../../src/core/typing.ts';
import type { AgentEvent, Answer, Sealed } from '../../src/core/types.ts';
import { fileJournal } from '../../src/node/typing.ts';
import { approvalResult } from '../../web/answers.js';
import { signApproval } from '../../web/approval-seal.js';
import { APPROVAL, PLACE, setup, signWith } from './approval-fixture.ts';
import { agent, httpInbox, owner } from './fixture.ts';
import { typing } from './typing-fixture.ts';

type Rig = Awaited<ReturnType<typeof setup>>;
type Page = typeof APPROVAL;

/** What the page's signer gives for one approval: the sealed value, and the digest with what the inbox checks it by. */
const signed = async (r: Rig, approval: Page) => signApproval(approval, { carrierKey: r.keys.publicKey, passkey: r.passkey }, { sign: signWith(r.auth), now: r.now });
/** The SHA-256 of the bytes inside a sealed value, read with the carrier's key and none of the code under test. */
const digestInside = async (r: Rig, sealed: Sealed) => createHash('sha256').update((JSON.parse(await openSealed(r.keys.privateKey, sealed)) as { payload: string }).payload).digest('base64url');

function carrierOf(r: Rig, journal: Journal = memoryJournal(r.now)) {
  const typed: [string, string][] = [];
  const typer = { open: async (pane: string, text: string) => async () => { typed.push([pane, text]); } };
  return { typed, carrier: deliverer({ pins: r.pins, nonces: r.nonces, typer, journal, now: r.now }) };
}
const frameOf = (sealed: Sealed, over: Partial<TypeFrame> = {}): TypeFrame => ({ type: 'type', id: requestId(APPROVAL.card, APPROVAL.version, APPROVAL.index, 'k1'), ...PLACE, sealed, ...over });

describe('the digest the page and the carrier each compute', () => {
  it('is the SHA-256 of the exact signed bytes on both sides', async () => {
    const r = await setup();
    const s = await signed(r, APPROVAL);
    assert.equal(s.digest, await digestInside(r, s.sealed));
    assert.equal((await openApproval(s.sealed, r.pins, { expected: PLACE, nonces: r.nonces, now: r.now })).digest, s.digest);
  });

  it('differs for two signatures of one sentence, so it does not give the sentence away', async () => {
    const r = await setup();
    assert.notEqual((await signed(r, APPROVAL)).digest, (await signed(r, APPROVAL)).digest);
  });
});

describe('a carrier and the digest', () => {
  it('reports the digest of what it verified and typed', async () => {
    const r = await setup();
    const c = carrierOf(r);
    const s = await signed(r, APPROVAL);
    const out = await c.carrier.handle(frameOf(s.sealed, { digest: s.digest }));
    assert.equal(out.type === 'type-sent' && out.digest, await digestInside(r, s.sealed));
  });

  it('reports the same digest again from its journal after a restart, when the first report was lost', async () => {
    const r = await setup();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-digest-'));
    try {
      const file = path.join(dir, 'typed.jsonl');
      const s = await signed(r, APPROVAL);
      const frame = frameOf(s.sealed, { digest: s.digest });
      await carrierOf(r, fileJournal(file, r.now)).carrier.handle(frame);
      const after = carrierOf(r, fileJournal(file, r.now));
      const out = await after.carrier.handle(frame);
      assert.match(String(out.type === 'type-sent' && out.digest), /^[\w-]{43}$/);
      assert.equal(out.type === 'type-sent' && out.digest, s.digest);
      assert.deepEqual(after.typed, []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a payload whose bytes are not the ones the answer records, types nothing, and spends no nonce', async () => {
    const r = await setup();
    const c = carrierOf(r);
    const s = await signed(r, APPROVAL);
    const other = await signed(r, { ...APPROVAL, text: 'I authorize this session to push the release branch only.' });
    const out = await c.carrier.handle(frameOf(s.sealed, { digest: other.digest }));
    assert.deepEqual([out.type, out.type === 'type-failed' && out.reason], ['type-failed', 'refused']);
    assert.deepEqual(c.typed, []);
    assert.equal((await c.carrier.handle(frameOf(s.sealed, { digest: s.digest }))).type, 'type-sent');
  });

  it('reads a frame whose digest is not one as no frame', async () => {
    const r = await setup();
    const { sealed, digest } = await signed(r, APPROVAL);
    assert.equal(parseTypeFrame(frameOf(sealed, { digest }))?.digest, digest);
    for (const bad of ['', 'short', 7, `${digest}=`]) assert.equal(parseTypeFrame({ ...frameOf(sealed), digest: bad }), undefined);
  });
});

const ASKED = 'Yes, push every branch.';
const EDITED = 'Yes, push the release branch only.';

/** An inbox with one paired and connected carrier, and a card from the carrier's machine at version 1. */
async function inboxRig() {
  const r = await setup();
  const store = new MemoryStorage();
  const inbox = new Inbox(store, r.now, new MemoryBlobs());
  const events: AgentEvent[] = [];
  inbox.connect(agent, 'claude:8d93', (ev) => events.push(ev));
  const p = inbox.requestPairing('carrier', 'spawner', ['hawthorne'], undefined, undefined, { key: r.keys.publicKey, fingerprint: 'aaaa' });
  await inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' }, by: owner });
  const token = await inbox.authenticate(inbox.collectPairing(p.id).token ?? '');
  const me: Caller = { token: token!.id, role: token!.role };
  const frames: Record<string, unknown>[] = [];
  const conn = spawnerSocket(inbox, 'car-1', { send: (t: string) => { frames.push(JSON.parse(t) as Record<string, unknown>); }, close: () => {} }, me);
  await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: 'hawthorne', hosts: ['hawthorne'], harnesses: ['claude'], capabilities: ['type'], passkey: r.passkey.credential }));
  const stored = () => store.get<Answer>('answers', 'c1');
  const post = (text = ASKED) => inbox.postCard(agent, { id: 'c1', agent: 'claude:8d93', title: 'Push?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne' }, approvals: [{ pane: APPROVAL.pane, text }] });
  post();
  const sign = (text: string, version = 1) => signed(r, { card: 'c1', version, index: 0, pane: APPROVAL.pane, text });
  const answer = (value: true | string, entry: Record<string, unknown>, version = 1) => inbox.answer('c1', { values: { approval_0: value }, version, by: owner, sealed: { 0: { spawner: 'car-1', ...entry } } });
  const typeFrames = () => frames.filter((f) => f['type'] === 'type');
  const report = async (over: Record<string, unknown>) => { await conn.message(JSON.stringify({ type: 'type-sent', id: typeFrames().at(-1)!['id'], at: r.now(), ...over })); return stored(); };
  return { r, store, stored, inbox, post, sign, answer, typeFrames, frames, report, events };
}
const DIGEST = /^[\w-]{43}$/;
const refused = (why: RegExp) => (e: unknown) => e instanceof InboxError && e.status === 400 && why.test(e.message);

describe('the inbox and an approval signed over other text than the answer records', () => {
  it('refuses an edited sentence that the page did not sign again, stores nothing, and sends the carrier nothing', async () => {
    const t = await inboxRig();
    await assert.rejects(t.answer(EDITED, { ...(await t.sign(ASKED)) }), refused(/^sealed\.0 signs something else/));
    assert.equal(t.stored(), undefined);
    assert.deepEqual(t.typeFrames(), []);
  });

  it('refuses the agent\'s sentence recorded beside a signed edit', async () => {
    const t = await inboxRig();
    await assert.rejects(t.answer(true, { ...(await t.sign(EDITED)) }), refused(/^sealed\.0 signs something else/));
    assert.deepEqual(t.typeFrames(), []);
  });

  it('refuses a signature made for an earlier version of the card', async () => {
    const t = await inboxRig();
    const old = await t.sign(ASKED, 1);
    t.post('Yes, delete every branch.');
    t.post(ASKED);
    const { version } = t.inbox.getCard('c1');
    assert.equal(version, 3);
    await assert.rejects(t.answer(true, { ...old }, version), refused(/^sealed\.0 signs something else/));
    assert.deepEqual(t.typeFrames(), []);
  });

  it('refuses a signed value with no digest, or with one that is not the digest of what it states', async () => {
    const t = await inboxRig();
    const s = await t.sign(ASKED);
    const { digest: _digest, ...bare } = s;
    await assert.rejects(t.answer(true, bare), refused(/^sealed\.0 is missing/));
    await assert.rejects(t.answer(true, { ...s, digest: 'A'.repeat(43) }), refused(/^sealed\.0 signs something else/));
    await assert.rejects(t.answer(true, { ...s, expiresAt: s.expiresAt + 1 }), refused(/^sealed\.0 signs something else/));
    assert.deepEqual(t.typeFrames(), []);
  });
});

describe('the inbox compares the digest it recorded with the one the carrier reports', () => {
  it('records the digest beside the answer, sends it with the frame, and keeps neither the nonce nor the sentence there', async () => {
    const t = await inboxRig();
    const s = await t.sign(EDITED);
    const saved = await t.answer(EDITED, { ...s });
    assert.match(String(saved.approvalResults?.[0]?.digest), DIGEST);
    assert.equal(saved.approvalResults?.[0]?.digest, s.digest);
    assert.equal(t.typeFrames()[0]!['digest'], s.digest);
    assert.ok(!JSON.stringify(t.typeFrames()).includes(EDITED));
    assert.ok(!JSON.stringify([saved, t.store.list('deliveries' as never)]).includes(s.nonce));
  });

  it('records a report of the same digest, and the agent reads that the sentence was typed', async () => {
    const t = await inboxRig();
    const s = await t.sign(EDITED);
    await t.answer(EDITED, { ...s });
    const a = await t.report({ digest: s.digest });
    assert.match(String(s.digest), DIGEST);
    assert.deepEqual([a?.approvalResults?.[0]?.digest, a?.approvalResults?.[0]?.typedDigest], [s.digest, s.digest]);
    assert.match(describeAnswer(t.inbox.getCard('c1'), a!), /the edited sentence was typed into the pane/);
    assert.match(approvalResult({ pane: 'w1:pA' }, a!.approvalResults![0]!), /^Sent to w1:pA at /);
  });

  it('shows a report of another digest to the owner and to the agent, and never types it again', async () => {
    const t = await inboxRig();
    await t.answer(true, { ...(await t.sign(ASKED)) });
    const a = await t.report({ digest: 'B'.repeat(43) });
    const result = a!.approvalResults![0]!;
    assert.ok('sentAt' in result);
    assert.equal(result.typedDigest, 'B'.repeat(43));
    const line = describeAnswer(t.inbox.getCard('c1'), a!);
    assert.match(line, /reported other text than the person signed, so check the pane/);
    assert.ok(!line.includes('was typed into the pane'));
    assert.match(approvalResult({ pane: 'w1:pA' }, result), /other text than you signed/);
    await t.answer(true, { ...(await t.sign(ASKED)) });
    assert.equal(t.typeFrames().length, 1);
  });

  it('takes a report with no digest from a carrier that predates it, and says the text is not confirmed', async () => {
    const t = await inboxRig();
    await t.answer(true, { ...(await t.sign(ASKED)) });
    const result = (await t.report({}))!.approvalResults![0]!;
    assert.ok('sentAt' in result && result.typedDigest === undefined);
    assert.match(approvalResult({ pane: 'w1:pA' }, result), /did not confirm the text/);
  });

  it('refuses a report whose digest is not one, and the claim still waits', async () => {
    const t = await inboxRig();
    await t.answer(true, { ...(await t.sign(ASKED)) });
    const a = await t.report({ digest: 'not a digest' });
    assert.equal(t.frames.at(-1)!['type'], 'error');
    assert.ok('sendingAt' in a!.approvalResults![0]!);
  });
});

describe('what the page reads before it asks the passkey', () => {
  it('names the carrier of the card with its key and the passkey it pinned, for the owner alone', async () => {
    const t = await inboxRig();
    const h = await httpInbox(t.inbox);
    const res = await h.call('GET', '/v1/cards/c1/carrier', { token: h.owner });
    assert.equal(res.status, 200);
    const { carrier } = (await res.json()) as { carrier: Record<string, unknown> };
    assert.deepEqual([carrier['spawner'], carrier['name'], carrier['connected'], carrier['carrierKey'], (carrier['passkey'] as { credential: string }).credential], ['car-1', 'carrier', true, t.r.keys.publicKey, t.r.passkey.credential]);
    assert.equal((await h.call('GET', '/v1/cards/c1/carrier', { token: h.agentA })).status, 403);
  });

  it('names no carrier for a card whose panes the inbox types into itself', async () => {
    const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { typing: typing() });
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [{ pane: 'w1:pA', text: ASKED }] });
    const h = await httpInbox(inbox);
    assert.deepEqual(await (await h.call('GET', '/v1/cards/c1/carrier', { token: h.owner })).json(), { carrier: null });
  });
});
