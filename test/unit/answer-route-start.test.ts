// Step 3 of the answer route: an answer that no stream took asks a spawner to start the card's session, when the
// person's setting allows it (docs/spawners.md, "The answer route" and "Authority").
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHandler } from '../../src/core/http.ts';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { spawnerSocket } from '../../src/core/spawners.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { ResumeMode } from '../../src/core/types.ts';

const owner: Caller = { token: 'to', role: 'owner' };
const agent: Caller = { token: 'ta', role: 'agent' };

class FakeWs {
  sent: Record<string, unknown>[] = [];
  send(text: string) { this.sent.push(JSON.parse(text) as Record<string, unknown>); }
  close() {}
  of(type: string) { return this.sent.filter((f) => f['type'] === type); }
}

/** An inbox with a card from a Claude Code session on hawthorne, and a spawner that serves hawthorne. */
async function setup(opts: { resume?: ResumeMode; spawner?: boolean; hosts?: string[] } = {}) {
  let now = 1_800_000_000_000;
  const inbox = new Inbox(new MemoryStorage(), () => now++, new MemoryBlobs());
  if (opts.resume) inbox.setSettings({ resume: opts.resume });
  inbox.postCard(agent, { id: 'c1', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne', name: 'fix-login' } });
  const ws = new FakeWs();
  if (opts.spawner !== false) {
    const hosts = opts.hosts ?? ['hawthorne', 'vandenberg'];
    const p = inbox.requestPairing('bellwether', 'spawner', hosts);
    await inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' }, by: owner });
    const secret = inbox.collectPairing(p.id).token ?? '';
    const token = await inbox.authenticate(secret);
    const conn = spawnerSocket(inbox, 'sp1', ws, { token: token!.id, role: token!.role });
    await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: hosts[0], hosts, harnesses: ['claude'], capabilities: ['resume'] }));
  }
  return { inbox, ws };
}

const answer = (inbox: Inbox, comment = 'the second one') => inbox.answer('c1', { comment, values: { choice: 'o1' }, by: owner });

describe('an answer that no stream took', () => {
  it('asks the spawner on the card\'s host to start the session, with no answer text', async () => {
    const { inbox, ws } = await setup();
    await answer(inbox, 'a secret plan');
    const [start] = ws.of('start');
    assert.ok(start);
    assert.equal(start['why'], 'answer');
    assert.equal(start['by'], 'person');
    assert.equal(start['agent'], 'claude:8d93');
    assert.equal(start['host'], 'hawthorne');
    assert.equal(start['key'], 'c1:1');
    assert.doesNotMatch(JSON.stringify(start), /secret plan|o1/);
    assert.deepEqual(Object.keys(start).sort(), ['agent', 'at', 'by', 'card', 'harness', 'host', 'id', 'key', 'origin', 'session', 'type', 'why']);
  });

  it('asks once for two answers to the same card', async () => {
    const { inbox, ws } = await setup();
    await answer(inbox);
    await answer(inbox, 'no, the first');
    assert.equal(ws.of('start').length, 1);
    assert.equal(inbox.spawners.starts('c1').length, 1);
  });

  it('asks nothing when a stream of the agent took the answer', async () => {
    const { inbox, ws } = await setup();
    inbox.connect(agent, 'claude:8d93', () => {});
    await answer(inbox);
    assert.equal(ws.of('start').length, 0);
  });

  it('still asks when only a consultation of the session is open, since a consultation takes no answer', async () => {
    const { inbox, ws } = await setup();
    inbox.connect(agent, 'claude:8d93', () => {}, 'consult', { deliverOff: true });
    await answer(inbox);
    assert.equal(ws.of('start').length, 1, 'a consultation takes no answer, so the inbox still asks');
  });

  it('stores nothing, and the answer waits, when no spawner serves the host', async () => {
    const { inbox } = await setup({ spawner: false });
    const saved = await answer(inbox);
    assert.equal(saved.comment, 'the second one');
    assert.equal(inbox.spawners.starts('c1').length, 0);
  });

  it('sends nothing to a connected spawner that serves only another host', async () => {
    const { inbox, ws } = await setup({ hosts: ['vandenberg'] });
    await answer(inbox);
    assert.equal(inbox.spawners.starts('c1').length, 0);
    assert.equal(ws.of('start').length, 0);
  });

  it('waits for the command under resume command, and asks nothing under off', async () => {
    const command = await setup({ resume: 'command' });
    await answer(command.inbox);
    assert.equal(command.ws.of('start').length, 0);
    command.inbox.requestStart(owner, 'c1', { why: 'command' });
    assert.equal(command.ws.of('start').length, 1);
    assert.equal(command.ws.of('start')[0]?.['why'], 'command');

    const off = await setup({ resume: 'off' });
    await answer(off.inbox);
    assert.equal(off.ws.of('start').length, 0);
    assert.throws(() => off.inbox.requestStart(owner, 'c1', { why: 'command' }), (e: { status?: number; message: string }) => e.status === 409 && /resume setting is off/.test(e.message));
  });

  it('asks to resume the retired agent itself on a card with no agent left', async () => {
    const { inbox, ws } = await setup();
    inbox.reassign(owner, 'c1', { why: 'the agent retired' });
    await answer(inbox);
    assert.equal(ws.of('start')[0]?.['agent'], 'claude:8d93');
  });

  it('asks for the agent a hand-over names, on that agent\'s machine, when it has no connection', async () => {
    const { inbox, ws } = await setup();
    // The agent the person forwards to ran on vandenberg, which its presence row says.
    inbox.connect(agent, 'claude:77aa', () => {}, undefined, { origin: { harness: 'claude', session: '77aa', host: 'vandenberg' } })();
    inbox.sweep();
    inbox.handOver(owner, 'c1', { to: 'claude:77aa' });
    const [start] = ws.of('start');
    assert.equal(start?.['why'], 'forward');
    assert.equal(start?.['agent'], 'claude:77aa');
    assert.equal(start?.['session'], '77aa');
    assert.equal(start?.['host'], 'vandenberg');
  });

  it('asks nothing for a forward, which sends a copy and leaves the card with its agent', async () => {
    const { inbox, ws } = await setup();
    inbox.connect(agent, 'claude:77aa', () => {}, undefined, { origin: { harness: 'claude', session: '77aa', host: 'vandenberg' } })();
    inbox.sweep();
    await inbox.forward(owner, 'c1', { to: 'claude:77aa' });
    assert.equal(ws.of('start').length, 0);
  });

  it('asks nothing for a hand-over to an agent with a connection', async () => {
    const { inbox, ws } = await setup();
    inbox.connect(agent, 'claude:77aa', () => {}, undefined, { origin: { harness: 'claude', session: '77aa', host: 'vandenberg' } });
    inbox.handOver(owner, 'c1', { to: 'claude:77aa' });
    assert.equal(ws.of('start').length, 0);
  });
});

describe('POST /v1/cards/<id>/start', () => {
  it('is the owner\'s alone: an agent, extension or spawner token gets 403', async () => {
    const { inbox } = await setup();
    const handle = createHandler(inbox);
    const tokens: Record<string, string> = {};
    for (const role of ['owner', 'agent', 'extension'] as const) tokens[role] = (await inbox.createToken(role, role)).secret;
    tokens['spawner'] = (await inbox.createToken('sp', 'spawner', { hosts: ['hawthorne'] })).secret;
    const post = (token: string) => handle(new Request('http://x/v1/cards/c1/start', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-your-attention': '1', 'content-type': 'application/json' }, body: '{}' }));
    for (const role of ['agent', 'extension', 'spawner']) assert.equal((await post(tokens[role]!)).status, 403, role);
    assert.equal((await post(tokens['owner']!)).status, 201);
  });
});

describe('the start view on a card', () => {
  it('carries the host, the candidate and the latest request, which draw the card\'s line', async () => {
    const { startLine } = await import('../../web/start-line.js');
    const { inbox } = await setup();
    const time = () => '14:02';
    const before = inbox.cardDetail('c1').start;
    assert.equal(before?.host, 'hawthorne');
    assert.equal(before?.resume, 'answer');
    assert.equal(before?.candidate?.connected, true);
    assert.equal(startLine({ ...before!, presence: undefined, answered: false, time })?.text, 'This session has no connection to the inbox. When you answer, the spawner on hawthorne starts it again, and your answer goes to it.');
    await answer(inbox);
    const after = inbox.cardDetail('c1').start;
    assert.equal(after?.request?.state, 'sent');
    assert.equal(after?.spawner?.connected, true);
    assert.equal((after?.request as Record<string, unknown>)['tried'], undefined, 'the view keeps the spawner\'s bookkeeping to itself');
    assert.equal(startLine({ ...after!, presence: undefined, answered: true, time })?.text, 'Asked the spawner on hawthorne to start this session at 14:02.');
  });

  it('says when the spawner on the host can\'t start the session\'s harness', async () => {
    const { startLine } = await import('../../web/start-line.js');
    const { inbox } = await setup();
    inbox.postCard(agent, { id: 'c2', agent: 'pi:41bc', title: 'And this?', origin: { harness: 'pi', session: '41bc', host: 'hawthorne' } });
    const start = inbox.cardDetail('c2').start!;
    assert.equal(start.candidate, undefined);
    assert.equal(start.harness, 'pi');
    assert.equal(start.harnessMissing, true);
    assert.equal(startLine({ ...start, presence: undefined, answered: false, time: () => '' })?.text, 'This session has no connection to the inbox. The spawner on hawthorne can\'t start pi sessions, so your answer waits until the session reconnects.');
    assert.equal(inbox.cardDetail('c1').start?.harnessMissing, undefined);
    assert.throws(() => inbox.requestStart(owner, 'c2', { why: 'command' }), { status: 409, message: 'The spawner on hawthorne can\'t start pi sessions, so nothing can start this session.' });
  });

  it('is absent on a system card', async () => {
    const { inbox } = await setup();
    inbox.requestPairing('another', 'agent');
    const pairing = inbox.state().cards.find((c) => c.kind === 'system');
    assert.ok(pairing, 'a pending pairing shows a system card');
    assert.equal(inbox.cardDetail(pairing.id).start, undefined);
  });
});

describe('a step of a start request', () => {
  it('gives the card a new summary rev, so a page fetches the card and its line again', async () => {
    const { inbox, ws } = await setup();
    await answer(inbox);
    const rev = () => inbox.cardDetail('c1').rev;
    const before = rev();
    const id = String(ws.of('start')[0]?.['id']);
    inbox.spawners.frame('sp1', { send: () => {}, close: () => {} } as never, { type: 'start-accepted', id });
    assert.notEqual(rev(), before);
  });
});
