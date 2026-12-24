// A remark on words inside an HTML card's frame. The page cannot read the frame, so the frame's script reports the selected
// text (web/frame-selection.js), and that is all the frame does: it fills the quote. The button, the form, the list and
// the drafts are the page's, outside the frame, and only a click on the button opens the form.
import { h } from './env.js';
import { cutQuote } from './answers.js';
import { readSelection } from './frame-selection.js';
import { AnchorForm, AnchorList, NONE, clearHtmlDraft, editLabels, isOnHtml, readHtmlDraft, readRemarks, writeHtmlDraft, writeRemarks } from './remarks.js';

const { React } = window.__OpenUI;

const LABEL = 'Comment on the HTML page';
/** What each remark says about its place, since the page can't find the words again. */
const PLACE = 'Quoted from the HTML page. The inbox cannot look inside that page, so it cannot show the place.';

/** Everything the quote holds, for the person to read before they comment on it: the form's box scrolls. */
const wholeQuote = (r) => (r.quoteEnd ? `${r.quote}\n[… ${r.omitted.toLocaleString('en-US')} characters …]\n${r.quoteEnd}` : r.quote);

/** The frame of an HTML card, the button on its edge, and the remarks under it. `sent` holds the remarks of the answer the
 * card already has, `resetAt` changes when an answer is sent, and `enabled` is false for a card that takes no remark. `shown` says whether the frame
 * is on the page: web/frame-focus.js takes it away and keeps the person's keys in the form, as in any field of the page. */
export function HtmlRemarks({ card, frameRef, nonce, shown, enabled, resetAt = 0, sent = NONE, children }) {
  const read = () => readRemarks(card.id).filter(isOnHtml);
  const [list, setList] = React.useState(read);
  const [quote, setQuote] = React.useState('');
  // The open form: the quote as it read at the click, or the remark of the list it changes, as `edit`.
  const [draft, setDraft] = React.useState(null);
  const [text, setText] = React.useState('');
  const editing = draft?.edit;
  const holds = !!draft && (editing !== undefined ? text.trim() !== list[editing]?.text : !!text.trim());

  const open = enabled && !!draft;
  // An answer takes the waiting remarks, also one sent from another tab. The words of an edit in progress then stay in the
  // form, as a new comment on the same quote.
  React.useEffect(() => {
    const next = read();
    setList(next);
    if (editing !== undefined && !next[editing]) setDraft(holds ? { anchor: draft.anchor, text } : null);
  }, [card.id, resetAt]);

  // The button quotes the selection as it is now. The open form has its own copy from the click, so nothing the card does
  // changes the words the person comments on.
  React.useEffect(() => {
    if (!enabled) return undefined;
    const listen = (e) => {
      const said = readSelection(e, frameRef.current?.contentWindow, nonce);
      if (said !== undefined) setQuote(said);
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [enabled, nonce, frameRef]);
  // Another copy of the card, or none, has nothing selected. A load of the frame starts one too, as a change of theme does.
  React.useEffect(() => { setQuote(''); }, [nonce, shown]);
  const edge = React.useRef(null);
  React.useEffect(() => {
    const loaded = () => setQuote('');
    const box = edge.current;
    box.addEventListener('load', loaded, true);
    return () => box.removeEventListener('load', loaded, true);
  }, []);

  const buttonRef = React.useRef(null);
  const close = () => { setDraft(null); setText(''); };
  const shut = React.useRef(null);
  // A click elsewhere closes a form that holds nothing, and leaves one with words, as on the card's text.
  shut.current = () => { if (draft && !holds) close(); };
  React.useEffect(() => {
    if (!open) return undefined;
    const down = (e) => { if (!(e.target instanceof Element && e.target.closest('.html-remarks .anchor-form'))) shut.current(); };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [open]);

  const write = (next) => {
    writeRemarks(card.id, [...readRemarks(card.id).filter((r) => !isOnHtml(r)), ...next]);
    setList(next);
  };
  const openForm = () => {
    const anchor = { ...cutQuote(quote), where: { field: 'html' } };
    const kept = readHtmlDraft(card.id, anchor.quote);
    setText(kept);
    setDraft({ anchor, text: kept });
  };
  const edit = (i) => { setText(list[i].text); setDraft({ anchor: list[i], edit: i, text: list[i].text }); };
  const add = (said) => {
    const words = said.trim();
    if (editing !== undefined) write(list.map((r, i) => (i === editing ? { ...r, text: words } : r)));
    else {
      write([...list, { ...draft.anchor, text: words }]);
      clearHtmlDraft(card.id);
    }
    close();
  };
  const remove = (i) => {
    write(list.filter((_, j) => j !== i));
    if (editing === i) close();
    else if (editing > i) setDraft({ ...draft, edit: editing - 1, text });
  };
  const form = open && h(AnchorForm, {
    key: editing === undefined ? 'new' : 'edit', quote: wholeQuote(draft.anchor), draft: draft.text, inline: true, onAdd: add,
    onClose: () => { close(); if (editing === undefined) setTimeout(() => buttonRef.current?.focus(), 0); },
    onType: (v) => { setText(v); if (editing === undefined) writeHtmlDraft(card.id, { quote: draft.anchor.quote, text: v }); },
    ...(editing === undefined ? { label: LABEL } : editLabels(draft.anchor.quote)),
  });
  return h('div', { className: 'html-remarks' },
    h('div', { className: 'html-frame', ref: edge }, children,
      // The bar keeps its room while the frame is away. The frame comes back as the person presses a button below it, and
      // that button must not move under the pointer.
      enabled && h('div', { className: 'html-remark-bar' },
        form && editing === undefined ? form
          : h('button', { type: 'button', ref: buttonRef, className: 'btn html-remark-open', disabled: !quote || open, title: quote ? undefined : 'Select words in the page above first', onClick: openForm }, LABEL))),
    enabled && h(AnchorList, {
      list, head: 'Your comments on the HTML page, waiting with the answer', place: PLACE, onRemove: remove, onEdit: edit, hold: holds,
      editing, form: editing === undefined ? null : form,
    }),
    enabled && h(AnchorList, { list: sent.filter(isOnHtml), head: 'Your comments on the HTML page, sent with the answer', place: PLACE }));
}
