// The page's fonts for an HTML card's frame. The frame loads nothing over the network, so its @font-face rules hold the
// font files themselves: the text font's Latin file, the code font's when the card has code, and for each of the two the
// file with arrows and math signs when the card uses them. They are the page's own rules, read from its stylesheet, so
// web/style.css stays the one place that says which file draws what. Any other script in a card draws in the next font
// of the stack.

import { dataUrl } from './data-url.js';

const FILES = ['IBMPlexSans-ExtraLight-Latin1.woff2', 'IBMPlexSans-ExtraLight-Pi.woff2', 'JetBrainsMono-ExtraLight-Latin.woff2', 'JetBrainsMono-ExtraLight-Symbols.woff2'];
const NONE = { text: null, code: null, fallbacks: '' };
/** An element that draws code, as a tag in the card or made by its script. */
const CODE = /<(?:code|pre|kbd|samp)[\s>/]|createElement\(\s*["'`](?:code|pre|kbd|samp)["'`]/i;
let loaded = null;
let loading = null;

/** The page's face for one file, as a rule that holds the file, with the range of characters it draws. */
async function inlined(file) {
  for (const sheet of document.styleSheets) {
    if (!sheet.href || new URL(sheet.href).origin !== location.origin) continue;
    const rule = [...sheet.cssRules].find((r) => r instanceof CSSFontFaceRule && r.cssText.includes(file));
    if (!rule) continue;
    const res = await fetch(new URL(`fonts/${file}`, sheet.href), { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`the font answered ${res.status}`);
    const url = await dataUrl(await res.blob(), 'the browser could not read the font');
    return { css: rule.cssText.replace(/url\([^)]*\)/, () => `url("${url}")`), range: rule.style.getPropertyValue('unicode-range') };
  }
  throw new Error(`no face names ${file}`);
}

/** The page's faces that name a font of the person's machine, for a character the code font lacks. They hold no file. */
const fallbackFaces = () => [...document.styleSheets].filter((sheet) => sheet.href && new URL(sheet.href).origin === location.origin)
  .flatMap((sheet) => [...sheet.cssRules]).filter((r) => r instanceof CSSFontFaceRule && r.cssText.includes('Code Fallback')).map((r) => r.cssText).join('');

/** Read the files once. A failed read answers no font, so the card still shows, and the next card tries again. */
export function loadFrameFont() {
  loading ??= Promise.all(FILES.map(inlined))
    .then(([latin, symbols, codeLatin, codeSymbols]) => (loaded = { text: { latin, symbols }, code: { latin: codeLatin, symbols: codeSymbols }, fallbacks: fallbackFaces() }), () => { loading = null; return NONE; });
  return loading;
}

/** The font files once they are read, or null before, so a later card draws at once. */
export const frameFont = () => loaded;

/** Whether the card's HTML holds a character of that range: as itself, as an entity, or escaped in its script or CSS. */
function uses(html, range) {
  const decoded = new DOMParser().parseFromString(html, 'text/html').documentElement.outerHTML
    .replace(/\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|([0-9a-f]{1,6}))/gi, (raw, long, short, css) => {
      const code = parseInt(long ?? short ?? css, 16);
      return code <= 0x10ffff ? String.fromCodePoint(code) : raw;
    });
  const spans = [...range.matchAll(/U\+([0-9a-f]+)(?:-([0-9a-f]+))?/gi)].map((m) => [parseInt(m[1], 16), parseInt(m[2] ?? m[1], 16)]);
  return [...decoded].some((c) => { const code = c.codePointAt(0); return code > 0x7e && spans.some(([from, to]) => code >= from && code <= to); });
}

/** The style element that gives one card's frame its fonts. */
export function frameFontStyle({ text, code, fallbacks }, html) {
  if (!text) return '';
  const rules = ({ latin, symbols }) => latin.css + (uses(html, symbols.range) ? symbols.css : '');
  return `<style>${rules(text)}${CODE.test(html) ? rules(code) + fallbacks : ''}</style>`;
}
