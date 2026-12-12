// The inbox's own parts of the open card's header: the triage mark, the change mark, and the presence pill. A card's
// content below the header holds only what its agent wrote, so what the inbox knows about the card opens from here.
import { BarDialog, Changes, TriagePushback } from './components.js';
import { h } from './env.js';
import { triageState } from './queue.js';

const { React } = window.__OpenUI;

/** A dialog a mark opens. Escape, its Close button and a click on the backdrop close it, and focus returns to the mark. */
function MarkDialog({ title, opener, onClosed, children }) {
  const ref = React.useRef(null);
  React.useEffect(() => { if (ref.current && !ref.current.open) ref.current.showModal(); }, []);
  const close = () => {
    if (ref.current?.open) ref.current.close();
    onClosed();
    opener.current?.focus();
  };
  return h(BarDialog, { dialogRef: ref, className: 'dialog-frame mark-dialog', titleId: 'mark-title', title, onClose: close },
    children,
    h('div', { className: 'qr-actions' }, h('button', { type: 'button', className: 'btn', onClick: close }, 'Close')));
}

const CHANGE_ICON = ['M12 3v10', 'M7 8h10', 'M7 19h10'];

/**
 * The triage mark, and after it, on a card with an earlier version, the change mark. `card` is the card on screen, with
 * its history and pushback, and `loaded` the full card the pane fetched, whose triage record the mark reads.
 */
export function CardMarks({ card, loaded }) {
  const [open, setOpen] = React.useState('');
  const opener = React.useRef(null);
  const [tone, why] = triageState(loaded);
  const pushbacks = (card.pushback || []).length;
  const before = (card.history || []).at(-1);
  const changed = before && `What changed from version ${before.version} to version ${card.version}`;
  const openFrom = (name) => (e) => { opener.current = e.currentTarget; setOpen(name); };
  const closed = () => setOpen('');
  return h(React.Fragment, null,
    h('button', {
      type: 'button', className: 'triage-mark', title: `${why}\nClick to open the triage history`, 'aria-haspopup': 'dialog',
      'aria-label': `Triage history${pushbacks ? `, ${pushbacks} pushback${pushbacks === 1 ? '' : 's'}` : ''}. ${why}`,
      onClick: openFrom('triage'),
    },
      // The tone is namespaced: a bare `done` picked up the app's own `.done` panel rule and its 24px padding.
      h('span', { className: `triage-dot tone-${tone}`, 'aria-hidden': 'true' }),
      pushbacks > 0 && h('span', { className: 'mark-count', 'aria-hidden': 'true' }, pushbacks)),
    changed && h('button', { type: 'button', className: 'icon-btn changes-mark', 'data-tip': changed, 'aria-label': changed, 'aria-haspopup': 'dialog', onClick: openFrom('changes') },
      h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, CHANGE_ICON.map((d) => h('path', { key: d, d })))),
    open === 'triage' && h(MarkDialog, { title: 'Triage history', opener, onClosed: closed },
      h('p', { className: 'muted' }, why),
      pushbacks > 0 ? h(TriagePushback, { card }) : h('p', null, 'Triage has not pushed back on this card.')),
    open === 'changes' && h(MarkDialog, { title: 'What changed', opener, onClosed: closed },
      h(Changes, { card })));
}

/**
 * The presence pill as a short label, from `presenceOf` in queue.js words it: `[tone, sentence]`. The sentence is the pill's
 * tooltip, and a click or a tap shows it under the row, since a phone has no hover. A sentence with no short label
 * before a colon stays whole in the pill.
 */
export function PresencePill({ pres }) {
  const [whole, setWhole] = React.useState(false);
  const [tone, sentence] = pres;
  // A consultation's sentence has no short label before a colon, so the page gives it one.
  const label = tone === 'consult' ? 'In consultation' : sentence.split(':')[0];
  if (label === sentence) return h('span', { className: `pill small ${tone}` }, sentence);
  return h(React.Fragment, null,
    h('button', { type: 'button', className: `pill small presence-pill ${tone}`, title: sentence, 'aria-expanded': whole, onClick: () => setWhole(!whole) }, label),
    whole && h('span', { className: 'presence-why' }, sentence));
}
