// Group by last modified: the waiting cards fall into Last hour, Today, This week and Earlier, newest first, by the
// person's local calendar. Today starts at local midnight and This week at local midnight of the locale's first day.
// Each boundary is checked one minute before and one minute after, on a fixed clock in a time zone other than UTC.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { summarize } from '../../src/core/summary.ts';
import type { Card } from '../../src/core/types.ts';
import { buildQueue, type InboxState } from '../../web/queue.js';
import { firstDayOfWeek, lastModified, RECENCY_GROUPS, recencyGroup } from '../../web/recency.js';

const MIN = 60_000;
const at = (local: string) => Date.parse(local);
const TORONTO = 'America/Toronto';
// Wednesday 25 November 2026, 15:00 in Toronto, which is UTC-5 in November.
const NOW = at('2026-11-25T15:00:00-05:00');
const MONDAY = 1;
const SUNDAY = 0;
const group = (t: number, now = NOW, firstDay = MONDAY, timeZone = TORONTO) => recencyGroup(t, { now, timeZone, firstDay });

describe('recency groups', () => {
  it('lists the groups in the order the queue shows them', () => {
    assert.deepEqual(RECENCY_GROUPS, ['Last hour', 'Today', 'This week', 'Earlier']);
  });

  it('puts a card changed less than an hour ago in Last hour', () => {
    assert.equal(group(NOW), 'Last hour');
    assert.equal(group(NOW - 59 * MIN), 'Last hour');
    assert.equal(group(NOW - 61 * MIN), 'Today');
    // A clock that runs a little behind the inbox's still reads a card as new.
    assert.equal(group(NOW + MIN), 'Last hour');
  });

  it('starts Today at local midnight, not at midnight UTC', () => {
    const midnight = at('2026-11-25T00:00:00-05:00');
    assert.equal(group(midnight + MIN), 'Today');
    assert.equal(group(midnight - MIN), 'This week');
    // 04:30 UTC on the 25th is 23:30 on the 24th in Toronto: yesterday there, today in UTC.
    assert.equal(group(at('2026-11-25T04:30:00Z')), 'This week');
    assert.equal(group(at('2026-11-25T04:30:00Z'), NOW, MONDAY, 'UTC'), 'Today');
  });

  it('keeps Last hour across local midnight, then Today starts empty', () => {
    const justAfter = at('2026-11-25T00:30:00-05:00');
    assert.equal(group(at('2026-11-24T23:50:00-05:00'), justAfter), 'Last hour');
    assert.equal(group(at('2026-11-24T23:20:00-05:00'), justAfter), 'This week');
  });

  it('starts This week at local midnight of the first day of the week', () => {
    const monday = at('2026-11-23T00:00:00-05:00');
    assert.equal(group(monday + MIN, NOW, MONDAY), 'This week');
    assert.equal(group(monday - MIN, NOW, MONDAY), 'Earlier');
    const sunday = at('2026-11-22T00:00:00-05:00');
    assert.equal(group(sunday + MIN, NOW, SUNDAY), 'This week');
    assert.equal(group(sunday - MIN, NOW, SUNDAY), 'Earlier');
    // Sunday noon belongs to this week where weeks start on Sunday, and to the week before where they start on Monday.
    assert.equal(group(at('2026-11-22T12:00:00-05:00'), NOW, SUNDAY), 'This week');
    assert.equal(group(at('2026-11-22T12:00:00-05:00'), NOW, MONDAY), 'Earlier');
  });

  it('reads yesterday as Earlier on the first day of the week', () => {
    const mondayMorning = at('2026-11-23T10:00:00-05:00');
    assert.equal(group(at('2026-11-23T00:01:00-05:00'), mondayMorning), 'Today');
    assert.equal(group(at('2026-11-22T23:59:00-05:00'), mondayMorning), 'Earlier');
  });

  it('finds local midnight on the day the clocks fall back', () => {
    // On 1 November 2026, Toronto leaves daylight time at 02:00, so its midnight is 04:00 UTC, an hour earlier than on the 2nd.
    const noon = at('2026-11-01T12:00:00-05:00');
    assert.equal(group(at('2026-11-01T04:01:00Z'), noon, SUNDAY), 'Today');
    assert.equal(group(at('2026-11-01T03:59:00Z'), noon, SUNDAY), 'Earlier');
    assert.equal(group(at('2026-11-01T03:59:00Z'), noon, MONDAY), 'This week');
  });

  it('takes the first day from the runtime locale when the caller names none', () => {
    // The boundary itself is covered above, under Sunday and under Monday. This claim is only that a caller who names no
    // first day reads the runtime's, whatever that day is, so the same moment groups as it does with that day passed in.
    const sundayNoon = at('2026-11-22T12:00:00-05:00');
    assert.equal(recencyGroup(sundayNoon, { now: NOW, timeZone: TORONTO }), group(sundayNoon, NOW, firstDayOfWeek()));
  });

  it('reads an empty zone as this runtime\'s, which Intl refuses to take as a name', () => {
    // Compared with the runtime's own name, so the claim holds whatever zone the machine runs in.
    const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    const expected = recencyGroup(NOW - 61 * MIN, { now: NOW, timeZone: zone, firstDay: MONDAY });
    assert.equal(recencyGroup(NOW - 61 * MIN, { now: NOW, timeZone: '', firstDay: MONDAY }), expected);
    assert.equal(recencyGroup(NOW - 61 * MIN, { now: NOW, timeZone: null as unknown as string, firstDay: MONDAY }), expected);
  });

  it('takes the first day of the week from the locale, and Monday when the locale says nothing', () => {
    assert.equal(firstDayOfWeek('en-US'), SUNDAY);
    assert.equal(firstDayOfWeek('fr-FR'), MONDAY);
    assert.equal(firstDayOfWeek('en-US-u-fw-mon'), MONDAY);
    assert.equal(firstDayOfWeek('not a locale'), MONDAY);
  });
});

describe('last modified', () => {
  const base = { updatedAt: 100 };
  it('is the newest of a revision, a status change, an answer and a close', () => {
    assert.equal(lastModified(base), 100);
    assert.equal(lastModified({ ...base, statusAt: 300 }), 300);
    assert.equal(lastModified(base, { savedAt: 400 }), 400);
    assert.equal(lastModified({ ...base, closed: { at: 500 } }), 500);
    assert.equal(lastModified({ updatedAt: 600, statusAt: 300 }, { savedAt: 400 }), 600);
  });
});

describe('Group by last modified', () => {
  const card = (id: string, updatedAt: number, extra: Partial<Card> = {}): Card =>
    ({ id, agent: 'a', kind: 'ask', title: `Card ${id}`, priority: 'now', deliver: 'stream', version: 1, createdAt: 1, updatedAt, replies: [], ...extra });
  const state = (cards: Card[]): InboxState =>
    ({ cards: cards.map((c) => summarize(c, undefined)), answers: {}, presence: {}, states: Object.fromEntries(cards.map((c) => [c.id, 'open'])), levels: [{ id: 'now', label: 'Decide now' }, { id: 'later', label: 'Can wait' }] as InboxState['levels'] });
  const opts = { now: NOW, timeZone: TORONTO, firstDay: MONDAY };
  const ids = (items: { id: string }[]) => items.map((c) => c.id);

  it('shows the groups in order, newest first in each, and hides an empty group', () => {
    const q = buildQueue(state([
      card('old', at('2026-11-10T09:00:00-05:00')),
      card('mon', at('2026-11-23T09:00:00-05:00')),
      card('morning', at('2026-11-25T08:00:00-05:00')),
      card('noon', at('2026-11-25T12:00:00-05:00'), { priority: 'later' }),
      card('now1', NOW - 40 * MIN),
      card('now2', NOW - 5 * MIN, { priority: 'later' }),
    ]), 'recency', [], new Set(), opts);
    assert.deepEqual(q.groups.map(([title, items]) => [title, ids(items)]), [
      ['Last hour', ['now2', 'now1']],
      ['Today', ['noon', 'morning']],
      ['This week', ['mon']],
      ['Earlier', ['old']],
    ]);
    assert.deepEqual(ids(q.order), ['now2', 'now1', 'noon', 'morning', 'mon', 'old']);
    assert.deepEqual(q.groups.map(([, , , id]) => id), ['recency: Last hour', 'recency: Today', 'recency: This week', 'recency: Earlier']);

    const quiet = buildQueue(state([card('mon', at('2026-11-23T09:00:00-05:00')), card('now1', NOW - 40 * MIN)]), 'recency', [], new Set(), opts);
    assert.deepEqual(quiet.groups.map(([title]) => title), ['Last hour', 'This week']);
  });

  it('keeps an asked card below the cards the session chose, newest first among asked cards', () => {
    const q = buildQueue(state([
      card('chosen', NOW - 40 * MIN),
      card('asked-old', NOW - 50 * MIN, { asked: true }),
      card('asked-new', NOW - 20 * MIN, { asked: true }),
    ]), 'recency', [], new Set(), opts);
    assert.deepEqual(ids(q.order), ['chosen', 'asked-new', 'asked-old']);
  });

  it('moves a card up when its agent sets a status', () => {
    const q = buildQueue(state([card('a', at('2026-11-20T09:00:00-05:00'), { status: 'waiting on CI', statusAt: NOW - MIN }), card('b', NOW - 30 * MIN)]), 'recency', [], new Set(), opts);
    assert.deepEqual(q.groups.map(([title, items]) => [title, ids(items)]), [['Last hour', ['a', 'b']]]);
  });
});
