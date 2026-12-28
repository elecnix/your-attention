// A small Markdown renderer that builds React elements and never sets HTML.
// It covers headings, paragraphs, lists, block quotes, fenced code, tables,
// inline code, bold, italic, links to http, https and mailto addresses, and bare
// http and https addresses. With a cardLink option, [[card-id]] becomes what it returns.
// A file: address on this machine becomes what the fileLink option returns, or code with its path. src/core/file-links.ts
// finds the same addresses, since the inbox serves a file only when its card names it.
// A herdr link, https://herdr.invalid/v1/..., is a session link: the page opens it in herdr.
// With a diff option, a ```diff or ```patch block becomes what it returns.
// With a diagram option, a ```mermaid block becomes what it returns. src/core/diagrams.ts finds the same blocks to check them.
// A fenced block gets a Copy button, which web/copy.js handles, a Wrap lines button from
// web/wrap.js when a line runs past its edge, and colors by its fence's language (web/highlight.js).
import { DIFF_PREFERENCES } from './diff.js';
import { fenceLanguage, highlightCode } from './highlight.js';
import { registry } from './preferences.js';

/** Every preference the page's own renderers declare, which the settings pane draws. */
export const WIDGET_PREFERENCES = registry([DIFF_PREFERENCES]);

export const MERMAID_FENCE = /^```\s*mermaid(\s|$)/i;
export const SESSION_LINK = /^https:\/\/herdr\.invalid\/v1\//;
/** The targets a Markdown link draws as a link, once it has no file path on this machine: an http, https or mailto
 * address. A link to any other target shows only its label, as plain text. */
export const LINK_TARGET = /^(https?:|mailto:)/i;
const URL_TAIL = /[.,;:!?'"*_]+$/;
const WORD_CHAR = /[\p{L}\p{N}]/u;

/** The decoded path of a file: address on this machine, or undefined for another host or an address that is not one. */
function filePath(url) {
  if (!/^file:\/\//.test(url)) return undefined;
  try {
    const u = new URL(url);
    return u.host ? undefined : decodeURIComponent(u.pathname);
  } catch {
    return undefined;
  }
}
/**
 * As in CommonMark, an underscore next to a letter or digit on its outer side never opens or closes emphasis,
 * so MY_SERVICE_API_KEY stays one word, and the text inside must not start or end with a space. Stars have no
 * such rule, so un*frigging*believable keeps its emphasis. A check in code, since some phone browsers lack regex lookbehind.
 */
function underscoreEmphasis(text, at, match) {
  const before = text[at - 1] || '';
  const after = text[at + match.length] || '';
  return !WORD_CHAR.test(before) && !WORD_CHAR.test(after) && !/^\s|\s$/.test(match.slice(1, -1));
}

// Lucide's copy and check icons. The stylesheet shows the check while the button says Copied.
const COPY_ICON = ['M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2z', 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2'];
const CHECK_ICON = ['M20 6 9 17l-5-5'];
const icon = (h, cls, paths) => h('svg', { className: cls, viewBox: '0 0 24 24', 'aria-hidden': 'true' }, paths.map((d) => h('path', { key: d, d })));

/** A block of code with a Copy button at its top right. `preProps` go on the pre, such as a class. With `lang`, the
 * code takes the colors of that language where the page has them, and its text stays the same. */
/** The Copy button of a block, which web/copy.js handles. */
export const copyButton = (h) => h('button', { type: 'button', className: 'copy-button', 'aria-label': 'Copy', title: 'Copy' }, icon(h, 'copy-icon', COPY_ICON), icon(h, 'check-icon', CHECK_ICON));

export function codeBlock(h, text, key, preProps = null, lang = undefined) {
  const colored = highlightCode(h, text, lang);
  return h('div', { key, className: 'code-block' },
    copyButton(h),
    h('pre', preProps, h('code', colored ? { 'data-language': lang } : null, colored ?? text)));
}

function inline(h, text, key, opts = {}) {
  const out = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*|_[^_]+_)|\[\[([\w.:-]+)\]\]|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()[\]]+)|(file:\/\/[^\s<>()[\]`]+)/g;
  let last = 0;
  let m;
  let n = 0;
  while ((m = re.exec(text))) {
    // An underscore pair that is not emphasis stays text, and the scan resumes one character later.
    if (m[3] && m[3][0] === '_' && !underscoreEmphasis(text, m.index, m[3])) { re.lastIndex = m.index + 1; continue; }
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = `${key}.${n++}`;
    // A link's label reads inline Markdown too, as CommonMark reads it, so the path a label sets in code is code. It
    // never takes a link of its own: a label inside a label is no link at all.
    const inlineLabel = (text) => inline(h, text, `${k}.l`, { ...opts, link: (_href, inner) => inner, cardLink: undefined, fileLink: undefined });
    // A session link opens another agent's session in herdr, through the page, so it gets no new tab. A renderer can
    // take a link over, such as the page opening its own card links in place.
    const a = (href, text) => opts.link?.(href, text, k) ?? (SESSION_LINK.test(href)
      ? h('a', { key: k, href, className: 'session-link', title: 'Open this session in herdr' }, inlineLabel(text))
      : h('a', { key: k, href, target: '_blank', rel: 'noopener noreferrer' }, inlineLabel(text)));
    const file = (path, label) => (opts.fileLink ? opts.fileLink(path, label, k) : h('code', { key: k }, path));
    if (m[1]) out.push(h('code', { key: k }, m[1].slice(1, -1)));
    else if (m[2]) out.push(h('strong', { key: k }, inline(h, m[2].slice(2, -2), k, opts)));
    else if (m[3]) out.push(h('em', { key: k }, inline(h, m[3].slice(1, -1), k, opts)));
    else if (m[4]) out.push(opts.cardLink ? opts.cardLink(m[4], k) : m[0]);
    else if (m[5]) {
      // A file: address on this machine is a link when the renderer offers a fileLink, and its path as code when not.
      const path = filePath(m[6]);
      if (path !== undefined) out.push(file(path, m[5]));
      else if (LINK_TARGET.test(m[6])) out.push(a(m[6], m[5]));
      else {
        opts.unlinked?.(m[5], m[6]);
        out.push(m[5]);
      }
    } else if (m[8]) {
      const url = m[8].replace(URL_TAIL, '');
      const path = filePath(url);
      out.push(path !== undefined ? file(path, path) : url);
      re.lastIndex = m.index + url.length;
    } else {
      // A sentence's closing period is not part of the address before it.
      const url = m[7].replace(URL_TAIL, '');
      out.push(a(url, url));
      re.lastIndex = m.index + url.length;
    }
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// With breaks, a line break inside a paragraph stays a line break, as in a chat message.
/** One line of inline Markdown, such as a field label: links, code, bold and italic, with no paragraph around it. */
export function renderInline(h, text, opts = {}) {
  return inline(h, String(text ?? ''), 'i', opts);
}

/** The address of each link `renderMarkdown` draws in `src`, as its `link` option receives it: a sentence's closing
 * punctuation trimmed, and nothing from code. web/details.js finds a text's own card links with it. */
export function linkHrefs(src) {
  const hrefs = [];
  renderMarkdown(() => null, src, { link: (href) => { hrefs.push(href); return null; } });
  return hrefs;
}

// A table starts with a row of cells and a row of dashes. It can follow a line of text with no blank line between.
const tableStart = (lines, n) => /^\|.*\|\s*$/.test(lines[n] || '') && /^\|[\s:|-]+\|\s*$/.test(lines[n + 1] || '');
/** Whether line `n` starts a block other than a paragraph, which ends the paragraph before it. */
const blockStart = (lines, n) => /^(```|#{1,6}\s|>|\s*([-*+]|\d+\.)\s)/.test(lines[n]) || tableStart(lines, n);

/** A line with its leading tabs as spaces, to the next multiple of 4 columns, as CommonMark counts them. */
function expandIndent(line) {
  let out = '';
  let i = 0;
  for (; i < line.length && /[ \t]/.test(line[i]); i++) out += line[i] === '\t' ? ' '.repeat(4 - (out.length % 4)) : ' ';
  return out + line.slice(i);
}
const indentOf = (line) => /^ */.exec(expandIndent(line))[0].length;
/**
 * A line with each tab in its indent, and after a list marker there, as spaces to the tab stop of the column where
 * it stands. Slicing an item's indent off keeps no tab, since a tab counted again from column 0 would move.
 */
function expandPrefix(line) {
  const m = /^[ \t]*(?:(?:[-*+]|\d{1,9}\.)[ \t]+)?/.exec(line);
  let out = '';
  for (const c of m[0]) out += c === '\t' ? ' '.repeat(4 - (out.length % 4)) : c;
  return out + line.slice(m[0].length);
}

/**
 * The list item a line opens, or undefined: its marker's kind, its start number, and the column its text starts at.
 * As in CommonMark, the text starts one to four spaces after the marker, and five or more spaces count as one.
 */
function listItem(line) {
  const m = /^(\s*)([-*+]|(\d{1,9})\.)([ \t]+)(.*)$/.exec(line);
  if (!m) return undefined;
  const indent = expandIndent(m[1]).length;
  const markerEnd = indent + m[2].length;
  const gap = expandIndent(' '.repeat(markerEnd) + m[4]).length - markerEnd;
  const text = m[5].trim() && gap <= 4 ? markerEnd + gap : markerEnd + 1;
  return { ordered: m[3] !== undefined, start: m[3] !== undefined ? Number(m[3]) : undefined, indent, text, rest: m[5] };
}

/**
 * The list that starts at line `start`: its kind, its start number, and each item's lines with the item's indent
 * taken off, so a nested list in an item reads as a list of its own. A line indented to an item's text column
 * belongs to that item, a marker of the same kind further left starts its next sibling, and anything else ends the list.
 */
function readList(lines, start) {
  const first = listItem(lines[start]);
  const items = [];
  let i = start;
  while (i < lines.length) {
    const item = listItem(lines[i]);
    if (!item || item.ordered !== first.ordered || (i > start && item.indent >= first.text)) break;
    const body = [item.rest];
    for (i++; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) {
        // A blank line stays in the item only when the next line with text is indented under it.
        let n = i + 1;
        while (n < lines.length && !lines[n].trim()) n++;
        if (n < lines.length && indentOf(lines[n]) >= item.text) { body.push(''); continue; }
        break;
      }
      if (indentOf(line) < item.text) break;
      body.push(expandPrefix(line).slice(item.text));
    }
    items.push(body);
    // A blank line between two items keeps them in one list.
    let n = i;
    while (n < lines.length && !lines[n].trim()) n++;
    const next = n < lines.length ? listItem(lines[n]) : undefined;
    if (n > i && !(next && next.ordered === first.ordered && next.indent < first.text)) break;
    i = n;
  }
  return { ordered: first.ordered, start: first.start, items, end: i };
}

export function renderMarkdown(h, src, opts = {}) {
  const ins = (text, k) => inline(h, text, k, opts);
  const lines = String(src).replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  const key = () => `b${blocks.length}`;
  const tableAt = (n) => tableStart(lines, n);
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const code = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      i++;
      if (opts.diagram && MERMAID_FENCE.test(line)) blocks.push(opts.diagram(code.join('\n'), key()));
      else if (opts.diff && /^(diff|patch)$/.test(fenceLanguage(line) ?? '')) blocks.push(opts.diff(code.join('\n'), key()));
      else blocks.push(codeBlock(h, code.join('\n'), key(), null, fenceLanguage(line)));
    } else if (/^#{1,6}\s/.test(line)) {
      const level = /^#+/.exec(line)[0].length;
      // A card's text sits under its title, so its headings start where the page's hierarchy has room. A body's prose
      // keeps the levels it writes, as it drew them before the page drew a body's prose at all.
      const shift = opts.headingShift ?? 2;
      blocks.push(h(`h${Math.min(level + shift, 6)}`, { key: key() }, ins(line.replace(/^#+\s*/, ''), key())));
      i++;
    } else if (listItem(line)) {
      const list = readList(lines, i);
      i = list.end;
      const k = key();
      const items = list.items.map((item, j) => {
        // The item's first lines are its text, as a tight list draws it, and any block after them, such as a nested
        // list, renders as Markdown of its own.
        const rest = item.findIndex((l, n) => !l.trim() || (n > 0 && blockStart(item, n)));
        const lead = blockStart(item, 0) ? 0 : rest < 0 ? item.length : rest;
        const text = item.slice(0, lead).map((l) => l.trim()).join(opts.breaks ? '\n' : ' ');
        return h('li', { key: j }, ins(text, `${k}.${j}`), renderMarkdown(h, item.slice(lead).join('\n'), opts));
      });
      blocks.push(h(list.ordered ? 'ol' : 'ul', list.start !== undefined && list.start !== 1 ? { key: k, start: list.start } : { key: k }, items));
    } else if (/^>\s?/.test(line)) {
      const quote = [];
      for (; i < lines.length && /^>\s?/.test(lines[i]); i++) quote.push(lines[i].replace(/^>\s?/, ''));
      blocks.push(h('blockquote', { key: key() }, ins(quote.join(' '), key())));
    } else if (tableAt(i)) {
      const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && /^\|.*\|\s*$/.test(lines[i]); i++) rows.push(cells(lines[i]));
      blocks.push(h('table', { key: key() },
        h('thead', null, h('tr', null, head.map((c, j) => h('th', { key: j }, ins(c, `${key()}h${j}`))))),
        h('tbody', null, rows.map((r, j) => h('tr', { key: j }, r.map((c, k) => h('td', { key: k }, ins(c, `${key()}r${j}.${k}`))))))));
    } else if (!line.trim()) {
      i++;
    } else {
      const para = [];
      for (; i < lines.length && lines[i].trim() && !blockStart(lines, i); i++) para.push(lines[i]);
      // A paragraph that holds nothing but a picture draws the picture: a body wrote `![alt](address)` on its own line,
      // and a renderer of ours that left that as text took the picture away from the card.
      const picture = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(para.join(' ').trim());
      if (picture && para.length === 1) {
        // The page decides which addresses it will fetch, as it decides which a link may name: a body must not make
        // the browser load something the reader never chose. Without an answer from the page, the picture stays text.
        const drawn = opts.image?.(picture[2], picture[1], key());
        blocks.push(drawn ?? h('code', { key: key() }, `${picture[1]}: ${picture[2]}`));
      } else blocks.push(h('p', { key: key() }, ins(para.join(opts.breaks ? '\n' : ' '), key())));
    }
  }
  return blocks;
}

