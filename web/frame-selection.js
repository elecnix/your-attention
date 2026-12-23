// The one thing an HTML card's frame tells the page for a remark: which words the person selected inside it.
//
// The frame's scripts are the agent's, so the page trusts none of this. It takes a message only from the card's own frame,
// from the opaque origin a sandboxed frame has, and with the nonce the page made for this copy of the card. The nonce tells
// the page's own script apart from a card that posts messages of its own. A card can still make a selection by script, and
// all that gets it is a quote the person reads in the form before they comment on it. So the message carries the text and
// nothing else: a place, or words around the quote, would reach the agent without the person ever seeing them.

/** The longest selection the page reads, in characters. A longer one offers no quote. */
export const MAX_SELECTION = 200_000;

/** A new nonce. `crypto.randomUUID` needs a secure context, which an inbox on a local network address is not. */
export const newNonce = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

/** The script that reports the frame's selection once it has held still for `settle` ms. It runs before the card's own
 * scripts and takes its element out of the document, so the card doesn't find the nonce there. It listens and reads only,
 * so the browser's own selection handles keep working. A selection inside a field is the card's form, not its words. */
export const selectionScript = (nonce, settle) => `<script>(function(){"use strict";document.currentScript.remove();var n="${nonce}",t=0;`
  + 'function read(){var s=getSelection(),a=document.activeElement,x="";'
  + 'if(s&&!s.isCollapsed&&!(a&&/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)))x=""+s;'
  + 'parent.postMessage({yourAttention:"selection",nonce:n,text:x},"*")}'
  + `document.addEventListener("selectionchange",function(){clearTimeout(t);t=setTimeout(read,${settle})})})();<\/script>`;

/** The characters that draw nothing: controls and formats, what Unicode tells a font to ignore, and the blank braille cell. */
const BLANK = /[\p{C}\p{Default_Ignorable_Code_Point}\u2800]/gu;
/** The ones of those that a quote keeps: spaces and line breaks, the joiners, and the emoji selectors. */
const KEPT = /[\s\u200c\u200d\ufe0e\ufe0f]/;

/** Text as a quote keeps it: a run of spaces reads as one, and a run of line breaks as one. A character that draws nothing,
 * such as a bidirectional override or a tag character, goes, so the person reads every character the quote holds. The two
 * joiners and the two emoji selectors stay, since emoji and several scripts need them, but a text of those alone is empty. */
export function plainQuote(text) {
  const plain = text.replace(/\r\n?/g, '\n').replace(BLANK, (c) => (KEPT.test(c) ? c : ''))
    .replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\n ]*/g, '\n').trim();
  return /[^\s\u200c\u200d\ufe0e\ufe0f]/.test(plain) ? plain : '';
}

/** The quote a message carries: `''` when the frame has nothing selected or too much, and undefined for a message that is
 * not this card's selection, which the page ignores. */
export function readSelection(event, frameWindow, nonce) {
  if (!frameWindow || event.source !== frameWindow || event.origin !== 'null') return undefined;
  const data = event.data;
  if (!data || data.yourAttention !== 'selection' || !nonce || data.nonce !== nonce || typeof data.text !== 'string') return undefined;
  return data.text.length > MAX_SELECTION ? '' : plainQuote(data.text);
}
