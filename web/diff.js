// A file diff as data: which lines and which words changed, from two texts or from a unified patch. web/diff-view.js
// draws it. This module reads no browser globals, so Node loads it too. Every text it returns is the agent's own, and
// whoever draws it draws it as text.

/** What the file diff offers in the settings (web/preferences.js). */
export const DIFF_PREFERENCES = {
  id: 'file-diff',
  preferences: [{ key: 'layout', label: 'Layout of file diffs', default: 'inline', values: [{ id: 'inline', label: 'Inline' }, { id: 'side-by-side', label: 'Side by side' }] }],
};

/** Unchanged lines the page shows around each change. */
export const CONTEXT = 3;
/** A file with more rows than this starts closed. */
export const LARGE_ROWS = 400;
// A pair of lines is one edited line when at least this share of its words is in both.
const ALIKE = 0.3;
const MAX_LINE_CELLS = 4_000_000;
const MAX_WORD_CELLS = 1_000_000;
const MAX_PAIR_CELLS = 900;

/** How `x` becomes `y`, one 'same', 'del' or 'add' for each item in order. Undefined when the lists are too long to
 * compare and share no item that could split them. */
function runs(x, y, cells) {
  let head = 0;
  while (head < x.length && head < y.length && x[head] === y[head]) head++;
  let tail = 0;
  while (tail < x.length - head && tail < y.length - head && x[x.length - 1 - tail] === y[y.length - 1 - tail]) tail++;
  const [a, b] = [x.slice(head, x.length - tail), y.slice(head, y.length - tail)];
  const middle = (a.length + 1) * (b.length + 1) > cells ? splitRuns(a, b, cells) : tableRuns(a, b);
  const same = (n) => new Array(n).fill('same');
  return middle && [...same(head), ...middle, ...same(tail)];
}

/** `runs` from a table of the longest common run, which needs a cell for each pair of items. */
function tableRuns(x, y) {
  const n = x.length;
  const m = y.length;
  const w = m + 1;
  const t = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  const ops = [];
  for (let i = 0, j = 0; i < n || j < m;) {
    if (i < n && j < m && x[i] === y[j]) { ops.push('same'); i++; j++; }
    else if (j >= m || (i < n && t[(i + 1) * w + j] >= t[i * w + j + 1])) { ops.push('del'); i++; }
    else { ops.push('add'); j++; }
  }
  return ops;
}

/** `runs` for lists too long for one table: the items that occur once in each split them into short parts. */
function splitRuns(x, y, cells) {
  const once = (list) => {
    const at = new Map();
    list.forEach((v, i) => at.set(v, at.has(v) ? -1 : i));
    return at;
  };
  const inY = once(y);
  const pairs = [...once(x)].filter(([v, i]) => i >= 0 && (inY.get(v) ?? -1) >= 0).map(([v, i]) => [i, inY.get(v)]);
  // The longest run of those pairs that keeps both orders: tails[k] ends the best run of k + 1 pairs found so far.
  const tails = [];
  const prev = pairs.map(([, j], k) => {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pairs[tails[mid]][1] < j) lo = mid + 1; else hi = mid; }
    tails[lo] = k;
    return lo ? tails[lo - 1] : -1;
  });
  if (!tails.length) return undefined;
  const anchors = [];
  for (let k = tails[tails.length - 1]; k >= 0; k = prev[k]) anchors.push(pairs[k]);
  const ops = [];
  let i = 0;
  let j = 0;
  for (const [a, b] of [...anchors.reverse(), [x.length, y.length]]) {
    const part = runs(x.slice(i, a), y.slice(j, b), cells) ?? [...new Array(a - i).fill('del'), ...new Array(b - j).fill('add')];
    for (const op of part) ops.push(op);
    if (a < x.length) ops.push('same');
    i = a + 1;
    j = b + 1;
  }
  return ops;
}

const wordsOf = (line) => line.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? [];
const isWord = (w) => /[\p{L}\p{N}_]/u.test(w);

/** One edited line as parts in reading order, [kind, text], each removed run before the run that replaced it. Null when
 * the line is too long to compare. */
export function wordParts(before, after) {
  const x = wordsOf(before);
  const y = wordsOf(after);
  const ops = runs(x, y, MAX_WORD_CELLS);
  if (!ops) return null;
  // Changes with only spaces or a punctuation mark between them read as one change, so a rewritten phrase is not chopped.
  const groups = [];
  let i = 0;
  let j = 0;
  for (const op of ops) {
    const same = op === 'same';
    let g = groups[groups.length - 1];
    if (!g || g.same !== same) groups.push(g = { same, del: '', add: '' });
    if (op !== 'add') g.del += x[i++];
    if (op !== 'del') g.add += y[j++];
  }
  const merged = [];
  groups.forEach((g, k) => {
    const last = merged[merged.length - 1];
    const bridge = g.same && last && !last.same && k < groups.length - 1 && !isWord(g.del) && g.del.length <= 3;
    if (last && !last.same && (bridge || !g.same)) { last.del += g.del; last.add += g.add; } else merged.push({ ...g });
  });
  const parts = [];
  for (const g of merged) {
    if (g.same) { parts.push(['same', g.del]); continue; }
    // Joined runs may start or end alike, such as the space before both: that text did not change.
    let a = 0;
    while (a < g.del.length && a < g.add.length && g.del[a] === g.add[a] && /\s/.test(g.del[a])) a++;
    let z = 0;
    while (z < g.del.length - a && z < g.add.length - a && g.del[g.del.length - 1 - z] === g.add[g.add.length - 1 - z] && /\s/.test(g.del[g.del.length - 1 - z])) z++;
    if (a) parts.push(['same', g.del.slice(0, a)]);
    if (g.del.length > a + z) parts.push(['del', g.del.slice(a, g.del.length - z)]);
    if (g.add.length > a + z) parts.push(['add', g.add.slice(a, g.add.length - z)]);
    if (z) parts.push(['same', g.del.slice(g.del.length - z)]);
  }
  return parts;
}

/** The share of words two lines have in common, from 0 to 1. */
function likeness(a, b) {
  const x = wordsOf(a).filter(isWord);
  const y = wordsOf(b).filter(isWord);
  if (!x.length || !y.length) return a.trim() && a.trim() === b.trim() ? 1 : 0;
  const count = new Map();
  for (const w of x) count.set(w, (count.get(w) ?? 0) + 1);
  let both = 0;
  for (const w of y) if ((count.get(w) ?? 0) > 0) { both++; count.set(w, count.get(w) - 1); }
  return (2 * both) / (x.length + y.length);
}

/** Rows for a run of removed lines and the added lines after it: a line and its new version become one edited row. */
function pairRun(dels, adds) {
  const n = dels.length;
  const m = adds.length;
  const pairs = [];
  if (n && m && n * m <= MAX_PAIR_CELLS) {
    const like = dels.map((d) => adds.map((a) => { const s = likeness(d.text, a.text); return s >= ALIKE ? s : 0; }));
    const t = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = Math.max(t[i + 1][j], t[i][j + 1], like[i][j] ? like[i][j] + t[i + 1][j + 1] : 0);
    for (let i = 0, j = 0; i < n && j < m;) {
      if (like[i][j] && t[i][j] === like[i][j] + t[i + 1][j + 1]) pairs.push([i++, j++]);
      else if (t[i][j] === t[i + 1][j]) i++;
      else j++;
    }
  } else for (let i = 0; i < Math.min(n, m); i++) if (likeness(dels[i].text, adds[i].text) >= ALIKE) pairs.push([i, i]);
  const rows = [];
  let i = 0;
  let j = 0;
  for (const [a, b] of [...pairs, [n, m]]) {
    while (i < a) rows.push(dels[i++]);
    while (j < b) rows.push(adds[j++]);
    if (a === n) break;
    const parts = wordParts(dels[a].text, adds[b].text);
    if (parts) rows.push({ kind: 'edit', o: dels[a].o, n: adds[b].n, before: dels[a].text, after: adds[b].text, parts });
    else rows.push(dels[a], adds[b]);
    i = a + 1;
    j = b + 1;
  }
  return rows;
}

/** Pair the removed and added lines of a list of rows. */
function paired(rows) {
  const out = [];
  let dels = [];
  let adds = [];
  const flush = () => { out.push(...pairRun(dels, adds)); dels = []; adds = []; };
  for (const r of rows) {
    if (r.kind === 'del') { if (adds.length) flush(); dels.push(r); }
    else if (r.kind === 'add') adds.push(r);
    else { flush(); out.push(r); }
  }
  flush();
  return out;
}

const lines = (text) => { const l = text.split('\n'); if (l[l.length - 1] === '') l.pop(); return l; };
const isBinary = (text) => text.includes('\0');
const counts = (rows) => ({ added: rows.filter((r) => r.kind === 'add').length, removed: rows.filter((r) => r.kind === 'del').length });

/** The unified patch of one file, from its line rows. */
function patchText(path, status, rows) {
  const hunks = [];
  let last = -Infinity;
  rows.forEach((r, i) => {
    if (r.kind === 'same') return;
    if (i - last > CONTEXT * 2) hunks.push([Math.max(0, i - CONTEXT), i]);
    hunks[hunks.length - 1][1] = last = i;
  });
  const out = [`--- ${status === 'added' ? '/dev/null' : `a/${path}`}`, `+++ ${status === 'removed' ? '/dev/null' : `b/${path}`}`];
  for (const [from, to] of hunks) {
    const part = rows.slice(from, to + CONTEXT + 1);
    const side = (skip, key) => {
      const at = part.filter((r) => r.kind !== skip);
      const before = rows.slice(0, from).filter((r) => r.kind !== skip).length;
      return `${at.length ? at[0][key] : before},${at.length}`;
    };
    out.push(`@@ -${side('add', 'o')} +${side('del', 'n')} @@`, ...part.map((r) => `${r.kind === 'same' ? ' ' : r.kind === 'del' ? '-' : '+'}${r.text}`));
  }
  return `${out.join('\n')}\n`;
}

/** Long runs of unchanged rows become one gap that holds them. */
function folded(rows) {
  const keep = new Uint8Array(rows.length);
  rows.forEach((r, i) => { if (r.kind !== 'same') keep.fill(1, Math.max(0, i - CONTEXT), i + CONTEXT + 1); });
  const out = [];
  for (let i = 0; i < rows.length;) {
    if (keep[i]) { out.push(rows[i++]); continue; }
    let j = i;
    while (j < rows.length && !keep[j]) j++;
    // Folding a line or two would save no room.
    if (j - i < 3) out.push(...rows.slice(i, j)); else out.push({ kind: 'gap', count: j - i, rows: rows.slice(i, j) });
    i = j;
  }
  return out;
}

/** One file's diff from its text before and after. */
export function textDiff(path, before, after) {
  const status = before === '' && after !== '' ? 'added' : after === '' && before !== '' ? 'removed' : 'changed';
  const file = { path, status, added: 0, removed: 0, rows: [], copy: '' };
  if (isBinary(before) || isBinary(after)) return { ...file, note: 'Binary file. The page shows no diff for it.' };
  if (before === after) return { ...file, note: 'No changes. Both versions are the same.' };
  const x = lines(before.replace(/\r\n/g, '\n'));
  const y = lines(after.replace(/\r\n/g, '\n'));
  const ops = runs(x, y, MAX_LINE_CELLS) ?? [...x.map(() => 'del'), ...y.map(() => 'add')];
  let i = 0;
  let j = 0;
  const flat = ops.map((kind) => {
    const text = kind === 'add' ? y[j] : x[i];
    return { kind, text, ...(kind === 'add' ? {} : { o: ++i }), ...(kind === 'del' ? {} : { n: ++j }) };
  });
  const n = counts(flat);
  if (!n.added && !n.removed) return { ...file, note: 'Only the line endings changed.' };
  return { ...file, ...n, rows: folded(paired(flat)), copy: patchText(path || 'file', status, flat) };
}

const cleanPath = (p) => { const s = p.replace(/\t.*$/, '').trim().replace(/^"(.*)"$/, '$1'); return s === '/dev/null' ? '' : s.replace(/^[ab]\//, ''); };

/** The files of a unified patch, as git and diff write one. Undefined when the text holds no change it can read. */
export function parsePatch(source) {
  const src = String(source).replace(/\r\n/g, '\n').split('\n');
  const files = [];
  let file = null;
  let hunk = null;
  const start = () => { files.push(file = { path: '', status: 'changed', hunks: [], from: 0 }); hunk = null; return file; };
  const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;
  for (let i = 0; i < src.length; i++) {
    const line = src[i];
    const newFile = /^--- /.test(line) && /^\+\+\+ /.test(src[i + 1] ?? '');
    const inHunk = hunk && (hunk.left[0] > 0 || hunk.left[1] > 0);
    const at = HEADER.exec(line);
    if (/^diff --git /.test(line)) {
      start().from = i;
      const m = /^diff --git "?a\/(.*?)"? "?b\/(.*?)"?$/.exec(line);
      if (m) file.path = m[2];
      file.git = true;
    } else if (newFile && !inHunk) {
      if (!file || !file.git || file.hunks.length) start().from = i;
      const [from, to] = [cleanPath(line.slice(4)), cleanPath(src[++i].slice(4))];
      file.path = to || from;
      if (!from) file.status = 'added';
      if (!to) file.status = 'removed';
      hunk = null;
    } else if (at) {
      if (!file) start().from = i;
      hunk = { o: Number(at[1]), n: Number(at[3]), left: [Number(at[2] ?? 1), Number(at[4] ?? 1)], section: at[5], rows: [] };
      file.hunks.push(hunk);
    } else if (hunk && /^[ +-]/.test(line)) {
      const kind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'same';
      hunk.rows.push({ kind, text: line.slice(1) });
      if (kind !== 'add') hunk.left[0]--;
      if (kind !== 'del') hunk.left[1]--;
    } else if (hunk && line === '' && inHunk && i < src.length - 1) {
      hunk.rows.push({ kind: 'same', text: '' });
      hunk.left[0]--;
      hunk.left[1]--;
    } else if (/^\\ /.test(line)) {
      continue;
    } else if (file && !inHunk) {
      hunk = null;
      if (/^new file mode/.test(line)) file.status = 'added';
      else if (/^deleted file mode/.test(line)) file.status = 'removed';
      else if (/^rename from /.test(line)) { file.status = 'renamed'; file.oldPath = line.slice(12); }
      else if (/^rename to /.test(line)) file.path = line.slice(10);
      else if (/^(Binary files .* differ|GIT binary patch)/.test(line)) file.binary = true;
    }
  }
  if (!files.length) {
    // Lines that start with + and -, with no header, as people write a short diff in a fenced block.
    const body = src[src.length - 1] === '' ? src.slice(0, -1) : src;
    if (!body.some((l) => /^[+-]/.test(l))) return undefined;
    const rows = body.map((l) => ({ kind: l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : 'same', text: /^[ +-]/.test(l) ? l.slice(1) : l }));
    return [{ path: '', status: 'changed', ...counts(rows), rows: paired(rows), copy: String(source), numbers: false }];
  }
  return files.map((f, k) => {
    const copy = `${src.slice(f.from, files[k + 1]?.from ?? src.length).join('\n').replace(/\n+$/, '')}\n`;
    const out = { path: f.path, oldPath: f.oldPath, status: f.status, added: 0, removed: 0, rows: [], copy };
    if (f.binary) return { ...out, note: 'Binary file. The page shows no diff for it.' };
    if (!f.hunks.length) return { ...out, note: f.status === 'renamed' ? 'Renamed. Its text did not change.' : 'No changed lines.' };
    let end = 1;
    for (const u of f.hunks) {
      let { o, n } = u;
      // The patch does not hold these lines, so the gap says how many there are and does not open.
      if (n > end || u.section) out.rows.push({ kind: 'gap', count: Math.max(0, n - end), section: u.section });
      const rows = u.rows.map((r) => ({ ...r, ...(r.kind === 'add' ? {} : { o: o++ }), ...(r.kind === 'del' ? {} : { n: n++ }) }));
      const c = counts(rows);
      out.added += c.added;
      out.removed += c.removed;
      out.rows.push(...paired(rows));
      end = n;
    }
    return out;
  });
}

/** What a file-diff widget draws: its files, or undefined for a patch the page cannot read. A patch wins over two texts. */
export function filesOf({ file = '', before = '', after = '', patch = '' }) {
  if (!patch.trim()) return [textDiff(file, before, after)];
  const files = parsePatch(patch);
  if (files && files.length === 1 && !files[0].path) files[0].path = file;
  return files;
}

/** Whether a path names prose, which reads in the text font and wraps. A diff with no path is prose when it says so. */
export const isProse = (path) => /\.(md|mdx|markdown|txt|text|rst|adoc)$/i.test(path);
