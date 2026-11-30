// The keys the page answers from anywhere, and the guard that keeps them out of a field: a key the person types into an
// input, a textarea, a select or a contenteditable belongs to that field, and never to the page. The page uses this file,
// and the unit tests read it without a browser.

/** A Mac, an iPhone or an iPad takes Command where every other system takes Control. */
export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** The elements a person types in. */
export const FIELD = 'input, textarea, select, [contenteditable]';

/** Whether this element, or one it sits in, is a field the person types in. */
export function inField(target) {
  if (!target || typeof target.closest !== 'function') return false;
  const el = target.closest(FIELD);
  if (!el) return false;
  // An island of contenteditable="false" inside an editor refuses the keys, and it is the nearest declaration that says so.
  return typeof el.getAttribute !== 'function' || el.getAttribute('contenteditable') !== 'false';
}

/** Whether this key press is Shift+Command+period on a Mac, or Shift+Control+period elsewhere. */
export function isSkipKey(e, mac = IS_MAC) {
  if (!e || e.isComposing) return false;
  // Shift+period reaches the page as `.` where Command is held, and as `>` where Shift supplies the character, by
  // browser and platform. A keyboard whose Shift+period types another character, such as the `:` of a German layout,
  // reports that character instead, so the place of the key carries it there. The modifiers below decide the rest.
  if (e.key !== '.' && e.key !== '>' && e.code !== 'Period') return false;
  if (!e.shiftKey) return false;
  return mac ? e.metaKey && !e.ctrlKey && !e.altKey : e.ctrlKey && !e.metaKey && !e.altKey;
}

/** Whether this key press asks the page to skip the open card: the shortcut, pressed outside a field. */
export function wantsSkip(e, mac = IS_MAC) {
  return isSkipKey(e, mac) && !inField(e.target);
}

/** Binds the skip key to a handler, on the document in the page, and answers a way to unbind it. */
export function bindSkipKey(target, mac, onSkip) {
  const key = (e) => {
    if (!wantsSkip(e, mac)) return;
    // Firefox stops a page that is still loading on Command+period alone, and the page takes that key with Shift too.
    e.preventDefault();
    onSkip();
  };
  target.addEventListener('keydown', key, true);
  return () => target.removeEventListener('keydown', key, true);
}

/** The shortcut as the chip beside the label spells it, in the same spelling as the focus button's key. */
export const skipChip = (mac = IS_MAC) => (mac ? '⇧⌘.' : 'Ctrl+⇧.');

/** The shortcut in the form `aria-keyshortcuts` takes, which is the form the focus button and the search field use. */
export const skipAria = (mac = IS_MAC) => (mac ? 'Meta+Shift+.' : 'Control+Shift+.');
