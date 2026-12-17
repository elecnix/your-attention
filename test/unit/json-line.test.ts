import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { jsonLine } from '../../src/integrations/json-line.ts';
import { runTool, type ToolContext } from '../../src/integrations/run-tool.ts';

describe('jsonLine', () => {
  it('writes a value on one line that parses back to it, with keys, order and nulls as they were', () => {
    const value = { b: [1, { c: null }], a: 'two\nlines' };
    const line = jsonLine(value);
    assert.doesNotMatch(line, /\n/);
    assert.equal(line, JSON.stringify(JSON.parse(line)));
    assert.equal(JSON.stringify(JSON.parse(line)), JSON.stringify(value));
  });

  it('returns a string for a value JSON has no form for', () => {
    assert.equal(jsonLine(undefined), 'null');
  });

  it('passes a string through unchanged', () => {
    assert.equal(jsonLine('Posted card c1.\nKeep working.'), 'Posted card c1.\nKeep working.');
  });
});

describe('card_search', () => {
  it('returns its results as one line of JSON', async () => {
    const card = { id: 'c1', agent: 's1', title: 'Review the fix', createdAt: 0, updatedAt: 0 };
    const page = { results: [{ card, state: 'open' }], nextCursor: 'next' };
    const ctx = { inbox: { search: async () => page }, agent: 's1', origin: async () => undefined } as unknown as ToolContext;
    const out = await runTool(ctx, 'card_search', { query: 'Review' });
    assert.doesNotMatch(out, /\n/);
    assert.deepEqual(JSON.parse(out), {
      results: [{ id: 'c1', title: 'Review the fix', state: 'open', tags: {}, agent: 's1', posted: '1970-01-01T00:00:00.000Z', updated: '1970-01-01T00:00:00.000Z', answer: null }],
      next_cursor: 'next',
    });
  });
});
