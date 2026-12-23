// Draws a file diff: a removed word is struck and red, an added one underlined and green, inside the line they changed.
// Every text is a React text child, so nothing in a diff runs. web/diff.js finds the changes. Copy and Wrap lines are
// the page's own (web/copy.js, web/wrap.js): each file is a code block to both.
import { LARGE_ROWS, filesOf, isProse } from './diff.js';
import { h, store } from './env.js';
import { WIDGET_PREFERENCES, copyButton } from './markdown.js';
import { onPreference, preferenceValue } from './preferences.js';

const { React } = window.__OpenUI;
const LAYOUT = WIDGET_PREFERENCES.find((p) => p.name === 'pref:file-diff:layout');
/** Narrower than this, two columns leave too few words on a line, so the page draws one. */
const SIDES_MIN = 620;
// The layout the person picked for one file, by the diff and the file's place in it. It lasts as long as the page.
const picks = new Map();
const STATUS = { added: 'New file', removed: 'Deleted', renamed: 'Renamed' };

const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
const TAG = { del: 'del', add: 'ins' };
const words = (parts, side) => parts.filter(([k]) => !side || k === 'same' || k === side).map(([k, text], i) => (k === 'same' ? text : h(TAG[k], { key: i }, text)));

/** One line. The numbers and the sign are generated content, so a selection, a comment's quote and Copy hold only the text. */
function Row({ kind, gutter, at, column, children }) {
  return h('span', { className: `diff-row ${kind}`, 'data-gutter': gutter, ...(at ? { style: { gridRow: at, gridColumn: column } } : {}) }, h('span', { className: 'diff-text' }, children, '\n'));
}

function Gap({ row, onOpen, at }) {
  const label = [row.count ? plural(row.count, 'unchanged line') : '', row.section].filter(Boolean).join(' · ');
  const style = at ? { style: { gridRow: at } } : {};
  return row.rows
    ? h('button', { type: 'button', className: 'diff-gap', title: 'Show these lines', onClick: onOpen, ...style }, `⋯ ${label}`)
    : h('span', { className: 'diff-gap', ...style }, `⋯ ${label}`);
}

function Inline({ rows, open, numbers, width }) {
  const num = (v) => String(v ?? '').padStart(width);
  const gutter = (r, sign) => (numbers ? `${num(r.o)} ${num(r.n)} ${sign}` : sign);
  return rows.map((r, i) => {
    if (r.kind === 'gap') return h(Gap, { key: i, row: r, onOpen: () => open(r) });
    if (r.kind === 'edit') return h(Row, { key: i, kind: 'edit', gutter: gutter(r, '±') }, words(r.parts));
    return h(Row, { key: i, kind: r.kind, gutter: gutter(r, r.kind === 'del' ? '−' : r.kind === 'add' ? '+' : ' ') }, r.text);
  });
}

/** Two columns. The whole left column comes first in the document, so a drag down one side selects that side alone. */
function Sides({ rows, open, numbers, width }) {
  const left = [];
  const right = [];
  const cell = (side, kind, at, n, sign, text) => side.push(h(Row, { key: `${side === left ? 'l' : 'r'}${at}`, kind, at, column: side === left ? 1 : 2, gutter: numbers ? `${String(n ?? '').padStart(width)} ${sign}` : sign }, text));
  let at = 0;
  for (let i = 0; i < rows.length;) {
    const r = rows[i];
    if (r.kind === 'gap') { at++; left.push(h(Gap, { key: `g${at}`, row: r, at, onOpen: () => open(r) })); i++; continue; }
    if (r.kind === 'same') { at++; cell(left, 'same', at, r.o, ' ', r.text); cell(right, 'same', at, r.n, ' ', r.text); i++; continue; }
    if (r.kind === 'edit') { at++; cell(left, 'del part', at, r.o, '−', words(r.parts, 'del')); cell(right, 'add part', at, r.n, '+', words(r.parts, 'add')); i++; continue; }
    // Lines with no counterpart stand beside each other from the same row, and the shorter side ends in blank cells.
    const dels = [];
    const adds = [];
    while (rows[i]?.kind === 'del') dels.push(rows[i++]);
    while (rows[i]?.kind === 'add') adds.push(rows[i++]);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
      at++;
      const blank = (column) => h('span', { key: `${column}v${at}`, className: 'diff-void', 'aria-hidden': true, style: { gridRow: at, gridColumn: column } });
      if (dels[k]) cell(left, 'del', at, dels[k].o, '−', dels[k].text); else left.push(blank(1));
      if (adds[k]) cell(right, 'add', at, adds[k].n, '+', adds[k].text); else right.push(blank(2));
    }
  }
  return [...left, ...right];
}

function FileDiff({ file, wide, id }) {
  // The setting opens every diff. The switch changes this file alone, and nothing stores that choice.
  const setting = React.useSyncExternalStore(onPreference, () => preferenceValue(store, LAYOUT));
  const [picked, setPicked] = React.useState(() => picks.get(id) ?? null);
  const pick = (v) => { picks.set(id, v); setPicked(v); };
  const layout = picked ?? setting;
  const sides = wide && layout === 'side-by-side';
  // One switch: a click anywhere on it goes to the other layout, and the underline slides there.
  const toggle = wide && file.rows.length
    ? h('button', { type: 'button', role: 'switch', className: 'diff-layout', 'aria-checked': sides, 'aria-label': `Side by side, ${file.path || 'this diff'}`, onClick: () => pick(sides ? 'inline' : 'side-by-side') },
      LAYOUT.values.map((v) => h('span', { key: v.id, 'data-on': layout === v.id ? '' : undefined }, v.label)))
    : null;
  const rowCount = file.rows.length;
  const large = rowCount > LARGE_ROWS;
  const [shown, setShown] = React.useState(!large);
  const [opened, setOpened] = React.useState(() => new Set());
  const rows = React.useMemo(() => file.rows.flatMap((r) => (r.kind === 'gap' && opened.has(r) ? r.rows : [r])), [file, opened]);
  const width = React.useMemo(() => String(file.rows.reduce((n, r) => Math.max(n, r.o ?? 0, r.n ?? 0, ...(r.rows ? [r.rows[r.rows.length - 1].o, r.rows[r.rows.length - 1].n] : [])), 0)).length, [file]);
  const cut = file.path.lastIndexOf('/') + 1;
  const draw = { rows, width, numbers: file.numbers !== false, open: (r) => setOpened((s) => new Set(s).add(r)) };
  const name = file.path || 'this diff';
  return h('div', { className: 'code-block diff-file', 'data-prose': isProse(file.path) ? '' : undefined, 'data-wraps': !file.path || sides || isProse(file.path) ? '' : undefined, 'data-sides': sides ? '' : undefined, ref: (el) => { if (el) el.copyText = file.copy; } },
    h('div', { className: 'diff-head' },
      h('button', { type: 'button', className: 'diff-fold', 'aria-expanded': shown, 'aria-label': `${shown ? 'Hide' : 'Show'} ${name}`, title: shown ? 'Hide the lines' : 'Show the lines', onClick: () => setShown(!shown) },
        h('svg', { viewBox: '0 0 24 24', 'aria-hidden': true }, h('path', { d: 'm9 18 6-6-6-6' }))),
      h('span', { className: 'diff-path' }, file.oldPath ? h('span', { className: 'diff-dir' }, `${file.oldPath} → `) : null, h('span', { className: 'diff-dir' }, file.path.slice(0, cut)), file.path.slice(cut) || h('span', { className: 'diff-dir' }, 'Diff')),
      STATUS[file.status] ? h('span', { className: 'diff-status' }, STATUS[file.status]) : null,
      file.added || file.removed ? h('span', { className: 'diff-counts', title: `${plural(file.added, 'line')} added, ${plural(file.removed, 'line')} removed` }, h('span', { className: 'plus' }, `+${file.added}`), ' ', h('span', { className: 'minus' }, `−${file.removed}`)) : null,
      toggle),
    file.copy ? copyButton(h) : null,
    file.note ? h('p', { className: 'diff-note' }, file.note)
      : shown ? h('pre', null, h('code', { className: 'diff-code' }, h(sides ? Sides : Inline, draw)))
        : large ? h('p', { className: 'diff-note' }, `Large diff, ${plural(rowCount, 'row')}. `, h('button', { type: 'button', className: 'diff-show', onClick: () => setShown(true) }, 'Show it')) : null);
}

function Drawn({ files, id }) {
  const box = React.useRef(null);
  const [wide, setWide] = React.useState(true);
  React.useLayoutEffect(() => {
    const measure = () => { const w = box.current?.clientWidth; if (w) setWide(w >= SIDES_MIN); };
    measure();
    const size = new ResizeObserver(measure);
    size.observe(box.current);
    return () => size.disconnect();
  }, []);
  const total = (k) => files.reduce((n, f) => n + f[k], 0);
  return h('div', { className: 'diff', ref: box },
    files.length > 1 ? h('div', { className: 'diff-bar' }, h('span', null, plural(files.length, 'file')), h('span', { className: 'diff-counts' }, h('span', { className: 'plus' }, `+${total('added')}`), ' ', h('span', { className: 'minus' }, `−${total('removed')}`))) : null,
    files.map((f, i) => h(FileDiff, { key: i, file: f, wide, id: `${id}:${i}` })));
}

/** A diff from a file's two texts, or from a unified patch. New text makes a new diff, so no line of an old one stays open. */
export function Diff({ file = '', before = '', after = '', patch = '' }) {
  const files = React.useMemo(() => filesOf({ file, before, after, patch }), [file, before, after, patch]);
  if (!files) return h('div', { className: 'diff' }, h('p', { className: 'diff-note' }, 'The page cannot read this as a patch, so it shows the text.'), h('div', { className: 'code-block' }, copyButton(h), h('pre', null, h('code', null, patch))));
  const id = JSON.stringify([file, before, after, patch]);
  return h(Drawn, { key: id, files, id });
}
