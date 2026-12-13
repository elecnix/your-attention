// The hosted inbox, plain and sealed, takes an answer to an ask card with no body and file: links in its text.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { call, init, openSocket, runtime } from './object-harness.ts';

const text = 'Report: file:///home/u/report.html and [the log](file:///home/u/a%20b.log). What next?';

/** A remark on the text, then six on cells of a table: rows 1 to 6, in two columns. */
const tableRemarks = [
  { quote: 'What next?', where: { field: 'text', kind: 'paragraph' }, text: 'a remark on the text' },
  ...[1, 2, 3, 4, 5, 6].map((row) => ({ quote: `item ${row}\tan invented description of this row\tyes`, where: { field: 'text', kind: 'table', row, column: row % 2 ? 'Keep' : 'What it does' }, text: 'an invented remark about this row' })),
];

describe('an answer to an ask card with file: links, on the hosted inbox', () => {
  for (const sealed of [false, true]) {
    it(`is stored on ${sealed ? 'a sealed' : 'a plain'} inbox, with the agent connected`, async () => {
      const obj = runtime({ MODE: 'hosted' }).make();
      const owner = await init(obj);
      if (sealed) assert.equal((await call(obj, 'POST', '/v1/key', owner, { key: Buffer.alloc(32, 7).toString('base64url') })).status, 204);
      await openSocket(obj, 'agent=s1', owner);
      assert.equal((await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 's1', title: 'What next?', text })).status, 201);
      for (const body of [{}, { values: {}, comment: 'go on', version: 1 }, { values: {}, comment: '', comments: [{ quote: 'file:///home/u', text: 'this one' }], version: 1 }, { values: {}, comment: 'A long comment. '.repeat(100), comments: tableRemarks, version: 1 }]) {
        assert.equal((await call(obj, 'POST', '/v1/cards/c1/answer', owner, body)).status, 200, JSON.stringify(body));
      }
    });
  }
});
