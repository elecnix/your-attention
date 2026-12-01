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
  const holds = !!text.trim();
  const [away, setAway] = React.useState([]);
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

  return h('div', { className: 'anchors' },
    anchor && iconShown && enabled && !holds && h(AnchorIcon, { anchor, iconRef, onClick: () => openForm(anchor) }),
    enabled && draft && editing === undefined && h(AnchorForm, {
      ...formProps, left: draft.formLeft, top: draft.formTop, width: draft.formWidth,
    }),
    enabled && h(AnchorList, {
      list, away, onRemove: remove, onEdit: edit, hold: holds, editing,
      form: enabled && formProps && editing !== undefined ? h(AnchorForm, {
        ...formProps, inline: true, label: `${EDIT_LABEL}${quoteName(draft.quote)}`,
        fieldLabel: `Change the comment on${quoteName(draft.quote)}`, action: 'Save comment',
      }) : null,
      head: list.length === 1 ? 'Your comment on the text, waiting with the answer' : `Your ${list.length} comments on the text, waiting with the answer`,
    }),
    enabled && sent.length > 0 && h(AnchorList, { list: sent, away: away.slice(list.length), head: sent.length === 1 ? 'Your comment on the text, sent with the answer' : `Your ${sent.length} comments on the text, sent with the answer` }));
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
export function AnchorForm({ quote, left, top, width, onAdd, onClose, draft = '', onType, inline = false, label = LABEL, fieldLabel = 'Your comment on the selected text', action = 'Add comment' }) {
  const [text, setText] = React.useState(draft);
  const send = () => { if (text.trim()) onAdd(text); };
  const key = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); return; }
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
  };
  return h('div', {
    className: inline ? 'anchor-form inline' : 'anchor-form', role: 'dialog', 'aria-label': label, onKeyDown: key,
    style: inline ? undefined : { left, top, width },
  },
    h('div', { className: 'anchor-quote' }, quote),
    h('textarea', {
      className: 'anchor-input', autoFocus: true, rows: 2, maxLength: MAX_REMARK, value: text,
      placeholder: 'What about these words?', 'aria-label': fieldLabel,
      onChange: (e) => { setText(e.target.value); onType?.(e.target.value); }, onKeyDown: key,
    }),
    h('div', { className: 'anchor-buttons' },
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
