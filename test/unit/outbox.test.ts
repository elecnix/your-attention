// The owner's outbox: every answer and every message the person sent that no session has acknowledged. The owner lists it
// with the liveness of each target, forwards an entry to a live agent, or marks it handled with an outcome. A message to
// an agent is held as an answer is, and the next run of a series takes it under the same credential (issue #625).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';
import { HELD_CLEARED_REASON, InboxError, MAX_HANDLED_OUTCOME_CHARS, ORPHAN_MS, PRESENCE_GRACE_MS } from '../../src/core/inbox.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { buildQueue, CLOSED_LABEL, closedIcon, messageMark, searchCount } from '../../web/queue.js';
import { httpInbox, setup } from './fixture.ts';

const other = { token: 'tb', role: 'agent' as const };
const gone = ORPHAN_MS + PRESENCE_GRACE_MS + 1;

/** run-1 of series `friction-report` connects and stops, and the person sends it a message after the hour. */
async function messageToEndedRun() {
  const s = setup();
  s.inbox.connect(s.agent, 'run-1', () => {}, 'i1', { series: 'friction-report' })();
  s.clock.advance(gone);
  s.inbox.sweep();
  const sent = await s.inbox.sendCard(s.owner, { agent: 'run-1', text: 'Rerun the report with the new filter' });
  return { ...s, sent };
}

const refused = (status: number, said?: string) => (e: unknown) => e instanceof InboxError && e.status === status && (!said || e.message.includes(said));

describe('the outbox list', () => {
  it('lists a message to an ended session as unacknowledged, with its target gone', async () => {
    const { inbox, owner, sent } = await messageToEndedRun();
    assert.deepEqual(inbox.outbox(owner), [{ kind: 'message', id: sent.id, agent: 'run-1', title: 'Rerun the report with the new filter', series: 'friction-report', since: sent.sentAt, liveness: 'gone' }]);
  });

  it('lists an answer and a message to a live but slow session as connected', async () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'slow', title: 'Which finding first?' });
    inbox.connect(agent, 'slow', () => {});
    await inbox.answer('c1', { comment: 'The slow CI one.' });
    const sent = await inbox.sendCard(owner, { agent: 'slow', text: 'Also check the cache' });
    const list = inbox.outbox(owner);
    assert.deepEqual(list.map((e) => [e.kind, e.id, e.liveness]), [['answer', 'c1', 'connected'], ['message', sent.id, 'connected']]);
  });

  it('reads a target with only a consultation open as gone, and its message as held', async () => {
    const { inbox, agent, owner, sent } = await messageToEndedRun();
    // A consultation connects as the same agent id with deliver=off and never takes the agent's work.
    inbox.connect(agent, 'run-1', () => {}, 'c1', { deliverOff: true });
    assert.deepEqual(inbox.outbox(owner).map((e) => e.liveness), ['gone']);
    assert.ok(inbox.summaryState().sent.find((m) => m.id === sent.id)?.held);
  });

  it('marks a target succeeded when a live run of its series exists', async () => {
    const { inbox, sent, owner } = await messageToEndedRun();
    // A run of the same series under another credential takes nothing, so the message stays held for the owner.
    inbox.connect(other, 'run-2', () => {}, 'i2', { series: 'friction-report' });
    assert.equal(inbox.sent(sent.id)?.agent, 'run-1');
    assert.deepEqual(inbox.outbox(owner).map((e) => e.liveness), ['succeeded']);
  });

  it('leaves out an acknowledged message and a read answer', async () => {
    const { inbox, agent, owner } = setup();
    inbox.connect(agent, 'run-1', () => {});
    const sent = await inbox.sendCard(owner, { agent: 'run-1', text: 'Done?' });
    inbox.ackSent(agent, sent.id, { agent: 'run-1' });
    assert.deepEqual(inbox.outbox(owner), []);
  });

  it('refuses an agent token', () => {
    const { inbox, agent } = setup();
    assert.throws(() => inbox.outbox(agent), refused(403));
  });
});

describe('a message no session will read', () => {
  it('goes to the next run of its series under the same credential', async () => {
    const { inbox, agent, sent } = await messageToEndedRun();
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 'run-2', (e) => heard.push(e), 'i2', { series: 'friction-report' });
    assert.equal(inbox.sent(sent.id)?.agent, 'run-2');
    assert.deepEqual(heard.filter((e) => e.type === 'card').map((e) => e.type === 'card' && e.id), [sent.id]);
  });

  it('stays with its target once the owner handled it, when the next run connects', async () => {
    const { inbox, agent, owner, sent } = await messageToEndedRun();
    inbox.outboxHandle(owner, sent.id, { outcome: 'Reran it myself.' });
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 'run-2', (e) => heard.push(e), 'i2', { series: 'friction-report' });
    assert.equal(inbox.sent(sent.id)?.agent, 'run-1');
    assert.deepEqual(heard.filter((e) => e.type === 'card'), []);
  });

  it('names the move in the state and in the outbox list', async () => {
    const { inbox, agent, owner, sent } = await messageToEndedRun();
    inbox.connect(agent, 'run-2', () => {}, 'i2', { series: 'friction-report' })();
    const moved = inbox.summaryState().sent.find((m) => m.id === sent.id)?.movedFrom;
    assert.deepEqual(moved?.map((m) => [m.from, m.to]), [['run-1', 'run-2']]);
    assert.deepEqual(inbox.outbox(owner).find((e) => e.id === sent.id)?.movedFrom, moved);
  });

  it('stays with its target for a run of another series, or of no series', async () => {
    const { inbox, agent, sent } = await messageToEndedRun();
    inbox.connect(agent, 'run-2', () => {}, 'i2', { series: 'nightly' });
    inbox.connect(agent, 'run-3', () => {});
    assert.equal(inbox.sent(sent.id)?.agent, 'run-1');
  });

  it('stays with a target that left less than an hour ago', async () => {
    const { inbox, agent, owner, clock } = setup();
    inbox.connect(agent, 'run-1', () => {}, 'i1', { series: 'friction-report' })();
    clock.advance(1000);
    const sent = await inbox.sendCard(owner, { agent: 'run-1', text: 'Rerun it' });
    inbox.connect(agent, 'run-2', () => {}, 'i2', { series: 'friction-report' });
    assert.equal(inbox.sent(sent.id)?.agent, 'run-1');
  });

  it('is in the state the page reads, marked held, and the broom clears it', async () => {
    const { inbox, owner, sent, clock } = await messageToEndedRun();
    const state = inbox.summaryState();
    const shown = state.sent.find((m) => m.id === sent.id);
    assert.ok(shown?.held, 'the page marks it');
    assert.deepEqual(messageMark(shown), ['not-connected', 'No session is waiting for this message. A later run of its series can still take it.']);
    const queue = buildQueue(state, 'none');
    assert.deepEqual(queue.outboxMessages.map((m: { id: string }) => m.id), [sent.id]);
    assert.deepEqual(queue.heldMessages.map((m: { id: string }) => m.id), [sent.id]);
    // A minute later than the send, so a close that kept the send's time would fail.
    clock.advance(60_000);
    const at = clock.now();
    assert.deepEqual(inbox.archive(owner, ['held']), { archived: 1 });
    assert.deepEqual(inbox.sent(sent.id)?.closed, { kind: 'cleared', outcome: HELD_CLEARED_REASON, at });
    assert.equal(typeof inbox.sent(sent.id)?.archivedAt, 'number');
    assert.equal(inbox.summaryState().sent.some((m) => m.id === sent.id), false);
  });

  it('shows a message still on its way, unmarked', async () => {
    const { inbox, owner } = setup();
    const sent = await inbox.sendCard(owner, { agent: 'never-came', text: 'Hello' });
    const shown = inbox.summaryState().sent.find((m) => m.id === sent.id);
    assert.ok(shown);
    assert.equal(shown.held, undefined);
    assert.equal(messageMark(shown), undefined);
  });
});

describe('forwarding an outbox entry', () => {
  it('sends a held message to a live agent and closes the original as forwarded', async () => {
    const { inbox, agent, owner, sent, clock } = await messageToEndedRun();
    clock.advance(60_000);
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 'first-mate', (e) => heard.push(e));
    const copy = await inbox.outboxForward(owner, sent.id, { to: 'first-mate' });
    assert.equal(copy.agent, 'first-mate');
    assert.equal(copy.card.title, 'Rerun the report with the new filter');
    assert.ok(heard.some((e) => e.type === 'card' && e.id === copy.id));
    assert.deepEqual(inbox.sent(sent.id)?.closed, { kind: 'forwarded', outcome: 'Forwarded to first-mate', at: clock.now() });
    // The original leaves the outbox, and the copy waits there for first-mate to acknowledge it.
    assert.deepEqual(inbox.outbox(owner).map((e) => [e.id, e.liveness]), [[copy.id, 'connected']]);
  });

  it('sends a held answer through the forward path and closes the card as forwarded', async () => {
    const { inbox, agent, owner, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?' });
    inbox.connect(agent, 'run-1', () => {})();
    clock.advance(gone);
    await inbox.answer('c1', { comment: 'The slow CI one.' });
    inbox.connect(agent, 'first-mate', () => {});
    const copy = await inbox.outboxForward(owner, 'c1', { to: 'first-mate' });
    assert.deepEqual(copy.forwardOf, { id: 'c1', agent: 'run-1', title: 'Which finding first?' });
    assert.equal(copy.answered?.answer.comment, 'The slow CI one.');
    assert.equal(inbox.getCard('c1').closed?.kind, 'forwarded');
    assert.equal(inbox.getCard('c1').closed?.outcome, 'Forwarded to first-mate');
    assert.equal(inbox.state().states['c1'], 'closed');
  });

  it('sends one copy when two forwards of the same entry start together', async () => {
    const { inbox, agent, owner, sent } = await messageToEndedRun();
    inbox.connect(agent, 'first-mate', () => {});
    const results = await Promise.allSettled([inbox.outboxForward(owner, sent.id, { to: 'first-mate' }), inbox.outboxForward(owner, sent.id, { to: 'first-mate' })]);
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected']);
    assert.equal(inbox.outbox(owner).filter((e) => e.agent === 'first-mate').length, 1);
  });

  it('refuses an id that is no outbox entry, and an id that names both kinds', async () => {
    const { inbox, agent, owner, sent } = await messageToEndedRun();
    await assert.rejects(inbox.outboxForward(owner, 'nope', { to: 'first-mate' }), refused(404));
    inbox.postCard(agent, { id: sent.id, agent: 'run-9', title: 'Same id' });
    inbox.connect(agent, 'run-9', () => {});
    await inbox.answer(sent.id, { comment: 'Yes.' });
    await assert.rejects(inbox.outboxForward(owner, sent.id, { to: 'first-mate' }), refused(409, 'both an answer and a message'));
  });
});

describe('handling an outbox entry', () => {
  it('records the outcome on a message, which then leaves the outbox for Sent', async () => {
    const { inbox, owner, sent, clock } = await messageToEndedRun();
    clock.advance(60_000);
    inbox.outboxHandle(owner, sent.id, { outcome: 'Reran it myself.' });
    assert.deepEqual(inbox.sent(sent.id)?.closed, { kind: 'cleared', outcome: 'Reran it myself.', at: clock.now() });
    // A handle sets closed while readAt stays null, and the entry still leaves the outbox.
    assert.equal(inbox.sent(sent.id)?.readAt, null);
    assert.deepEqual(inbox.outbox(owner), []);
    const state = inbox.summaryState();
    const queue = buildQueue(state, 'none');
    assert.deepEqual(queue.outboxMessages, []);
    assert.deepEqual(queue.sentMessages.map((m: { id: string }) => m.id), [sent.id]);
    assert.deepEqual(messageMark(state.sent.find((m) => m.id === sent.id)), ['cleared', 'Cleared: Reran it myself.']);
  });

  it('closes an answer as cleared with the outcome as its reason', async () => {
    const { inbox, agent, owner, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?' });
    inbox.connect(agent, 'run-1', () => {})();
    clock.advance(gone);
    await inbox.answer('c1', { comment: 'The slow CI one.' });
    inbox.outboxHandle(owner, 'c1', { outcome: 'Filed it as a ticket.' });
    assert.equal(inbox.getCard('c1').closed?.kind, 'cleared');
    assert.equal(inbox.getCard('c1').closed?.outcome, 'Filed it as a ticket.');
  });

  it('takes an outcome of 1 to 300 characters', async () => {
    const { inbox, owner, sent } = await messageToEndedRun();
    assert.equal(MAX_HANDLED_OUTCOME_CHARS, 300);
    assert.throws(() => inbox.outboxHandle(owner, sent.id, { outcome: '' }), refused(400));
    assert.throws(() => inbox.outboxHandle(owner, sent.id, { outcome: 'x'.repeat(301) }), refused(400));
    inbox.outboxHandle(owner, sent.id, { outcome: 'x'.repeat(300) });
  });

  it('refuses an agent token on forward and handle', async () => {
    const { inbox, agent, sent } = await messageToEndedRun();
    await assert.rejects(inbox.outboxForward(agent, sent.id, { to: 'first-mate' }), refused(403));
    assert.throws(() => inbox.outboxHandle(agent, sent.id, { outcome: 'Done.' }), refused(403));
  });
});

describe('the outbox routes', () => {
  it('list, forward and handle for the owner token, and answer 403 to an agent token', async () => {
    const { inbox, call, owner, agentA } = await httpInbox();
    const first = await inbox.sendCard({ token: 'x', role: 'owner' }, { agent: 'run-1', text: 'First' });
    const second = await inbox.sendCard({ token: 'x', role: 'owner' }, { agent: 'run-1', text: 'Second' });
    for (const [method, path, body] of [['GET', '/v1/outbox', undefined], ['POST', `/v1/outbox/${first.id}/forward`, { to: 'first-mate' }], ['POST', `/v1/outbox/${first.id}/handle`, { outcome: 'Done.' }]] as const) {
      const res = await call(method, path, { token: agentA, ...(body ? { body } : {}) });
      assert.equal(res.status, 403, `${method} ${path}`);
    }
    const list = await call('GET', '/v1/outbox', { token: owner });
    assert.equal(list.status, 200);
    assert.deepEqual(((await list.json()) as { entries: { id: string }[] }).entries.map((e) => e.id).sort(), [first.id, second.id].sort());
    const fwd = await call('POST', `/v1/outbox/${first.id}/forward`, { token: owner, body: { to: 'first-mate' } });
    assert.equal(fwd.status, 201);
    const handled = await call('POST', `/v1/outbox/${second.id}/handle`, { token: owner, body: { outcome: 'Done.' } });
    assert.equal(handled.status, 200);
    assert.equal(inbox.sent(second.id)?.closed?.kind, 'cleared');
  });
});

describe('the icon of a closed row', () => {
  it('names a glyph the page has for every close kind, a forward included', () => {
    // env.js reads the window, so the test reads the names of its icons from the source.
    const env = fs.readFileSync(new URL('../../web/env.js', import.meta.url), 'utf8');
    const block = env.slice(env.indexOf('export const ICONS = {'), env.indexOf('\n};', env.indexOf('export const ICONS = {')));
    const ICONS = new Set([...block.matchAll(/^  '?([\w-]+)'?:/gm)].map((m) => m[1]));
    // Every kind the page labels, so the next new kind fails here until it has a glyph.
    for (const kind of Object.keys(CLOSED_LABEL)) {
      assert.ok(ICONS.has(closedIcon({ kind })), `${kind} draws ${closedIcon({ kind })}`);
    }
    assert.equal(closedIcon({ kind: 'forwarded' }), 'forward');
  });
});

describe('the line above a search', () => {
  it('counts the messages it draws with the cards', () => {
    assert.equal(searchCount(0, 0), 'No card matches');
    assert.equal(searchCount(2, 0), '2 cards match');
    assert.equal(searchCount(0, 1), '1 message matches');
    assert.equal(searchCount(1, 2), '1 card and 2 messages match');
  });
});
