// The page's text font for an HTML card's frame. The frame loads nothing over the network, so its @font-face rules hold
// the font files themselves: the Latin file, and the one with arrows and math signs when the card uses them. They are the
// page's own rules, read from its stylesheet, so web/style.css stays the one place that says which file draws what.
// Any other script in a card draws in the next font of the stack.

const FILES = { latin: 'IBMPlexSans-ExtraLight-Latin1.woff2', symbols: 'IBMPlexSans-ExtraLight-Pi.woff2' };
const NONE = { latin: null, symbols: null };
let loaded = null;
let loading = null;

const dataUrl = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

/** The page's face for one file, as a rule that holds the file, with the range of characters it draws. */
async function inlined(file) {
  for (const sheet of document.styleSheets) {
    if (!sheet.href || new URL(sheet.href).origin !== location.origin) continue;
    const rule = [...sheet.cssRules].find((r) => r instanceof CSSFontFaceRule && r.cssText.includes(file));
    if (!rule) continue;
    const res = await fetch(new URL(`fonts/${file}`, sheet.href), { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`the font answered ${res.status}`);
    const url = await dataUrl(await res.blob());
    return { css: rule.cssText.replace(/url\([^)]*\)/, () => `url("${url}")`), range: rule.style.getPropertyValue('unicode-range') };
  }
  throw new Error(`no face names ${file}`);
}

/** Read both files once. A failed read answers no font, so the card still shows, and the next card tries again. */
export function loadFrameFont() {
  loading ??= Promise.all([inlined(FILES.latin), inlined(FILES.symbols)])
    .then(([latin, symbols]) => (loaded = { latin, symbols }), () => { loading = null; return NONE; });
  return loading;
}

/** The font files once they are read, or null before, so a later card draws at once. */
export const frameFont = () => loaded;

/** Whether the card's HTML holds a character of that range: as itself, as an entity, or escaped in its script or CSS. */
function uses(html, range) {
  const decoded = new DOMParser().parseFromString(html, 'text/html').documentElement.outerHTML
    .replace(/\\(?:u\{?)?([0-9a-f]{4,5})\}?/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
  const spans = [...range.matchAll(/U\+([0-9a-f]+)(?:-([0-9a-f]+))?/gi)].map((m) => [parseInt(m[1], 16), parseInt(m[2] ?? m[1], 16)]);
  return [...decoded].some((c) => { const code = c.codePointAt(0); return code > 0x7e && spans.some(([from, to]) => code >= from && code <= to); });
}

/** The style element that gives one card's frame its font. */
export function frameFontStyle({ latin, symbols }, html) {
  if (!latin) return '';
  return `<style>${latin.css}${uses(html, symbols.range) ? symbols.css : ''}</style>`;
}
