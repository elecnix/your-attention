/** A key press as the page reads it: the key, the modifiers it was pressed with, and the element that had focus. */
export interface KeyPress {
  key: string;
  code?: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  repeat?: boolean;
  target: unknown;
  preventDefault(): void;
}

/** Something the binding can listen on, such as the document. */
export interface KeyTarget {
  addEventListener(type: string, listener: (e: any) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (e: any) => void, capture?: boolean): void;
}

/** The key that skips the open card: its value, its place on a keyboard, its glyph, and the modifiers each platform holds. */
export interface SkipKey {
  key: string;
  code: string;
  glyph: string;
  mac: string[];
  other: string[];
}

/** The key that skips the open card. The handler, the tooltip and `aria-keyshortcuts` all read it. */
export const SKIP_KEY: SkipKey;
/** The four modifiers, in the order `aria-keyshortcuts` writes them, with the event flag each one sets. */
export const MODIFIERS: [string, string][];
/** A Mac, an iPhone or an iPad takes Command where every other system takes Control. */
export const IS_MAC: boolean;
/** The elements a person types in. */
export const FIELD: string;
/** The modifiers held with the skip key on this platform. */
export function skipModifiers(mac?: boolean): string[];
/** Whether this element, or one it sits in, is a field the person types in. */
export function inField(target: unknown): boolean;
/** Whether this key press is the skip key with exactly its modifiers on this platform. */
export function isSkipKey(e: KeyPress, mac?: boolean): boolean;
/** Whether this key press asks the page to skip the open card: the shortcut, pressed outside a field. */
export function wantsSkip(e: KeyPress, mac?: boolean): boolean;
/** Binds the skip key to a handler, and answers a way to unbind it. */
export function bindSkipKey(target: KeyTarget, mac: boolean, onSkip: () => void): () => void;
/** The skip key as a person reads it. */
export function skipKeyName(mac?: boolean): string;
/** What the Skip for now tooltip says: the key first, then what the button does. */
export function skipTip(mac?: boolean): string;
/** The shortcut in the form `aria-keyshortcuts` takes. */
export function skipAria(mac?: boolean): string;
/** The keys that step through the cards with Alt, and the step each one takes: ↑ back, ↓ ahead. */
export const CARD_STEP_KEYS: { ArrowUp: -1; ArrowDown: 1 };
/** Which way this key press steps: -1 for the card before, 1 for the card after, and 0 for any other key. */
export function cardStep(e: KeyPress): -1 | 0 | 1;
/** Binds the step keys; `onStep` answers whether the page takes the key, and only then does the browser lose it. */
export function bindCardStepKeys(target: KeyTarget, onStep: (step: -1 | 1) => boolean): () => void;
