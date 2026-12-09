// Colors for fenced code, by the language its fence names. Prism splits the code into tokens, and the page draws each
// token as a span of text, so no HTML from the highlighter reaches the page: the text stays text, as it did before.
// The page loads Prism and its languages as classic scripts before app.js (web/index.html), in the order
// PRISM_SCRIPTS lists. Where Prism is not loaded, such as the terminal client, a block draws as plain text.
// See https://prismjs.com/docs/Prism.html#.tokenize.

/** Prism's files in the order they load: each language after the ones it extends. */
export const PRISM_SCRIPTS = ['core', 'markup', 'clike', 'javascript', 'typescript', 'markdown', 'json', 'python', 'java', 'go', 'rust', 'c', 'bash', 'yaml', 'diff']
  .map((name) => `prism-${name}.min.js`);

// Names a fence uses for a language that Prism files under another name.
const ALIASES = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  md: 'markdown', py: 'python', golang: 'go', rs: 'rust', h: 'c',
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash',
  yml: 'yaml', patch: 'diff', jsonc: 'json', json5: 'json',
  html: 'markup', xml: 'markup', svg: 'markup',
};

/** The language a fence's opening line names, in lower case, such as json for "```json title". Undefined for a fence with no language. */
export function fenceLanguage(line) {
  const m = /^```\s*([\w+#.-]+)/.exec(String(line));
  return m ? m[1].toLowerCase() : undefined;
}

const prism = () => {
  const p = globalThis.Prism;
  return p && typeof p.tokenize === 'function' && p.languages ? p : undefined;
};

/** The grammar Prism has for a language name, or undefined when Prism is not loaded or does not know it. */
function grammar(lang) {
  const p = prism();
  if (!p || !lang) return undefined;
  const name = ALIASES[lang] ?? lang;
  const g = Object.hasOwn(p.languages, name) ? p.languages[name] : undefined;
  return g && typeof g === 'object' ? g : undefined;
}

/** The class names of one token: its type, then each alias Prism gives it, as tok-keyword or tok-string. */
const tokenClass = (t) => ['tok', ...[t.type, ...[].concat(t.alias ?? [])].map((n) => `tok-${String(n).replace(/[^\w-]/g, '')}`)].join(' ');

function draw(h, content, key) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) content = [content];
  return content.map((t, i) => (typeof t === 'string' ? t : h('span', { key: `${key}.${i}`, className: tokenClass(t) }, draw(h, t.content, `${key}.${i}`))));
}

/**
 * The code as children of its code element: strings, and a span for each token Prism finds in the fence's language.
 * Undefined when there is no language, no Prism, or no grammar for it, and the block draws as plain text.
 */
export function highlightCode(h, text, lang) {
  const g = grammar(lang);
  if (!g) return undefined;
  try {
    return draw(h, prism().tokenize(String(text), g), 'hl');
  } catch {
    return undefined;
  }
}
