// The extension stream's reader takes whole frames out of a buffer, because one chunk of a stream can carry several. A
// reader that read before it looked at what it held would leave the second frame in its buffer and block on a socket with
// nothing more to give, which is issue #433's harness.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { takeFrame } from '../integration/harness.ts';

const frame = (body: Record<string, unknown>): string => `data: ${JSON.stringify(body)}\n\n`;

describe('taking one frame out of a stream buffer', () => {
  it('takes the first of two frames a chunk carried, and leaves the second', () => {
    const buf = frame({ type: 'hook', id: 'a' }) + frame({ type: 'hook', id: 'b' });
    const first = takeFrame(buf);
    assert.equal(JSON.parse(first!.data.slice(6)).id, 'a');
    const second = takeFrame(first!.rest);
    assert.equal(JSON.parse(second!.data.slice(6)).id, 'b');
    assert.equal(second!.rest, '');
    assert.equal(takeFrame(second!.rest), undefined, 'an empty buffer holds no frame');
  });

  it('answers nothing for a frame that has not arrived whole', () => {
    assert.equal(takeFrame('data: {"type":"hook"'), undefined);
    assert.equal(takeFrame('data: {"type":"hook"}\n'), undefined, 'a frame ends with a blank line');
  });
});
