// The notices of the inbox page: which card each one belongs to, which ones outlived their card, and the line a sweep
// reports. These run without a browser, on the same functions the page and the worker use.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NOTICE_TAG, knownIds, noticeCardId, staleNotices, sweepKey, sweepLine, sweepOutcome } from '../../web/notices.js';
import { WAITING_STATES, waitingIds } from '../../web/queue.js';

const notice = (tag: string) => ({ tag, closed: false });

describe('the tag of a card notice', () => {
  it('names the card it belongs to', () => {
    assert.equal(NOTICE_TAG, 'card:');
    assert.equal(noticeCardId('card:c1'), 'c1');
    assert.equal(noticeCardId('card:pair-7'), 'pair-7');
  });

  it('names no card for a notice another page raised, or no notice at all', () => {
    for (const tag of ['', 'card:', 'topic: billing', undefined, null, 7]) {
      assert.equal(noticeCardId(tag), '', String(tag));
    }
  });
});

describe('which notices a sweep closes', () => {
  it('closes the notice of every card that no longer waits, and leaves the cards still waiting alone', () => {
    const waiting = new Set(['c1']);
    const stale = staleNotices([notice('card:c1'), notice('card:c2'), notice('card:c3')], waiting);
    assert.deepEqual(stale.map((n) => n.tag), ['card:c2', 'card:c3']);
  });

  it('leaves a notice with no tag of this page, since it belongs to nobody here', () => {
    assert.deepEqual(staleNotices([notice('topic: billing'), notice('')], new Set()), []);
  });

  it('leaves alone a notice for a card the state does not name yet, such as one whose push arrived while hidden', () => {
    const known = new Set(['answered']);
    assert.deepEqual(staleNotices([notice('card:answered'), notice('card:arrived-while-hidden')], new Set(), known).map((n) => n.tag), ['card:answered']);
    assert.deepEqual(knownIds({ cards: [{ id: 'a' }, { id: 'b' }], states: {} }), new Set(['a', 'b']));
    assert.equal(knownIds(null), null);
  });

  it('closes every notice when no card waits, and none when they all do', () => {
    assert.equal(staleNotices([notice('card:a'), notice('card:b')], new Set()).length, 2);
    assert.equal(staleNotices([notice('card:a')], new Set(['a'])).length, 0);
    assert.deepEqual(staleNotices(undefined, new Set()), [], 'a browser that lists nothing has nothing to close');
  });

  it('counts a card as waiting only in the states that wait for the person', () => {
    assert.deepEqual(WAITING_STATES, ['open', 'orphaned', 'held']);
    const state = {
      cards: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }],
      states: { a: 'open', b: 'held', c: 'answered', d: 'closed' },
    };
    assert.deepEqual([...waitingIds(state as never)], ['a', 'b']);
  });

  it('counts a card the person handed over as one that no longer waits, though it reads open', () => {
    const move = { from: 'a', to: 'b', at: 5, why: 'the person handed it over', by: 'person' };
    const state = { cards: [{ id: 'a', lastPersonMove: move }, { id: 'b' }], states: { a: 'open', b: 'open' } };
    // The person's notice for it goes, because the agent that took the card answers, so nothing waits on them.
    assert.equal(sweepKey(state as never), 'b');
    assert.deepEqual([...waitingIds(state as never)], ['b']);
    assert.equal(staleNotices([notice('card:a'), notice('card:b')], new Set(['b']), new Set(['a', 'b'])).length, 1);
  });
});

describe('the line a sweep reports', () => {
  it('says a notice went, and how many remain', () => {
    assert.equal(sweepOutcome({ before: 2, after: 0, asked: 2, gone: 2 }), 'closed');
    assert.equal(sweepLine({ before: 2, after: 0, asked: 2, gone: 2, outcome: 'closed' }), 'your-attention: closed 2 of 2 notices');
    // A notice that arrives mid-sweep must not eat the count: the closes that took are what the line reports.
    assert.equal(sweepLine({ before: 2, after: 3, asked: 2, gone: 2, outcome: 'closed' }), 'your-attention: closed 2 of 2 notices');
  });

  it('says close() did nothing only when the sweep asked it to close something', () => {
    assert.equal(sweepOutcome({ before: 2, after: 2, asked: 1, gone: 0 }), 'kept');
    assert.equal(sweepLine({ before: 2, after: 2, outcome: 'kept' }), 'your-attention: close() left all 2 notices in place');
    // A notice of a card still waiting is not stale, so the sweep asked close() for nothing and close() has no verdict.
    assert.equal(sweepOutcome({ before: 2, after: 2, asked: 0, gone: 0 }), 'idle');
    assert.match(sweepLine({ before: 2, after: 2, outcome: 'idle' }), /close\(\) was not tried/);
  });

  it('counts the closes that took by the tag that vanished, so a card arriving mid-sweep is not read as a failed close', () => {
    // Two notices, one closed, and a third card arrives before the second listing: the list is as long as before.
    assert.equal(sweepOutcome({ before: 2, after: 2, asked: 1, gone: 1 }), 'closed');
    assert.equal(sweepOutcome({ before: 2, after: 3, asked: 1, gone: 1 }), 'closed');
    assert.equal(sweepOutcome({ before: 2, after: 2, asked: 2, gone: 1 }), 'partial', 'one took and one did not');
    assert.match(sweepLine({ before: 2, after: 2, asked: 2, gone: 1, outcome: 'partial' }), /removed 1 of the 2 notices it asked about/);
    assert.equal(sweepOutcome({ before: 2, after: 1, asked: 2, gone: undefined }), 'closed', 'the count is all there is without a second listing');
  });

  it('names a browser that cannot list its notices at all', () => {
    assert.equal(sweepOutcome({ before: 0, after: 0, asked: 0, gone: 0 }), 'empty');
    assert.match(sweepLine({ before: 0, after: 0, outcome: 'empty' }), /no notice was waiting/);
    assert.match(sweepLine({ outcome: 'no-api' }), /cannot list its notices/);
    assert.match(sweepLine({ outcome: 'threw' }), /refused to list its notices/);
    assert.match(sweepLine({ outcome: 'no-worker' }), /no worker for this inbox/);
    assert.match(sweepLine(undefined), /the sweep reported nothing/, 'an outcome this page did not name must not read as an empty inbox');
  });
});

describe('which sweep the page owes', () => {
  const state = (states: Record<string, string>) => ({ cards: Object.keys(states).map((id) => ({ id })), states });

  it('answers nothing before a state arrives, since every notice would look stale and close a card still waiting', () => {
    assert.equal(sweepKey(null), null);
    assert.equal(sweepKey(undefined), null);
    assert.equal(sweepKey({}), null);
    assert.equal(sweepKey({ cards: undefined, states: {} }), null);
    assert.equal(sweepKey({ cards: [{ id: 'a' }] }), null, 'a state without its map of card states cannot say what waits');
  });

  it('answers the waiting cards as one key, so the first sweep runs even when nothing waits', () => {
    assert.equal(sweepKey(state({})), '', 'an empty inbox still sweeps, to close the notices of answered cards');
    assert.equal(sweepKey(state({ a: 'open', b: 'closed' })), 'a');
    assert.equal(sweepKey(state({ b: 'held', a: 'orphaned' })), 'a,b', 'sorted, so the order of the cards never matters');
  });

  it('leaves out the card just answered, which is the whole point of that sweep', () => {
    assert.equal(sweepKey(state({ a: 'open', b: 'open' }), 'b'), 'a');
    assert.equal(sweepKey(state({ b: 'open' }), 'b'), '');
  });
});
