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

/** A Mac, an iPhone or an iPad takes Command where every other system takes Control. */
export const IS_MAC: boolean;
/** The elements a person types in. */
export const FIELD: string;
/** Whether this element, or one it sits in, is a field the person types in. */
export function inField(target: unknown): boolean;
/** Whether this key press is Shift+Command+period on a Mac, or Shift+Control+period elsewhere. */
export function isSkipKey(e: KeyPress, mac?: boolean): boolean;
/** Whether this key press asks the page to skip the open card: the shortcut, pressed outside a field. */
export function wantsSkip(e: KeyPress, mac?: boolean): boolean;
/** Binds the skip key to a handler, and answers a way to unbind it. */
export function bindSkipKey(target: KeyTarget, mac: boolean, onSkip: () => void): () => void;
/** The shortcut as the chip beside the label spells it. */
export function skipChip(mac?: boolean): string;
/** The shortcut in the form `aria-keyshortcuts` takes. */
export function skipAria(mac?: boolean): string;
