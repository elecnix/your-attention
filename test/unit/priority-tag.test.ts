// The `priority` tag key is the inbox's own (SPEC.md, "Default tags" and "Search"). A card's level is stored once, in
// the card's `priority`, so a tag of that name can neither be written by a caller nor inherited from a session's
// defaults, and the tag filter reads the level. The cards that carried `priority=P4` while their level was soon are the
// defect this file pins down.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox } from '../../src/core/inbox.ts';
import { PRIORITY_TAG } from '../../src/core/tags.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { Card } from '../../src/core/types.ts';
import { NOW, agent, setup } from './fixture.ts';

/** A store holding the default tags an older inbox wrote for agent `s1` under token `ta`, without going through a check
 * the fix added: this is the row First's session left behind, `{repo: 'acme/api', priority: 'P4'}`. */
function storeWithDefaults(tags: Record<string, string>, store = new MemoryStorage()): MemoryStorage {
  store.put('meta', `tags:${agent.token}`, {
    token: agent.token,
    agents: { s1: Object.fromEntries(Object.entries(tags).map(([k, v]) => [k, { value: v, from: 'card_tags' }])) },
    at: NOW,
  });
  return store;
}

/** The ids a tag filter returns, oldest first. */
const found = (inbox: Inbox, tag: string): string[] => inbox.search('', { tags: [tag] }).results.map((r) => r.card.id).sort();

describe('the priority tag', () => {
  it('is not inherited from an agent\'s defaults, so a card at later stores the level its own priority says', () => {
    const inbox = new Inbox(storeWithDefaults({ repo: 'acme/api', priority: 'P4' }), () => NOW);
    const card = inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which cache?', priority: 'later' });
    assert.equal(card.priority, 'later');
    assert.deepEqual(card.tags, { repo: 'acme/api' }, 'the repo default applies, and the level stays on the card alone');
    assert.deepEqual(inbox.getCard('c1').tags, { repo: 'acme/api' });
    // The writer that produced the wrong record is closed: a session cannot set the key as a default either.
    assert.throws(() => inbox.setDefaultTags(agent, { agent: 's1', tags: { priority: 'P4' } }), /priority/);
    assert.deepEqual(Object.keys(inbox.defaultTags(agent, 's1').tags), ['repo'], 'the row an older inbox wrote lost the key');
  });

  it('is refused on a posted card, and the refusal names the level field the caller should set', () => {
    const { inbox } = setup();
    assert.throws(
      () => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which cache?', priority: 'soon', tags: { priority: 'P4' } }),
      (e: Error) => /priority/.test(e.message) && /level/.test(e.message) && /soon/.test(e.message),
    );
    assert.throws(() => inbox.getCard('c1'), /unknown card/, 'the refused post stored nothing');
    // A card at each default level carries no tag, and its level is what says how urgent it is.
    for (const level of ['now', 'soon', 'later']) {
      const card = inbox.postCard(agent, { id: `t-${level}`, agent: 's1', title: `Level ${level}?`, priority: level });
      assert.equal(card.tags, undefined);
    }
  });

  it('is refused on a card that is already posted, and the card keeps the tags it had', () => {
    const { inbox } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which cache?', tags: { repo: 'acme/api' } });
    assert.throws(() => inbox.tagCard(agent, 'c1', { priority: 'P1' }), /priority/);
    assert.deepEqual(inbox.getCard('c1').tags, { repo: 'acme/api' });
    assert.deepEqual(inbox.tagCard(agent, 'c1', { topic: 'cache' }).tags, { repo: 'acme/api', topic: 'cache' });
  });

  it('reads the card\'s level in the tag filter, and refuses a value that is not a level of this inbox', () => {
    const { inbox } = setup();
    inbox.postCard(agent, { id: 'now-1', agent: 's1', title: 'Ship today?', priority: 'now' });
    inbox.postCard(agent, { id: 'soon-1', agent: 's1', title: 'Ship this week?', priority: 'soon' });
    inbox.postCard(agent, { id: 'later-1', agent: 's1', title: 'Ship next month?', priority: 'later' });
    inbox.postCard(agent, { id: 'later-2', agent: 's1', title: 'Ship next year?', priority: 'later', tags: { repo: 'acme/api' } });
    assert.deepEqual(found(inbox, `${PRIORITY_TAG}=soon`), ['soon-1']);
    assert.deepEqual(found(inbox, `${PRIORITY_TAG}=later`), ['later-1', 'later-2']);
    assert.deepEqual(inbox.search('', { tags: [`${PRIORITY_TAG}=later`, 'repo=acme/api'] }).results.map((r) => r.card.id), ['later-2']);
    // P4 names no level here, which is what made the old record read as the bottom of the queue: say so, rather than
    // answering with the empty list a typo also gives.
    assert.throws(() => inbox.search('', { tags: ['priority=P4'] }), /priority=P4 is not a level of this inbox: it has now, soon, later/);
    assert.throws(() => inbox.search('', { tags: ['priority'] }), /priority takes a level/);
  });

  it('reads the level the queue shows, so a rule that raises a card is the level the filter finds', () => {
    const { inbox } = setup();
    inbox.setPriorities([
      { id: 'urgent', label: 'Urgent', definition: 'Blocked work', rule: 'blocked' },
      { id: 'normal', label: 'Normal', definition: 'Everything else' },
    ]);
    inbox.postCard(agent, { id: 'blocked-1', agent: 's1', title: 'Unblock me?', kind: 'blocked', priority: 'normal', deliver: 'none' });
    inbox.postCard(agent, { id: 'plain-1', agent: 's1', title: 'Fine?', priority: 'normal' });
    assert.equal(inbox.effectivePriority(inbox.getCard('blocked-1')), 'urgent');
    assert.deepEqual(found(inbox, `${PRIORITY_TAG}=urgent`), ['blocked-1']);
    assert.deepEqual(found(inbox, `${PRIORITY_TAG}=normal`), ['plain-1']);
  });

  it('takes the key off a card and off the defaults an older inbox stored, once, when it opens', () => {
    const store = new MemoryStorage();
    new Inbox(store, () => NOW).postCard(agent, { id: 'old-1', agent: 's1', title: 'Which cache?', priority: 'later', tags: { repo: 'acme/api' } });
    // What an older build stored: the level on the card, the tag beside it with the client that set it, both indexed for
    // the word search, and the default row. It wrote none of the rules below, so the store carries no marker either.
    const card = store.get<Card>('cards', 'old-1') as Card;
    store.put('cards', 'old-1', { ...card, tags: { repo: 'acme/api', priority: 'P4' }, tagFrom: { priority: 'page' } });
    store.index('old-1', 'Which cache? repo acme/api priority P4');
    storeWithDefaults({ repo: 'acme/api', priority: 'P4' }, store);
    store.delete('meta', 'priority-tag-removed');
    const repaired = new Inbox(store, () => NOW);
    const after = repaired.getCard('old-1');
    assert.deepEqual(after.tags, { repo: 'acme/api' });
    assert.deepEqual(after.tagFrom, undefined);
    assert.deepEqual(store.search('P4', 10), [], 'the word search no longer finds the level that is not one');
    assert.deepEqual(repaired.search('', { tags: [`${PRIORITY_TAG}=later`] }).results.map((r) => r.card.id), ['old-1']);
    assert.deepEqual(Object.keys(repaired.defaultTags(agent, 's1').tags), ['repo'], 'the default row lost the key too');
    const summary = repaired.state().cards.find((c) => c.id === 'old-1');
    assert.deepEqual(summary?.tags, { repo: 'acme/api' }, 'the summary the page reads lost it too');
    assert.equal(store.get<boolean>('meta', 'priority-tag-removed'), true, 'the marker keeps a later open from walking the cards again');
  });

  it('refuses a pin or a Group by that names the key, and drops the ones an older inbox stored', () => {
    const store = new MemoryStorage();
    new Inbox(store, () => NOW).setSettings({ groupBy: 'priority', pins: [{ agent: 's1' }] });
    // The queue a person could build while the key still matched cards: a pinned value, and a grouping by the key.
    store.put('meta', 'settings', { ...store.get<Record<string, unknown>>('meta', 'settings'), groupBy: 'tag:priority', pins: [['priority', 'P4'], { agent: 's1' }] });
    store.delete('meta', 'priority-tag-removed');
    const repaired = new Inbox(store, () => NOW);
    assert.equal(repaired.settings().groupBy, 'none', 'a grouping by a key no card carries falls back to no grouping');
    assert.deepEqual(repaired.settings().pins, [{ agent: 's1' }], 'the agent pin stays, and the tag pin nobody can match goes');
    assert.throws(() => repaired.setSettings({ groupBy: 'tag:priority' }), /group by priority/);
    assert.throws(() => repaired.setSettings({ pins: [['priority', 'P4']] }), /priority is the inbox's own tag key/);
  });
});
