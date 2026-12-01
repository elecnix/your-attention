// Who asks on a card, as the page and the terminal client name it: the `from` the agent wrote, else its agent handle
// and its herdr tab, else its session name beside what the origin carries. A Claude Code session in a `main` checkout
// is named after the folder, so every such session shares a name like `main-9c` and the person could not tell them apart.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CardSummary } from '../../src/core/summary.ts';
import type { Origin, Presence } from '../../src/core/types.ts';
import { agentName, attribution } from '../../web/queue.js';

const card = (origin: Origin | undefined, from?: string, agent = 'claude:s1') => ({ agent, createdAt: 1, ...(origin ? { origin } : {}), ...(from ? { from } : {}) });
const mainCheckout: Origin = { harness: 'claude-code', session: 's1', name: 'main-9c', host: 'hawthorne', cwd: '/home/n/Source/your-attention/main', herdrPane: 'w3:p2', herdrWorkspace: 'DevEx', herdrTab: 'ya-363' };

describe('the attribution of a card', () => {
  it('names a card with no from by its handle and herdr tab, never by the session name of its main checkout', () => {
    const a = attribution(card({ ...mainCheckout, handle: 'cc-keen-serval-92' }));
    assert.equal(a.from, 'cc-keen-serval-92 in herdr tab ya-363');
    assert.doesNotMatch(a.from, /main-9c/);
    // The origin line follows the same order, and says each name once: the tab is in the From line already.
    assert.equal(a.where, 'main-9c · claude-code · hawthorne · /home/n/Source/your-attention/main');
    assert.equal(a.herdr, 'workspace DevEx');
  });

  it('treats a from that only repeats the session name as no from at all', () => {
    const a = attribution(card({ ...mainCheckout, handle: 'cc-keen-serval-92' }, 'main-9c'));
    assert.equal(a.from, 'cc-keen-serval-92 in herdr tab ya-363');
  });

  it('keeps a from the agent wrote, and puts the handle first in the origin line when the from leaves it out', () => {
    const stated = attribution(card({ ...mainCheckout, handle: 'cc-keen-serval-92' }, 'the release agent'));
    assert.equal(stated.from, 'the release agent');
    assert.equal(stated.where, 'cc-keen-serval-92 · main-9c · claude-code · hawthorne · /home/n/Source/your-attention/main');
    assert.equal(stated.herdr, 'workspace DevEx › tab ya-363');
    const signed = attribution(card({ ...mainCheckout, handle: 'cc-keen-serval-92' }, 'cc-keen-serval-92, the release agent'));
    assert.equal(signed.from, 'cc-keen-serval-92, the release agent');
    assert.equal(signed.where, 'main-9c · claude-code · hawthorne · /home/n/Source/your-attention/main', 'the handle shows once');
  });

  it('falls back to the session name beside the harness, the host and the tab when no handle is known', () => {
    const a = attribution(card(mainCheckout));
    assert.equal(a.from, 'main-9c in herdr tab ya-363');
    assert.equal(a.where, 'claude-code · hawthorne · /home/n/Source/your-attention/main');
    assert.equal(a.herdr, 'workspace DevEx');
    // With no tab to tell two sessions of one folder apart, the harness and the host go beside the name.
    assert.equal(attribution(card({ harness: 'claude-code', name: 'main-9c', host: 'hawthorne' })).from, 'main-9c (claude-code on hawthorne)');
    assert.equal(attribution(card({ harness: 'opencode', host: 'mbp' })).from, 'an opencode session on mbp');
  });

  it('gives a nameless card a noun of its own, so the article matches the word it precedes', () => {
    // A host with no harness names a session, not the bird the reader would otherwise picture.
    assert.equal(attribution(card({ host: 'eagle' })).from, 'a session on eagle');
    assert.equal(attribution(card({ herdrTab: 'ya-363' })).from, 'the session in herdr tab ya-363');
    assert.equal(attribution(card({ name: 'main-9c' })).from, 'main-9c');
  });

  it('says the handle once for a pi session, whose name starts with it', () => {
    const a = attribution(card({ harness: 'pi', session: 'p1', name: 'ripe-snake-11: your-attention-363', handle: 'ripe-snake-11', host: 'hawthorne', cwd: '/x/main' }, undefined, 'pi:p1'));
    assert.equal(a.from, 'ripe-snake-11: your-attention-363');
    assert.equal(a.where, 'pi · hawthorne · /x/main');
  });

  it('reads the handle from the presence of the session that posted the card, for a card posted before its origin had one', () => {
    const presence: Record<string, Presence> = { 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: 1, origin: { harness: 'claude-code', name: 'main-9c', handle: 'cc-keen-serval-92' } } };
    assert.equal(attribution(card(mainCheckout), presence).from, 'cc-keen-serval-92 in herdr tab ya-363');
  });

  it('takes no name from the row of an agent the card was sent to, or forwarded to', () => {
    const presence: Record<string, Presence> = { 'claude:target': { agent: 'claude:target', online: true, lastSeen: 1, origin: { name: 'other', handle: 'cc-other-agent-01' } } };
    // A card the person wrote carries no origin, so nothing says the agent holding it asked.
    assert.deepEqual(attribution({ agent: 'claude:target' }, presence), { from: '', where: '', herdr: '' });
    // A card that changed hands keeps the origin of the session that posted it, so the row of the new holder says nothing.
    const forwarded = { agent: 'claude:target', origin: { harness: 'claude-code', name: 'main-9c' }, lastReassignment: { from: 'claude:gone', to: 'claude:target', at: 1, why: 'the agent retired' } };
    assert.equal(attribution(forwarded, presence).from, 'main-9c (claude-code)');
  });

  it('reads the moves of a whole card, not only the last one a summary keeps', () => {
    const presence: Record<string, Presence> = { 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: 1, origin: { handle: 'cc-keen-serval-92' } } };
    const moves = [{ from: 'claude:gone', to: 'claude:s1', at: 1, why: 'the agent retired' }];
    const full = { agent: 'claude:s1', origin: { name: 'main-9c' }, reassignedFrom: moves };
    assert.equal(attribution(full, presence).from, 'main-9c', 'the whole card the terminal client draws keeps every move');
    const summary = { ...full, reassignedFrom: undefined, lastReassignment: moves[0] };
    assert.equal(attribution(summary, presence).from, 'main-9c', 'a summary keeps the last move');
    assert.equal(attribution({ ...full, reassignedFrom: [] }, presence).from, 'cc-keen-serval-92', 'a card that never moved takes the row');
  });

  it('keeps taking the row when the move that ended the card was a retirement nobody took', () => {
    // A retirement nobody above the agent took leaves the card with the agent that posted it, so its row still names it.
    const presence: Record<string, Presence> = { 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: 1, origin: { handle: 'cc-keen-serval-92' } } };
    const retired = { agent: 'claude:s1', origin: { name: 'main-9c' }, lastReassignment: { from: 'claude:s1', at: 1, why: 'the agent retired' } };
    assert.equal(attribution(retired, presence).from, 'cc-keen-serval-92');
    const full = { ...retired, lastReassignment: undefined, reassignedFrom: [{ from: 'claude:s1', at: 1, why: 'the agent retired' }] };
    assert.equal(attribution(full, presence).from, 'cc-keen-serval-92');
  });

  it('draws no From line for a card that carries nothing about its session', () => {
    assert.deepEqual(attribution(card(undefined)), { from: '', where: '', herdr: '' });
  });
});

describe("an agent's name in the queue", () => {
  const cards = (origin: Origin) => [{ ...card(origin), createdAt: 1 }] as unknown as CardSummary[];
  it('is its handle, not the session name every main checkout shares', () => {
    assert.equal(agentName('claude:s1', cards({ name: 'main-9c', handle: 'cc-keen-serval-92' })), 'cc-keen-serval-92');
    const presence: Record<string, Presence> = { 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: 1, origin: { name: 'main-9c', handle: 'cc-keen-serval-92' } } };
    assert.equal(agentName('claude:s1', [], presence), 'cc-keen-serval-92');
  });

  it('keeps a session name that already starts with the handle, as a pi session names itself', () => {
    assert.equal(agentName('pi:p1', [{ ...card({ name: 'ripe-snake-11: your-attention-363', handle: 'ripe-snake-11' }, undefined, 'pi:p1') }] as unknown as CardSummary[]), 'ripe-snake-11: your-attention-363');
  });

  it('is the session name when no handle is known', () => {
    assert.equal(agentName('claude:s1', cards({ name: 'main-9c' })), 'main-9c');
  });
});
