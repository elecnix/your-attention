// A comment anchored to the text it is about. The page shows a small comment icon at the end of a selection; a click opens
// a short form under it, and the remark then waits on the card with the text it quotes, until the answer carries both to
// the agent. The page only reads the selection and never cancels a pointer event: on a phone the browser's own selection
// handles stay in charge, and the icon sits below them, so a thumb never fights a handle.
import { h, store } from './env.js';
import { markAt, nestedMarks } from './mark-pick.js';

const { React } = window.__OpenUI;

/** The longest quote the inbox stores, which the page cuts the same way. */
export const MAX_QUOTE = 200;
/** The longest remark, which the inbox refuses past this and the form's text box caps. */
export const MAX_REMARK = 1000;
/** Where a selection may start and end: the card's own words, wherever the page draws them. */
const TEXT = '.card-title, .card-text, .recommendation, .card-body, .body-source';
/** What a selection must stay out of: the card's fields and buttons, the receipt, and this module's own parts. */
const NOT_TEXT = 'form, textarea, input, select, button, .anchors, .note.ok, .receipt, .meta';
/** How long a selection must hold still before the icon shows. A phone moves a selection with a drag of a handle, so it
 * waits longer there than a mouse release needs. */
const SETTLE_MS = 120;
const SETTLE_TOUCH_MS = 350;
/** The remarks of an answer that has none, as one value, so an omitted `sent` prop keeps the effect's dependencies still. */
const NONE = [];
const LABEL = 'Comment on the selected text';
/** What the form calls itself when it changes a remark the list already holds, before the quote it names. */
const EDIT_LABEL = 'Edit the comment on';
/** A quote as a button names it: whole when it is short, and cut where it would make the name too long to hear. */
const quoteName = (quote) => ` "${quote.length > 40 ? `${quote.slice(0, 40)}…` : quote}"`;

export const remarksKey = (id) => `remarks:${id}`;

/** The remarks this device keeps for a card and has not sent: each one a quote, the words around it, and what the person
 * said about it. */
export function readRemarks(id) {
  const list = store.get(remarksKey(id));
  if (!Array.isArray(list)) return [];
  return list.filter((r) => r && typeof r.quote === 'string' && typeof r.text === 'string' && r.quote && r.text)
    .map((r) => ({ quote: r.quote, ...context(r), text: r.text }));
}

/** The words around a quote, as a remark keeps them: only the sides it has. */
const context = (r) => ({
  ...(typeof r.prefix === 'string' && r.prefix ? { prefix: r.prefix } : {}),
  ...(typeof r.suffix === 'string' && r.suffix ? { suffix: r.suffix } : {}),
});

export function writeRemarks(id, list) {
  if (list.length) store.set(remarksKey(id), list);
  else store.del(remarksKey(id));
}

// The key of the remark a person has typed and not added. A card id may hold colons, so the suffix cannot follow the id:
// a card whose id ends in `:draft` would take the same key. The other prefix cannot be any card's remarks key.
const draftKey = (id) => `remark-draft:${id}`;

/** The remark a person typed and has not added yet: the words it is about, and the text so far. Escape, Cancel and a click
 * outside an empty form close it without taking the text, and the next opening of the form over the same words brings it
 * back. A form that holds text stays open on a click outside, so the person keeps both it and the words it quotes. */
function readDraft(id) {
  const saved = store.get(draftKey(id));
  return saved && typeof saved.quote === 'string' && typeof saved.text === 'string' ? saved : undefined;
}

function writeDraft(id, saved) {
  if (saved && saved.text) store.set(draftKey(id), saved);
  else store.del(draftKey(id));
}

/** Forget the remarks a card waited with, and the one it was typing: its answer carried them, or it closed. */
export const clearRemarks = (id) => { store.del(remarksKey(id)); store.del(draftKey(id)); };

/** A selection as the inbox stores it: one line of plain text, since a selection spans the line breaks the page wrapped it
 * at, and no longer than a quote it keeps. */
export const quoteOf = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_QUOTE);

const coarse = () => (typeof matchMedia === 'function' ? matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0 : false);

/** The element a range end sits in, or undefined for one the page does not treat as the card's text. */
function textAt(node, box) {
  const el = node.nodeType === 1 ? node : node.parentElement;
  if (!el || !box.contains(el)) return undefined;
  if (!el.closest(TEXT) || el.closest(NOT_TEXT)) return undefined;
  return el;
}

/** The selection as an anchor to draw the icon at, or undefined when the page should offer nothing: no selection, one
 * outside the card's text, or one that is only a link. */
function anchorIn(box) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
  const range = selection.getRangeAt(0);
  const start = textAt(range.startContainer, box);
  const end = textAt(range.endContainer, box);
  if (!start || !end) return undefined;
  // A link is not the remark's subject: a drag over a link's own text offers no icon, and no release over it is taken.
  const link = start.closest('a');
  if (link && link === end.closest('a')) return undefined;
  const quote = quoteOf(selection.toString());
  if (!quote) return undefined;
  const around = contextOf(box, range);
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 || r.height > 0);
  const last = rects[rects.length - 1] || range.getBoundingClientRect();
  const frame = box.getBoundingClientRect();
  const size = coarse() ? 44 : 32;
  // Below the last line, far enough on a touch screen that the handles the browser draws there keep their own space.
  const gap = coarse() ? 34 : 14;
  const width = Math.min(360, frame.width - 8);
  return {
    quote,
    ...around,
    size,
    left: clamp(last.right - frame.left - size / 2, 2, frame.width - size - 2),
    top: last.bottom - frame.top + gap,
    formLeft: clamp(last.left - frame.left, 4, frame.width - width - 4),
    formTop: last.bottom - frame.top + gap + size + 6,
    formWidth: width,
  };
}

const clamp = (v, low, high) => Math.max(low, Math.min(v, Math.max(low, high)));

/** The highlights the page draws over the words of a remark: a waiting one, a sent one, and the one the person points at. */
const MARK = 'remark';
const MARK_SENT = 'remark-sent';
const MARK_ON = 'remark-on';
/** A remark on words inside another remark's words, such as one word of a commented paragraph, draws apart from it. */
const MARK_INNER = 'remark-inner';
const MARK_SENT_INNER = 'remark-sent-inner';
/** The most characters of the card's text a remark keeps on each side of its quote, as the inbox does. */
export const MAX_CONTEXT = 32;
/** The block that wraps a line of text: two text nodes in different blocks have a line break between them, which a
 * selection reads as whitespace, and two nodes in one block, such as the words around a code span, have none. */
const BLOCK = 'p, li, td, th, h1, h2, h3, h4, h5, h6, pre, blockquote, .card-title, .card-text, .recommendation, .card-body, .body-source';

/** The card's words as one line, with whitespace read as one space as a quote reads it, and the node and offset each of its
 * characters came from. A space between two blocks points at the first character after it. */
function cardText(box) {
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  let text = '';
  const at = [];
  let gap = false;
  let block = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || !el.closest(TEXT) || el.closest(NOT_TEXT) || el.closest(NOT_CURRENT)) continue;
    const here = el.closest(BLOCK);
    if (block && here !== block) gap = true;
    block = here;
    const s = node.textContent || '';
    for (let i = 0; i < s.length; i++) {
      if (/\s/.test(s[i])) { gap = true; continue; }
      if (gap && text) { text += ' '; at.push([node, i]); }
      gap = false;
      text += s[i];
      at.push([node, i]);
    }
  }
  return { text, at };
}

/** The words just before and just after a selection, as the W3C text quote selector keeps them: they tell apart two
 * places where the card says the same words. They come from the part of the card the selection starts in, such as its
 * title or its text, so the context never runs on into the form the page draws under a card's words. */
function contextOf(box, range) {
  const region = textAt(range.startContainer, box)?.closest(TEXT) ?? box;
  const { text, at } = cardText(region);
  let first = -1;
  let last = -1;
  for (let i = 0; i < at.length; i++) {
    const [node, offset] = at[i];
    // A character is in the selection when both of its edges are.
    if (range.comparePoint(node, offset) === 0 && range.comparePoint(node, offset + 1) === 0 && text[i] !== ' ') {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return {};
  return context({ prefix: text.slice(Math.max(0, first - MAX_CONTEXT), first), suffix: text.slice(last + 1, last + 1 + MAX_CONTEXT) });
}

/** How many characters two strings share, reading from their ends or their starts. */
const sharedEnd = (a, b) => { let n = 0; while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++; return n; };
const sharedStart = (a, b) => { let n = 0; while (n < a.length && n < b.length && a[n] === b[n]) n++; return n; };

/** The words a remark quotes where the card draws them now, as a Range, or undefined when the card no longer says them.
 * When the card says them more than once, the place whose words around it match the remark's context wins, and the first
 * place wins a tie. Whitespace counts as one space, as it does in the quote. */
export function rangeOf(box, remark) {
  const { quote, prefix = '', suffix = '' } = typeof remark === 'string' ? { quote: remark } : remark;
  if (!quote) return undefined;
  const { text, at } = cardText(box);
  let best = -1;
  let score = -1;
  for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) {
    const fit = sharedEnd(text.slice(0, i), prefix) + sharedStart(text.slice(i + quote.length), suffix);
    if (fit > score) { best = i; score = fit; }
  }
  if (best < 0) return undefined;
  const [sn, so] = at[best];
  const [en, eo] = at[best + quote.length - 1];
  const range = document.createRange();
  range.setStart(sn, so);
  range.setEnd(en, eo + 1);
  return range;
}

/** Where a remark's words are drawn, measured against the card: each line box they cover, and the last one, under which
 * the remark's preview and editor open. */
function placeOf(box, range) {
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  if (!rects.length) return undefined;
  const frame = box.getBoundingClientRect();
  const boxes = rects.map((r) => ({ left: r.left - frame.left, top: r.top - frame.top, right: r.right - frame.left, bottom: r.bottom - frame.top }));
  return { rects: boxes, last: boxes[boxes.length - 1] };
}

/** The box that opens under a remark's last line, next to its words: from their start on that line, and inside the card.
 * On a phone it takes the card's width. Its caret points up at the words. */
function popoverAt(place, frameWidth) {
  const width = Math.min(380, frameWidth - 16);
  const { last } = place;
  const left = clamp(last.left, 8, frameWidth - width - 8);
  const middle = last.left + Math.min(24, (last.right - last.left) / 2);
  return { left, top: last.bottom + 6, width, caret: clamp(middle - left - 5, 12, width - 22) };
}

/** The ranges the page draws as remarks, by kind. A browser without the Highlight API draws no underline, and the key on
 * each remark's words still reaches it. */
function paint(waiting, sent, on, inner = NONE, sentInner = NONE) {
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight !== 'function') return;
  // A higher priority paints over a lower one where ranges overlap, so a nested remark's underline shows over the one
  // around it, and the mark under the pointer over both.
  const set = (name, ranges, priority = 0) => {
    if (!ranges.length) { CSS.highlights.delete(name); return; }
    const mark = new Highlight(...ranges);
    mark.priority = priority;
    CSS.highlights.set(name, mark);
  };
  set(MARK, waiting);
  set(MARK_SENT, sent);
  set(MARK_INNER, inner, 1);
  set(MARK_SENT_INNER, sentInner, 1);
  set(MARK_ON, on, 2);
}

/** Whether two measures of a remark found the same words in the same place: a redraw of the card's text makes new nodes,
 * which a range over the old ones no longer paints. */
function sameMark(a, b) {
  if (!a || !b) return a === b;
  const same = (x, y) => x.startContainer === y.startContainer && x.startOffset === y.startOffset && x.endContainer === y.endContainer && x.endOffset === y.endOffset;
  return same(a.range, b.range) && JSON.stringify(a.rects) === JSON.stringify(b.rects);
}


/** What the card says now: the words the person can select, without the page's own parts. A remark keeps its quote, so
 * the page compares the quote with this text to say whether the words it names are still on the card. The history is not
 * the card: a revision that removed the words still shows them in its diff, and the person's own answer quotes them. */
const NOT_CURRENT = '.anchors, details.earlier, .changes, .receipt, .note, .meta, .tags, .origin, .from, .chain, .reply-msg, .followup';
function drawnTexts(box) {
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  // Two readings of the same text. A selection across an inline element, such as the words around a code span, keeps the
  // nodes' own spacing, so the tight reading matches it. A selection across two paragraphs holds the page's whitespace
  // between them, so the spaced reading matches that one. Every word counts, not the first 200: only a quote is capped.
  let tight = '';
  let spaced = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement && node.parentElement.closest(NOT_CURRENT)) continue;
    tight += node.textContent ?? '';
    spaced += `${node.textContent} `;
  }
  const one = (text) => text.replace(/\s+/g, ' ').trim();
  return [one(tight), one(spaced)];
}

/** The remarks of a card, and the icon and form over a selection that adds one. `sent` holds the remarks of the answer the
 * card already has, which the card lists under the text like the waiting ones. `enabled` is false once the card closed or
 * left the inbox, and `resetAt` changes when an answer is sent, which clears what the device kept. */
export function Anchors({ card, boxRef, enabled, resetAt = 0, sent = NONE }) {
  const [list, setList] = React.useState(() => readRemarks(card.id));
  const [anchor, setAnchor] = React.useState(null);
  // The icon hangs over words whose place on the page a scroll changes, so a scroll takes it away. The form is anchored
  // to what the selection said, not to where it was drawn, and it stays: a field that focuses can scroll the page, and a
  // phone scrolls as its keyboard opens.
  const [iconShown, setIconShown] = React.useState(false);
  // The form's own copy of the anchor, taken when the icon opens it. The selection collapses as the field takes focus, and
  // a scroll or a click elsewhere may clear the icon, but neither may take the form and its words away. The form is open
  // over those words, or over one remark of the list it is changing, and `text` says what it holds so the rule that closes
  // it can tell a form with words from an empty one.
  const [draft, setDraft] = React.useState(null);
  const [text, setText] = React.useState('');
  // A new remark holds the form once it has words. A waiting remark's editor holds it once its words differ from the
  // remark's, since it opens with the remark's own text.
  const holds = draft && draft.edit !== undefined ? text.trim() !== (list[draft.edit]?.text ?? '') : !!text.trim();
  const [away, setAway] = React.useState([]);
  // Where each remark's words are drawn on the card now: a range and its place, or null for words the page cannot find.
  // `hot` is the remark the pointer is over, and `viewing` the sent remark whose words the person opened.
  const [marks, setMarks] = React.useState([]);
  const [hot, setHot] = React.useState(-1);
  const [viewing, setViewing] = React.useState(-1);
  React.useEffect(() => { setList(readRemarks(card.id)); }, [card.id, resetAt]);

  // The words a remark quotes may leave the card when its agent revises it. The remark keeps its quote either way, and
  // says on the card that the words are gone. A sent remark is measured too, since the quote it names may have left the
  // card after the person sent it.
  const all = [...list, ...sent];
  React.useEffect(() => {
    const box = boxRef.current;
    if (!box || !all.length) { setAway((old) => (old.length ? NONE : old)); return; }
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const drawn = drawnTexts(box);
        const next = all.map((r) => !drawn.some((text) => text.includes(r.quote)));
        // The same answer keeps the old array, so a mutation elsewhere on the card redraws nothing here.
        setAway((old) => (old.length === next.length && old.every((v, i) => v === next[i]) ? old : next));
      });
    };
    measure();
    const watch = typeof MutationObserver === 'function' ? new MutationObserver(measure) : null;
    watch?.observe(box, { childList: true, subtree: true, characterData: true });
    return () => { cancelAnimationFrame(frame); watch?.disconnect(); };
  }, [boxRef, list, sent, card.version]);

  // Each remark's words, found on the card and measured. The card redraws its text on a revision and wraps it again on a
  // resize, so both measure again. The page's own parts change too, such as this module's icons, and a measure that finds
  // the same places keeps the old array so nothing redraws.
  React.useEffect(() => {
    const box = boxRef.current;
    if (!box || !all.length || !enabled) { setMarks((old) => (old.length ? NONE : old)); return; }
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const next = all.map((r) => {
          const range = rangeOf(box, r);
          const place = range && placeOf(box, range);
          return place ? { range, ...place } : null;
        });
        setMarks((old) => (old.length === next.length && old.every((m, i) => sameMark(m, next[i])) ? old : next));
      });
    };
    measure();
    const watch = typeof MutationObserver === 'function' ? new MutationObserver((records) => {
      if (records.every((r) => r.target instanceof Element && r.target.closest('.anchors'))) return;
      measure();
    }) : null;
    watch?.observe(box, { childList: true, subtree: true, characterData: true });
    const sized = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    sized?.observe(box);
    document.fonts?.ready.then(measure);
    return () => { cancelAnimationFrame(frame); watch?.disconnect(); sized?.disconnect(); };
  }, [boxRef, list, sent, card.version, enabled]);

  // The underline under every remark's words, and the stronger mark under the one the person points at or has open.
  const open = draft && draft.edit !== undefined ? draft.edit : viewing >= 0 ? list.length + viewing : -1;
  React.useEffect(() => {
    // A measure taken for another list paints nothing until the next one, rather than a remark's words under another's.
    const fresh = marks.length === list.length + sent.length;
    const at = (i) => (fresh ? marks[i]?.range : undefined);
    const nested = fresh ? nestedMarks(marks) : NONE;
    const kind = (from, count, inner) => Array.from({ length: count }, (_, k) => from + k).filter((i) => !!nested[i] === inner).map(at).filter(Boolean);
    const on = [hot, open].filter((i) => i >= 0).map(at).filter(Boolean);
    paint(kind(0, list.length, false), kind(list.length, sent.length, false), on, kind(0, list.length, true), kind(list.length, sent.length, true));
  }, [marks, hot, open, list.length, sent.length]);
  React.useEffect(() => () => paint([], [], []), []);

  // The one rule that closes the form. A click elsewhere drops a selection, and the same words cannot be selected again, so
  // a form that holds words goes only when the person closes it, or when the card does. Cancel and Escape close it and keep
  // the text for the next opening over those words. Everything that closes the form comes through here.
  const iconRef = React.useRef(null);
  const close = (why) => {
    if (!draft) return;
    if (why === 'outside' && holds) return;
    const opened = draft;
    setDraft(null);
    setText('');
    // The person who closes it gets the icon back over the words it opened with, or over a selection they still have. The
    // field's focus ended the selection the icon was drawn over, so the form's own copy answers for it. A remark that was
    // just added, and a form that edits the list, have no selection to go back to.
    if (why !== 'person' || opened.edit !== undefined) return;
    const a = (boxRef.current ? anchorIn(boxRef.current) : undefined) ?? opened;
    setAnchor(a);
    setIconShown(!!a);
    if (a) setTimeout(() => iconRef.current?.focus(), 0);
  };
  // The listeners are registered once, so they read the newest close and text through the ref rather than the render that
  // registered them.
  const shut = React.useRef(close);
  shut.current = close;

  React.useEffect(() => {
    if (!enabled) { setAnchor(null); setIconShown(false); setDraft(null); setText(''); return; }
    const box = boxRef.current;
    if (!box) return;
    let timer = 0;
    const settle = coarse() ? SETTLE_TOUCH_MS : SETTLE_MS;
    const later = (ms, f) => { clearTimeout(timer); timer = setTimeout(f, ms); };
    const show = (a) => { setAnchor(a); setIconShown(!!a); };
    const read = () => later(settle, () => show(anchorIn(box)));
    // A pointer that lands outside this module starts over: a click elsewhere drops the icon, and a drag builds a new one.
    // A pointer outside the form closes it when it holds nothing, and leaves it with its words when it does. A field
    // elsewhere on the card still takes the focus: it is the form, not the focus, that stays.
    const down = (e) => {
      if (e.target instanceof Element && e.target.closest('.anchors')) return;
      setAnchor(null);
      setIconShown(false);
      setViewing(-1);
      shut.current?.('outside');
    };
    // A release ends a drag with a selection already made, which changes no selection again. A release inside this module,
    // such as the click on Cancel, is not a new selection: the field's focus has ended the old one, and reading it would
    // hide the icon Cancel just brought back.
    const up = (e) => {
      if (e.target instanceof Element && e.target.closest('.anchors')) return;
      later(settle, () => show(anchorIn(box)));
    };
    // The page scrolls under the selection, so a position read before the scroll would point at other words. The form
    // reads the words themselves, so it stays where it is.
    const scrolled = () => setIconShown(false);
    // A browser that selects nothing collapses the selection as its click finishes, sometimes without a selectionchange
    // of its own. Then what the icon was over is gone, and the icon goes with it.
    let clickTimer = 0;
    const clicked = (e) => {
      if (e.target instanceof Element && e.target.closest('.anchors')) return;
      // The browser settles the selection as the click finishes, so the check reads it a tick later.
      clickTimer = setTimeout(() => {
        const selection = window.getSelection();
        if (!selection || selection.isCollapsed) { setAnchor(null); setIconShown(false); }
      }, 0);
    };
    const swallow = (e) => {
      // The release of a drag that began on a link lands on it, and the browser would follow it. A selection says the
      // person meant those words, not the address.
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) return;
      if (e.target instanceof Element && e.target.closest('a')) { e.preventDefault(); e.stopPropagation(); }
    };
    document.addEventListener('selectionchange', read);
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('click', clicked, true);
    window.addEventListener('scroll', scrolled, true);
    box.addEventListener('click', swallow, true);
    return () => {
      clearTimeout(timer);
      clearTimeout(clickTimer);
      document.removeEventListener('selectionchange', read);
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('click', clicked, true);
      window.removeEventListener('scroll', scrolled, true);
      box.removeEventListener('click', swallow, true);
    };
  }, [enabled, boxRef, card.id]);

  // The pointer over a remark's underlined words shows what the remark says, under them, and a click on them opens it. A
  // click that ends a drag has made a selection, which offers a new remark instead. A link among the words stays a link.
  const pick = React.useRef(null);
  // Where the mouse last moved over the card, and whether it was over words a remark may mark, so a measure that ends
  // after the move reads the remark under it again: the pointer held still over words that just got a remark shows it.
  const pointer = React.useRef(null);
  React.useEffect(() => {
    const box = boxRef.current;
    if (!box || !enabled) return undefined;
    const onWords = (e) => e.target instanceof Element && !e.target.closest('.anchors, a, button, input, textarea, select');
    const under = (e) => {
      if (!onWords(e)) return -1;
      const frame = box.getBoundingClientRect();
      return markAt(pick.current?.marks ?? NONE, e.clientX - frame.left, e.clientY - frame.top);
    };
    const clicked = (e) => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;
      const i = under(e);
      if (i >= 0) pick.current.open(i);
    };
    const moved = (e) => {
      if (e.pointerType && e.pointerType !== 'mouse') return;
      pointer.current = { x: e.clientX, y: e.clientY, words: onWords(e) };
      const i = under(e);
      setHot((old) => (old === i ? old : i));
    };
    const left = () => { pointer.current = null; setHot(-1); };
    box.addEventListener('click', clicked);
    box.addEventListener('pointermove', moved);
    box.addEventListener('pointerleave', left);
    return () => {
      box.removeEventListener('click', clicked);
      box.removeEventListener('pointermove', moved);
      box.removeEventListener('pointerleave', left);
    };
  }, [boxRef, enabled]);
  // Words with a remark under the pointer take a click, so the pointer says so.
  React.useEffect(() => {
    const box = boxRef.current;
    if (!box) return undefined;
    box.classList.toggle('over-remark', hot >= 0);
    return () => box.classList.remove('over-remark');
  }, [boxRef, hot]);

  // A form with words in it keeps them: an icon or an edit that opened another form would take the text it holds.
  const mayOpen = () => !holds;
  // The form opens with what the person typed last time on these words, if anything, so a click elsewhere loses nothing.
  const openForm = (a) => {
    if (!mayOpen()) return;
    const saved = readDraft(card.id);
    const kept = saved && saved.quote === a.quote ? saved.text : '';
    setText(kept);
    setDraft({ ...a, text: kept });
  };
  // Edit opens the same form over one remark of the list, in its place, so the remark can be changed and added again.
  const edit = (i) => {
    if (!mayOpen() || !list[i]) return;
    setViewing(-1);
    setText(list[i].text);
    setDraft({ quote: list[i].quote, edit: i, text: list[i].text });
  };
  const add = (remark) => {
    if (!draft) return;
    const words = remark.trim();
    if (!words) return;
    const next = draft.edit === undefined
      ? [...list, { quote: draft.quote, ...context(draft), text: words }]
      : list.map((r, j) => (j === draft.edit ? { ...r, text: words } : r));
    writeRemarks(card.id, next);
    // An edited remark is not a typed remark waiting for its words, so it leaves any stored draft as it was.
    if (draft.edit === undefined) writeDraft(card.id, undefined);
    setList(next);
    close('added');
    // The person has said what they had to say about those words, so the selection goes with the form.
    setAnchor(null);
    setIconShown(false);
    window.getSelection()?.removeAllRanges();
  };
  const remove = (i) => {
    const next = list.filter((_, j) => j !== i);
    writeRemarks(card.id, next);
    setList(next);
    // The remark's mark goes with it now, so no mark points at the remark after it until the card is measured again.
    setMarks((old) => old.filter((_, j) => j !== i));
    // The list moved under a form that edits it: the edit goes with the remark it was changing, or follows its own one.
    if (draft?.edit === i) close('removed');
    else if (draft?.edit !== undefined && i < draft.edit) setDraft({ ...draft, edit: draft.edit - 1 });
  };

  const editing = draft?.edit;
  const formProps = draft ? {
    quote: draft.quote, draft: draft.text, onAdd: add, onClose: () => close('person'),
    // The form keeps its own text, and the card keeps what it read: a removal that moves the form to another item draws it
    // again with what the person has typed so far. A typed remark waits for its words; an edit keeps the stored draft.
    onType: (v) => {
      setText(v);
      setDraft((d) => (d ? { ...d, text: v } : d));
      if (draft.edit === undefined) writeDraft(card.id, { quote: draft.quote, text: v });
    },
  } : null;

  // A remark whose words are drawn on the card opens there, from its words or the key the keyboard reaches them by. One the page cannot place, such as
  // a remark on words the agent revised away, stays in the list under the text, where it still says which words it was about.
  const openMark = (i) => {
    if (i < list.length) {
      if (editing === i) close('person');
      else edit(i);
    } else {
      if (holds) return;
      if (draft) close('person');
      setViewing((v) => (v === i - list.length ? -1 : i - list.length));
    }
  };
  // A measure belongs to the list it was taken for: one taken before the list grew or shrank places nothing until the next.
  const placedNow = marks.length === all.length ? marks : NONE;
  pick.current = { marks: placedNow, open: openMark };
  // A remark added, removed or moved changes the marks after a measure, which ends a frame or more after the move that put
  // the pointer where it is. Until then the page places nothing, so the remark under the pointer is read again here.
  React.useEffect(() => {
    const box = boxRef.current;
    const at = pointer.current;
    if (!box || !at || !enabled) return;
    const frame = box.getBoundingClientRect();
    const i = at.words ? markAt(placedNow, at.x - frame.left, at.y - frame.top) : -1;
    setHot((old) => (old === i ? old : i));
  }, [placedNow, enabled, boxRef]);
  const box = boxRef.current;
  const frameWidth = box ? box.getBoundingClientRect().width : 0;
  const editAt = editing !== undefined ? placedNow[editing] : null;
  const viewAt = viewing >= 0 ? placedNow[list.length + viewing] : null;
  // Before the first measure nothing is placed yet, and a list under the text would flash: only a measure says a remark
  // has nowhere to go.
  const measured = placedNow === marks && marks.length > 0;
  const unplacedWaiting = measured ? list.map((r, i) => i).filter((i) => !marks[i]) : [];
  const unplacedSent = measured ? sent.map((r, i) => i).filter((i) => !marks[list.length + i]) : [];
  const editLabels = draft ? { label: `${EDIT_LABEL}${quoteName(draft.quote)}`, fieldLabel: `Change the comment on${quoteName(draft.quote)}`, action: 'Save comment' } : {};

  return h('div', { className: 'anchors' },
    enabled && placedNow.map((m, i) => m && h(MarkKey, {
      key: `mark:${i}:${all[i].quote}`, place: m, sent: i >= list.length, open: i === open, quote: all[i].quote,
      onClick: () => openMark(i),
    })),
    // What a remark says, under its words while the pointer is over them, unless its editor is already open there.
    enabled && hot >= 0 && hot !== open && placedNow[hot] && h(Preview, { ...popoverAt(placedNow[hot], frameWidth), remark: all[hot], sent: hot >= list.length }),
    anchor && iconShown && enabled && !holds && h(AnchorIcon, { anchor, iconRef, onClick: () => openForm(anchor) }),
    enabled && draft && editing === undefined && h(AnchorForm, {
      ...formProps, left: draft.formLeft, top: draft.formTop, width: draft.formWidth,
    }),
    enabled && formProps && editAt && h(AnchorForm, {
      ...formProps, ...editLabels, ...popoverAt(editAt, frameWidth), popover: true,
      onRemove: () => remove(editing),
    }),
    enabled && viewAt && h(SentRemark, { ...popoverAt(viewAt, frameWidth), remark: sent[viewing], onClose: () => setViewing(-1) }),
    enabled && unplacedWaiting.length > 0 && h(AnchorList, {
      list: unplacedWaiting.map((i) => list[i]), away: unplacedWaiting.map((i) => away[i]),
      onRemove: (k) => remove(unplacedWaiting[k]), onEdit: (k) => edit(unplacedWaiting[k]), hold: holds,
      editing: editing !== undefined && !editAt ? unplacedWaiting.indexOf(editing) : undefined,
      form: formProps && editing !== undefined && !editAt ? h(AnchorForm, { ...formProps, ...editLabels, inline: true }) : null,
      head: 'Comments on words the card no longer shows, waiting with the answer',
    }),
    enabled && unplacedSent.length > 0 && h(AnchorList, { list: unplacedSent.map((i) => sent[i]), away: unplacedSent.map((i) => away[list.length + i]), head: 'Comments on words the card no longer shows, sent with the answer' }));
}

/** The key the keyboard reaches a remark by, just past the end of its words. The pointer reads the words themselves, so
 * the key shows only while it has the focus, and a pointer passes through it to the text behind. */
function MarkKey({ place, sent, open, quote, onClick }) {
  const label = `${sent ? 'Read the comment you sent on' : EDIT_LABEL}${quoteName(quote)}`;
  const { last } = place;
  return h('button', {
    type: 'button', className: `mark-key${sent ? ' sent' : ''}`, 'aria-label': label, 'aria-expanded': open,
    style: { left: last.right + 2, top: last.top + (last.bottom - last.top - 22) / 2 },
    onClick,
  }, h(Icon, null));
}

/** What a remark says, shown under its words while the pointer is over them: a read, never a field. */
function Preview({ left, top, width, caret, remark, sent }) {
  return h('div', { className: 'anchor-preview', role: 'tooltip', style: { left, top, maxWidth: width, '--caret': `${caret}px` } },
    sent && h('div', { className: 'anchor-kicker' }, 'Sent with your answer'),
    h('div', { className: 'anchor-text' }, remark.text));
}

/** A sent remark, opened from its words: what the person said, which the answer already carried, so nothing here edits it. */
function SentRemark({ left, top, width, caret, remark, onClose }) {
  const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); onClose(); } };
  return h('div', { className: 'anchor-form popover', role: 'dialog', 'aria-label': `Your comment on${quoteName(remark.quote)}`, style: { left, top, width, '--caret': `${caret}px` }, onKeyDown: key, tabIndex: -1 },
    h('div', { className: 'anchor-kicker' }, 'Sent with your answer'),
    h('div', { className: 'anchor-text' }, remark.text),
    h('div', { className: 'anchor-buttons' }, h('button', { type: 'button', className: 'btn', onClick: onClose }, 'Close')));
}

/** The icon the page offers over a selection: a click opens the form, and the pointer that clicks it never takes the
 * selection away. */
export function AnchorIcon({ anchor, onClick, iconRef }) {
  return h('button', {
    type: 'button', className: 'anchor-icon', 'aria-label': LABEL, title: LABEL, ref: iconRef,
    style: { left: anchor.left, top: anchor.top, width: anchor.size, height: anchor.size },
    onPointerDown: (e) => e.preventDefault(),
    onClick,
  }, h(Icon, null));
}

/** The form under the selection, or in a remark's place in the list: the words it is about, a text box, and its button or
 * Cancel. Escape and Cancel close it without adding the remark, and the text stays with the card, so the next opening of
 * the form over the same words brings it back. `inline` draws it where a remark of the list sits, and `label`,
 * `fieldLabel` and `action` say that it changes that remark rather than adding one. */
export function AnchorForm({ quote, left, top, width, caret, popover = false, onAdd, onClose, onRemove, draft = '', onType, inline = false, label = LABEL, fieldLabel = 'Your comment on the selected text', action = 'Add comment' }) {
  const [text, setText] = React.useState(draft);
  const send = () => { if (text.trim()) onAdd(text); };
  const key = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return; }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
  };
  return h('div', {
    className: inline ? 'anchor-form inline' : popover ? 'anchor-form popover' : 'anchor-form', role: 'dialog', 'aria-label': label, onKeyDown: key,
    style: inline ? undefined : { left, top, width, ...(caret !== undefined ? { '--caret': `${caret}px` } : {}) },
  },
    // A popover hangs under the words it is about, which the card underlines, so it does not quote them again.
    popover ? h('div', { className: 'anchor-kicker' }, 'Your comment, waiting with the answer') : h('div', { className: 'anchor-quote' }, quote),
    h('textarea', {
      className: 'anchor-input', autoFocus: true, rows: 2, maxLength: MAX_REMARK, value: text,
      placeholder: 'What about these words?', 'aria-label': fieldLabel,
      onChange: (e) => { setText(e.target.value); onType?.(e.target.value); }, onKeyDown: key,
    }),
    h('div', { className: 'anchor-buttons' },
      onRemove && h('button', { type: 'button', className: 'btn remove', onClick: onRemove }, 'Remove'),
      h('button', { type: 'button', className: 'btn primary', disabled: !text.trim(), onClick: send }, action),
      h('button', { type: 'button', className: 'btn', onClick: onClose }, 'Cancel')));
}

/** The remarks a card waits with, each under the words it quotes, with Edit and Remove beside each one. A remark whose
 * words the agent revised away says so, and keeps its quote: the agent still reads which words the comment was about. */
export function AnchorList({ list, away = [], onRemove, onEdit, editing, form, hold = false, head }) {
  if (!list.length) return null;
  return h('div', { className: 'anchor-list' },
    h('div', { className: 'anchor-head' }, head ?? `Your ${list.length} comments on the text, waiting with the answer`),
    list.map((r, i) => h('div', { className: 'anchor-item', key: `${i}:${r.quote}` },
      i === editing && form
        ? form
        : [h('div', { className: 'anchor-quote', key: 'quote' }, r.quote),
          h('div', { className: 'anchor-text', key: 'text' }, r.text),
          away[i] && h('div', { className: 'anchor-gone', key: 'gone' }, 'These words are no longer on the card. Your comment keeps the quote, and the agent reads it with the text it was about.')],
      h('div', { className: 'anchor-actions' },
        onEdit && i !== editing && h('button', { type: 'button', className: 'btn small', disabled: hold, 'aria-label': `Edit the comment on${quoteName(r.quote)}`, onClick: () => onEdit(i) }, 'Edit'),
        onRemove && h('button', { type: 'button', className: 'btn small', 'aria-label': `Remove the comment on${quoteName(r.quote)}`, onClick: () => onRemove(i) }, 'Remove')))));
}

/** The comment icon: a speech bubble, the way a document editor shows one. */
function Icon() {
  return h('svg', { viewBox: '0 0 24 24', width: 20, height: 20, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
    h('path', { d: 'M21 15a3 3 0 0 1-3 3H8l-5 4V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3z' }));
}
