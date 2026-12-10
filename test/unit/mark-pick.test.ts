// Which remark the pointer reads when two remarks' words overlap, and which remarks draw as nested: a comment on one word
// of a paragraph that has its own comment. The marks are the places the page measured, so no browser is needed here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { markAt, nestedMarks } from '../../web/mark-pick.js';

const line = (left: number, right: number, top = 0) => ({ left, right, top, bottom: top + 20 });
const mark = (...rects: ReturnType<typeof line>[]) => ({ rects, last: rects[rects.length - 1]! });

// A paragraph over two lines, a word on its first line, and a remark elsewhere on the card.
const paragraph = mark(line(0, 400), line(0, 250, 20));
const word = mark(line(120, 170));
const apart = mark(line(0, 300, 80));

describe('the pointer reads the smallest remark under it', () => {
  it('reads the word over the word, whichever remark came first', () => {
    assert.equal(markAt([paragraph, word], 140, 10), 1);
    assert.equal(markAt([word, paragraph], 140, 10), 0);
  });

  it('reads the paragraph over its other words, on either line', () => {
    assert.equal(markAt([paragraph, word], 40, 10), 0);
    assert.equal(markAt([paragraph, word], 200, 30), 0);
  });

  it('reads nothing between remarks, and skips a remark the page could not place', () => {
    assert.equal(markAt([paragraph, word, apart], 350, 60), -1);
    assert.equal(markAt([null, word], 140, 10), 1);
    assert.equal(markAt([], 0, 0), -1);
  });
});

describe('a remark inside another remark draws as nested', () => {
  it('marks the word inside the paragraph, and neither the paragraph nor a remark apart from both', () => {
    assert.deepEqual(nestedMarks([paragraph, word, apart]), [false, true, false]);
  });

  it('leaves two remarks on the same words, or on words that only overlap, unnested', () => {
    assert.deepEqual(nestedMarks([word, mark(line(120, 170))]), [false, false]);
    assert.deepEqual(nestedMarks([word, mark(line(150, 260))]), [false, false]);
    assert.deepEqual(nestedMarks([null, word]), [false, false]);
  });
});
