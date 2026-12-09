// A comment anchored to the text it is about. The page shows a small comment icon at the end of a selection; a click opens
// a short form under it, and the remark then waits on the card with the text it quotes, until the answer carries both to
// the agent. The page only reads the selection and never cancels a pointer event: on a phone the browser's own selection
// handles stay in charge, and the icon sits below them, so a thumb never fights a handle.
import { h, store } from './env.js';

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

/** The remarks this device keeps for a card and has not sent: each one a quote and what the person said about it. */
export function readRemarks(id) {
  const list = store.get(remarksKey(id));
  if (!Array.isArray(list)) return [];
  return list.filter((r) => r && typeof r.quote === 'string' && typeof r.text === 'string' && r.quote && r.text)
    .map((r) => ({ quote: r.quote, text: r.text }));
}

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
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 || r.height > 0);
  const last = rects[rects.length - 1] || range.getBoundingClientRect();
  const frame = box.getBoundingClientRect();
  const size = coarse() ? 44 : 32;
  // Below the last line, far enough on a touch screen that the handles the browser draws there keep their own space.
  const gap = coarse() ? 34 : 14;
  const width = Math.min(360, frame.width - 8);
  return {
    quote,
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
/** The width of the column at the card's right edge where each remark's icon sits, beside the line its words end on. */
export const GUTTER = 30;
/** The block that wraps a line of text: two text nodes in different blocks have a line break between them, which a
 * selection reads as whitespace, and two nodes in one block, such as the words around a code span, have none. */
const BLOCK = 'p, li, td, th, h1, h2, h3, h4, h5, h6, pre, blockquote, .card-title, .card-text, .recommendation, .card-body, .body-source';

/** The words of `quote` where the card draws them now, as a Range over their first appearance, or undefined when the card
 * no longer says them. Whitespace counts as one space, as it does in the quote. */
export function rangeOf(box, quote) {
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
  const start = text.indexOf(quote);
  if (start < 0 || !quote) return undefined;
  const [sn, so] = at[start];
  const [en, eo] = at[start + quote.length - 1];
  const range = document.createRange();
  range.setStart(sn, so);
  range.setEnd(en, eo + 1);
  return range;
}

/** Where a remark's words are drawn, measured against the card: the icon's place in the gutter beside their last line, and
 * the line under which its editor opens. */
function placeOf(box, range) {
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  if (!rects.length) return undefined;
  const last = rects[rects.length - 1];
  const frame = box.getBoundingClientRect();
  return {
    rects: rects.map((r) => ({ left: r.left - frame.left, top: r.top - frame.top, right: r.right - frame.left, bottom: r.bottom - frame.top })),
    top: last.top - frame.top + (last.height - (coarse() ? 32 : 24)) / 2,
    left: frame.width - (coarse() ? 36 : GUTTER),
    lineBottom: last.bottom - frame.top,
    lineLeft: last.left - frame.left,
  };
}

/** The editor's box under a remark's last line. It hangs from the gutter icon at the right edge, so it sits beside the
 * words rather than over the rest of the card, and on a phone it takes the card's width under the line. */
function popoverAt(place, frameWidth) {
  const width = Math.min(380, frameWidth - 16);
  const left = Math.max(8, frameWidth - width - 8);
  // The caret points up at the icon's middle.
  const half = coarse() ? 16 : 12;
  return { left, top: place.lineBottom + 10, width, caret: clamp(place.left + half - left - 5, 12, width - 22) };
}

/** The ranges the page draws as remarks, by kind. A browser without the Highlight API draws no underline, and the icons
 * still mark each remark. */
function paint(waiting, sent, on) {
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight !== 'function') return;
  const set = (name, ranges) => { if (ranges.length) CSS.highlights.set(name, new Highlight(...ranges)); else CSS.highlights.delete(name); };
  set(MARK, waiting);
  set(MARK_SENT, sent);
  set(MARK_ON, on);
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
          const range = rangeOf(box, r.quote);
          const place = range && placeOf(box, range);
          return place ? { range, ...place } : null;
        });
        // Two remarks whose words end on one line would draw one icon over the other, so the later one steps down.
        const order = next.map((m, i) => i).filter((i) => next[i]).sort((a, b) => next[a].top - next[b].top);
        for (let k = 1; k < order.length; k++) {
          const before = next[order[k - 1]];
          const m = next[order[k]];
          if (m.top < before.top + 26) next[order[k]] = { ...m, top: before.top + 26 };
        }
        setMarks((old) => (JSON.stringify(old.map((m) => m && [m.top, m.lineBottom, m.left, m.rects])) === JSON.stringify(next.map((m) => m && [m.top, m.lineBottom, m.left, m.rects])) && old.length === next.length && old.every((m, i) => (m === null) === (next[i] === null)) ? old : next));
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

  // The card makes room at its right edge for the icons while any remark is drawn on it.
  const placed = marks.some(Boolean);
  React.useEffect(() => {
    const box = boxRef.current;
    if (!box) return undefined;
    box.classList.toggle('has-remarks', placed);
    return () => box.classList.remove('has-remarks');
  }, [boxRef, placed]);

  // The underline under every remark's words, and the stronger mark under the one the person points at or has open.
  const open = draft && draft.edit !== undefined ? draft.edit : viewing >= 0 ? list.length + viewing : -1;
  React.useEffect(() => {
    const at = (i) => marks[i]?.range;
    const waiting = list.map((_, i) => at(i)).filter(Boolean);
    const gone = sent.map((_, i) => at(list.length + i)).filter(Boolean);
    const on = [hot, open].filter((i) => i >= 0).map(at).filter(Boolean);
    paint(waiting, gone, on);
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

  // A click on a remark's underlined words opens it, as its icon does. A click that ends a drag has made a selection, which
  // offers a new remark instead.
  const pick = React.useRef(null);
  React.useEffect(() => {
    const box = boxRef.current;
    if (!box || !enabled) return undefined;
    const clicked = (e) => {
      if (!(e.target instanceof Element) || e.target.closest('.anchors, a, button, input, textarea, select')) return;
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed) return;
      const frame = box.getBoundingClientRect();
      const x = e.clientX - frame.left;
      const y = e.clientY - frame.top;
      const i = pick.current?.marks.findIndex((m) => m && m.rects.some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom));
      if (i !== undefined && i >= 0) pick.current.open(i);
    };
    box.addEventListener('click', clicked);
    return () => box.removeEventListener('click', clicked);
  }, [boxRef, enabled]);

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
      ? [...list, { quote: draft.quote, text: words }]
      : list.map((r, j) => (j === draft.edit ? { quote: r.quote, text: words } : r));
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

  // A remark whose words are drawn on the card opens there, from its icon or its words. One the page cannot place, such as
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
  pick.current = { marks, open: openMark };
  const box = boxRef.current;
  const frameWidth = box ? box.getBoundingClientRect().width : 0;
  const editAt = editing !== undefined ? marks[editing] : null;
  const viewAt = viewing >= 0 ? marks[list.length + viewing] : null;
  const unplacedWaiting = list.map((r, i) => i).filter((i) => !marks[i]);
  const unplacedSent = sent.map((r, i) => i).filter((i) => !marks[list.length + i]);
  const editLabels = draft ? { label: `${EDIT_LABEL}${quoteName(draft.quote)}`, fieldLabel: `Change the comment on${quoteName(draft.quote)}`, action: 'Save comment' } : {};
  const count = (n, kind) => (n === 1 ? `1 comment on the text ${kind}` : `${n} comments on the text ${kind}`);

  return h('div', { className: 'anchors' },
    enabled && marks.map((m, i) => m && h(MarkIcon, {
      key: `mark:${i}:${all[i].quote}`, place: m, sent: i >= list.length, open: i === open, quote: all[i].quote,
      onClick: () => openMark(i), onHover: (on) => setHot(on ? i : -1),
    })),
    anchor && iconShown && enabled && !holds && h(AnchorIcon, { anchor, iconRef, onClick: () => openForm(anchor) }),
    enabled && draft && editing === undefined && h(AnchorForm, {
      ...formProps, left: draft.formLeft, top: draft.formTop, width: draft.formWidth,
    }),
    enabled && formProps && editAt && h(AnchorForm, {
      ...formProps, ...editLabels, ...popoverAt(editAt, frameWidth), popover: true,
      onRemove: () => remove(editing),
    }),
    enabled && viewAt && h(SentRemark, { ...popoverAt(viewAt, frameWidth), remark: sent[viewing], onClose: () => setViewing(-1) }),
    enabled && (list.length > 0 || sent.length > 0) && h('div', { className: 'anchor-count' },
      [list.length && count(list.length, 'will go with your answer'), sent.length && count(sent.length, 'went with your answer')].filter(Boolean).join('. '),
      placed ? '. Click an underline or its icon to read one.' : '.'),
    enabled && unplacedWaiting.length > 0 && h(AnchorList, {
      list: unplacedWaiting.map((i) => list[i]), away: unplacedWaiting.map((i) => away[i]),
      onRemove: (k) => remove(unplacedWaiting[k]), onEdit: (k) => edit(unplacedWaiting[k]), hold: holds,
      editing: editing !== undefined && !editAt ? unplacedWaiting.indexOf(editing) : undefined,
      form: formProps && editing !== undefined && !editAt ? h(AnchorForm, { ...formProps, ...editLabels, inline: true }) : null,
      head: 'Comments on words the card no longer shows, waiting with the answer',
    }),
    enabled && unplacedSent.length > 0 && h(AnchorList, { list: unplacedSent.map((i) => sent[i]), away: unplacedSent.map((i) => away[list.length + i]), head: 'Comments on words the card no longer shows, sent with the answer' }));
}

/** The icon beside the line where a remark's words end. It sits in the card's right margin, so it never covers a word. */
function MarkIcon({ place, sent, open, quote, onClick, onHover }) {
  const label = `${sent ? 'Read the comment you sent on' : 'Edit your comment on'}${quoteName(quote)}`;
  return h('button', {
    type: 'button', className: `mark-icon${sent ? ' sent' : ''}${open ? ' open' : ''}`, 'aria-label': label, title: label, 'aria-expanded': open,
    style: { left: place.left, top: place.top },
    onPointerDown: (e) => e.preventDefault(),
    onMouseEnter: () => onHover(true), onMouseLeave: () => onHover(false),
    onClick,
  }, h(Icon, null));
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
