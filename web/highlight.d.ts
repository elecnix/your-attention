import type { Hyperscript } from './markdown.js';
/** Prism's files in the order the page loads them, each language after the ones it extends. */
export const PRISM_SCRIPTS: string[];
/** The language a fence's opening line names, in lower case, or undefined for a fence with no language. */
export function fenceLanguage(line: string): string | undefined;
/** The code as children of its code element, a span for each token, or undefined to draw it as plain text. */
export function highlightCode<T>(h: Hyperscript<T>, text: string, lang: string | undefined): (T | string)[] | string | undefined;
