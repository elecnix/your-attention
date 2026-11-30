// The page's global keys: the shortcut that skips the open card, the tooltip and the ARIA name the button spells from the
// same constant, and the field guard every global key shares. The guard reads a target the way a browser's `closest`
// does, so no browser is needed here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KeyPress } from '../../web/shortcuts.js';
import { FIELD, MODIFIERS, SKIP_KEY, bindSkipKey, inField, isSkipKey, skipAria, skipKeyName, skipModifiers, wantsSkip } from '../../web/shortcuts.js';

type FakeEvent = KeyPress & { defaultPrevented: boolean };

/** The modifier flags the skip key holds on this platform, read from the constant rather than spelled again. */
function held(mac: boolean) {
  const names = skipModifiers(mac);
  const flags = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };
  for (const [name, flag] of MODIFIERS) if (names.includes(name)) flags[flag as keyof typeof flags] = true;
  return flags;
}

/** A key press as the page sees it, with the element that had focus as its target. */
const press = (over: Partial<FakeEvent> = {}, mac = false): FakeEvent => ({
  key: SKIP_KEY.key,
  code: SKIP_KEY.code,
  ...held(mac),
  isComposing: false,
  repeat: false,
  target: { closest: () => null },
  defaultPrevented: false,
  preventDefault() { this.defaultPrevented = true; },
  ...over,
});

/** The modifiers of a platform other than one's own, which the key must refuse. */
const spare = (mac: boolean) => MODIFIERS.map(([, flag]) => flag).filter((flag) => !(held(mac)[flag as keyof ReturnType<typeof held>]));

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

describe('the skip key is one constant, which the handler, the tooltip and aria-keyshortcuts all read', () => {
  it('names a key and, for each platform, the modifiers held with it', () => {
    assert.equal(typeof SKIP_KEY.key, 'string');
    assert.ok(SKIP_KEY.key.length > 0);
    assert.ok(SKIP_KEY.code.length > 0);
    assert.ok(SKIP_KEY.glyph.length > 0);
    assert.ok(skipModifiers(true).length > 0);
    assert.ok(skipModifiers(false).length > 0);
    for (const name of [...skipModifiers(true), ...skipModifiers(false)]) {
      assert.ok(MODIFIERS.some(([known]) => known === name), `${name} is one of the modifiers aria-keyshortcuts names`);
    }
  });

  it('reads the key on the platform it was given, not on the one the process runs on', () => {
    assert.equal(wantsSkip(press({}, true), true), true);
    assert.equal(wantsSkip(press({}, false), false), true);
  });

  it('spells the tooltip as the key alone, in the glyphs of a Mac and the names of the other systems', () => {
    // The button already carries its caption, so the tooltip holds the key and no words: a Mac draws Option+Right as
    // `⌥→`, and every other system spells Alt, as the page spells Command and Control.
    assert.ok(skipKeyName(true).endsWith(SKIP_KEY.glyph));
    assert.equal(skipKeyName(true).includes('Skip'), false);
    assert.equal(skipKeyName(false).includes('Skip'), false);
    assert.ok(skipKeyName(false).endsWith(SKIP_KEY.glyph));
    // A Mac draws a modifier as a glyph, and every other system names Alt, as the page names Command and Control.
    assert.equal(/^[⌃⌥⇧⌘]+$/u.test(skipKeyName(true).slice(0, -SKIP_KEY.glyph.length)), true);
    assert.equal(skipKeyName(false).includes('Alt'), true);
  });

  it('writes aria-keyshortcuts with the constant\'s modifiers in ARIA order, then the key', () => {
    for (const mac of [true, false]) {
      const parts = skipAria(mac).split('+');
      assert.equal(parts.at(-1), SKIP_KEY.key);
      assert.deepEqual(parts.slice(0, -1), MODIFIERS.map(([name]) => name).filter((name) => skipModifiers(mac).includes(name)));
    }
  });
});

describe('the shortcut is the constant\'s key with exactly the modifiers its platform holds', () => {
  for (const mac of [true, false]) {
    it(`reads it on ${mac ? 'a Mac' : 'every other system'}, whether the browser reports its value or its place`, () => {
      assert.equal(wantsSkip(press({}, mac), mac), true);
      assert.equal(isSkipKey(press({}, mac), mac), true);
      // A layout may type another character at the key's place, and the place carries it.
      assert.equal(wantsSkip(press({ key: 'Unidentified' }, mac), mac), true);
    });

    it(`refuses a modifier left out on ${mac ? 'a Mac' : 'every other system'}`, () => {
      for (const name of skipModifiers(mac)) {
        const flag = MODIFIERS.find(([known]) => known === name)![1];
        assert.equal(wantsSkip(press({ [flag]: false }, mac), mac), false, `${name} is part of the key`);
      }
    });

    it(`refuses a modifier held beyond the key on ${mac ? 'a Mac' : 'every other system'}`, () => {
      for (const flag of spare(mac)) {
        assert.equal(wantsSkip(press({ [flag]: true }, mac), mac), false, `${flag} is no part of the key`);
      }
    });

    it(`refuses the other platform's combination on ${mac ? 'a Mac' : 'every other system'}`, () => {
      assert.equal(wantsSkip(press({}, !mac), mac), false);
    });
  }

  it('refuses a key held while an input method composes, and one the person is holding down', () => {
    for (const mac of [true, false]) {
      assert.equal(wantsSkip(press({ isComposing: true }, mac), mac), false);
      assert.equal(wantsSkip(press({ repeat: true }, mac), mac), false, 'a held key skips one card, not a dozen');
    }
  });

  it('refuses every key that is not the constant\'s, by its value and by its place', () => {
    for (const mac of [true, false]) {
      assert.equal(wantsSkip(press({ key: 'ArrowLeft', code: 'ArrowLeft' }, mac), mac), false);
      assert.equal(wantsSkip(press({ key: 'Unidentified', code: 'ArrowLeft' }, mac), mac), false);
    }
  });
});

describe('a key pressed in a field belongs to the field', () => {
  it('names the four kinds of field, and finds each one as the target and as a parent of it', () => {
    assert.equal(FIELD, 'input, textarea, select, [contenteditable]');
    for (const field of ['input', 'textarea', 'select', '[contenteditable]']) {
      assert.equal(inField(inA(field)), true, `${field} holds the key`);
      for (const mac of [true, false]) assert.equal(wantsSkip(press({ target: inA(field) }, mac), mac), false, `${field} holds the skip key`);
    }
  });

  it('reads the nearest contenteditable, so an island of contenteditable=false inside an editor is not a field', () => {
    assert.equal(inField(inA('[contenteditable]', 'false')), false, 'nothing types into an island that refuses editing');
    assert.equal(wantsSkip(press({ target: inA('[contenteditable]', 'false') }), false), true);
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
    const e = press({}, true);
    page.press(e);
    assert.equal(skips, 1);
    assert.equal(e.defaultPrevented, true);
    stop();
  });

  it('does nothing while a field has focus, or when a modifier outside the combination is held', () => {
    for (const page of [stubPage(), stubPage()]) {
      let skips = 0;
      const stop = bindSkipKey(page.target, false, () => { skips += 1; });
      for (const field of ['input', 'textarea', 'select', '[contenteditable]']) page.press(press({ target: inA(field) }));
      for (const flag of spare(false)) page.press(press({ [flag]: true }));
      assert.equal(skips, 0);
      page.press(press());
      assert.equal(skips, 1, 'the key itself still skips');
      stop();
    }
  });

  it('leaves the key to a field, which keeps its own meaning there', () => {
    const page = stubPage();
    let skips = 0;
    const stop = bindSkipKey(page.target, false, () => { skips += 1; });
    const e = press({ target: inA('textarea') });
    page.press(e);
    // The page never takes the key from a field, so the field still moves its caret or selects its text.
    assert.equal(e.defaultPrevented, false);
    assert.equal(skips, 0);
    stop();
  });

  it('skips once for a key the person holds down, and not for each repeat the keyboard sends', () => {
    const page = stubPage();
    let skips = 0;
    const stop = bindSkipKey(page.target, true, () => { skips += 1; });
    page.press(press({}, true));
    for (let i = 0; i < 5; i += 1) page.press(press({ repeat: true }, true));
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
    page.press(press({}, true));
    assert.equal(skips, 0);
  });
});
