import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { AgentEvent } from '../../src/core/types.ts';

// A consultation starts a harness on an existing session to ask it questions, so it connects as the same agent id as
// the work. It connects with deliver=off, and the inbox keeps it out of every route that hands the agent work.
function setup() {
  let t = 1000;
  const inbox = new Inbox(new MemoryStorage(), () => ++t);
  const agentA: Caller = { token: 'ta', role: 'agent' };
  return { inbox, agentA };
}

describe('a consultation', () => {
  it('never takes an answer, which waits for the session that does the work', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    const consulted: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => consulted.push(ev), 'consult-1', { deliverOff: true });
    await inbox.answer('c1', { comment: 'yes' });
    assert.deepEqual(consulted.map((e) => e.type), ['hello']);
    assert.ok(!inbox.state().answers['c1']?.deliveredAt);
    assert.ok(!inbox.state().answers['c1']?.undelivered, 'a consultation is not a connection under another credential');
    const work: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => work.push(ev), 'work-1');
    assert.deepEqual(work.filter((e) => e.type === 'answer').map((e) => e.type === 'answer' && e.card.id), ['c1']);
  });

  it('is on the presence row as consulting, and leaves the agent without a connection', () => {
    const { inbox, agentA } = setup();
    const close = inbox.connect(agentA, 's1', () => {}, 'consult-1', { deliverOff: true });
    const row = inbox.state().presence['s1'];
    assert.equal(row?.consulting, true);
    assert.equal(row?.online, false);
    close();
    assert.equal(inbox.state().presence['s1']?.consulting, undefined);
  });

  it('does not change the presence of a session that does the work beside it', () => {
    const { inbox, agentA } = setup();
    inbox.connect(agentA, 's1', () => {}, 'work-1');
    const close = inbox.connect(agentA, 's1', () => {}, 'consult-1', { deliverOff: true });
    assert.equal(inbox.state().presence['s1']?.online, true);
    assert.equal(inbox.state().presence['s1']?.consulting, true);
    close();
    assert.equal(inbox.state().presence['s1']?.online, true);
    assert.equal(inbox.state().presence['s1']?.consulting, undefined);
  });

  it('does not take a card the person sends to the agent', async () => {
    const { inbox, agentA } = setup();
    const consulted: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => consulted.push(ev), 'consult-1', { deliverOff: true });
    await inbox.sendCard({ token: 'o', role: 'owner' }, { agent: 's1', text: 'Look at this' });
    assert.deepEqual(consulted.map((e) => e.type), ['hello']);
  });

  it('cannot relabel the session it consults', () => {
    const { inbox, agentA } = setup();
    inbox.connect(agentA, 's1', () => {}, 'work-1', { origin: { harness: 'claude', name: 'work' } });
    inbox.connect(agentA, 's1', () => {}, 'consult-1', { deliverOff: true, origin: { harness: 'claude', name: 'consult' } });
    assert.equal(inbox.state().presence['s1']?.origin?.name, 'work');
  });
});
