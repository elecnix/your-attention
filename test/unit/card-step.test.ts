// The keys that step through the cards: Alt+↑ opens the card before the one on screen and Alt+↓ the card after it, on
// every platform, with Option as the Alt key on a Mac. A step stops at either end of the queue, and a key pressed in a
// field belongs to the field. The guard reads a target the way a browser's `closest` does, so no browser is needed here.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { KeyPress } from '../../web/shortcuts.js';
import { CARD_STEP_KEYS, bindCardStepKeys, cardStep } from '../../web/shortcuts.js';
import { beside } from '../../web/queue.js';

type FakeEvent = KeyPress & { defaultPrevented: boolean };

/** A key press as the page sees it: the arrow held with Alt alone, with the element that had focus as its target. */
const press = (key: string, over: Partial<FakeEvent> = {}): FakeEvent => ({
  key,
  code: key,
  metaKey: false,
  ctrlKey: false,
  altKey: true,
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

describe('Alt+↑ and Alt+↓ step to the card before and the card after', () => {
  it('reads Alt+↑ as a step back and Alt+↓ as a step forward, with no platform to ask, since the pair is the same on each', () => {
    assert.equal(CARD_STEP_KEYS.ArrowUp, -1);
    assert.equal(CARD_STEP_KEYS.ArrowDown, 1);
    assert.equal(cardStep.length, 1);
    assert.equal(cardStep(press('ArrowUp')), -1);
    assert.equal(cardStep(press('ArrowDown')), 1);
  });

  it('reads the key by its value or by its place on the keyboard', () => {
    assert.equal(cardStep(press('Unidentified', { code: 'ArrowUp' })), -1);
    assert.equal(cardStep(press('ArrowDown', { code: 'Numpad2' })), 1);
  });

  it('refuses each other modifier held with Alt, and the arrow with no Alt', () => {
    for (const key of ['ArrowUp', 'ArrowDown']) {
      assert.equal(cardStep(press(key, { metaKey: true })), 0, `Meta+Alt+${key}`);
      assert.equal(cardStep(press(key, { ctrlKey: true })), 0, `Control+Alt+${key}`);
      assert.equal(cardStep(press(key, { shiftKey: true })), 0, `Shift+Alt+${key}`);
      assert.equal(cardStep(press(key, { altKey: false })), 0, key);
    }
    assert.equal(cardStep(press('ArrowRight')), 0);
  });

  it('no longer steps on Command or Control with J and K, which belong to the browser and the search field', () => {
    for (const key of ['j', 'k', 'J', 'K']) {
      assert.equal(cardStep(press(key, { code: `Key${key.toUpperCase()}`, altKey: false, metaKey: true })), 0);
      assert.equal(cardStep(press(key, { code: `Key${key.toUpperCase()}`, altKey: false, ctrlKey: true })), 0);
    }
  });

  it('steps once for a key the person holds down, and never while an input method composes', () => {
    assert.equal(cardStep(press('ArrowDown', { repeat: true })), 0);
    assert.equal(cardStep(press('ArrowUp', { repeat: true })), 0);
    assert.equal(cardStep(press('ArrowDown', { isComposing: true })), 0);
  });
});

describe('the binding hands the step to the page, which decides whether it applies', () => {
  it('steps and takes the key from the browser when the page moves to another card', () => {
    const page = stubPage();
    const steps: number[] = [];
    const stop = bindCardStepKeys(page.target, (step) => { steps.push(step); return true; });
    const back = press('ArrowUp');
    const ahead = press('ArrowDown');
    page.press(back);
    page.press(ahead);
    assert.deepEqual(steps, [-1, 1]);
    assert.equal(back.defaultPrevented, true);
    assert.equal(ahead.defaultPrevented, true);
    stop();
    assert.equal(page.listeners.length, 0);
  });

  it('leaves the key alone when the page has no card open', () => {
    const page = stubPage();
    const stop = bindCardStepKeys(page.target, () => false);
    const e = press('ArrowDown');
    page.press(e);
    assert.equal(e.defaultPrevented, false);
    stop();
  });

  it('leaves a key pressed in a field to the field', () => {
    const page = stubPage();
    const steps: number[] = [];
    const stop = bindCardStepKeys(page.target, (step) => { steps.push(step); return true; });
    for (const key of ['ArrowUp', 'ArrowDown']) {
      const e = press(key, { target: inTextarea });
      page.press(e);
      assert.equal(e.defaultPrevented, false);
    }
    assert.deepEqual(steps, []);
    stop();
  });

  it('hands the page one step for a held key', () => {
    const page = stubPage();
    const steps: number[] = [];
    const stop = bindCardStepKeys(page.target, (step) => { steps.push(step); return true; });
    page.press(press('ArrowDown'));
    page.press(press('ArrowDown', { repeat: true }));
    page.press(press('ArrowDown', { repeat: true }));
    assert.deepEqual(steps, [1]);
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
