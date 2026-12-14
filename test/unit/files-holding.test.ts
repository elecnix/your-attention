// The search for a short value: a one-time code stands on its own where a leak writes it, and never where a millisecond
// time, an id or a base64 secret holds the same six digits inside a longer run. Searching for the bare digits instead
// failed at random on branches that never touched the code (issue #536).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { filesHoldingAlone, standsAlone } from '../files-holding.ts';

describe('the search for a short value', () => {
  it('finds the value where it stands on its own, and not where the same digits sit inside a longer run', () => {
    for (const text of ['"code":"123456"', '{"code":123456}', 'code=123456', 'the code is 123456.', 'the code is 123456']) assert.equal(standsAlone(text, '123456'), true, text);
    for (const text of ['{"issuedAt":1765661529346}', '"ticket":"a123456b"', 'id 1765123456789', 'sealed 9x123456yq']) assert.equal(standsAlone(text, '123456'), false, text);
  });

  it('reads the value it is given, never a pattern', () => {
    assert.equal(standsAlone('the key ends .', '.'), true);
    assert.equal(standsAlone('the key ends ,', '.'), false);
    assert.equal(standsAlone('x 1.2.3 y', '1.2.3'), true);
  });

  it('reports the file that holds the value, and not the file that holds it inside a time', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-files-'));
    try {
      fs.writeFileSync(path.join(dir, 'leak.json'), '{"code":"123456"}');
      fs.writeFileSync(path.join(dir, 'log.txt'), 'issued at 1765661529346, id a123456b\n');
      assert.deepEqual(filesHoldingAlone(dir, '123456'), [path.join(dir, 'leak.json')]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
