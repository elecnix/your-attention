// The card that answers the inbox's ask that a session post one carries a mark, so a reader knows the person never asked
// for it, and only the harness sets it (SPEC.md, "Cards").
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import { summarize, type CardSummary } from '../../src/core/summary.ts';
import type { NewCard } from '../../src/core/types.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import { runTool, type ToolContext } from '../../src/integrations/run-tool.ts';
import { httpInbox, NOW } from './fixture.ts';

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
});
