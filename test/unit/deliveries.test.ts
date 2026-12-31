// The inbox's side of a delivery to a carrier: a paired client that types an approved sentence on its own computer. The
// inbox routes sealed bytes it cannot read, holds the agent's answer until the carrier reports, and keeps the sentence
// nowhere but on the card. SPEC.md, "Delivering to a carrier".
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeAnswer } from '../../src/client.ts';
import { InboxError } from '../../src/core/errors.ts';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { SEAL_ALG } from '../../src/core/sealed.ts';
import { spawnerSocket } from '../../src/core/spawners.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { AgentEvent, Answer, Sealed } from '../../src/core/types.ts';
import { approvalDigest, keyId } from '../../src/core/approval-payload.ts';
import { newSealKeys } from '../../src/core/sealed.ts';
import { agent, owner } from './fixture.ts';

const TEXT = 'Yes, push the tag v1.2.0 now.';
const PANE = 'w6P:p2';
const START = 1_800_000_000_000;
const WINDOW = 5 * 60_000;
const sealed = (n = 1): Sealed => ({ alg: SEAL_ALG, key: `key${n}`, iv: `iv${n}`, data: `ciphertext${n}` });

class FakeWs {
  sent: Record<string, unknown>[] = [];
  closed: { code?: number; reason?: string } | undefined;
  send(text: string) { this.sent.push(JSON.parse(text) as Record<string, unknown>); }
  close(code?: number, reason?: string) { this.closed = { code, reason }; }
  of(type: string) { return this.sent.filter((f) => f['type'] === type); }
}

async function rig(fetcher?: typeof fetch) {
  let now = START;
  const clock = { now: () => now, advance: (ms: number) => { now += ms; } };
  const store = new MemoryStorage();
  const inbox = new Inbox(store, clock.now, new MemoryBlobs(), fetcher ? { fetch: fetcher } : {});
  const events: AgentEvent[] = [];
  inbox.connect(agent, 'claude:8d93', (ev) => events.push(ev));
  const answers = () => events.filter((e): e is Extract<AgentEvent, { type: 'answer' }> => e.type === 'answer');

  /** Pair a spawner for `host`; with `carrier`, it pairs with the key of a carrier, as the reference spawner does. */
  async function pair(name: string, hosts: string[], withKey: boolean, machines?: unknown) {
    const keys = withKey ? await newSealKeys() : undefined;
    const p = inbox.requestPairing(name, 'spawner', hosts, machines, undefined, keys ? { key: keys.publicKey, fingerprint: 'aaaa' } : undefined);
    await inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' }, by: owner });
    const token = await inbox.authenticate(inbox.collectPairing(p.id).token ?? '');
    assert.ok(token);
    const me: Caller = { token: token.id, role: token.role };
    return { me, keys };
  }

  async function dial(me: Caller, id: string, hosts: string[], extra: Record<string, unknown> = {}) {
    const ws = new FakeWs();
    const conn = spawnerSocket(inbox, id, ws, me);
    await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: hosts[0], hosts, harnesses: ['claude'], capabilities: ['type'], instance: 'p1', ...extra }));
    return { ws, conn };
  }

  /** A carrier that is paired and connected, serving `hawthorne`. */
  async function carrier(sid = 'car-1', extra: Record<string, unknown> = {}) {
    const p = await pair(`carrier ${sid}`, ['hawthorne'], true);
    return { ...p, sid, ...(await dial(p.me, sid, ['hawthorne'], extra)) };
  }

  const post = (id = 'c1', host = 'hawthorne') => inbox.postCard(agent, { id, agent: 'claude:8d93', title: 'Push it?', origin: { harness: 'claude', session: '8d93', host, name: 'fix-login' }, approvals: [{ pane: PANE, text: TEXT }] });
  const answer = (id: string, spawnerId: string, over: Record<string, unknown> = {}, version = 1) =>
    signedEntry(id, spawnerId, version, over['values'] as { approval_0?: unknown } | undefined).then((entry) => inbox.answer(id, { values: { approval_0: true }, version, by: owner, sealed: { 0: entry }, ...over } as never));
  /** An entry of `sealed` as the page sends it, with the digest of what the answer records. The ciphertext is a stand-in. */
  const signedEntry = async (id: string, spawner: string, version = 1, values: { approval_0?: unknown } = {}, n = 1) => {
    const expiresAt = clock.now() + WINDOW;
    const text = typeof values.approval_0 === 'string' ? values.approval_0 : inbox.getCard(id).approvals![0]!.text;
    const key = inbox.spawners.carrierKey(spawner);
    return { spawner, sealed: sealed(n), nonce: `nonce${n}`, expiresAt, digest: key ? await approvalDigest({ card: id, carrier: await keyId(key), expiresAt, index: 0, nonce: `nonce${n}`, pane: PANE, text, version }) : 'A'.repeat(43) };
  };
  return { inbox, store, clock, events, answers, pair, dial, carrier, post, answer, signedEntry };
}

const stored = (t: { store: MemoryStorage }, id = 'c1') => t.store.get<Answer>('answers', id);
const results = (a: Answer) => a.approvalResults ?? [];
/** The whole stored state as one string, every collection but the cards. */
const dump = (store: MemoryStorage, skip: string[] = ['cards']): string => JSON.stringify(['answers', 'tokens', 'pairings', 'presence', 'meta', 'subscriptions', 'outbox', 'spawners', 'starts', 'deliveries', 'live', 'summaries', 'audit'].filter((c) => !skip.includes(c)).map((c) => [c, store.list(c as never)]));

describe('a carrier says hello', () => {
  it('names the type capability and the passkey it pinned, which the owner reads', async () => {
    const t = await rig();
    await t.carrier('car-1', { passkey: 'cred-1' });
    const row = t.inbox.spawners.publicList().find((s) => s.id === 'car-1');
    assert.deepEqual([row?.capabilities, row?.passkey], [['type'], 'cred-1']);
  });

  it('refuses a passkey that is no credential id', async () => {
    const t = await rig();
    const p = await t.pair('c', ['hawthorne'], true);
    const { ws } = await t.dial(p.me, 'car-1', ['hawthorne'], { passkey: { x: 1 } });
    assert.equal(ws.closed?.code, 4400);
  });
});

describe('a card with approvals, on an inbox with no machine of its own', () => {
  it('is refused with the host and the pane, and the way to type it by hand, until a carrier serves the host', async () => {
    const t = await rig();
    assert.throws(() => t.post(), (e: unknown) => e instanceof InboxError && e.status === 400 && /hawthorne/.test(e.message) && /w6P:p2/.test(e.message) && /inline code/.test(e.message));
    await t.carrier();
    assert.equal(t.post().id, 'c1');
  });

  it('with one carrier, for hawthorne, refuses a card for another host at the post with this exact sentence, and types the approval for hawthorne', async () => {
    const t = await rig();
    const c = await t.carrier();
    const refusal = "this inbox does not type into pane w6P:p2 on vandenberg: no client on that machine types approvals. Put the sentence in inline code in the card's text, so the person can copy it and type it into that pane";
    assert.throws(() => t.post('far', 'vandenberg'), (e: unknown) => e instanceof InboxError && e.status === 400 && e.message === refusal);
    assert.equal(t.store.get('cards', 'far'), undefined, 'the refused card was never stored');
    t.post();
    await t.answer('c1', c.sid);
    assert.equal(c.ws.of('type').length, 1, 'the carrier of hawthorne typed the approval');
  });

  it('decides by the card\'s machine id when the pairing approved machine ids, and by host when it approved none', async () => {
    const M = 'a1'.repeat(16);
    const t = await rig();
    const card = (id: string, machine?: string) => t.inbox.postCard(agent, { id, agent: 'claude:8d93', title: 'Push it?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne', ...(machine !== undefined ? { machine } : {}) }, approvals: [{ pane: PANE, text: 'Yes, push.' }] });
    const p = await t.pair('with ids', ['hawthorne'], true, [{ host: 'hawthorne', id: M }]);
    await t.dial(p.me, 'car-1', ['hawthorne'], { machines: [{ host: 'hawthorne', id: M }] });
    assert.equal(card('c1', M).id, 'c1', 'an approved machine id');
    assert.throws(() => card('c2', 'b2'.repeat(16)), (e: unknown) => e instanceof InboxError && e.status === 400, 'a machine id the pairing did not approve, on an approved host');
    assert.equal(card('c3').id, 'c3', 'a card with no machine id goes by its host');
    assert.equal(card('c4', '').id, 'c4', 'an empty machine id says nothing, so the host decides');
  });

  it('serves a card that has a machine id by host when its pairing approved no machine ids', async () => {
    const t = await rig();
    await t.carrier();
    assert.equal(t.inbox.postCard(agent, { id: 'c1', agent: 'claude:8d93', title: 'Push it?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne', machine: 'c3'.repeat(16) }, approvals: [{ pane: PANE, text: 'Yes, push.' }] }).id, 'c1');
  });

  it('needs the carrier to serve that host', async () => {
    const t = await rig();
    await t.carrier();
    assert.throws(() => t.post('c2', 'elsewhere'), (e: unknown) => e instanceof InboxError && e.status === 400 && /elsewhere/.test(e.message));
  });

  it('needs a spawner that paired with a carrier key and said hello with type', async () => {
    const t = await rig();
    const plain = await t.pair('plain', ['hawthorne'], false);
    await t.dial(plain.me, 'plain-1', ['hawthorne']);
    assert.throws(() => t.post(), InboxError, 'a spawner with no carrier key');
    const quiet = await t.pair('quiet', ['hawthorne'], true);
    await t.dial(quiet.me, 'quiet-1', ['hawthorne'], { capabilities: ['resume'] });
    assert.throws(() => t.post(), InboxError, 'a carrier that does not say it types');
  });

  it('is accepted while the carrier is away, once it said hello with type', async () => {
    const t = await rig();
    const c = await t.carrier();
    c.conn.close();
    assert.equal(t.post().id, 'c1');
  });
});

describe('an answer that turns on a remote approval', () => {
  it('is refused with a 400 that names the field when the signed value is missing, and nothing is stored', async () => {
    const t = await rig();
    await t.carrier();
    t.post();
    await assert.rejects(t.inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner }), (e: unknown) => e instanceof InboxError && e.status === 400 && /sealed\.0/.test(e.message));
    assert.equal(stored(t), undefined);
  });

  it('takes a sentence the person edited only with a signed value, and keeps the edit out of the record that waits', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    const edited = 'Yes, push the tag v1.2.0 after lunch.';
    await assert.rejects(t.inbox.answer('c1', { values: { approval_0: edited }, version: 1, by: owner }), (e: unknown) => e instanceof InboxError && e.status === 400 && /sealed\.0 is missing/.test(e.message));
    assert.equal(stored(t), undefined);
    const saved = await t.answer('c1', c.sid, { values: { approval_0: edited } });
    assert.deepEqual(saved.values, { approval_0: edited });
    assert.equal(saved.approvalResults?.[0]?.asked, TEXT);
    assert.equal(c.ws.of('type').length, 1);
    assert.ok(!JSON.stringify(c.ws.sent).includes('after lunch') && !dump(t.store, ['cards', 'answers', 'live', 'summaries', 'audit']).includes('after lunch'));
  });

  it('is refused for a signed value that is not sealed, one for another approval than the card has, or one for a carrier that is not paired', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    const bad: Record<string, unknown>[] = [
      { 0: { ...(await t.signedEntry('c1', c.sid)), sealed: 'x' } },
      { 0: { ...(await t.signedEntry('c1', c.sid)), sealed: { alg: 'nope', key: 'k', iv: 'i', data: 'd' } } },
      { 0: { ...(await t.signedEntry('c1', c.sid)), spawner: 'notpaired' } },
      { 0: { ...(await t.signedEntry('c1', c.sid)), spawner: undefined } },
      { 0: await t.signedEntry('c1', c.sid), 7: await t.signedEntry('c1', c.sid) },
    ];
    for (const sealedInput of bad) {
      await assert.rejects(t.inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner, sealed: sealedInput } as never), (e: unknown) => e instanceof InboxError && e.status === 400, JSON.stringify(sealedInput).slice(0, 60));
    }
    assert.equal(stored(t), undefined);
  });

  it('is refused for a carrier that is paired but does not serve the card\'s machine', async () => {
    const t = await rig();
    await t.carrier();
    const far = await t.pair('far', ['vandenberg'], true);
    await t.dial(far.me, 'far-1', ['vandenberg']);
    t.post();
    await assert.rejects(t.answer('c1', 'far-1'), (e: unknown) => e instanceof InboxError && e.status === 400);
  });

  it('needs no signed value for an approval that is off', async () => {
    const t = await rig();
    await t.carrier();
    t.post();
    const off = await t.inbox.answer('c1', { values: { approval_0: false }, version: 1, by: owner });
    assert.deepEqual(results(off), []);
  });

  it('does not use a signed value that an agent supplies', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    const saved = await t.inbox.answer('c1', { values: { approval_0: true }, version: 1, by: agent, sealed: { 0: await t.signedEntry('c1', c.sid) } } as never);
    assert.deepEqual(results(saved), [], 'an agent\'s answer approves nothing');
    assert.deepEqual(c.ws.of('type'), [], 'no frame goes for an agent\'s answer');
    assert.equal(t.store.list('deliveries' as never).length, 0, 'no record keeps an agent\'s sealed value');
  });

  it('sends the carrier one type frame of ids and sealed bytes, never the sentence, and holds the agent\'s answer', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    const saved = await t.answer('c1', c.sid);
    const [frame] = c.ws.of('type');
    const claim = results(saved)[0] && 'claim' in results(saved)[0]! ? (results(saved)[0] as { claim: string }).claim : '';
    assert.deepEqual(frame, { type: 'type', id: `c1@1#0/${claim}`, card: 'c1', version: 1, index: 0, pane: PANE, sealed: sealed(), digest: (await t.signedEntry('c1', c.sid)).digest });
    assert.ok(!JSON.stringify(c.ws.sent).includes('Yes, push'), 'the sentence never goes to the carrier');
    assert.deepEqual(t.answers(), [], 'the agent has no answer yet');
    assert.ok('sendingAt' in results(saved)[0]!);
  });

  it('creates one record for one approval: a second answer while it waits adds none', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    await t.answer('c1', c.sid);
    await t.answer('c1', c.sid, { sealed: { 0: await t.signedEntry('c1', c.sid, 1, {}, 2) } });
    assert.equal(c.ws.of('type').length, 1, 'the second answer sent no second frame, so `type` ran once');
    const records = t.store.list<{ sealed: unknown }>('deliveries' as never);
    assert.equal(records.length, 1, 'one record in the store');
    assert.deepEqual(records[0]!.sealed, sealed(), 'it keeps the first sealed value, not the second');
  });

  it('calls the webhook of a card that moved while its approval waits once, and only after the outcome', async () => {
    for (const ending of ['a report', 'the end of the window'] as const) {
      const calls: { name: string; result: unknown }[] = [];
      const t = await rig((async (url: string | URL | Request, init?: RequestInit) => {
        const { answer } = JSON.parse(String(init?.body)) as { answer: Answer };
        calls.push({ name: String(url).split('/').at(-1)!, result: answer.approvalResults?.[0] });
        return new Response(null, { status: 200 });
      }) as typeof fetch);
      const settle = async () => { while (t.inbox.deliveries.size) await Promise.all([...t.inbox.deliveries]); };
      for (const [name, id] of [['old', 'claude:8d93'], ['new', 'claude:next']] as const) {
        const { card } = t.inbox.subscribe(agent, { agent: id, title: 'Answers by webhook', system: { type: 'subscribe', webhook: { url: `https://example.com/${name}` } } });
        await t.inbox.answer(card.id, { values: { choice: 'approve' }, by: owner });
      }
      const c = await t.carrier();
      t.post();
      await t.answer('c1', c.sid);
      t.inbox.handOver(owner, 'c1', { to: 'claude:next' });
      await t.inbox.deliverAnswers();
      await settle();
      assert.equal(calls.length, 0, 'no webhook hears of the answer while its approval waits');
      if (ending === 'a report') c.conn.message(JSON.stringify({ type: 'type-sent', id: c.ws.of('type')[0]!['id'], at: START }));
      else { t.clock.advance(WINDOW + 60_000); t.inbox.sweep(); }
      await new Promise((done) => setImmediate(done));
      await t.inbox.deliverAnswers();
      await settle();
      assert.deepEqual(calls.map((x) => x.name), ['new'], ending);
      assert.ok(calls[0]!.result && !('sendingAt' in (calls[0]!.result as object)), 'the call has the outcome');
      assert.equal(t.inbox.state().states['c1'], 'read');
    }
  });

  it('keeps the sentence and the sealed bytes out of the answer, the history, the webhook event and every other row', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    const saved = await t.answer('c1', c.sid);
    const wire = JSON.stringify(saved);
    assert.ok(!wire.includes('ciphertext1') && !wire.includes(TEXT));
    const [frame] = c.ws.of('type');
    c.conn.message(JSON.stringify({ type: 'type-sent', id: frame!['id'], at: START }));
    await new Promise((r) => setImmediate(r));
    const other = dump(t.store);
    assert.ok(!other.includes(TEXT), 'no row but the card holds the sentence');
    assert.ok(!other.includes('ciphertext1'), 'no row holds the sealed bytes once the record settled');
  });

  it('holds the sealed bytes in a record of their own while it waits, and in no other row', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    await t.answer('c1', c.sid);
    const rows = t.store.list('deliveries' as never) as { id: string; sealed: Sealed }[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.sealed.data, 'ciphertext1');
    assert.ok(!dump(t.store, ['cards', 'deliveries']).includes('ciphertext1'));
    assert.ok(!JSON.stringify(rows).includes(TEXT));
  });
});

describe('what the carrier reports', () => {
  async function waiting() {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    const saved = await t.answer('c1', c.sid);
    const [frame] = c.ws.of('type');
    return { ...t, c, id: String(frame?.['id']), saved };
  }
  const flush = () => new Promise((r) => setImmediate(r));

  it('records sent, gives the agent the answer with that line, drops the record and acknowledges', async () => {
    const t = await waiting();
    await t.c.conn.message(JSON.stringify({ type: 'type-sent', id: t.id, at: START + 1000 }));
    const got = stored(t);
    assert.deepEqual(results(got!)[0] && 'sentAt' in results(got!)[0]! && (results(got!)[0] as { sentAt: number }).sentAt, START + 1000);
    assert.equal(t.answers().length, 1);
    assert.match(describeAnswer(t.inbox.getCard('c1'), t.answers()[0]!.answer), /your sentence was typed into the pane at \d\d:\d\d UTC/);
    assert.equal((t.store.list('deliveries' as never) as unknown[]).length, 0);
    assert.deepEqual(t.c.ws.of('ack').map((a) => a['id']), [t.id]);
    await flush();
  });

  it('records a refusal with its reason, and the agent reads a fixed clause that holds none of the carrier\'s words', async () => {
    const t = await waiting();
    await t.c.conn.message(JSON.stringify({ type: 'type-failed', id: t.id, reason: 'refused', detail: 'another passkey signed this: pin it at this carrier first' }));
    const r = results(stored(t)!)[0] as { error: string; reason: string };
    assert.deepEqual([r.reason, r.error], ['refused', 'another passkey signed this: pin it at this carrier first']);
    const line = describeAnswer(t.inbox.getCard('c1'), t.answers()[0]!.answer).split('\n').find((l) => l.includes('Approval 1'))?.replace(/^\[\S+\] /, '');
    assert.equal(line, `Approval 1 for pane ${PANE}: approved, but not sent: the machine that types it refused the approval.`);
  });

  it('reads a carrier\'s expired report as its time running out at the machine, and offers nothing else in the line', async () => {
    const t = await waiting();
    await t.c.conn.message(JSON.stringify({ type: 'type-failed', id: t.id, reason: 'expired', detail: 'the approval expired: approve it again' }));
    const line = describeAnswer(t.inbox.getCard('c1'), t.answers()[0]!.answer).split('\n').find((l) => l.includes('Approval 1'))?.replace(/^\[\S+\] /, '');
    assert.equal(line, `Approval 1 for pane ${PANE}: approved, but not sent: it was not typed, because its time ran out at the machine.`);
  });

  it('refuses a report from another spawner and one with a reason it has none for', async () => {
    const t = await waiting();
    const other = await t.carrier('car-2');
    await other.conn.message(JSON.stringify({ type: 'type-sent', id: t.id, at: START }));
    assert.equal(other.ws.of('error').length, 1);
    await t.c.conn.message(JSON.stringify({ type: 'type-failed', id: t.id, reason: 'made-up', detail: 'x' }));
    assert.equal(t.c.ws.of('error').length, 1);
    assert.deepEqual(t.answers(), [], 'the answer is still held');
    const held = results(stored(t)!);
    assert.equal(held.length, 1, 'the answer still carries its one approval result');
    assert.ok(held[0] && 'sendingAt' in held[0] && 'claim' in held[0], 'and its claim still waits');
  });

  it('ends a record that still reads stored when its own carrier reports it, and refuses another spawner\'s report of it', async () => {
    const t = await waiting();
    const record = t.store.get<{ state: string }>('deliveries' as never, t.id)!;
    t.store.put('deliveries' as never, t.id, { ...record, state: 'stored' });
    const other = await t.carrier('car-2');
    await other.conn.message(JSON.stringify({ type: 'type-sent', id: t.id, at: START }));
    assert.equal(other.ws.of('error').length, 1);
    assert.ok(t.store.get('deliveries' as never, t.id), 'another spawner ends nothing');
    await t.c.conn.message(JSON.stringify({ type: 'type-sent', id: t.id, at: START + 1000 }));
    assert.deepEqual(t.c.ws.of('ack').map((a) => a['id']), [t.id]);
    assert.equal(t.store.get('deliveries' as never, t.id), undefined, 'the record ended');
    assert.equal(t.answers().length, 1, 'the agent has the answer');
  });

  it('keeps a report of a claim that was settled already from reopening the answer', async () => {
    const t = await waiting();
    await t.c.conn.message(JSON.stringify({ type: 'type-failed', id: t.id, reason: 'uncertain', detail: 'it may have been typed' }));
    const first = JSON.stringify(stored(t));
    await t.c.conn.message(JSON.stringify({ type: 'type-sent', id: t.id, at: START }));
    assert.equal(JSON.stringify(stored(t)), first);
    assert.equal(t.answers().length, 1);
    assert.deepEqual(t.c.ws.of('ack').map((f) => f['id']), [t.id, t.id], 'the late report is acknowledged, so the journal stops offering it');
    assert.equal(t.c.ws.of('error').length, 0);
  });

  it('acknowledges a report that arrives after the window ended, and changes nothing, tells the agent nothing and stores nothing', async () => {
    const t = await waiting();
    t.clock.advance(6 * 60_000);
    t.inbox.sweep();
    const settled = JSON.stringify(stored(t));
    const told = t.answers().length;
    await t.c.conn.message(JSON.stringify({ type: 'type-sent', id: t.id, at: START }));
    assert.equal(JSON.stringify(stored(t)), settled);
    assert.equal(t.answers().length, told);
    assert.equal(t.store.list('deliveries').length, 0);
    assert.equal(t.c.ws.of('ack').at(-1)?.['id'], t.id);
    assert.equal(t.c.ws.of('error').length, 0);
  });

  it('sends the frame again at each hello of the carrier until it reports, with the same id', async () => {
    const t = await waiting();
    t.c.conn.close();
    const again = await t.dial(t.c.me, t.c.sid, ['hawthorne']);
    assert.deepEqual(again.ws.of('type').map((f) => f['id']), [t.id]);
    assert.deepEqual(t.answers(), []);
  });
});

describe('a carrier that is away', () => {
  it('receives a stored record at its hello, and types it once it is back before the payload expires', async () => {
    const t = await rig();
    const c = await t.carrier();
    c.conn.close();
    t.post();
    await t.answer('c1', c.sid);
    assert.deepEqual(t.store.list<{ state: string }>('deliveries' as never).map((r) => r.state), ['stored'], 'a record waits for the carrier');
    assert.deepEqual(c.ws.of('type'), []);
    t.clock.advance(60_000);
    const back = await t.dial(c.me, c.sid, ['hawthorne']);
    assert.equal(back.ws.of('type').length, 1);
    assert.deepEqual(t.answers(), []);
  });

  it('types nothing when the card was dismissed while the carrier was away, and ends the claim as expired', async () => {
    const t = await rig();
    const c = await t.carrier();
    c.conn.close();
    t.post();
    await t.answer('c1', c.sid);
    assert.deepEqual(t.store.list<{ state: string }>('deliveries' as never).map((r) => r.state), ['stored'], 'a record waits for the carrier');
    t.inbox.dismiss(owner, 'c1');
    t.clock.advance(60_000);
    const back = await t.dial(c.me, c.sid, ['hawthorne']);
    assert.equal(back.ws.of('type').length, 0, 'a sentence nobody wants any more is not sent');
    assert.equal(t.store.list('deliveries' as never).length, 0);
    const r = results(stored(t)!)[0];
    assert.ok(r && 'error' in r && r.reason === 'expired');
  });

  it('types nothing when the card was deleted while the carrier was away', async () => {
    const t = await rig();
    const c = await t.carrier();
    c.conn.close();
    t.post();
    await t.answer('c1', c.sid);
    assert.deepEqual(t.store.list<{ state: string }>('deliveries' as never).map((r) => r.state), ['stored'], 'a record waits for the carrier');
    t.store.delete('cards', 'c1');
    const back = await t.dial(c.me, c.sid, ['hawthorne']);
    assert.equal(back.ws.of('type').length, 0);
    assert.equal(t.store.list('deliveries' as never).length, 0);
  });

  it('ends a record that never reached a socket as expired when the window passes, and gives the agent the answer at once', async () => {
    const t = await rig();
    const c = await t.carrier();
    c.conn.close();
    t.post();
    await t.answer('c1', c.sid);
    t.clock.advance(WINDOW + 1);
    t.inbox.sweep();
    const r = results(stored(t)!)[0] as { error: string; reason: string };
    assert.equal(r.reason, 'expired');
    assert.equal(t.answers().length, 1);
    assert.match(describeAnswer(t.inbox.getCard('c1'), t.answers()[0]!.answer), /it was not typed, because it never reached the machine/);
    assert.equal((t.store.list('deliveries' as never) as unknown[]).length, 0);
  });

  it('ends a frame that reached a socket and was never reported as uncertain, never as expired', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    await t.answer('c1', c.sid);
    c.conn.close();
    t.clock.advance(WINDOW + 1);
    t.inbox.sweep();
    const r = results(stored(t)!)[0] as { error: string; reason: string };
    assert.equal(r.reason, 'uncertain');
    assert.equal(t.answers().length, 1);
  });

  it('records the no-pane result, and refuses nothing, when the answer comes after the carrier was removed', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    t.inbox.revokeToken(c.me.token);
    await t.inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    const r = results(stored(t)!)[0] as { error: string; reason: string };
    assert.equal(r.reason, 'no-pane');
  });

  it('sends nothing to a carrier whose hello left out the card\'s host, and sends when a hello lists it', async () => {
    const t = await rig();
    const p = await t.pair('two hosts', ['hawthorne', 'other'], true);
    const away = await t.dial(p.me, 'car-1', ['other']);
    t.post();
    await t.answer('c1', 'car-1');
    assert.deepEqual(t.store.list<{ state: string }>('deliveries' as never).map((r) => r.state), ['stored'], 'a record waits for the carrier');
    assert.deepEqual(away.ws.of('type'), [], 'the hello announced only the other host');
    const back = await t.dial(p.me, 'car-1', ['hawthorne', 'other']);
    assert.equal(back.ws.of('type').length, 1);
  });

  it('sends a record at once to a machine-paired carrier whose hello lists the host and no machine ids', async () => {
    const M = 'a1'.repeat(16);
    const t = await rig();
    const p = await t.pair('with ids', ['hawthorne'], true, [{ host: 'hawthorne', id: M }]);
    const c = await t.dial(p.me, 'car-1', ['hawthorne']);
    t.inbox.postCard(agent, { id: 'c1', agent: 'claude:8d93', title: 'Push it?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne', machine: M }, approvals: [{ pane: PANE, text: 'Yes, push.' }] });
    await t.answer('c1', 'car-1');
    assert.equal(c.ws.of('type').length, 1, 'the host in the hello is enough, as for a start request');
  });

  it('refuses the signed approval for a carrier paired for another machine id, though its hello lists the host', async () => {
    const M1 = 'a1'.repeat(16);
    const M2 = 'b2'.repeat(16);
    const t = await rig();
    const one = await t.pair('machine one', ['hawthorne'], true, [{ host: 'hawthorne', id: M1 }]);
    const a = await t.dial(one.me, 'car-1', ['hawthorne'], { machines: [{ host: 'hawthorne', id: M1 }] });
    const two = await t.pair('machine two', ['hawthorne'], true, [{ host: 'hawthorne', id: M2 }]);
    await t.dial(two.me, 'car-2', ['hawthorne'], { machines: [{ host: 'hawthorne', id: M2 }] });
    t.inbox.postCard(agent, { id: 'c1', agent: 'claude:8d93', title: 'Push it?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne', machine: M2 }, approvals: [{ pane: PANE, text: 'Yes, push.' }] });
    await assert.rejects(t.answer('c1', 'car-1'), (e: unknown) => e instanceof InboxError && e.status === 400);
    assert.deepEqual(a.ws.of('type'), [], 'nothing goes to the carrier of the other machine');
    assert.equal(t.store.list('deliveries' as never).length, 0);
  });

  it('gives a carrier\'s own expired report its own line, and the inbox\'s expiry the line it already had', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    await t.answer('c1', c.sid);
    const [frame] = c.ws.of('type');
    await c.conn.message(JSON.stringify({ type: 'type-failed', id: frame!['id'], reason: 'expired', detail: 'the approval expired before the carrier could type it' }));
    const line = describeAnswer(t.inbox.getCard('c1'), t.answers()[0]!.answer);
    assert.match(line, /it was not typed, because its time ran out at the machine/);
    assert.doesNotMatch(line, /never reached the machine/);
  });

  it('withdraws a stored record that a revised answer supersedes, so only the newest sentence is typed', async () => {
    const t = await rig();
    const c = await t.carrier();
    c.conn.close();
    t.post();
    await t.answer('c1', c.sid);
    t.inbox.postCard(agent, { id: 'c1', agent: 'claude:8d93', title: 'Push it?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne', name: 'fix-login' }, approvals: [{ pane: PANE, text: 'Yes, push the tag.' }] });
    await t.answer('c1', c.sid, {}, 2);
    assert.equal(t.store.list('deliveries' as never).length, 1, 'one record for the approval');
    const back = await t.dial(c.me, c.sid, ['hawthorne']);
    assert.deepEqual(back.ws.of('type').map((f) => f['version']), [2], 'only the newest version goes');
  });

  it('ends a sent frame as uncertain at once when the owner removes the carrier', async () => {
    const t = await rig();
    const c = await t.carrier();
    t.post();
    await t.answer('c1', c.sid);
    t.inbox.revokeToken(c.me.token);
    const r = results(stored(t)!)[0] as { error: string; reason: string };
    assert.equal(r.reason, 'uncertain');
    assert.equal(t.answers().length, 1);
  });

  it('keeps a waiting record across a restart of the inbox, and settles nothing it still waits on', async () => {
    const t = await rig();
    const c = await t.carrier();
    c.conn.close();
    t.post();
    await t.answer('c1', c.sid);
    const again = new Inbox(t.store, t.clock.now, new MemoryBlobs());
    again.recoverActs();
    const r = results(t.store.get<Answer>('answers', 'c1')!)[0];
    assert.ok(r && 'sendingAt' in r, 'the claim still waits for the carrier');
    assert.equal((t.store.list('deliveries' as never) as unknown[]).length, 1);
  });
});

describe('an inbox that no carrier is paired with', () => {
  /** A client that serves `hawthorne` and types at once, as your own inbox does for its own machine. */
  const local = (typed: string[]) => ({
    serves: (o: { host?: string } | undefined) => o?.host === 'hawthorne',
    async type(r: { id: string; text: string }) { typed.push(r.text); return { type: 'type-sent' as const, id: r.id, at: START }; },
    recall: () => undefined,
  });

  it('refuses a card from a machine nothing serves with the same 400, and takes a card from one its own client serves', () => {
    const typed: string[] = [];
    const inbox = new Inbox(new MemoryStorage(), () => START, new MemoryBlobs(), { typing: local(typed) as never });
    const post = (host: string) => inbox.postCard(agent, { id: `c-${host}`, agent: 'claude:8d93', title: 'Push it?', origin: { harness: 'claude', session: '8d93', host }, approvals: [{ pane: PANE, text: 'Yes, push.' }] });
    assert.throws(() => post('elsewhere'), (e: unknown) => e instanceof InboxError && e.status === 400 && /elsewhere/.test(e.message) && /inline code/.test(e.message));
    post('hawthorne');
  });

  it('answers without `sealed`, types at once, tells the agent at once, and writes no delivery record', async () => {
    const typed: string[] = [];
    const store = new MemoryStorage();
    const inbox = new Inbox(store, () => START, new MemoryBlobs(), { typing: local(typed) as never });
    const events: AgentEvent[] = [];
    inbox.connect(agent, 'claude:8d93', (ev) => events.push(ev));
    inbox.postCard(agent, { id: 'c1', agent: 'claude:8d93', title: 'Push it?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne' }, approvals: [{ pane: PANE, text: 'Yes, push.' }] });
    await inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    assert.deepEqual(typed, ['Yes, push.']);
    assert.equal(events.filter((e) => e.type === 'answer').length, 1, 'the agent hears at once, with no hold');
    assert.equal(store.list('deliveries' as never).length, 0);
  });

  it('lists a spawner row as before: no passkey key, and an answer cannot name a spawner that is not a carrier', async () => {
    const t = await rig();
    const c = await t.carrier();
    const p = await t.pair('plain spawner', ['hawthorne'], false);
    const plain = await t.dial(p.me, 'sp-1', ['hawthorne'], { capabilities: ['resume'] });
    assert.equal(plain.ws.of('type').length, 0);
    assert.equal(plain.ws.closed, undefined);
    const row = t.inbox.spawners.list().find((s) => s.id === 'sp-1');
    assert.ok(row, 'the row is listed');
    assert.equal('passkey' in row, false);
    t.post();
    await assert.rejects(t.answer('c1', 'sp-1'), (e: unknown) => e instanceof InboxError && e.status === 400 && /sp-1/.test(e.message));
    assert.equal(t.store.list('deliveries' as never).length, 0, 'the refused answer made no record');
    assert.deepEqual(plain.ws.of('type'), [], 'the plain spawner got no frame');
    await t.answer('c1', c.sid);
    const records = t.store.list<{ spawner: string; state: string }>('deliveries' as never);
    assert.equal(records.length, 1, 'the accepted answer made one record');
    assert.equal(records[0]!.spawner, c.sid);
    assert.equal(c.ws.of('type').length, 1, 'the carrier got its frame');
    assert.deepEqual(plain.ws.of('type'), [], 'and the plain spawner still got none');
  });
});
