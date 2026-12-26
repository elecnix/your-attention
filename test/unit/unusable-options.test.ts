// A card stored before the inbox checked `options` can hold a value that no client can draw as options.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Card } from '../../src/core/types.ts';
import { cardDetails } from '../../web/details.js';
import { cardFields } from '../../web/field-ids.js';
import { matchCard } from '../../web/search.js';
import { setup } from './tui-pane.ts';

const card = (options: unknown): Card => ({ id: 'c1', agent: 's1', kind: 'ask', title: 'A colour?', text: 'Look.', recommendation: 'Say yes.', priority: 'now', deliver: 'stream', version: 1, createdAt: 0, updatedAt: 0, replies: [], options: options as Card['options'] });

/** The card as the page and the terminal client hold it, after the fetch that both share. */
async function fetched(options: unknown): Promise<Card> {
  let done = () => {};
  const loaded = new Promise<void>((resolve) => { done = resolve; });
  const details = cardDetails(async () => ({ card: card(options), state: 'open', rev: 1 }) as never, () => done());
  details.want([{ id: 'c1', rev: 1 } as never]);
  await loaded;
  return details.get({ id: 'c1' } as never)!.card;
}

describe('a card with unusable options', () => {
  for (const [what, options] of [['a text', 'Yes, No'], ['an object', { a: 1 }], ['a null entry', [null, { label: 'Yes' }]], ['an entry with no label', [{ id: 'x' }]]] as const) {
    it(`draws in the terminal as a card without options: ${what}`, async () => {
      const { text } = setup(await fetched(options), {}, 90);
      assert.match(text(), /Say yes\./);
    });
    it(`leaves the agent's client able to name the fields of a card it posted: ${what}`, () => {
      assert.ok(cardFields(card(options)).length > 0);
    });
  }

  it('keeps options a client can draw', async () => {
    assert.deepEqual((await fetched([{ label: 'Yes' }])).options, [{ label: 'Yes' }]);
  });
});

describe('the search over a card with a field it cannot read', () => {
  it('does not find that card, and throws nothing', () => {
    const summary = { id: 'c1', title: 'A colour?', agent: 's1' };
    assert.equal(matchCard(['colour'], summary as never, { card: { ...card(undefined), questions: 'kumquat' as never } } as never), null);
  });
});
