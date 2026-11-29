// Saved templates and widgets, as the person browses them from the top bar: each name, every version with the feedback
// it answers, and the version drawn with sample values beside its source, so a bad one is easy to spot.
import { BASE, api, h } from './env.js';
import { BarDialog, BarIcon, BarIconButton, BodyPreview } from './components.js';
import { agentName } from './queue.js';
import { previewRequest, savedRows } from './saved.js';

const { React } = window.__OpenUI;

const day = (at) => new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const count = (n) => `${n} version${n === 1 ? '' : 's'}`;

/** The button in the top bar, and the dialog that lists every saved template and widget. `startOpen` and `startPick`
 * open it as it is, for a story, since nothing clicks there. */
export function TemplatesLink({ cards = [], presence = {}, startOpen = false, startPick = null }) {
  const [open, setOpen] = React.useState(startOpen);
  const [saved, setSaved] = React.useState(null);
  const [error, setError] = React.useState(null);
  // The template or widget open, by kind and name, and the version the person picked.
  const [picked, setPicked] = React.useState(startPick);
  const [version, setVersion] = React.useState(startPick ? startPick.latest : null);
  const ref = React.useRef(null);
  const load = () => Promise.all([read('templates'), read('widgets')])
    .then(([templates, widgets]) => { setSaved(savedRows(templates, widgets)); setError(null); }, (e) => setError(e.message || 'The list did not load.'));
  React.useEffect(() => {
    if (!open) return;
    if (ref.current && !ref.current.open) ref.current.showModal();
    load();
  }, [open]);
  const close = () => { ref.current?.close(); setOpen(false); setSaved(null); setError(null); setPicked(null); setVersion(null); };
  const show = (kind, name, latest) => { setPicked({ kind, name, latest }); setVersion(latest); };
  const back = () => { setPicked(null); setVersion(null); };
  return h(React.Fragment, null,
    h(BarIconButton, { className: 'templates-open', label: 'Saved templates and widgets', onClick: () => setOpen(true) },
      h(BarIcon, null,
        h('rect', { x: 2.25, y: 2.25, width: 11.5, height: 11.5, rx: 1.75 }),
        h('path', { d: 'M4.75 5.75h6.5 M4.75 8h4.5', strokeLinecap: 'round' }))),
    open && h(BarDialog, {
      dialogRef: ref, className: 'dialog-frame saved-dialog', titleId: 'saved-title',
      title: 'Saved templates and widgets',
      onClose: close,
    },
      error && h('p', { className: 'note warn', role: 'alert' }, error),
      !saved && !error && h('p', { className: 'muted' }, 'Reading the list…'),
      saved && !picked && h(SavedList, { saved, cards, presence, onOpen: show }),
      saved && picked && h(SavedDetail, { picked, version, cards, presence, onVersion: setVersion }),
      h('div', { className: 'qr-actions' },
        picked && h('button', { type: 'button', className: 'btn saved-back', onClick: back }, 'All templates and widgets'),
        h('button', { type: 'button', className: 'btn primary', onClick: close }, 'Close'))));
}

/** Every saved name, one section for templates and one for widgets, the newest save first in each. */
function SavedList({ saved, cards, presence, onOpen }) {
  const section = (kind, title, rows, empty) => h('section', { className: 'saved-section', 'aria-label': title },
    h('h3', null, `${title} (${rows.length})`),
    rows.length
      ? h('ul', { className: 'saved-rows' }, rows.map((r) => h('li', { key: `${r.kind}:${r.name}` },
        h('button', { type: 'button', className: 'saved-row', onClick: () => onOpen(r.kind, r.name, r.version) },
          h('span', { className: 'saved-name' }, r.name),
          h('span', { className: 'saved-facts' },
            `v${r.version}`,
            r.versions > 1 && ` · ${count(r.versions)}`,
            ` · ${r.agent ? agentName(r.agent, cards, presence) : 'an agent not recorded'}`,
            ` · ${day(r.at)}`),
          h('span', { className: 'saved-kind', 'aria-hidden': 'true' }, kind === 'template' ? 'Template' : 'Widget')))))
      : h('p', { className: 'muted' }, empty));
  return h(React.Fragment, null,
    h('p', null, 'Each template and widget an agent saved, newest first, with the version and the agent that saved it. Open one to see it drawn with sample values, beside its source, and the note on each version.'),
    section('template', 'Templates', saved.templates, 'No agent has saved a template in this inbox yet.'),
    section('widget', 'Widgets', saved.widgets, 'No agent has saved a widget in this inbox yet. The inbox\'s own widgets, such as mermaid, are built in and are not listed.'));
}

/** One saved name: its versions, the note each answers, and the chosen version drawn beside its source. */
function SavedDetail({ picked, version, cards, presence, onVersion }) {
  const [shown, setShown] = React.useState(null);
  const [error, setError] = React.useState(null);
  // The whole name, with every version, as the list read it: opening it again reads the list.
  const [full, setFull] = React.useState(null);
  const at = full ? full.versions.find((v) => v.version === version) : null;
  React.useEffect(() => {
    let live = true;
    setFull(null);
    setError(null);
    read(picked.kind === 'template' ? 'templates' : 'widgets', picked.name)
      .then((t) => { if (live) setFull(t); }, (e) => { if (live) setError(e.message || 'That version did not load.'); });
    return () => { live = false; };
  }, [picked.kind, picked.name]);
  // The preview asks the inbox for the body it would store, which fills the template or places the widget, and stores nothing.
  React.useEffect(() => {
    if (!at) return undefined;
    let live = true;
    setShown(null);
    setError(null);
    api(`${BASE}v1/preview`, previewRequest(picked.kind, picked.name, at.version, at.source))
      .then((r) => (r.ok ? r.json() : bodyError(r)))
      .then((d) => { if (live) setShown(typeof d.body === 'string' ? d.body : null); }, (e) => { if (live) setError(e.message || 'The preview did not load.'); });
    return () => { live = false; };
  }, [picked.kind, picked.name, at && at.version]);
  return h(React.Fragment, null,
    h('h3', { className: 'saved-detail-title' }, `${picked.kind === 'template' ? 'Template' : 'Widget'} ${picked.name}`),
    error && h('p', { className: 'note warn', role: 'alert' }, error),
    !full && !error && h('p', { className: 'muted' }, 'Reading this one…'),
    full && h(React.Fragment, null,
      h('div', { className: 'saved-picker', role: 'group', 'aria-label': 'Versions' },
        full.versions.map((v) => h('button', {
          key: v.version, type: 'button', className: `saved-version${v.version === version ? ' on' : ''}`,
          'aria-pressed': v.version === version, onClick: () => onVersion(v.version),
        }, `v${v.version}`)),
        h('span', { className: 'saved-facts' }, `${count(full.versions.length)} · newest v${full.versions.at(-1).version}`)),
      at && h(React.Fragment, null,
        h('p', { className: 'saved-note' },
          h('strong', null, `v${at.version}`),
          ` saved ${day(at.at)} by ${at.agent ? agentName(at.agent, cards, presence) : 'an agent this inbox did not record'}.`,
          at.feedback ? ` It answers: ${at.feedback}` : ' No note was given with it.'),
        at.when && h('p', { className: 'saved-note' }, h('strong', null, 'When to place it: '), at.when),
        at.response && h('p', { className: 'saved-note' }, h('strong', null, 'What the answer gives back: '), at.response),
        h('div', { className: 'saved-grid' },
          h('div', { className: 'saved-pane' },
            h('h4', null, 'Drawn with sample values'),
            shown === null ? (!error && h('p', { className: 'muted' }, 'Filling it…')) : h(BodyPreview, { key: `${picked.name}:${at.version}`, body: shown })),
          h('div', { className: 'saved-pane' },
            h('h4', null, 'Source'),
            h('pre', { className: 'saved-source' }, h('code', null, at.source)))))),
    picked.kind === 'widget' && h('p', { className: 'note' }, 'A widget gets its values when it is placed, and a preview fills each placeholder with its own name.'));
}

const read = (kind, name) => fetch(`${BASE}v1/${kind}${name ? `/${encodeURIComponent(name)}` : ''}`)
  .then((r) => (r.ok ? r.json() : bodyError(r)));
const bodyError = (r) => r.json().then(
  (d) => Promise.reject(new Error(d.error || `The inbox answered ${r.status}.`)),
  () => Promise.reject(new Error(`The inbox answered ${r.status}.`)));
