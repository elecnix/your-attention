// Your own inbox logs to your own console, so the line about a failed request keeps what the error said.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { start, type Harness } from './harness.ts';

describe('the line serve logs for a request that failed', () => {
  const logged: string[] = [];
  let h: Harness;
  before(async () => { h = await start({ log: (...parts) => logged.push(parts.join(' ')) }); });
  after(async () => { await h.stop(); });

  it('carries the whole message of the error', async () => {
    const message = `planted-marker ${'x'.repeat(600)} planted-end`;
    h.server.inbox.answer = () => { throw new Error(message); };
    assert.equal((await h.owner('POST', '/v1/cards/zq/answer', {})).status, 500);
    const lines = logged.filter((l) => l.includes('request-failed'));
    assert.equal(lines.length, 1);
    assert.equal((JSON.parse(lines[0]!) as { message?: string }).message, message);
  });
});
