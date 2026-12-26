/** The longest selection the page reads from an HTML card's frame, in characters. */
export const MAX_SELECTION: number;
/** A new nonce, as 32 hex digits. */
export function newNonce(): string;
/** The script element that reports the frame's selection to the page. */
export function selectionScript(nonce: string, settle: number): string;
/** Text as a quote keeps it, with no character the person cannot see. */
export function plainQuote(text: string): string;
/** The quote a message from the frame carries, `''` for none, or undefined for a message the page ignores. */
export function readSelection(event: { source: unknown; origin: string; data: unknown }, frameWindow: unknown, nonce: string): string | undefined;
