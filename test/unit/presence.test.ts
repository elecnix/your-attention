// The agent pill a card shows: listening, busy, or a session that cannot receive an answer.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Answer, CardState, Presence } from '../../src/core/types.ts';
import { agentList } from '../../web/agents.js';
import { presenceOf, waitingAnswer, type InboxState } from '../../web/queue.js';

const state = (presence: Record<string, Presence>, states: Record<string, CardState> = {}): InboxState => ({ cards: [], answers: {}, states, presence });
const answeredState = (presence: Record<string, Presence>, held: boolean): InboxState => ({
  cards: [], presence, states: { c1: 'answered' },
  answers: { c1: { version: 1, savedAt: 2, deliveredAt: null, readAt: null, forcedAt: null, ...(held ? { held: { at: 3, why: 'No session will take this answer.' } } : {}) } },
});
const card = { id: 'c1', agent: 'claude:s1', deliver: 'stream' } as const;
const gone = { 'claude:s1': { agent: 'claude:s1', online: false, lastSeen: 1 } };

describe('the agent pill of a card', () => {
  it('says Channel off when the session discards channel notifications', () => {
    const pill = presenceOf(card, state({ 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: 1, channelOff: true } }));
    assert.equal(pill?.[0], 'off');
    assert.match(pill?.[1] ?? '', /Channel off/);
    assert.match(pill?.[1] ?? '', /channels option naming this plugin/);
  });

  it('reads one connected session that drops channel notifications the same way on its card and in the Agents section', () => {
    // A session online and mute is neither listening nor offline, so neither place may read it as either.
    const muted = state({ 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: 1, channelOff: true } });
    const pill = presenceOf(card, muted);
    assert.deepEqual(pill, ['off', 'Channel off: this session started without a channels option naming this plugin, so answers cannot reach it']);
    const [row] = agentList(muted, 1);
    assert.equal(row?.online, true, 'the session is connected, so the Agents section never lists it as offline');
    assert.equal(row?.status, 'online');
    assert.equal(row?.label, 'Connected, but its session drops channel notifications');
  });

  it('says Open as a consultation while only a consultation of the session is connected, which never takes the answer', () => {
    const pill = presenceOf(card, state({ 'claude:s1': { agent: 'claude:s1', online: false, lastSeen: 1, consulting: true } }));
    assert.deepEqual(pill, ['consult', 'Open as a consultation, which never takes the answer: it waits until this session reconnects']);
    // The work's own connection decides when it is open beside a consultation.
    assert.deepEqual(presenceOf(card, state({ 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: 1, consulting: true } })), ['on', 'Agent listening']);
  });

  it('says the agent is listening when its channel is on', () => {
    assert.deepEqual(presenceOf(card, state({ 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: 1 } })), ['on', 'Agent listening']);
  });

  it('says the session is not connected, never offline or gone, and what an orphaned card does with the answer', () => {
    const pill = presenceOf(card, state(gone));
    assert.deepEqual(pill, ['off', 'Not connected: the answer waits until this session reconnects']);
    assert.doesNotMatch(pill?.[1] ?? '', /offline|gone/);
    const orphaned = presenceOf(card, state(gone, { c1: 'orphaned' }));
    assert.equal(orphaned?.[0], 'off');
    assert.match(orphaned?.[1] ?? '', /^Not connected: no session is coming back for this card, so the answer is kept for whichever session takes the card$/);
  });

  it('keeps the same notice once the person answered and the owner holds the answer', () => {
    const pill = presenceOf(card, answeredState(gone, true));
    assert.deepEqual(pill, ['off', 'Not connected: no session is coming back for this card, so the answer is kept for whichever session takes the card']);
    // An answer that simply waits for its session keeps the reconnect sentence.
    assert.deepEqual(presenceOf(card, answeredState(gone, false)), ['off', 'Not connected: the answer waits until this session reconnects']);
  });
});

describe('what the receipt says about an answer that has not gone', () => {
  const answer = (change: Partial<Answer> = {}): Pick<Answer, 'deliveredAt' | 'undelivered' | 'held'> => ({ deliveredAt: null, ...change });

  it('says the owner holds it, because no session will take it', () => {
    assert.equal(waitingAnswer(answer({ held: { at: 2, why: 'No session will take this answer: it has been gone an hour.' } })), 'No session will take this answer: it has been gone an hour.');
  });

  it('says why a connection cannot carry it, then the plain sentence, in the order the inbox learned them', () => {
    assert.equal(waitingAnswer(answer({ undelivered: 'This answer cannot reach s1.' })), 'This answer cannot reach s1.');
    assert.equal(waitingAnswer(answer()), 'Not delivered yet: its session is not connected');
  });
});
