// The keys the page answers from anywhere, and the guard that keeps them out of a field: a key the person types into an
// input, a textarea, a select or a contenteditable belongs to that field, and never to the page. The page uses this file,
// and the unit tests read it without a browser.

/** A Mac, an iPhone or an iPad takes Command where every other system takes Control. */
export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** The elements a person types in. */
export const FIELD = 'input, textarea, select, [contenteditable]';

/**
 * The key that skips the open card. The handler, the tooltip of each Skip for now button and its `aria-keyshortcuts`
 * all read it, so a new key is a change to this one constant. `key` is the key's value and `code` its place on the
 * keyboard, as a `KeyboardEvent` names them, and the handler takes either. `glyph` is how the tooltip draws the key.
 * `mac` and `other` list the modifiers held with it, by the names `aria-keyshortcuts` uses: Meta, Control, Alt, Shift.
 */
export const SKIP_KEY = { key: 'ArrowRight', code: 'ArrowRight', glyph: '→', mac: ['Alt'], other: ['Alt', 'Shift'] };

/** The four modifiers, in the order `aria-keyshortcuts` writes them, with the event flag each one sets. */
export const MODIFIERS = [['Meta', 'metaKey'], ['Control', 'ctrlKey'], ['Alt', 'altKey'], ['Shift', 'shiftKey']];
/** How a Mac draws each modifier, in the order a Mac menu writes them, and how other systems spell it. */
const MAC_GLYPHS = [['Control', '⌃'], ['Alt', '⌥'], ['Shift', '⇧'], ['Meta', '⌘']];
const OTHER_NAMES = [['Meta', 'Meta'], ['Control', 'Ctrl'], ['Alt', 'Alt'], ['Shift', '⇧']];

/** The modifiers held with the skip key on this platform. */
export const skipModifiers = (mac = IS_MAC) => (mac ? SKIP_KEY.mac : SKIP_KEY.other);

/** Whether this element, or one it sits in, is a field the person types in. */
export function inField(target) {
  if (!target || typeof target.closest !== 'function') return false;
  const el = target.closest(FIELD);
  if (!el) return false;
  // An island of contenteditable="false" inside an editor refuses the keys, and it is the nearest declaration that says so.
  return typeof el.getAttribute !== 'function' || el.getAttribute('contenteditable') !== 'false';
}

/** Whether this key press is the skip key with exactly its modifiers on this platform. */
export function isSkipKey(e, mac = IS_MAC) {
  // A key the person holds down skips one card, not every card the keyboard reports while it is held.
  if (!e || e.isComposing || e.repeat) return false;
  // A layout may type another character at the key's place, so the place carries those. The modifiers decide the rest.
  if (e.key !== SKIP_KEY.key && e.code !== SKIP_KEY.code) return false;
  const held = skipModifiers(mac);
  return MODIFIERS.every(([name, flag]) => !!e[flag] === held.includes(name));
}

/** Whether this key press asks the page to skip the open card: the shortcut, pressed outside a field. */
export function wantsSkip(e, mac = IS_MAC) {
  return isSkipKey(e, mac) && !inField(e.target);
}

/** Binds the skip key to a handler, on the document in the page, and answers a way to unbind it. */
export function bindSkipKey(target, mac, onSkip) {
  const key = (e) => {
    if (!wantsSkip(e, mac)) return;
    // The page takes the key, so the browser and the page's other handlers, such as the queue resizer's, leave it alone.
    e.preventDefault();
    onSkip();
  };
  target.addEventListener('keydown', key, true);
  return () => target.removeEventListener('keydown', key, true);
}

/** The skip key as a person reads it, which is what the Skip for now button's tooltip shows: glyphs on a Mac, as its
 * menus draw them, and names joined with + elsewhere. The button keeps its own caption, so the tooltip holds no words. */
export function skipKeyName(mac = IS_MAC) {
  const held = skipModifiers(mac);
  if (mac) return MAC_GLYPHS.filter(([name]) => held.includes(name)).map(([, glyph]) => glyph).join('') + SKIP_KEY.glyph;
  return [...OTHER_NAMES.filter(([name]) => held.includes(name)).map(([, spelled]) => spelled), SKIP_KEY.glyph].join('+');
}

/** The shortcut in the form `aria-keyshortcuts` takes. */
export const skipAria = (mac = IS_MAC) => [...MODIFIERS.map(([name]) => name).filter((name) => skipModifiers(mac).includes(name)), SKIP_KEY.key].join('+');

/**
 * The keys that step through the cards in focus mode, held with Command on a Mac and Control elsewhere: J opens the card
 * before the one on screen and K the card after it, in the order the queue shows. Each names its step.
 */
export const CARD_STEP_KEYS = { j: -1, k: 1 };

/** Which way this key press steps: -1 for the card before, 1 for the card after, and 0 for any other key. */
export function cardStep(e, mac = IS_MAC) {
  // A key the person holds down steps one card, as the skip key does.
  if (!e || e.isComposing || e.repeat || typeof e.key !== 'string') return 0;
  const step = Object.hasOwn(CARD_STEP_KEYS, e.key.toLowerCase()) ? CARD_STEP_KEYS[e.key.toLowerCase()] : 0;
  if (!step) return 0;
  // Control+K on a Mac deletes to the end of the line in a text field, so the other platform's modifier is left alone.
  const primary = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  return primary && !e.shiftKey && !e.altKey ? step : 0;
}

/**
 * Binds the step keys on the document. `onStep` opens the card one step away and answers whether the page takes the key,
 * so a key the page has no use for, such as Command+K outside focus mode, goes on to the search shortcut and the browser. A key pressed in a
 * field belongs to the field, as the skip key's does.
 */
export function bindCardStepKeys(target, mac, onStep) {
  const key = (e) => {
    const step = inField(e.target) ? 0 : cardStep(e, mac);
    if (!step || !onStep(step)) return;
    // The page took the key, so the browser's own Command+J and Command+K, and the search shortcut, leave it alone.
    e.preventDefault();
  };
  target.addEventListener('keydown', key, true);
  return () => target.removeEventListener('keydown', key, true);
}
