// The keys that step through the cards in focus mode: J opens the card before the one on screen and K the card after it,
// held with Command on a Mac and Control elsewhere. A step stops at either end of the queue, and a key pressed in a field
// belongs to the field. The guard reads a target the way a browser's `closest` does, so no browser is needed here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KeyPress } from '../../web/shortcuts.js';
import { CARD_STEP_KEYS, bindCardStepKeys, cardStep } from '../../web/shortcuts.js';
import { beside } from '../../web/queue.js';

type FakeEvent = KeyPress & { defaultPrevented: boolean };

/** A key press as the page sees it: Command on a Mac, Control elsewhere, with the element that had focus as its target. */
const press = (key: string, mac: boolean, over: Partial<FakeEvent> = {}): FakeEvent => ({
  key,
  metaKey: mac,
  ctrlKey: !mac,
  altKey: false,
  shiftKey: false,
  isComposing: false,
  repeat: false,
  target: { closest: () => null },
  defaultPrevented: false,
  preventDefault() { this.defaultPrevented = true; },
  ...over,
});

/** A target inside a textarea: `closest` answers the one selector a browser would match. */
const inTextarea = {
  closest: (selector: string) => (selector.split(',').some((s) => s.trim() === 'textarea') ? { tagName: 'textarea', getAttribute: () => null } : null),
};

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

describe('Command+J and Command+K step to the card before and the card after', () => {
  it('reads J as a step back and K as a step forward, with Command on a Mac', () => {
    assert.equal(CARD_STEP_KEYS.j, -1);
    assert.equal(CARD_STEP_KEYS.k, 1);
    assert.equal(cardStep(press('j', true), true), -1);
    assert.equal(cardStep(press('k', true), true), 1);
  });

  it('reads Control in place of Command on every other system', () => {
    assert.equal(cardStep(press('j', false), false), -1);
    assert.equal(cardStep(press('k', false), false), 1);
  });

  it('reads the key whether Caps Lock is on or not', () => {
    assert.equal(cardStep(press('J', true), true), -1);
    assert.equal(cardStep(press('K', true), true), 1);
  });

  it('refuses the other platform\'s modifier, an extra modifier, and a key with no modifier', () => {
    // Control+K on a Mac deletes to the end of the line in a text field, so the page leaves it alone.
    assert.equal(cardStep(press('k', false), true), 0);
    assert.equal(cardStep(press('k', true), false), 0);
    assert.equal(cardStep(press('k', true, { shiftKey: true }), true), 0);
    assert.equal(cardStep(press('k', true, { altKey: true }), true), 0);
    assert.equal(cardStep(press('k', true, { ctrlKey: true }), true), 0);
    assert.equal(cardStep(press('k', false, { ctrlKey: false }), false), 0);
    assert.equal(cardStep(press('l', true), true), 0);
  });

  it('steps once for a key the person holds down, and never while an input method composes', () => {
    assert.equal(cardStep(press('k', true, { repeat: true }), true), 0);
    assert.equal(cardStep(press('k', true, { isComposing: true }), true), 0);
  });
});

describe('the binding hands the step to the page, which decides whether it applies', () => {
  it('steps and takes the key from the browser when the page moves to another card', () => {
    const page = stubPage();
    const steps: number[] = [];
    const stop = bindCardStepKeys(page.target, true, (step) => { steps.push(step); return true; });
    const back = press('j', true);
    const ahead = press('k', true);
    page.press(back);
    page.press(ahead);
    assert.deepEqual(steps, [-1, 1]);
    // The browser's own Command+J and Command+K never run on top of the step.
    assert.equal(back.defaultPrevented, true);
    assert.equal(ahead.defaultPrevented, true);
    stop();
    assert.equal(page.listeners.length, 0);
  });

  it('leaves the key alone when the page has no card to step to, so the search shortcut still gets Command+K', () => {
    const page = stubPage();
    const stop = bindCardStepKeys(page.target, true, () => false);
    const e = press('k', true);
    page.press(e);
    assert.equal(e.defaultPrevented, false);
    stop();
  });

  it('leaves a key pressed in a field to the field', () => {
    const page = stubPage();
    const steps: number[] = [];
    const stop = bindCardStepKeys(page.target, false, (step) => { steps.push(step); return true; });
    const e = press('k', false, { target: inTextarea });
    page.press(e);
    assert.deepEqual(steps, []);
    assert.equal(e.defaultPrevented, false);
    stop();
  });
});

describe('a step stops at either end of the queue', () => {
  const order = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('opens the card before and the card after, in the order the queue shows', () => {
    assert.equal(beside(order, 'b', -1), 'a');
    assert.equal(beside(order, 'b', 1), 'c');
  });

  it('does nothing before the first card or after the last', () => {
    assert.equal(beside(order, 'a', -1), null);
    assert.equal(beside(order, 'c', 1), null);
  });

  it('does nothing for a card the queue does not list, or with no card on screen', () => {
    assert.equal(beside(order, 'gone', 1), null);
    assert.equal(beside(order, null, -1), null);
    assert.equal(beside([], 'a', 1), null);
  });
});
