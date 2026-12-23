// What keeps the page from drawing all of a card body, and what it draws instead. Both read a body with the result of
// the OpenUI parser, `{root, meta}`: the inbox gets it from @openuidev/lang-core (src/adapters/openui-body.ts), and the page
// from its Renderer. So your own inbox and a page on the hosted inbox, which takes bodies unchecked, find the same faults.
// This module reads no browser globals, so Node can load it.

import { filesOf } from './diff.js';

/** What keeps the page from drawing all of a body, one sentence each. Empty when the page draws it whole. */
export function bodyFaults(body, parsed) {
  const { root, meta } = parsed;
  // An empty body draws nothing and is not a fault: it is what a card without widgets has.
  if (body.trim() === '') return [];
  const starts = statementStarts(body);
  // Any line that reads as a root statement counts, even one an unclosed string hides, so that error names the string.
  if (!/^[ \t]*root[ \t]*=/m.test(body)) return ['the body has no `root = ...` statement, and a body needs one: start it with `root = TextContent("...")`, or another component from the library. Put prose in text, and leave body out when the card has no widgets.'];
  const errors = [];
  if (meta.incomplete) {
    const last = starts[meta.statementCount - 1];
    const where = last ? `\`${last.name}\` (line ${last.line})` : 'the last statement';
    errors.push(`${where} has a string that never closes, so the page drops it and every statement after it. Open and close each string with a plain ", and write \\" only for a quote inside a string.`);
  }
  for (const name of meta.unresolved) errors.push(`\`${name}\` is used but never defined.`);
  for (const e of meta.errors) errors.push(`\`${e.statementId ?? 'root'}\`: ${e.message}.`);
  if (!root && !errors.length) errors.push('the page draws nothing from this body.');
  return errors;
}

/** Each element of one component a body draws, wherever it sits in the tree, with its statement and its props. */
function elementsOf(parsed, typeName) {
  const found = [];
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    if (node.type === 'element' && node.typeName === typeName) found.push({ statement: node.statementId || 'root', props: node.props || {} });
    Object.values(node.type === 'element' ? node.props || {} : node).forEach(walk);
  };
  walk(parsed.root);
  return found;
}

/** The pictures a body draws with `Image(alt, src, width?)`, as the parser reads them. A prop that is not a literal, such
 * as a reference the parser could not resolve, reads as undefined. */
export function bodyImages(parsed) {
  return elementsOf(parsed, 'Image').map(({ statement, props: p }) => ({ statement, alt: p.alt, src: p.src, width: p.width }));
}

/** What keeps a FileDiff from drawing a diff, one sentence each. */
export function diffFaults(parsed) {
  return elementsOf(parsed, 'FileDiff').flatMap(({ statement, props }) => {
    const p = Object.fromEntries(['file', 'before', 'after', 'patch'].map((k) => [k, typeof props[k] === 'string' ? props[k] : '']));
    const at = `\`${statement}\``;
    if (!p.patch.trim() && !p.before && !p.after) return [`${at}: this file diff has no text. Give the file's text in \`before\` and \`after\`, or the output of \`git diff\` in \`patch\`.`];
    if (p.patch.trim() && (p.before || p.after)) return [`${at}: this file diff has both a \`patch\` and a \`before\` or \`after\` text, and the page draws one of them. Give the patch, or the two texts.`];
    return filesOf(p) ? [] : [`${at}: the page cannot read \`patch\` as a unified diff. Give the output of \`git diff\` with its \`---\`, \`+++\` and \`@@\` lines, or the file's text in \`before\` and \`after\`.`];
  });
}

/** What keeps an Image from drawing a picture, one sentence each. `files` gives every attachment of the card, by name and
 * type, and an attachment whose type is unknown, which its address has not answered yet, counts as a picture. A picture is
 * also an http(s) address, or an inline data: image, which a body stored before this check may hold. */
export function imageFaults(parsed, files) {
  // Without the card's attachments, as an inbox that predates the preview list sends, alt and width are still checked.
  const listed = Array.isArray(files);
  const pictures = listed ? files.filter((f) => isPictureType(f.type)) : [];
  const have = !listed ? '' : pictures.length ? `The card has these pictures: ${pictures.map((f) => f.name).join(', ')}.` : 'The card has no attachments that are pictures.';
  // A sentence about a name ends with the pictures the card holds, which only a list of its attachments can say.
  const withHave = (text) => (have ? `${text} ${have}` : text);
  const errors = [];
  for (const { statement, alt, src, width } of bodyImages(parsed)) {
    const at = `\`${statement}\``;
    if (typeof alt !== 'string' || !alt.trim()) errors.push(`${at}: an Image needs alt text, the sentence a person who cannot see the picture reads. Write it first: Image("QR code for the repository", "repo-qr.png").`);
    if (typeof src !== 'string' || !src) {
      errors.push(withHave(`${at}: this Image names no picture, so it draws an empty box. Give the name of an attachment as its second argument, or an https address.`));
    } else if (listed) {
      const named = files.filter((f) => f.name === src);
      const picture = named.filter((f) => isPictureType(f.type));
      if (picture.length > 1) errors.push(`${at}: the Image names \`${src}\`, and the card has ${picture.length} pictures with that name, so the body names no one file. Rename all but one of them.`);
      else if (!picture.length && named.length) errors.push(withHave(`${at}: the Image names \`${src}\`, an attachment of type ${named[0].type}, which is not a picture.`));
      else if (!picture.length && !/^(https?:\/\/\S+|data:image\/[\w.+-]+)/i.test(src)) errors.push(withHave(`${at}: the Image names \`${src}\`, which is no attachment of the card and no http(s) or data: image address.`));
    }
    if (width !== undefined && !(typeof width === 'number' && width > 0)) errors.push(`${at}: the width of an Image is a positive number of pixels, such as 240.`);
  }
  return errors;
}

/** Whether an attachment draws as a picture: its type says an image, or no address has told its type yet. */
function isPictureType(type) {
  return /^image\//.test(String(type ?? '')) || type === 'application/octet-stream';
}

/** Two bodies to draw in place of one with faults. `partial` keeps the statements before the first broken one as the agent
 * wrote them, then the source from it on, and is undefined when its root can't take the source. `whole` is the source alone.
 * The caller draws `partial` when it has no faults of its own, and `whole` otherwise. */
export function fallbackSources(body, parsed) {
  const { meta } = parsed;
  const starts = statementStarts(body);
  // An unclosed string hides every statement from its own on. Before it, a statement with a broken call draws nothing.
  const cut = meta.incomplete ? (starts[meta.statementCount - 1]?.at ?? 0) : body.length;
  const failed = new Set(meta.errors.map((e) => e.statementId).filter((id) => !!id && id !== 'root'));
  const segments = starts.filter((st) => st.at < cut).map((st, i, all) => ({ ...st, text: body.slice(st.at, all[i + 1]?.at ?? cut).replace(/\n+$/, '') }));
  const kept = segments.filter((st) => !failed.has(st.name));
  const shown = [...segments.filter((st) => failed.has(st.name)).map((st) => st.text), body.slice(cut).replace(/\n+$/, '')].filter(Boolean).join('\n');
  const source = (text) => `yaSource = CodeBlock("text", ${JSON.stringify(text)})`;
  const whole = `root = Card([yaSource])\n${source(body)}`;
  // The root keeps the children the kept statements define, then the source, after what did draw.
  const defined = new Set(kept.map((st) => st.name));
  let joined = false;
  const lines = kept.map((st) => st.name !== 'root' ? st.text : st.text.replace(/^([ \t]*root[ \t]*=[ \t]*Card\(\[)([^\]\n]*)\]/, (_, open, kids) => {
    joined = true;
    return `${open}${[...kids.split(',').map((k) => k.trim()).filter((k) => defined.has(k)), 'yaSource'].join(', ')}]`;
  }));
  return { partial: joined ? `${lines.join('\n')}\n${source(shown || bodyFaults(body, parsed).join('\n'))}` : undefined, whole };
}

/** Each line that starts a statement, in order, as the parser counts them. A line inside a string belongs to the statement before it. */
function statementStarts(body) {
  const starts = [];
  let quote = '';
  let line = 1;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\n') line++;
    if (quote) {
      if (c === '\\') { if (body[i + 1] === '\n') line++; i++; } else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (i === 0 || body[i - 1] === '\n') {
      const m = /^[ \t]*([A-Za-z_]\w*)[ \t]*=/.exec(body.slice(i, i + 200));
      if (m) starts.push({ name: m[1], line, at: i });
    }
  }
  return starts;
}
