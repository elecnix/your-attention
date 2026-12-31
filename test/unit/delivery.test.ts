// The carrier's side of a delivery: one `type` frame in, one outcome out. The journal answers first, so a frame the
// inbox sends again reports what happened and types nothing; only a payload that passes every check of the sealed
// approval types, and a nonce is taken once for one request id. SPEC.md, "Delivering to a carrier".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { memoryNonces } from '../../src/core/approval-payload.ts';
import { deliverer, parseTypeFrame, type TypeFrame } from '../../src/core/delivery.ts';
import { SEAL_ALG } from '../../src/core/sealed.ts';
import { memoryJournal, TYPE_FAILURES, TypeRefusal, requestId, type PaneTyper } from '../../src/core/typing.ts';
import { fileNonces } from '../../src/node/nonces.ts';
import { signApproval } from '../../web/approval-seal.js';
import { APPROVAL, setup, signWith, type AssertOptions } from './approval-fixture.ts';

type Rig = Awaited<ReturnType<typeof setup>>;

const sign = async (r: Rig, opts: AssertOptions = {}, approval = APPROVAL) =>
  (await signApproval(approval, { carrierKey: r.keys.publicKey, passkey: r.passkey }, { sign: signWith(r.auth, opts), now: r.now })).sealed;

/** A pane that records what it was typed, and refuses while `refusing` names a reason. */
function pane() {
  const typed: [string, string][] = [];
  const state: { refusing?: string } = {};
  const typer: PaneTyper = {
    open: async (p, text) => {
      if (state.refusing) throw new TypeRefusal('busy', state.refusing);
      return async () => { typed.push([p, text]); };
    },
  };
  return { typed, state, typer };
}

const frame = async (r: Rig, over: Partial<TypeFrame> = {}, claim = 'k1'): Promise<TypeFrame> => ({
  type: 'type', id: requestId(APPROVAL.card, APPROVAL.version, APPROVAL.index, claim), card: APPROVAL.card, version: APPROVAL.version, index: APPROVAL.index, pane: APPROVAL.pane, sealed: await sign(r), ...over,
});

function rig(r: Rig, nonces = r.nonces, journal = memoryJournal(r.now)) {
  const p = pane();
  return { ...p, journal, nonces, carrier: deliverer({ pins: r.pins, nonces, typer: p.typer, journal, now: r.now }) };
}

describe('a carrier given a type frame', () => {
  it('types the approved sentence into its pane once, and reports it sent', async () => {
    const r = await setup();
    const c = rig(r);
    const out = await c.carrier.handle(await frame(r));
    assert.equal(out.type, 'type-sent');
    assert.deepEqual(c.typed, [[APPROVAL.pane, APPROVAL.text]]);
  });

  it('reports a sent id again, and types nothing, even when the payload has expired and the sealed value is garbage', async () => {
    const r = await setup();
    const c = rig(r);
    const first = await frame(r);
    const sent = await c.carrier.handle(first);
    r.clock.at += 60 * 60_000;
    const again = await c.carrier.handle({ ...first, sealed: { alg: 'x', key: '', iv: '', data: '' } });
    assert.equal(again.type, 'type-sent');
    assert.equal(again.id, first.id);
    assert.equal(again.type === 'type-sent' && sent.type === 'type-sent' && again.at, sent.type === 'type-sent' && sent.at);
    assert.equal(c.typed.length, 1);
  });

  it('reports uncertain for an id that started and never finished, and types nothing', async () => {
    const r = await setup();
    const c = rig(r);
    const f = await frame(r);
    c.journal.write(f.id, 'started', r.now());
    const out = await c.carrier.handle(f);
    assert.deepEqual([out.type, out.type === 'type-failed' && out.reason], ['type-failed', 'uncertain']);
    assert.deepEqual(c.typed, []);
  });

  it('lets the same id try again after a failure before it started, with the nonce it already took', async () => {
    const r = await setup();
    const c = rig(r);
    const f = await frame(r);
    c.state.refusing = 'the input box holds text';
    const first = await c.carrier.handle(f);
    assert.deepEqual([first.type, first.type === 'type-failed' && first.reason], ['type-failed', 'busy']);
    c.state.refusing = undefined;
    const second = await c.carrier.handle(f);
    assert.equal(second.type, 'type-sent');
    assert.equal(c.typed.length, 1);
  });

  it('refuses the same payload under another id: a sealed value is one approval', async () => {
    const r = await setup();
    const c = rig(r);
    const sealed = await sign(r);
    assert.equal((await c.carrier.handle(await frame(r, { sealed }, 'k1'))).type, 'type-sent');
    const out = await c.carrier.handle(await frame(r, { sealed }, 'k2'));
    assert.deepEqual([out.type, out.type === 'type-failed' && out.reason, out.type === 'type-failed' && /already used/.test(out.detail)], ['type-failed', 'refused', true]);
    assert.equal(c.typed.length, 1);
  });

  it('reports refused, and types nothing, for each frame that a carrier must not obey', async () => {
    const r = await setup();
    const other = await setup();
    const cases: [string, Partial<TypeFrame>][] = [
      ['a sealed value no one signed', { sealed: await r.envelope(JSON.stringify({ x: 1 })) }],
      ['a value sealed to another carrier', { sealed: await sign(other) }],
      ['another pane than the signed one', { pane: 'w1:pB' }],
      ['another card than the signed one', { card: 'c9' }],
      ['another version than the signed one', { version: 3 }],
      ['another approval than the signed one', { index: 1 }],
    ];
    const c = rig(r);
    for (const [name, over] of cases) {
      const out = await c.carrier.handle(await frame(r, over, name));
      assert.deepEqual([name, out.type, out.type === 'type-failed' && out.reason], [name, 'type-failed', 'refused']);
    }
    assert.deepEqual(c.typed, []);
  });

  it('reports expired for a payload past its time, and nothing is typed', async () => {
    const r = await setup();
    const c = rig(r);
    const f = await frame(r);
    r.clock.at += 6 * 60_000;
    const out = await c.carrier.handle(f);
    assert.deepEqual([out.type, out.type === 'type-failed' && out.reason], ['type-failed', 'expired']);
    assert.deepEqual(c.typed, []);
  });

  it('reports refused, not expired, for a payload that expires further ahead than the carrier takes', async () => {
    const r = await setup();
    const c = rig(r);
    const f = await frame(r);
    r.clock.at -= 20 * 60_000;
    const out = await c.carrier.handle(f);
    assert.deepEqual([out.type, out.type === 'type-failed' && out.reason], ['type-failed', 'refused']);
  });

  it('holds no pinned passkey: it refuses, and says to pin one', async () => {
    const r = await setup();
    const p = pane();
    const out = await deliverer({ pins: undefined, nonces: r.nonces, typer: p.typer, journal: memoryJournal(r.now), now: r.now }).handle(await frame(r));
    assert.deepEqual([out.type, out.type === 'type-failed' && out.reason], ['type-failed', 'refused']);
    assert.match(out.type === 'type-failed' ? out.detail : '', /pin/);
    assert.deepEqual(p.typed, []);
  });

  it('types one request at a time for one id: two frames at once type once', async () => {
    const r = await setup();
    const c = rig(r);
    const f = await frame(r);
    const [a, b] = await Promise.all([c.carrier.handle(f), c.carrier.handle(f)]);
    assert.deepEqual([a.type, b.type], ['type-sent', 'type-sent']);
    assert.equal(c.typed.length, 1);
  });

  it('names the reasons the inbox may record', () => {
    assert.ok(TYPE_FAILURES.includes('refused') && TYPE_FAILURES.includes('expired'));
  });
});

describe('what a carrier takes from a frame', () => {
  it('keeps the fields of a type frame, and nothing else', () => {
    const f = { type: 'type', id: 'c1@2#0/k1', card: 'c1', version: 2, index: 0, pane: 'w1:pA', sealed: { alg: SEAL_ALG, key: 'k', iv: 'i', data: 'd' }, text: 'smuggled' };
    assert.deepEqual(parseTypeFrame(f), { type: 'type', id: 'c1@2#0/k1', card: 'c1', version: 2, index: 0, pane: 'w1:pA', sealed: { alg: SEAL_ALG, key: 'k', iv: 'i', data: 'd' } });
  });

  it('reads a frame with a missing or mistyped field as no frame', () => {
    const f = { type: 'type', id: 'c1@2#0/k1', card: 'c1', version: 2, index: 0, pane: 'w1:pA', sealed: { alg: SEAL_ALG, key: 'k', iv: 'i', data: 'd' } };
    for (const bad of [{ ...f, id: 1 }, { ...f, version: '2' }, { ...f, index: -1 }, { ...f, sealed: 'x' }, { ...f, pane: undefined }, null, 'x']) assert.equal(parseTypeFrame(bad), undefined);
  });
});

describe('the nonces a carrier keeps', () => {
  it('takes a nonce for one request id: that id may meet it again, and another may not', () => {
    const n = memoryNonces(() => 1000);
    n.add('n1', 5000, 'a');
    assert.equal(n.has('n1', 'a'), false);
    assert.equal(n.has('n1', 'b'), true);
    assert.equal(n.has('n1'), true);
    assert.equal(n.has('n2', 'a'), false);
  });

  it('survives a restart in a file only its owner reads, and forgets a nonce once it has expired', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-nonces-'));
    try {
      const file = path.join(dir, 'nonces.jsonl');
      let at = 1000;
      const first = fileNonces(file, () => at);
      first.add('n1', 5000, 'a');
      first.add('n2', 2000, 'b');
      if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      const after = fileNonces(file, () => at);
      assert.equal(after.has('n1', 'b'), true, 'a restart keeps a nonce');
      assert.equal(after.has('n1', 'a'), false, 'and the id that took it');
      at = 3000;
      assert.equal(fileNonces(file, () => at).has('n2', 'a'), false, 'an expired nonce goes');
      assert.equal(fileNonces(file, () => at).has('n1', 'b'), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a nonce added after a line cut short by a crash, across a restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-nonces-'));
    try {
      const file = path.join(dir, 'nonces.jsonl');
      fs.writeFileSync(file, `${JSON.stringify({ nonce: 'n1', expiresAt: 5000, id: 'a' })}\n{"nonce":"n2","expi`, { mode: 0o600 });
      fileNonces(file, () => 1000).add('n3', 5000, 'c');
      const again = fileNonces(file, () => 1000);
      assert.equal(again.has('n1', 'b'), true);
      assert.equal(again.has('n3', 'b'), true, 'the record after the cut line stands on its own line');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads a file with a line cut short by a crash, and a line that is no entry', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-nonces-'));
    try {
      const file = path.join(dir, 'nonces.jsonl');
      fs.writeFileSync(file, `${JSON.stringify({ nonce: 'n1', expiresAt: 5000, id: 'a' })}\n{"nonce":"n2","expi\n[]\n`, { mode: 0o600 });
      const n = fileNonces(file, () => 1000);
      assert.equal(n.has('n1', 'b'), true);
      assert.equal(n.has('n2', 'b'), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
