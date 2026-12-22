// Images the person pastes into an answer: which clipboard items count, which files the inbox accepts, and the
// thumbnails under a field. The state is per card, so a draft survives a re-render and a revision of the card.
// An answer takes any file. A thumbnail shows an image; anything else shows its name, since an img cannot draw it.
export const IMAGE_LIMIT_BYTES = 8 * 1024 * 1024;
/** The event a draft's thumbnail sends to open its image full screen. The strip is drawn outside React, so the page's
 * ImageZoomHost hears it and opens the overlay an attachment opens in. Its detail is `{src, alt, from}`. */
export const ZOOM_IMAGE_EVENT = 'your-attention:zoom-image';
// The answer route reads a body of at most 16 MB, and base64 makes an image four thirds of its size, so the images of
// one answer share a budget well under that. Ten images of 8 MB would be a body of 107 MB, which no route accepts.
export const IMAGE_TOTAL_BYTES = 10 * 1024 * 1024;
export const IMAGE_COUNT_LIMIT = 10;

/** The files on a clipboard, in order, so checkImage can refuse the ones that aren't images. Text is left for the field. */
export function imageFiles(clipboard) {
  const out = [];
  for (const item of (clipboard && clipboard.items) || []) {
    if (item.kind !== 'file') continue;
    const file = item.getAsFile();
    if (file) out.push(file);
  }
  return out;
}

/** The extension a file with no name gets, by type where it is known. */
const EXTENSION = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'application/pdf': 'pdf' };

/** Why the inbox would refuse this file, or null. The type is free; only the size is bounded. */
export function checkImage(file) {
  const name = file.name || 'the pasted file';
  if (file.size > IMAGE_LIMIT_BYTES) return `${name} is over the limit of 8 MB.`;
  return null;
}

/** Megabytes, as the person reads them, for a message about a size. */
const mb = (n) => `${Math.round(n / (1024 * 1024))} MB`;

/** The problem with adding `file` to a draft that already holds `have`, or null when it fits. */
export function draftProblem(have, file) {
  const problem = checkImage(file);
  if (problem) return problem;
  if (have.length >= IMAGE_COUNT_LIMIT) return `An answer takes at most ${IMAGE_COUNT_LIMIT} images.`;
  const total = have.reduce((n, i) => n + (i.size || 0), 0) + file.size;
  if (total > IMAGE_TOTAL_BYTES) return `These images add up to ${mb(total)}, and an answer takes at most ${mb(IMAGE_TOTAL_BYTES)} of images.`;
  return null;
}

const drafts = new Map(); // card id -> [{key, name, field, src, url, size}], where url is the blob address a new tab opens
let counter = 0;
// The composer is React state around a plain map, so it subscribes: a paste that adds or removes an image redraws it,
// which is what enables Send for a message that is only an image.
const listeners = new Set();
const announce = () => { for (const fn of listeners) fn(); };
export function onPastedChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const pastedImages = {
  list: (cardId) => drafts.get(cardId) || [],
  /** Add a file to a card's draft. Returns the problem, or null. */
  async add(cardId, field, file) {
    const early = draftProblem(drafts.get(cardId) || [], file);
    if (early) return early;
    const src = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(new Error('the browser could not read the image'));
      r.readAsDataURL(file);
    });
    // Read the draft again: a second paste or a drop can land while this one decodes, and the list read before the
    // await would drop that image when this one is written back.
    const have = drafts.get(cardId) || [];
    const late = draftProblem(have, file);
    if (late) return late;
    counter += 1;
    drafts.set(cardId, [...have, { key: `img${counter}`, type: file.type, name: file.name && file.name !== 'image.png' ? file.name : `pasted-${counter}.${EXTENSION[file.type] ?? 'bin'}`, field, src, url: URL.createObjectURL(file), size: file.size }]);
    announce();
    return null;
  },
  remove(cardId, key) {
    const have = drafts.get(cardId) || [];
    for (const i of have) if (i.key === key) URL.revokeObjectURL(i.url);
    drafts.set(cardId, have.filter((i) => i.key !== key));
    announce();
  },
  clear(cardId) {
    for (const i of drafts.get(cardId) || []) URL.revokeObjectURL(i.url);
    drafts.delete(cardId);
    announce();
  },
  /** What the answer route takes. */
  payload: (cardId) => (drafts.get(cardId) || []).map(({ src, name, field }) => ({ src, name, field })),
};

/** The strip under a field's own box, where its thumbnails and any refusal show. */
function stripAfter(el, field, draft) {
  const box = el.closest('label') || el;
  let strip = box.nextElementSibling;
  if (!(strip && strip.matches('[data-pasted-strip]'))) {
    strip = document.createElement('div');
    strip.setAttribute('data-pasted-strip', field);
    strip.className = 'pasted-strip';
    box.insertAdjacentElement('afterend', strip);
  }
  // A strip belongs to one draft, so drawing the composer never removes a card's thumbnails, or the other way round.
  strip.setAttribute('data-draft', draft);
  return strip;
}

/** Draw the strips of one card from its draft. A strip with nothing in it is removed. */
export function drawStrips(cardId) {
  const items = pastedImages.list(cardId);
  for (const strip of document.querySelectorAll('[data-pasted-strip]')) {
    if (strip.getAttribute('data-draft') !== cardId) continue;
    const field = strip.getAttribute('data-pasted-strip');
    const mine = items.filter((i) => i.field === field);
    const note = strip.getAttribute('data-note') || '';
    strip.replaceChildren();
    for (const img of mine) {
      const fig = document.createElement('figure');
      fig.className = 'pasted-thumb';
      let pic;
      if (String(img.type || '').startsWith('image/')) {
        pic = document.createElement('img');
        pic.src = img.src;
        pic.alt = `Pasted image ${img.name}`;
      } else {
        // Not an image: the strip shows the file's name, and a click opens it in a new tab.
        pic = document.createElement('span');
        pic.className = 'pasted-chip';
        pic.textContent = img.name;
      }
      const drop = document.createElement('button');
      drop.type = 'button';
      drop.className = 'pasted-remove';
      drop.textContent = '×';
      drop.setAttribute('aria-label', `Remove ${img.name}`);
      drop.addEventListener('click', () => { pastedImages.remove(cardId, img.key); drawStrips(cardId); });
      let open;
      if (pic.tagName === 'IMG') {
        // An image opens full screen on the card, as an attachment does.
        open = document.createElement('button');
        open.type = 'button';
        open.className = 'image-open';
        open.title = `Open ${img.name} full screen`;
        open.setAttribute('aria-label', `Open ${img.name} full screen`);
        open.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          window.dispatchEvent(new CustomEvent(ZOOM_IMAGE_EVENT, { detail: { src: img.url, alt: pic.alt, from: open } }));
        });
      } else {
        open = document.createElement('a');
        open.href = img.url;
        open.target = '_blank';
        open.rel = 'noopener';
        open.title = `Open ${img.name} in a new tab`;
      }
      open.append(pic);
      fig.append(open, drop);
      strip.append(fig);
    }
    if (note) {
      const p = document.createElement('div');
      p.className = 'note warn';
      p.setAttribute('role', 'alert');
      p.textContent = note;
      strip.append(p);
    }
    // A strip whose paste is still decoding stays, or its thumbnail would appear nowhere and its refusal note would
    // be written to a node no one shows.
    if (!mine.length && !note && !strip.hasAttribute('data-pending')) strip.remove();
  }
}

/** Remove every strip and forget the card's draft, after the answer is sent. */
export function clearPasted(cardId) {
  pastedImages.clear(cardId);
  for (const strip of document.querySelectorAll(`[data-pasted-strip][data-draft="${CSS.escape(cardId)}"]`)) strip.remove();
}

/** The draft a field belongs to: the card on screen, or the composer a pinned agent's heading opened, whose dialog
 * names the agent it sends to. */
function draftOf(el, currentCard) {
  const dialog = el.closest('dialog.send-dialog');
  if (dialog) {
    const agent = dialog.getAttribute('data-agent');
    return agent ? `send:${agent}` : null;
  }
  return currentCard();
}

/** The text field of the card on screen, or of an open composer, that an event landed on; null for any other field. */
function fieldOf(e, currentCard) {
  const el = e.target instanceof Element ? e.target.closest('textarea, input') : null;
  if (!el || (el.type && !['text', 'search', 'url', 'email', 'textarea'].includes(el.type))) return null;
  // An approval's sentence goes into a pane as text, so it takes no image.
  if (el.closest('.approval')) return null;
  const card = el.closest('.focus-card');
  const composer = el.closest('dialog.send-dialog');
  if (!card && !composer) return null;
  if (card && !currentCard()) return null;
  return el;
}

/** Add the files to the card's draft under the field they landed on, and show thumbnails or the refusal. */
async function take(el, cardId, files) {
  const field = el.getAttribute('name') || el.id || 'answer';
  const strip = stripAfter(el, field, cardId);
  // A count, not a flag: two pastes on one field decode at once, and the first to finish must not let the strip go
  // while the second is still on its way.
  const decoding = (by) => {
    const n = Math.max(0, Number(strip.getAttribute('data-pending') || 0) + by);
    if (n) strip.setAttribute('data-pending', String(n));
    else strip.removeAttribute('data-pending');
  };
  decoding(1);
  const problems = [];
  try {
    for (const file of files) {
      const problem = await pastedImages.add(cardId, field, file).catch((err) => String(err.message || err));
      if (problem) problems.push(problem);
    }
    strip.setAttribute('data-note', problems.join(' '));
  } finally {
    decoding(-1);
  }
  drawStrips(cardId);
}

/** Paste or drop an image on any text field of the card on screen. Text on the clipboard still pastes as text. */
export function installPaste(currentCard) {
  document.addEventListener('paste', (e) => {
    const el = fieldOf(e, currentCard);
    const files = el ? imageFiles(e.clipboardData) : [];
    if (!files.length) return;
    if (![...e.clipboardData.items].some((i) => i.kind === 'string' && i.type === 'text/plain')) e.preventDefault();
    take(el, draftOf(el, currentCard), files);
  });
  // A field only receives a drop when dragover is cancelled, and the browser would otherwise open the file.
  const dragsFiles = (e) => [...((e.dataTransfer && e.dataTransfer.types) || [])].includes('Files');
  document.addEventListener('dragover', (e) => {
    if (dragsFiles(e) && fieldOf(e, currentCard)) e.preventDefault();
  });
  document.addEventListener('drop', (e) => {
    const el = dragsFiles(e) ? fieldOf(e, currentCard) : null;
    if (!el) return;
    e.preventDefault();
    const files = [...e.dataTransfer.files];
    if (files.length) take(el, draftOf(el, currentCard), files);
  });
}
