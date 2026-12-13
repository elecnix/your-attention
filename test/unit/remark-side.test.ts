// The side the comment icon takes beside a selection, which exists because an iPhone's edit menu opened on the same
// side as the icon and hid it. The rule is unit-tested here rather than in a browser, because the geometry is the part
// that can be wrong, and only a phone shows the rest.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { iconAbove } from '../../web/remark-side.js';

/** A selection whose last line sits `top` pixels down a `height`-tall screen, one line high. */
const at = (top: number, height = 844, line = 28) => ({ lastTop: top, lastBottom: top + line, viewportHeight: height });

describe('the comment icon beside a selection on a touch screen', () => {
  it('goes above when the selection sits high, where the system menu opens below it', () => {
    // 80 px of room above, 736 below: the menu drops below the words, so the icon takes the top.
    assert.equal(iconAbove({ ...at(80), touch: true }), true);
  });

  it('stays below when the selection sits low, where the menu opens above it', () => {
    // 600 px above, 216 below: the menu opens above, which leaves the space under the words to the icon.
    assert.equal(iconAbove({ ...at(600), touch: true }), false);
  });

  it('stays below on a tie, which is where it has always been', () => {
    assert.equal(iconAbove({ ...at(408, 844, 28), touch: true }), false);
  });

  it('never moves for a mouse, whatever the selection', () => {
    assert.equal(iconAbove({ ...at(20), touch: false }), false);
    assert.equal(iconAbove({ ...at(700), touch: false }), false);
  });

  it('stays below when the page cannot say how tall the screen is', () => {
    assert.equal(iconAbove({ ...at(20), viewportHeight: 0, touch: true }), false);
  });

  it('reads the room on each side of the last line, not the start of the selection', () => {
    // A selection ending near the bottom of a short screen leaves the room above to the menu, so the icon stays below;
    // the same line near the top leaves the menu no choice but the space below, and pushes the icon up.
    assert.equal(iconAbove({ lastTop: 380, lastBottom: 408, viewportHeight: 420, touch: true }), false);
    assert.equal(iconAbove({ lastTop: 40, lastBottom: 68, viewportHeight: 420, touch: true }), true);
  });
});
