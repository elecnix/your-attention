// The notices of the inbox page: which card each one belongs to, which ones outlived their card, and the line a sweep
// reports. These run without a browser, on the same functions the page and the worker use.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NOTICE_TAG, noticeCardId, staleNotices, sweepLine, sweepOutcome } from '../../web/notices.js';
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
});

describe('the line a sweep reports', () => {
  it('says a notice went, and how many remain', () => {
    assert.equal(sweepOutcome(2, 0), 'closed');
    assert.equal(sweepLine({ before: 2, after: 0, outcome: 'closed' }), 'your-attention: closed 2 of 2 notices');
  });

  it('says close() did nothing, which is the answer a phone with no working close() gives', () => {
    assert.equal(sweepOutcome(2, 2), 'kept');
    assert.equal(sweepLine({ before: 2, after: 2, outcome: 'kept' }), 'your-attention: close() left all 2 notices in place');
  });

  it('names a browser that cannot list its notices at all', () => {
    assert.equal(sweepOutcome(0, 0), 'empty');
    assert.match(sweepLine({ before: 0, after: 0, outcome: 'empty' }), /no notice was waiting/);
    assert.match(sweepLine({ outcome: 'no-api' }), /cannot list its notices/);
    assert.match(sweepLine({ outcome: 'threw' }), /refused to list its notices/);
    assert.match(sweepLine({ outcome: 'no-worker' }), /no worker for this inbox/);
    assert.match(sweepLine(undefined), /no notice was waiting/);
  });
});
