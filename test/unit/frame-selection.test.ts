// What the page takes from an HTML card's frame as a quote: only from that frame, only with the page's own nonce, and only
// as plain text the person can read.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_SELECTION, newNonce, plainQuote, readSelection, selectionScript } from '../../web/frame-selection.js';

const frame = {};
const nonce = 'a1b2';
const said = (over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) =>
  ({ source: frame, origin: 'null', data: { yourAttention: 'selection', nonce, text: 'three regions', ...data }, ...over });

describe('a selection from the frame', () => {
  it('is the text the frame reports, and an empty one says nothing is selected', () => {
    assert.equal(readSelection(said(), frame, nonce), 'three regions');
    assert.equal(readSelection(said({}, { text: '' }), frame, nonce), '');
  });

  it('is ignored from another window, another origin, with another nonce, or with no text', () => {
    assert.equal(readSelection(said({ source: {} }), frame, nonce), undefined);
    assert.equal(readSelection(said({ source: null }), null, nonce), undefined);
    assert.equal(readSelection(said({ origin: 'https://example.com' }), frame, nonce), undefined);
    for (const wrong of ['b2c3', '', undefined, [nonce]]) assert.equal(readSelection(said({}, { nonce: wrong }), frame, nonce), undefined);
    assert.equal(readSelection(said({}, { nonce: '' }), frame, ''), undefined);
    for (const text of [undefined, 7, ['x'], { toString: 'x' }]) assert.equal(readSelection(said({}, { text }), frame, nonce), undefined);
    for (const data of [null, 'selection', { yourAttention: 'answer', nonce, text: 'x' }]) assert.equal(readSelection({ source: frame, origin: 'null', data }, frame, nonce), undefined);
  });

  it('offers no quote for a text over the cap', () => {
    assert.equal(readSelection(said({}, { text: 'x'.repeat(MAX_SELECTION) }), frame, nonce)?.length, MAX_SELECTION);
    assert.equal(readSelection(said({}, { text: 'x'.repeat(MAX_SELECTION + 1) }), frame, nonce), '');
  });

  it('keeps no character the person cannot see', () => {
    assert.equal(plainQuote(' a\t b\r\n\n  c\u00a0d '), 'a b\nc d');
    // A bidirectional override, a zero width space, a tag character, a control character and a variation selector supplement.
    assert.equal(plainQuote('pay\u202e \u200bAna\u{e0041}\u0007\u{e0100}'), 'pay Ana');
    assert.equal(plainQuote('👩\u200d🚀 <b>x</b>'), '👩\u200d🚀 <b>x</b>');
    assert.equal(plainQuote('\u200d\u200b'), '');
    // Fillers that are letters, marks or symbols to Unicode and still draw nothing, alone and between words.
    for (const blank of ['\u3164', '\u115f', '\u1160', '\uffa0', '\u2800', '\u034f', '\ufe00', '\ufe0f', '\u17b4']) {
      assert.equal(plainQuote(blank), '', blank.codePointAt(0)!.toString(16));
      assert.equal(plainQuote(`Pay${blank === '\ufe0f' ? '' : blank} Ana`), 'Pay Ana');
    }
    // The selector that gives an emoji its color stays with it.
    assert.equal(plainQuote('\u2764\ufe0f yes'), '\u2764\ufe0f yes');
  });

  it('is reported after the wait the page asks for, by a script that leaves the document first', () => {
    const script = selectionScript(nonce, 350);
    assert.match(script, /^<script>\(function\(\)\{"use strict";document\.currentScript\.remove\(\);/);
    assert.match(script, /setTimeout\(read,350\)/);
    assert.doesNotMatch(script, /preventDefault|stopPropagation/);
  });

  it('comes with a nonce that is new each time', () => {
    assert.match(newNonce(), /^[0-9a-f]{32}$/);
    assert.notEqual(newNonce(), newNonce());
  });
});
