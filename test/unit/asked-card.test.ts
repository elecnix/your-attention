// The card that answers the inbox's ask that a session post one carries a mark, so a reader knows the person never asked
// for it (SPEC.md, "Cards").
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { summarize, type CardSummary } from '../../src/core/summary.ts';
import { httpInbox } from './fixture.ts';

describe('the ask mark on a card', () => {
  it('reaches GET /v1/state, and a value that is not true marks nothing', async () => {
    const { call, owner, agentA } = await httpInbox();
    await call('POST', '/v1/cards', { token: agentA, body: { id: 'answers', agent: 's1', title: 'Anything to report?', asked: true } });
    await call('POST', '/v1/cards', { token: agentA, body: { id: 'chose', agent: 's1', title: 'Ship the fix?' } });
    // Only `true` marks a card: the inbox asked, or it did not, and any other value is no marker at all.
    await call('POST', '/v1/cards', { token: agentA, body: { id: 'other', agent: 's1', title: 'Review the diff?', asked: 'yes' } });
    const s = (await (await call('GET', '/v1/state', { token: owner })).json()) as { cards: CardSummary[] };
    const mark = Object.fromEntries(s.cards.map((c) => [c.id, c.asked]));
    assert.deepEqual(mark, { answers: true, chose: undefined, other: undefined });
  });
});
