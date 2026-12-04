// The bounds on a start request, which the platform alarm enforces (docs/spawners.md, "Failure"). Each miss writes its
// reason on the request, and the card's line reads it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { START_ACCEPT_MS, START_ACK_MS, START_CONNECT_MS, START_WAIT_MS, spawnerSocket } from '../../src/core/spawners.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';

const owner: Caller = { token: 'to', role: 'owner' };
const agent: Caller = { token: 'ta', role: 'agent' };

function setup() {
  let now = 1_800_000_000_000;
  const clock = { now: () => now, advance: (ms: number) => { now += ms; } };
  const inbox = new Inbox(new MemoryStorage(), clock.now, new MemoryBlobs());
  return { inbox, clock };
}

async function pairSpawner(inbox: Inbox, hosts: string[]): Promise<Caller> {
  const p = inbox.requestPairing('bellwether', 'spawner', hosts);
  await inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' }, by: owner });
  const token = await inbox.authenticate(inbox.collectPairing(p.id).token ?? '');
  assert.ok(token);
  return { token: token.id, role: token.role };
}

class FakeWs {
  sent: Record<string, unknown>[] = [];
  send(text: string) { this.sent.push(JSON.parse(text) as Record<string, unknown>); }
  close() {}
  of(type: string) { return this.sent.filter((f) => f['type'] === type); }
}

async function dial(inbox: Inbox, me: Caller) {
  const ws = new FakeWs();
  const conn = spawnerSocket(inbox, 'sp1', ws, me);
  await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: 'hawthorne', hosts: ['hawthorne'], harnesses: ['claude'], capabilities: ['resume'] }));
  return { ws, conn, step: (frame: Record<string, unknown>) => conn.message(JSON.stringify(frame)) };
}

/** A card from a session on hawthorne, a paired spawner, and a request the person's command made. */
async function requested(opts: { connect?: boolean } = {}) {
  const { inbox, clock } = setup();
  inbox.postCard(agent, { id: 'c1', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne' } });
  const me = await pairSpawner(inbox, ['hawthorne']);
  // A spawner that said hello once and left is paired and offline: its requests wait for it.
  const link = await dial(inbox, me);
  if (opts.connect === false) link.conn.close();
  const r = inbox.requestStart(owner, 'c1', { why: 'command' });
  const sweep = (ms: number) => { clock.advance(ms); inbox.sweep(); return inbox.spawners.start(r.id)!; };
  return { inbox, clock, me, link, r, sweep };
}

/** A request whose spawner reported `frames` in order, each about that request. */
async function stepped(...frames: Record<string, unknown>[]) {
  const got = await requested();
  for (const f of frames) await got.link.step({ ...f, id: got.r.id });
  return got;
}

/** The state a request ended in, and the reason the alarm wrote. */
const ending = (r: { state: string; miss?: { reason: string } }) => [r.state, r.miss?.reason];

describe('the bounds on a start request', () => {
  it('marks a request the spawner did not acknowledge within 30 seconds, and keeps it to send again', async () => {
    const { inbox, r, sweep } = await requested();
    assert.ok(inbox.nextDeadline()! <= r.at + START_ACK_MS);
    assert.equal(sweep(START_ACK_MS - 1).miss, undefined);
    const after = sweep(1);
    assert.equal(after.state, 'sent');
    assert.equal(after.miss?.reason, 'unacknowledged');
  });

  it('sends a request again when its spawner reconnects, and clears the miss', async () => {
    const { inbox, me, r, sweep } = await requested();
    sweep(START_ACK_MS);
    const again = await dial(inbox, me);
    assert.equal(again.ws.of('start').length, 1);
    assert.equal(inbox.spawners.start(r.id)?.miss, undefined);
  });

  it('keeps a request for a sleeping spawner with no spawner, and the line says the start waits for it', async () => {
    const { startLine } = await import('../../web/start-line.js');
    const { inbox, r } = await requested({ connect: false });
    assert.equal(inbox.spawners.start(r.id)?.spawner, undefined);
    const start = inbox.cardDetail('c1').start!;
    assert.equal(start.spawner?.connected, false);
    assert.equal(startLine({ ...start, presence: undefined, answered: false, time: () => '13:40' })?.text, 'The inbox has stored the request. The spawner on hawthorne has been offline since 13:40, so the start waits for it.');
  });

  it('expires a request whose spawner stays offline for 24 hours', async () => {
    const { r, sweep } = await requested({ connect: false });
    assert.equal(sweep(START_WAIT_MS - 1).state, 'stored');
    const after = sweep(1);
    assert.equal(after.state, 'expired');
    assert.equal(after.miss?.reason, 'expired');
  });

  it('expires a request that stalls for 5 minutes after the latest start-accepted', async () => {
    const { link, r, sweep } = await requested();
    await link.step({ type: 'start-accepted', id: r.id });
    assert.equal(sweep(START_ACCEPT_MS - 1).state, 'accepted');
    const after = sweep(1);
    assert.equal(after.state, 'expired');
    assert.equal(after.miss?.reason, 'stalled');
  });

  it('keeps a stalled bound open while the spawner\'s start-state still holds the request', async () => {
    const { link, r, sweep } = await requested();
    await link.step({ type: 'start-accepted', id: r.id });
    sweep(START_ACCEPT_MS - 1000);
    await link.step({ type: 'start-state', requests: [{ id: r.id, state: 'starting' }] });
    assert.equal(sweep(2000).state, 'accepted');
    assert.equal(sweep(START_ACCEPT_MS).state, 'expired');
  });

  it('stops the 5 minute bound on start-queued, and covers a queued request with the day', async () => {
    const { sweep } = await stepped({ type: 'start-accepted' }, { type: 'start-queued', position: 2, reason: 'machine busy' });
    assert.equal(sweep(START_ACCEPT_MS * 2).state, 'queued');
    assert.deepEqual(ending(sweep(START_WAIT_MS)), ['expired', 'expired']);
  });

  it('runs the 5 minute bound again from a start-accepted that follows the queue', async () => {
    const { link, r, sweep } = await requested();
    await link.step({ type: 'start-queued', id: r.id, position: 1 });
    sweep(60 * 60 * 1000);
    await link.step({ type: 'start-accepted', id: r.id });
    assert.equal(sweep(START_ACCEPT_MS - 1).state, 'accepted');
    assert.equal(sweep(1).miss?.reason, 'stalled');
  });

  it('expires a start whose session does not connect within 3 minutes', async () => {
    const { sweep } = await stepped({ type: 'start-accepted' }, { type: 'start-started', host: 'hawthorne', place: 'w1:p3' });
    assert.equal(sweep(START_CONNECT_MS - 1).state, 'started');
    assert.deepEqual(ending(sweep(1)), ['unconnected', 'unconnected']);
  });

  it('ends a start once its session connects, so the next answer asks again', async () => {
    const { inbox, link, r, sweep } = await requested();
    await link.step({ type: 'start-accepted', id: r.id });
    await link.step({ type: 'start-started', id: r.id });
    const close = inbox.connect(agent, 'claude:8d93', () => {});
    const started = sweep(START_CONNECT_MS * 2);
    assert.equal(started.state, 'connected');
    assert.ok(started.connectedAt);
    assert.equal(started.miss, undefined);
    close();
    const next = inbox.requestStart(owner, 'c1', { why: 'command' });
    assert.notEqual(next.id, r.id);
    assert.equal(next.key, 'c1:2');
  });

  it('keeps a request ended when its spawner reports after the bound, so the card keeps one open request', async () => {
    const { inbox, link, r, sweep } = await stepped({ type: 'start-accepted' });
    assert.deepEqual(ending(sweep(START_ACCEPT_MS)), ['expired', 'stalled']);
    await link.step({ type: 'start-queued', id: r.id, position: 1 });
    assert.deepEqual(ending(inbox.spawners.start(r.id)!), ['expired', 'stalled']);
    const next = inbox.requestStart(owner, 'c1', { why: 'command' });
    assert.equal(next.key, 'c1:2');
  });

  it('drops the silent-spawner miss when the session connects, so the card reads the connection and not a failure', async () => {
    const { inbox, r, sweep } = await requested();
    assert.equal(sweep(START_ACK_MS).miss?.reason, 'unacknowledged');
    inbox.connect(agent, 'claude:8d93', () => {});
    const done = inbox.spawners.start(r.id);
    assert.equal(done?.state, 'connected');
    assert.equal(done?.miss, undefined);
  });

  it('ends a request still waiting for a sleeping spawner when the session comes back by itself, so the spawner never gets it', async () => {
    const { inbox, me, r } = await requested({ connect: false });
    inbox.connect(agent, 'claude:8d93', () => {});
    assert.equal(inbox.spawners.start(r.id)?.state, 'connected');
    const later = await dial(inbox, me);
    assert.equal(later.ws.of('start').length, 0);
  });

  it('expires a day after the send a request whose spawner stays connected and never answers', async () => {
    const { r, sweep } = await requested();
    assert.equal(sweep(START_ACK_MS).miss?.reason, 'unacknowledged');
    assert.equal(sweep(START_WAIT_MS - START_ACK_MS - 1).state, 'sent');
    const after = sweep(1);
    assert.equal(after.state, 'expired');
    assert.equal(after.miss?.reason, 'expired');
  });

  it('lets the person ask again after a miss, under the next number', async () => {
    const { inbox, link, r, sweep } = await requested();
    await link.step({ type: 'start-accepted', id: r.id });
    sweep(START_ACCEPT_MS);
    const next = inbox.requestStart(owner, 'c1', { why: 'command' });
    assert.equal(next.key, 'c1:2');
  });

  it('arms no deadline for a request that ended', async () => {
    const { inbox, link, r } = await requested();
    await link.step({ type: 'start-refused', id: r.id, reason: 'transcript gone' });
    assert.ok(!inbox.deadlines().some((d) => d.kind === 'start'));
  });
});

describe('the sentence each miss puts on the card', () => {
  const time = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  const said = async (inbox: Inbox, answered = false) => {
    const { startLine } = await import('../../web/start-line.js');
    const start = inbox.cardDetail('c1').start!;
    return startLine({ ...start, presence: inbox.state().presence['claude:8d93'], answered, time })?.text ?? '';
  };

  it('ends the request of a silent spawner the owner removes with that reason, not the silence', async () => {
    const { inbox, me, r, sweep } = await requested();
    assert.equal(sweep(START_ACK_MS).miss?.reason, 'unacknowledged');
    inbox.revokeToken(me.token);
    const ended = inbox.spawners.start(r.id);
    assert.deepEqual([ended?.state, ended?.miss], ['failed', undefined]);
    assert.equal(await said(inbox), 'The spawner on hawthorne could not start this session: the owner removed the spawner that held this request.');
  });

  it('says the spawner has not answered', async () => {
    const { inbox, sweep } = await requested();
    sweep(START_ACK_MS);
    assert.match(await said(inbox), /^The spawner on hawthorne took the request at \d\d:\d\d and has not answered\. It may have stopped\. The request goes again when it reconnects\.$/);
  });

  it('says the start expired after 24 hours', async () => {
    const { inbox, sweep } = await requested({ connect: false });
    sweep(START_WAIT_MS);
    assert.match(await said(inbox), /^The spawner on hawthorne has not connected since \d\d:\d\d, so the start expired after 24 hours\./);
  });

  // A step, the bound that passes after it, and the sentence the card then reads.
  const after: [string, Record<string, unknown>, number, RegExp][] = [
    ['says the spawner may have stopped part way', { type: 'start-accepted' }, START_ACCEPT_MS,
      /^The spawner on hawthorne began starting this session at \d\d:\d\d and has not reported since, so it may have stopped part way\.$/],
    ['says the session has not connected', { type: 'start-started', place: 'w1:p3' }, START_CONNECT_MS,
      /^Started on hawthorne at \d\d:\d\d, but the session has not connected to this inbox\./],
  ];
  for (const [name, frame, bound, sentence] of after) {
    it(name, async () => {
      const { inbox, sweep } = await stepped(frame);
      sweep(bound);
      assert.match(await said(inbox), sentence);
    });
  }

  it('says what the spawner refused, and what failed', async () => {
    const refused = await requested();
    await refused.link.step({ type: 'start-refused', id: refused.r.id, reason: 'transcript gone' });
    assert.equal(await said(refused.inbox), 'The spawner on hawthorne cannot start this session, because its transcript is no longer on that machine. Hand the card over to another agent.');
    const failed = await requested();
    await failed.link.step({ type: 'start-failed', id: failed.r.id, reason: 'harness exited', detail: 'the harness exited with code 1' });
    assert.equal(await said(failed.inbox), 'The spawner on hawthorne could not start this session: the harness exited with code 1.');
  });
});

describe('a start that stays queued', () => {
  it('expires a day after the spawner queued it, and says so', async () => {
    const { startLine } = await import('../../web/start-line.js');
    const { inbox, link, r, sweep } = await requested();
    sweep(60 * 60 * 1000);
    await link.step({ type: 'start-queued', id: r.id, position: 1 });
    assert.equal(sweep(START_WAIT_MS - 1).state, 'queued');
    assert.equal(sweep(1).state, 'expired');
    const start = inbox.cardDetail('c1').start!;
    assert.match(startLine({ ...start, presence: undefined, answered: true, time: () => '15:02' })?.text ?? '', /^The spawner on hawthorne queued the start at 15:02 and has not started it in 24 hours, so the request expired\./);
  });
});
