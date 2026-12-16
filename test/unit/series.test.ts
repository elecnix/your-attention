// A recurring job runs as a new session each time, and its runs share a series. The next run of a series takes the cards
// of a run that ended, with the answers that wait on them, and nothing else: not a card whose run still listens, and not
// a card another credential posted (issue #625).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InboxError, ORPHAN_MS, PRESENCE_GRACE_MS } from '../../src/core/inbox.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { reassignments } from '../../web/queue.js';
import { httpInbox, setup } from './fixture.ts';

const other = { token: 'tb', role: 'agent' as const };

/** A run of series `friction-report` posts card c1 and stops, and the person answers after the hour. */
async function endedRun() {
  const s = setup();
  s.inbox.postCard(s.agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?', series: 'friction-report' });
  s.inbox.connect(s.agent, 'run-1', () => {}, 'i1', { series: 'friction-report' })();
  s.clock.advance(ORPHAN_MS + PRESENCE_GRACE_MS + 1);
  s.inbox.sweep();
  await s.inbox.answer('c1', { comment: 'The slow CI one.' });
  return s;
}

describe('a series of runs', () => {
  it('records the series a card was posted under', () => {
    const { inbox, agent } = setup();
    const card = inbox.postCard(agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?', series: 'friction-report' });
    assert.equal(card.series, 'friction-report');
  });

  it('refuses a series that is not 1 to 64 letters, digits, dashes or underscores', () => {
    const { inbox, agent } = setup();
    for (const series of ['', 'a b', 'x'.repeat(65), 'a/b']) {
      assert.throws(() => inbox.postCard(agent, { id: 'c1', agent: 'run-1', title: 'Which?', series }), (e: unknown) => e instanceof InboxError && e.status === 400);
      assert.throws(() => inbox.connect(agent, 'run-2', () => {}, 'i2', { series }), (e: unknown) => e instanceof InboxError && e.status === 400);
    }
  });

  it('hands the next run the card of a run that ended, with the reassigned event first and then the answer', async () => {
    const { inbox, agent } = await endedRun();
    assert.ok(inbox.cardDetail('c1', true).answer?.held, 'no session reads the answer');
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 'run-2', (e) => heard.push(e), 'i2', { series: 'friction-report' });
    const card = inbox.getCard('c1');
    assert.equal(card.agent, 'run-2');
    const last = card.reassignedFrom?.at(-1);
    assert.equal(last?.from, 'run-1');
    assert.equal(last?.to, 'run-2');
    assert.equal(last?.why, 'the next run of friction-report');
    const kinds = heard.filter((e) => e.type === 'reassigned' || e.type === 'answer').map((e) => e.type);
    assert.deepEqual(kinds, ['reassigned', 'answer'], 'the move once, then the answer that waited');
    assert.equal(inbox.cardDetail('c1', true).answer?.held, undefined);
    assert.equal(typeof inbox.cardDetail('c1', true).answer?.deliveredAt, 'number');
    // The page shows the move as it shows any reassignment.
    const state = inbox.summaryState();
    assert.deepEqual(reassignments({ reassignedFrom: inbox.getCard('c1').reassignedFrom }, state.cards, state.presence).map((r: { text: string }) => r.text), ['Reassigned from run-1 to run-2, because the next run of friction-report']);
  });

  it('hands the next run an orphaned card nobody answered yet', () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?', series: 'friction-report' });
    inbox.connect(agent, 'run-1', () => {}, 'i1', { series: 'friction-report' })();
    clock.advance(ORPHAN_MS + PRESENCE_GRACE_MS + 1);
    inbox.sweep();
    assert.equal(inbox.state().states['c1'], 'orphaned');
    inbox.connect(agent, 'run-2', () => {}, 'i2', { series: 'friction-report' });
    assert.equal(inbox.getCard('c1').agent, 'run-2');
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('never moves a card whose run still has a stream', async () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?', series: 'friction-report' });
    inbox.connect(agent, 'run-1', () => {}, 'i1', { series: 'friction-report' });
    clock.advance(ORPHAN_MS * 3);
    inbox.sweep();
    inbox.connect(agent, 'run-2', () => {}, 'i2', { series: 'friction-report' });
    assert.equal(inbox.getCard('c1').agent, 'run-1');
  });

  it('moves the card of a run that retired with no living ancestor at once, without waiting the hour', () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?', series: 'friction-report' });
    inbox.connect(agent, 'run-1', () => {}, 'i1', { series: 'friction-report' })();
    inbox.reassign(owner, 'c1', { to: null, why: 'run-1 retired' });
    assert.equal(inbox.state().states['c1'], 'orphaned');
    inbox.connect(agent, 'run-2', () => {}, 'i2', { series: 'friction-report' });
    assert.equal(inbox.getCard('c1').agent, 'run-2');
  });

  it('never moves a card whose run lost its stream less than an hour ago', async () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'run-1', title: 'Which finding first?', series: 'friction-report' });
    inbox.connect(agent, 'run-1', () => {}, 'i1', { series: 'friction-report' })();
    clock.advance(ORPHAN_MS - 1000);
    inbox.sweep();
    await inbox.answer('c1', { comment: 'The slow CI one.' });
    inbox.connect(agent, 'run-2', () => {}, 'i2', { series: 'friction-report' });
    assert.equal(inbox.getCard('c1').agent, 'run-1');
  });

  it('gives no card to a session of another credential that names the same series', async () => {
    const { inbox } = await endedRun();
    inbox.connect(other, 'run-2', () => {}, 'i2', { series: 'friction-report' });
    assert.equal(inbox.getCard('c1').agent, 'run-1');
  });

  it('gives no card to a session of another series, or of none', async () => {
    const { inbox, agent } = await endedRun();
    inbox.connect(agent, 'run-2', () => {}, 'i2', { series: 'daily-digest' });
    inbox.connect(agent, 'run-3', () => {}, 'i3');
    assert.equal(inbox.getCard('c1').agent, 'run-1');
  });

  it('takes the series from the stream address, on the long-poll route as on the others', async () => {
    const { inbox, call, post, agentA } = await httpInbox();
    await post(agentA, { id: 'c1', agent: 'run-1', title: 'Which finding first?', series: 'friction-report' });
    assert.equal(inbox.getCard('c1').series, 'friction-report');
    const bad = await call('GET', '/v1/poll?agent=run-2&instance=i2&series=a%20b&wait=0', { token: agentA });
    assert.equal(bad.status, 400);
  });
});
