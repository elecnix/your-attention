// The page's global keys: the shortcut that skips the open card, the chip that names it, and the field guard every
// global key shares. The guard reads a target the way a browser's `closest` does, so no browser is needed here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KeyPress } from '../../web/shortcuts.js';
import { FIELD, bindSkipKey, inField, isSkipKey, skipAria, skipChip, wantsSkip } from '../../web/shortcuts.js';

type FakeEvent = KeyPress & { defaultPrevented: boolean };

/** A key press as the page sees it, with the element that had focus as its target. */
const press = (over: Partial<FakeEvent> = {}): FakeEvent => ({
  key: '.',
  code: 'Period',
  shiftKey: true,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  isComposing: false,
  repeat: false,
  target: { closest: () => null },
  defaultPrevented: false,
  preventDefault() { this.defaultPrevented = true; },
  ...over,
});

/** A target inside a field of this kind: `closest` answers the one selector a browser would match. */
const inA = (field: string, value: string | null = null) => ({
  closest: (selector: string) => (selector.split(',').some((s) => s.trim() === field) ? { tagName: field, getAttribute: (name: string) => (name === 'contenteditable' ? value : null) } : null),
});

/** A document that records the key listeners the module binds, and can press a key on them. */
function stubPage() {
  const listeners: ((e: FakeEvent) => void)[] = [];
  return {
    target: {
      addEventListener: (type: string, fn: (e: FakeEvent) => void) => { if (type === 'keydown') listeners.push(fn); },
      removeEventListener: (type: string, fn: (e: FakeEvent) => void) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    },
    listeners,
    press: (e: FakeEvent) => { for (const fn of [...listeners]) fn(e); },
  };
}

describe('the skip shortcut is Shift+Command+period on a Mac, and Shift+Control+period elsewhere', () => {
  it('reads the Command key on a Mac, whether the browser reports the shifted character or the base one', () => {
    assert.equal(wantsSkip(press({ metaKey: true }), true), true);
    assert.equal(wantsSkip(press({ metaKey: true, key: '>' }), true), true, 'Firefox and Safari report the shifted character');
    assert.equal(isSkipKey(press({ metaKey: true }), true), true);
  });

  it('reads the Control key elsewhere, in either key value', () => {
    assert.equal(wantsSkip(press({ ctrlKey: true }), false), true);
    assert.equal(wantsSkip(press({ ctrlKey: true, key: '>' }), false), true);
  });

  it('refuses the other platform\'s modifier, which on a Mac deletes to the end of a line in a field', () => {
    assert.equal(wantsSkip(press({ ctrlKey: true }), true), false);
    assert.equal(wantsSkip(press({ metaKey: true }), false), false);
  });

  it('refuses Alt, a missing Shift, and the focus-mode key on its own', () => {
    assert.equal(wantsSkip(press({ metaKey: true, altKey: true }), true), false);
    assert.equal(wantsSkip(press({ ctrlKey: true, altKey: true }), false), false);
    assert.equal(wantsSkip(press({ metaKey: true, shiftKey: false }), true), false, 'Command+period belongs to focus mode');
    assert.equal(wantsSkip(press({ ctrlKey: true, shiftKey: false }), false), false);
  });

  it('refuses a key held while an input method composes, and one the person is holding down', () => {
    assert.equal(wantsSkip(press({ metaKey: true, isComposing: true }), true), false);
    assert.equal(wantsSkip(press({ metaKey: true, repeat: true }), true), false, 'a held key skips one card, not a dozen');
    assert.equal(wantsSkip(press({ ctrlKey: true, repeat: true }), false), false);
  });

  it('refuses every key that is not the period, such as the comma beside it', () => {
    assert.equal(wantsSkip(press({ metaKey: true, key: ',', code: 'Comma' }), true), false);
  });

  it('finds the period by its place on a keyboard whose Shift+period types another character, such as the colon of a German layout', () => {
    assert.equal(wantsSkip(press({ ctrlKey: true, key: ':', code: 'Period' }), false), true);
    assert.equal(wantsSkip(press({ metaKey: true, key: ':', code: 'Period' }), true), true);
    // A colon from any other key stays that key's own, so the shortcut does not take it.
    assert.equal(wantsSkip(press({ ctrlKey: true, key: ':', code: 'Semicolon' }), false), false);
    // A `>` from a key that is not the period, as a German layout's Shift+< types it, belongs to that key.
    assert.equal(wantsSkip(press({ metaKey: true, key: '>', code: 'IntlBackslash' }), true), false);
    assert.equal(wantsSkip(press({ ctrlKey: true, key: '>', code: 'IntlBackslash' }), false), false);
  });
});

describe('a key pressed in a field belongs to the field', () => {
  it('names the four kinds of field, and finds each one as the target and as a parent of it', () => {
    assert.equal(FIELD, 'input, textarea, select, [contenteditable]');
    for (const field of ['input', 'textarea', 'select', '[contenteditable]']) {
      assert.equal(inField(inA(field)), true, `${field} holds the key`);
      assert.equal(wantsSkip(press({ metaKey: true, target: inA(field) }), true), false, `${field} holds the skip key`);
    }
  });

  it('reads the nearest contenteditable, so an island of contenteditable=false inside an editor is not a field', () => {
    assert.equal(inField(inA('[contenteditable]', 'false')), false, 'nothing types into an island that refuses editing');
    assert.equal(wantsSkip(press({ ctrlKey: true, target: inA('[contenteditable]', 'false') }), false), true);
    assert.equal(inField(inA('[contenteditable]', 'true')), true);
    assert.equal(inField(inA('[contenteditable]', '')), true, 'an empty value means editable');
    assert.equal(inField(inA('[contenteditable]', 'plaintext-only')), true);
  });

  it('leaves a key pressed elsewhere on the page to the page', () => {
    assert.equal(inField(press().target), false);
    assert.equal(inField(null), false);
    assert.equal(inField({}), false);
  });
});

describe('the binding runs the skip handler, and nothing else does', () => {
  it('skips the open card on the shortcut and prevents the browser from acting on the key', () => {
    const page = stubPage();
    let skips = 0;
    const stop = bindSkipKey(page.target, true, () => { skips += 1; });
    const e = press({ metaKey: true });
    page.press(e);
    assert.equal(skips, 1);
    assert.equal(e.defaultPrevented, true);
    stop();
  });

  it('does nothing while a field has focus, or when a modifier outside the combination is held', () => {
    for (const page of [stubPage(), stubPage()]) {
      let skips = 0;
      const stop = bindSkipKey(page.target, false, () => { skips += 1; });
      for (const field of ['input', 'textarea', 'select', '[contenteditable]']) page.press(press({ ctrlKey: true, target: inA(field) }));
      page.press(press({ ctrlKey: true, altKey: true }));
      page.press(press({ ctrlKey: true, shiftKey: false }));
      assert.equal(skips, 0);
      page.press(press({ ctrlKey: true }));
      assert.equal(skips, 1, 'the key itself still skips');
      stop();
    }
  });

  it('skips once for a key the person holds down, and not for each repeat the keyboard sends', () => {
    const page = stubPage();
    let skips = 0;
    const stop = bindSkipKey(page.target, true, () => { skips += 1; });
    page.press(press({ metaKey: true }));
    for (let i = 0; i < 5; i += 1) page.press(press({ metaKey: true, repeat: true }));
    assert.equal(skips, 1);
    stop();
  });

  it('stops listening once the page unbinds it', () => {
    const page = stubPage();
    let skips = 0;
    const stop = bindSkipKey(page.target, true, () => { skips += 1; });
    assert.equal(page.listeners.length, 1);
    stop();
    assert.equal(page.listeners.length, 0);
    page.press(press({ metaKey: true }));
    assert.equal(skips, 0);
  });
});

describe('the chip and the accessible shortcut spell the key as the page already spells focus mode', () => {
  it('spells the chip for each platform, beside the focus-mode key', () => {
    assert.deepEqual([skipChip(true), skipChip(false)], ['⇧⌘.', 'Ctrl+⇧.']);
  });

  it('spells the aria-keyshortcuts value for each platform', () => {
    assert.deepEqual([skipAria(true), skipAria(false)], ['Meta+Shift+.', 'Control+Shift+.']);
  });
});
