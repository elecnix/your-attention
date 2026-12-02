// The matches a search found inside the open card. The page already draws a match in the queue as a <mark>; the card
// cannot rewrite a text node the person is reading or typing in, so it registers the same matches as ranges in the
// browser's highlight registry instead, and its stylesheet paints them with the fill the queue's <mark> takes.
// See https://drafts.csswg.org/css-highlight-api-1/.
import { SEARCH_HIGHLIGHT, highlightParts } from './search.js';

// Elements whose text is never prose on the card: a field the person types in, a script, and a frame, whose own document
// the page may not read.
const SKIP = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT']);

const registry = () => (typeof CSS !== 'undefined' && CSS.highlights ? CSS.highlights : null);

// A browser without the registry paints nothing, and the card simply reads as it did before the search.
const supported = () => !!registry() && typeof Highlight === 'function' && typeof Range === 'function';

const textNodes = (root) => {
  const out = [];
  const visit = (node) => {
    if (node.nodeType === 3) { out.push(node); return; }
    if (node.nodeType !== 1 || SKIP.has(node.tagName)) return;
    for (const child of node.childNodes) visit(child);
  };
  visit(root);
  return out;
};

/** Mark every match of `terms` in the text under `root`, and answer the ranges in the order the card draws them, so the
 * first one is the first match the person reads. An empty list of terms, or a browser without the registry, marks none. */
export function highlightCard(root, terms) {
  const reg = registry();
  if (!reg || !supported()) return [];
  reg.delete(SEARCH_HIGHLIGHT);
  if (!root || !terms || !terms.length) return [];
  const ranges = [];
  for (const node of textNodes(root)) {
    const text = node.nodeValue || '';
    if (!text) continue;
    let at = 0;
    for (const part of highlightParts(text, terms)) {
      if (part.hit) {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + part.text.length);
        ranges.push(range);
      }
      at += part.text.length;
    }
  }
  if (ranges.length) reg.set(SEARCH_HIGHLIGHT, new Highlight(...ranges));
  return ranges;
}

/** Take every mark off the page, for an emptied search or a card that left the screen. */
export function clearCardHighlight() {
  const reg = registry();
  if (reg) reg.delete(SEARCH_HIGHLIGHT);
}
