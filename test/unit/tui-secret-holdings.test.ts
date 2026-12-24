// The card's section for the secrets its agent holds, in the terminal client. The page draws the same list from the same
// GET /v1/cards/<id> field. SPEC.md#secrets-the-person-holds holds the contract.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Card, SecretInfo } from '../../src/core/types.ts';
import { setup } from './tui-pane.ts';

const card: Card = { id: 'c1', agent: 's1', kind: 'ask', title: 'A key?', priority: 'now', deliver: 'stream', version: 1, createdAt: 0, updatedAt: 0, replies: [] };

const held = (over: Partial<SecretInfo> = {}): SecretInfo => ({
  id: 'k1', agent: 's1', name: 'OLLAMA_API_KEY', card: 'c1', field: 'OLLAMA_API_KEY', receivedAt: 0, expiresAt: 600_000,
  ceiling: 600_000, opens: 0, scope: 'agent', case: 'ab12', state: 'live', ...over,
});

describe('the secrets an agent holds in the terminal', () => {
  it('draws the list at the end of the card, with where each came from and when it ends', () => {
    const { view, text } = setup(card, {}, 90);
    view.holdings = [
      held({ source: { name: 'age', instance: 'laptop', candidate: 'ollama' } }),
      held({ id: 'k2', name: 'DATABASE_URL', scope: 'session', case: 'cd34' }),
    ];
    // The times are spelled as the machine's locale spells them, and their length moves where a line wraps, so the
    // matches read the text with its line breaks collapsed. A bullet starts each secret, and no match crosses one.
    const t = text().replace(/\s+/g, ' ');
    assert.match(t, /Secrets this agent holds/);
    assert.match(t, /OLLAMA_API_KEY/);
    assert.match(t, /OLLAMA_API_KEY received [^•]*from "this card", until [^•]*from age on laptop/);
    assert.match(t, /DATABASE_URL/);
    assert.doesNotMatch(t, /DATABASE_URL.*from age/);
  });

  it('draws nothing when the agent holds nothing', () => {
    const { text } = setup(card, {}, 90);
    assert.doesNotMatch(text(), /Secrets this agent holds/);
  });

  it('names the card a secret came from when it is not the one on screen', () => {
    const { view, text } = setup(card, {}, 90);
    view.holdings = [held({ card: 'c0' })];
    assert.match(text(), /from "c0"/);
  });
});
