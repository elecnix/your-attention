// The card that answers the inbox's ask that a session post one reads differently, and sorts below every card the session
// chose to send: the person never asked for it, so it never takes the top of the queue (SPEC.md, "Cards" and "When a
// session is asked for a card").
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import { summarize, type CardSummary } from '../../src/core/summary.ts';
import type { Card, NewCard } from '../../src/core/types.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import { runTool, type ToolContext } from '../../src/integrations/run-tool.ts';
import { CardView } from '../../src/tui/cardview.ts';
import { makeTheme } from '../../src/tui/theme.ts';
import { buildQueue, type InboxState } from '../../web/queue.js';
import { httpInbox, NOW } from './fixture.ts';

const card = (id: string, extra: Partial<Card> = {}): Card =>
  ({ id, agent: 'a', kind: 'ask', title: `Card ${id}`, priority: 'now', deliver: 'stream', version: 1, createdAt: 1, updatedAt: 1, replies: [], ...extra });

/** A queue state over the cards as the inbox summarizes them, with the default levels, so a priority ranks a card and
 * a test that claims to exercise priorities does. */
function state(cards: Card[]): InboxState {
  return {
    cards: cards.map((c) => summarize(c, undefined)), answers: {}, presence: {},
    states: Object.fromEntries(cards.map((c) => [c.id, 'open'])),
    levels: [
      { id: 'now', label: 'Decide now', definition: 'It blocks the work.' },
      { id: 'soon', label: 'Decide soon', definition: 'The work needs it before it ends.' },
      { id: 'later', label: 'Can wait', definition: 'Nothing waits on it today.' },
    ],
  };
}
const ids = (cards: { id: string }[]): string[] => cards.map((c) => c.id);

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

  it('sorts below every card the session chose to send, whatever their priorities', () => {
    const cards = [
      card('answers', { asked: true, priority: 'now', createdAt: 1 }),
      card('chose', { priority: 'later', createdAt: 2 }),
    ];
    const q = buildQueue(state(cards), 'none');
    assert.deepEqual(ids(q.pending), ['chose', 'answers']);
    assert.deepEqual(ids(q.order), ['chose', 'answers']);
  });

  it('keeps that order inside a pinned group as well', () => {
    const cards = [
      card('answers', { asked: true, priority: 'now', createdAt: 1, tags: { topic: 'billing' } }),
      card('chose', { priority: 'later', createdAt: 2, tags: { topic: 'billing' } }),
    ];
    const q = buildQueue(state(cards), 'none', [['topic', 'billing']]);
    assert.deepEqual(q.pinned.map((p) => ids(p.items)), [['chose', 'answers']]);
  });

  it('is set by card_post only while the session runs the turn an ask started', async () => {
    const inbox = new Inbox(new MemoryStorage(), () => NOW);
    const posted: NewCard[] = [];
    const client = {
      post: async (body: NewCard) => { posted.push(body); return inbox.postCard({ token: 'ta', role: 'agent' }, body); },
      secretLookup: async () => ({ candidates: [], sources: [] }),
    };
    const ctx = (asked?: ToolContext['asked']): ToolContext => ({ inbox: client as never, secrets: new SecretRequests(), agent: 's1', origin: async () => undefined, arrival: 'as a test', asked });
    await runTool(ctx(() => true), 'card_post', { id: 'answering', title: 'Anything to report?', text: 'The inbox asked for one.' });
    await runTool(ctx(() => false), 'card_post', { id: 'quiet', title: 'Ship the fix?', text: 'The session chose to ask.' });
    await runTool(ctx(async () => true), 'card_post', { id: 'later-answer', title: 'Review the diff?', text: 'A later turn.' });
    await runTool(ctx(), 'card_post', { id: 'none', title: 'Merge the branch?', text: 'No ask at all.' });
    assert.deepEqual(posted.map((c) => c.asked), [true, undefined, true, undefined]);
    // The harness marks the card, never the agent: the tool does not take the field.
    await assert.rejects(runTool(ctx(() => true), 'card_post', { id: 'agent-set', title: 'Q', text: 'T', asked: true }), /card_post does not take asked/);
  });

  it('is drawn in the terminal card as asked for, and a card the session chose carries no mark', () => {
    const draw = (c: Card): string => {
      const s: InboxState = { cards: [summarize(c, undefined)], answers: {}, presence: {}, states: { [c.id]: 'open' } };
      const view = new CardView(c, { theme: makeTheme({ color: 0, unicode: true, hyperlinks: false }), address: () => '', act: () => {}, fileText: () => undefined, now: () => c.createdAt + 60_000 });
      return view.build(70, s, buildQueue(s, 'none')).lines.map((l) => l.spans.map((x) => x.text).join('')).join('\n');
    };
    assert.match(draw(card('answers', { asked: true })), /asked for/);
    assert.doesNotMatch(draw(card('chose')), /asked for/);
  });
});
