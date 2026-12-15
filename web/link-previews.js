// Link previews: the current state of a pull request, an issue or a Linear ticket, beside its link on hover or keyboard
// focus. The inbox reads it through a machine client. SPEC.md, "Link previews". A pointer and a keyboard only: on a
// touch screen a tap follows the link.
import { cardAge } from './age.js';
import { BASE, api, h } from './env.js';
import { previewLinkOf } from './preview-link.js';

const { React } = window.__OpenUI;
const HOVER_MS = 400;
// Long enough for the pointer to cross the gap between the link and its preview.
const LEAVE_MS = 150;
const MAX_LINKS = 50;
const GAP = 6;

/** The address of each pull request the card names in its pullRequests. */
const pullRequestLinks = (card) => [card.pullRequests ?? []].flat().map((p) => `https://github.com/${p.owner}/${p.repo}/pull/${p.number}`);
const linkIn = (target) => {
  const a = target?.closest?.('main a[href]');
  return a && previewLinkOf(a.href) ? a : null;
};

const line = (key, ...parts) => {
  const shown = parts.filter(Boolean);
  return shown.length ? h('div', { key, className: 'link-preview-line' }, shown.join(' · ')) : null;
};
const updated = (at) => at && `updated ${cardAge(Date.now() - at)}`;

/** The preview's content, all of it text. */
function content(p, url) {
  const link = (href, text) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text);
  const linear = p.kind === 'linear';
  const state = h('span', { className: 'link-preview-state', 'data-state': linear ? undefined : p.state }, p.state);
  const head = h('div', { key: 'head', className: 'link-preview-head' },
    linear ? h('span', null, link(url, p.identifier))
      : h('span', null, link(`https://github.com/${p.repository}`, p.repository), ' ', link(url, `#${p.number}`)),
    state);
  const title = h('div', { key: 'title', className: 'link-preview-title' }, p.title);
  if (linear) return [head, title, line('who', p.assignee ? `assigned to ${p.assignee}` : 'no assignee', p.priority), line('when', updated(p.updated))];
  if (p.kind === 'issue') {
    return [head, title,
      line('who', p.author && `by ${p.author}`, p.assignees.length ? `assigned to ${p.assignees.join(', ')}` : 'no assignee'),
      p.labels.length ? h('div', { key: 'labels', className: 'link-preview-labels' }, p.labels.map((l, i) => h('span', { key: i }, l))) : null,
      line('when', `${p.comments} ${p.comments === 1 ? 'comment' : 'comments'}`, updated(p.updated))];
  }
  const c = p.checks;
  return [head, title,
    line('who', p.author && `by ${p.author}`, p.head && p.base && `${p.head} → ${p.base}`),
    line('checks', c && `checks ${c.state}: ${c.passed} passed, ${c.failed} failed, ${c.pending} pending`),
    line('when', p.review && `review: ${p.review}`, updated(p.updated))];
}

/** Below the link, or above it when the room below is too small, and never past the side of the window. */
function place(box, anchor) {
  const a = anchor.getBoundingClientRect();
  const { offsetWidth: w, offsetHeight: ht } = box;
  const below = a.bottom + GAP + ht <= window.innerHeight || a.top - GAP - ht < 0;
  box.style.top = `${below ? a.bottom + GAP : a.top - GAP - ht}px`;
  box.style.left = `${Math.max(8, Math.min(a.left, window.innerWidth - w - 8))}px`;
}

/** The previews of the card on screen, and the one popover that shows them. */
export function LinkPreviews({ card }) {
  // The page's own cache, in memory alone, so a preview shows the moment the pointer rests.
  const cache = React.useRef(new Map());
  const [anchor, setAnchor] = React.useState(null);
  const [, redraw] = React.useReducer((n) => n + 1, 0);
  const box = React.useRef(null);
  const timers = React.useRef({});
  // Focus that comes back to the link from Escape must not open the preview again.
  const quiet = React.useRef(false);

  const read = React.useCallback(async (links) => {
    for (let i = 0; i < links.length; i += MAX_LINKS) {
      const asked = links.slice(i, i + MAX_LINKS);
      const res = await api(`${BASE}v1/previews`, { links: asked }).catch(() => null);
      if (!res?.ok) return;
      const { previews } = await res.json();
      let changed = false;
      for (const url of asked) {
        const next = previews[url];
        if (JSON.stringify(next) === JSON.stringify(cache.current.get(url))) continue;
        if (next) cache.current.set(url, next); else cache.current.delete(url);
        changed = true;
      }
      if (changed) redraw();
    }
  }, []);

  // Read the card's links as it opens, so they are there before the pointer is. A link drawn later, such as one in a
  // body that renders after the card, is read as it appears.
  const id = card?.id;
  const prs = card ? pullRequestLinks(card).join(' ') : '';
  React.useEffect(() => {
    const main = document.querySelector('main');
    if (!id || !main) return;
    const asked = new Set();
    const want = () => {
      const links = [...[...main.querySelectorAll('a[href]')].filter((a) => !box.current?.contains(a)).map((a) => a.href).filter(previewLinkOf), ...(prs ? prs.split(' ') : [])];
      const fresh = [...new Set(links)].filter((l) => !asked.has(l));
      fresh.forEach((l) => asked.add(l));
      if (fresh.length) read(fresh);
    };
    let soon = setTimeout(want, 0);
    const seen = new MutationObserver(() => { clearTimeout(soon); soon = setTimeout(want, 50); });
    seen.observe(main, { childList: true, subtree: true });
    return () => { clearTimeout(soon); seen.disconnect(); setAnchor(null); };
  }, [id, prs, read]);

  React.useEffect(() => {
    const t = timers.current;
    const keep = () => { clearTimeout(t.leave); };
    const close = () => { clearTimeout(t.enter); keep(); setAnchor(null); };
    // The cached answer shows at once, and a fresh one replaces it when it differs.
    const open = (a) => { clearTimeout(t.enter); keep(); setAnchor(a); read([a.href]); };
    const within = (node) => !!node && (box.current?.contains(node) || !!linkIn(node));
    const over = (e) => {
      if (e.pointerType === 'touch') return;
      if (box.current?.contains(e.target)) return keep();
      const a = linkIn(e.target);
      if (!a || a.contains(e.relatedTarget)) return;
      keep();
      clearTimeout(t.enter);
      t.enter = setTimeout(() => open(a), HOVER_MS);
    };
    const out = (e) => {
      if (e.pointerType === 'touch' || !within(e.target)) return;
      const a = linkIn(e.target);
      if ((a && a.contains(e.relatedTarget)) || box.current?.contains(e.relatedTarget)) return;
      clearTimeout(t.enter);
      keep();
      t.leave = setTimeout(() => setAnchor(null), LEAVE_MS);
    };
    const focus = (e) => {
      if (box.current?.contains(e.target)) return keep();
      const a = linkIn(e.target);
      // A tap or a click focuses a link too, and only the keyboard's focus shows as visible.
      if (a && !quiet.current && a.matches(':focus-visible')) open(a);
    };
    const blur = (e) => {
      if (within(e.target) && !box.current?.contains(e.relatedTarget) && !linkIn(e.relatedTarget)) close();
    };
    document.addEventListener('pointerover', over);
    document.addEventListener('pointerout', out);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', blur);
    return () => {
      clearTimeout(t.enter); keep();
      document.removeEventListener('pointerover', over);
      document.removeEventListener('pointerout', out);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', blur);
    };
  }, [read]);

  const preview = anchor?.isConnected ? cache.current.get(anchor.href) : undefined;
  const shown = preview && !preview.unavailable ? preview : undefined;

  // Escape closes it, and Tab goes from the link into the preview's own links and back.
  React.useEffect(() => {
    if (!anchor || !shown) return;
    const back = () => { quiet.current = true; anchor.focus(); quiet.current = false; };
    const key = (e) => {
      if (e.key === 'Escape') {
        // The page's own Escape clears the card, which this one press must not do.
        e.preventDefault();
        e.stopPropagation();
        if (box.current?.contains(document.activeElement)) back();
        setAnchor(null);
        return;
      }
      if (e.key !== 'Tab' || !box.current) return;
      const links = [...box.current.querySelectorAll('a[href]')];
      if (document.activeElement === anchor && !e.shiftKey) { e.preventDefault(); links[0]?.focus(); }
      else if (document.activeElement === links[0] && e.shiftKey) { e.preventDefault(); back(); }
      // Back on the link without stopping the key, so Tab goes on to what follows the link.
      else if (document.activeElement === links[links.length - 1] && !e.shiftKey) { back(); setAnchor(null); }
    };
    const move = () => { if (box.current) place(box.current, anchor); };
    window.addEventListener('keydown', key, true);
    window.addEventListener('scroll', move, true);
    window.addEventListener('resize', move);
    return () => {
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('scroll', move, true);
      window.removeEventListener('resize', move);
    };
  }, [anchor, shown]);

  React.useLayoutEffect(() => { if (box.current && anchor) place(box.current, anchor); });

  if (!shown) return null;
  return h('div', { ref: box, className: 'link-preview', role: 'dialog', 'aria-label': `Preview of ${anchor.textContent}` }, content(shown, anchor.href));
}
