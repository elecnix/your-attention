// The name a guidance card labels an agent row with: what its connection reports, then the name its newest card
// carries, then its id.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CardSummary } from '../../src/core/summary.ts';
import type { Presence } from '../../src/core/types.ts';
import { agentName } from '../../web/queue.js';

/** The two card fields the name reads, since a real card carries many more. */
const card = (agent: string, createdAt: number, name?: string) => ({ agent, createdAt, ...(name ? { origin: { name } } : {}) }) as unknown as CardSummary;
const presence = (name?: string): Record<string, Presence> => ({ 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: 1, ...(name ? { origin: { name } } : {}) } });

describe("an agent's name on the guidance card", () => {
  it('is the name its connection reported, for a session that posted no card at all', () => {
    assert.equal(agentName('claude:s1', [], presence('Rename the retry flag')), 'Rename the retry flag');
  });

  it("comes after the connection's name, which wins over an older card of the same agent", () => {
    const cards = [card('claude:s1', 1, 'A name from a card')];
    assert.equal(agentName('claude:s1', cards, presence('Rename the retry flag')), 'Rename the retry flag');
  });

  it("falls back to the newest card's name when the presence reports none", () => {
    const cards = [card('claude:s1', 1, 'The older name'), card('claude:s1', 5, 'The newest name'), card('pi:s2', 9, 'Another agent')];
    assert.equal(agentName('claude:s1', cards, presence()), 'The newest name');
  });

  it('never takes a name from a card that moved to it, whose origin names the agent that posted it', () => {
    const moved = { ...card('claude:s1', 5, 'The poster'), lastReassignment: { from: 'claude:s0', to: 'claude:s1', at: 5, why: 'the person handed it over' } } as unknown as CardSummary;
    assert.equal(agentName('claude:s1', [card('claude:s1', 1, 'Its own name'), moved], presence()), 'Its own name');
    assert.equal(agentName('claude:s1', [moved], presence()), 'claude:s1');
    // A retirement that no ancestor took leaves the card with the agent that posted it, so its origin still names it.
    const kept = { ...card('claude:s1', 5, 'The poster'), lastReassignment: { from: 'claude:s1', at: 5, why: 'fix-login retired' } } as unknown as CardSummary;
    assert.equal(agentName('claude:s1', [kept], presence()), 'The poster');
  });

  it('keeps the name of the agent that proposed a card after the card moved to another', () => {
    const proposed = { ...card('system', 5, 'The proposer'), proposedBy: 'claude:s1', lastReassignment: { from: 'system', to: 'claude:s9', at: 5, why: 'the person handed it over' } } as unknown as CardSummary;
    assert.equal(agentName('claude:s1', [proposed], presence()), 'The proposer');
  });

  it("takes the name of a card handed back to the agent that posted it, whose origin is that agent's own", () => {
    const back = { agent: 'claude:s1', createdAt: 5, origin: { harness: 'claude-code', session: 's1', name: 'The poster' }, lastReassignment: { from: 'pi:s2', to: 'claude:s1', at: 5, why: 'the person handed it over' } } as unknown as CardSummary;
    assert.equal(agentName('claude:s1', [back], presence()), 'The poster');
    const away = { ...back, agent: 'pi:s2', lastReassignment: { from: 'claude:s1', to: 'pi:s2', at: 5, why: 'the person handed it over' } } as unknown as CardSummary;
    assert.equal(agentName('pi:s2', [away], presence()), 'pi:s2');
  });

  it('takes the name of a card handed back to its poster from its whole list of moves, when its origin has no session', () => {
    const moves = [{ from: 'claude:s1', to: 'pi:s2', at: 3, why: 'the person handed it over' }, { from: 'pi:s2', to: 'claude:s1', at: 5, why: 'the person handed it over' }];
    const back = { agent: 'claude:s1', createdAt: 5, origin: { name: 'The poster' }, reassignedFrom: moves, lastReassignment: moves[1] } as unknown as CardSummary;
    assert.equal(agentName('claude:s1', [back], presence()), 'The poster');
  });

  it('falls back to the id when neither the presence nor a card carries a name', () => {
    assert.equal(agentName('claude:s1', [card('claude:s1', 1)], presence()), 'claude:s1');
  });

  it('reads no name from the presence of another agent', () => {
    assert.equal(agentName('pi:s2', [], presence('Rename the retry flag')), 'pi:s2');
  });
});
