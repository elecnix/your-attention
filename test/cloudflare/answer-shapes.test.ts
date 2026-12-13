// The hosted inbox, plain and sealed, takes an answer to an ask card with no body and file: links in its text.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { call, init, openSocket, runtime } from './object-harness.ts';

const text = 'Report: file:///home/u/report.html and [the log](file:///home/u/a%20b.log). What next?';

describe('an answer to an ask card with file: links, on the hosted inbox', () => {
  for (const sealed of [false, true]) {
    it(`is stored on ${sealed ? 'a sealed' : 'a plain'} inbox, with the agent connected`, async () => {
      const obj = runtime({ MODE: 'hosted' }).make();
      const owner = await init(obj);
      if (sealed) assert.equal((await call(obj, 'POST', '/v1/key', owner, { key: Buffer.alloc(32, 7).toString('base64url') })).status, 204);
      await openSocket(obj, 'agent=s1', owner);
      assert.equal((await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 's1', title: 'What next?', text })).status, 201);
      for (const body of [{}, { values: {}, comment: 'go on', version: 1 }, { values: {}, comment: '', comments: [{ quote: 'file:///home/u', text: 'this one' }], version: 1 }]) {
        assert.equal((await call(obj, 'POST', '/v1/cards/c1/answer', owner, body)).status, 200, JSON.stringify(body));
      }
    });
  }
});
