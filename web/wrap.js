// A code block whose lines run past its edge gets a Wrap lines button at the left of Copy. One choice, kept in this
// browser, wraps every such block. The mark on the page's root carries the choice, and web/style.css does the wrapping,
// so a press costs the same for one block as for fifty. It covers the blocks the page draws and the ones OpenUI draws.
import { BLOCK, BUTTON } from './copy.js';
import { store } from './env.js';

const WRAP_KEY = 'wrapLines';
const LABEL = 'Wrap lines';
/** The element of a block that scrolls. */
const SCROLLER = '.code-block > pre, .openui-code-block-syntax-highlighter';
// Lucide's text-wrap.
const ICON = ['m16 16-3 3 3 3', 'M3 12h14.5a1 1 0 0 1 0 7H13', 'M3 19h6', 'M3 5h18'];

// Held here too, so the button still works for this visit in a browser that refuses storage.
let wrapping = store.get(WRAP_KEY) === true;

/** Show the choice on the page and on each button. */
function show() {
  document.documentElement.toggleAttribute('data-wrap-lines', wrapping);
  for (const b of document.querySelectorAll('.wrap-button')) b.setAttribute('aria-pressed', String(wrapping));
}

function wrapButton() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'wrap-button';
  button.title = LABEL;
  button.setAttribute('aria-label', LABEL);
  button.setAttribute('aria-pressed', String(wrapping));
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of ICON) svg.appendChild(document.createElementNS(svg.namespaceURI, 'path')).setAttribute('d', d);
  button.append(svg);
  button.addEventListener('click', () => { wrapping = !wrapping; store.set(WRAP_KEY, wrapping); show(); });
  return button;
}

/** Mark a block that overflowed. The mark stays, because wrapping removes the overflow and the button must not go with it.
 * Only a marked block wraps, so a new block is always measured with its lines unwrapped. */
function mark(block) {
  const copy = block.querySelector(BUTTON);
  if (!copy) return;
  block.dataset.overflowed = '';
  if (!block.querySelector('.wrap-button')) copy.before(wrapButton());
}

let installed = false;
/** Watch every code block on the page. Calling it again does nothing. */
export function installWrap() {
  if (installed) return;
  installed = true;
  show();
  // The observer reports a block once it has a layout, then each time its width changes, before the browser paints.
  // Every width is read before any button goes in, so many blocks cost one layout.
  const sizes = new ResizeObserver((entries) => {
    const over = [];
    const fits = [];
    for (const { target } of entries) {
      const block = target.closest(BLOCK);
      if (!target.isConnected || !block || 'overflowed' in block.dataset) sizes.unobserve(target);
      else (target.scrollWidth > target.clientWidth ? over : fits).push(block);
    }
    over.forEach(mark);
    for (const block of fits) block.querySelector('.wrap-button')?.remove();
  });
  // New text makes a new block, even in the same element: React draws the next card's code in the element of the last
  // one. The mark goes, and the button waits for the measure, so it keeps the focus when the new text overflows too.
  const measure = (el) => {
    const block = el.closest(BLOCK);
    if (block) delete block.dataset.overflowed;
    sizes.unobserve(el);
    sizes.observe(el);
  };
  const watch = (root) => {
    if (root.matches(SCROLLER)) measure(root);
    for (const el of root.querySelectorAll(SCROLLER)) measure(el);
  };
  watch(document.body);
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) if (n.nodeType === 1) watch(n);
      // New text can run past the edge while the block keeps its size, so no resize would report it.
      const el = (r.target.nodeType === 1 ? r.target : r.target.parentElement)?.closest(SCROLLER);
      if (el) measure(el);
    }
  }).observe(document.body, { childList: true, characterData: true, subtree: true });
}
