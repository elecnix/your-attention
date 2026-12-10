// Which remark the pointer reads, and which remarks draw as nested, when remarks quote overlapping words: a comment on one
// word of a paragraph that has its own comment. Each mark is the place the page measured for a remark's words, as rects
// relative to the card, or null for words it could not place. The page uses this file, and the unit tests read it without
// a browser.

/** A pixel of slack, since two measures of the same line can differ by a fraction. */
const SLACK = 1;
/** How far above and below a line the pointer still reads its words. */
const REACH = 2;

const area = (m) => m.rects.reduce((sum, r) => sum + (r.right - r.left) * (r.bottom - r.top), 0);
const under = (m, x, y) => m.rects.some((r) => x >= r.left && x <= r.right && y >= r.top - REACH && y <= r.bottom + REACH);
const inside = (r, o) => r.left >= o.left - SLACK && r.right <= o.right + SLACK && r.top >= o.top - SLACK && r.bottom <= o.bottom + SLACK;

/** The index of the remark under a point of the card, or -1. Where remarks overlap the smallest one wins, so a word with
 * its own remark inside a commented paragraph reads as the word's, and the paragraph's other words read as the paragraph's. */
export function markAt(marks, x, y) {
  let best = -1;
  let size = Infinity;
  marks.forEach((m, i) => {
    if (!m || !under(m, x, y)) return;
    const a = area(m);
    if (a < size) { best = i; size = a; }
  });
  return best;
}

/** For each mark, whether its words sit inside the words of a larger remark, so the page draws it apart from the mark
 * around it. Two remarks on the same words, or on words that only overlap, are not nested. */
export function nestedMarks(marks) {
  return marks.map((m, i) => !!m && marks.some((o, j) => j !== i && !!o && area(o) > area(m) + SLACK
    && m.rects.every((r) => o.rects.some((q) => inside(r, q)))));
}
