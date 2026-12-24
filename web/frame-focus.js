// Keeps the keyboard on the page's own fields while an HTML card shows, and remembers which card took the focus itself.
// The page cannot see a click or a key inside the card's frame, and a script there can take the focus, in an inert or a
// hidden frame too. A click in the card activates the page, and the card's script doesn't, so on a page with no activation
// of its own the two tell apart as the focus arrives. While the activation of the person's last key or click on the page
// lasts they don't. So for that time, with the person in a field or on a button they reached by keyboard, the frame is
// inert: a click lands on the page instead, and the focus arriving in the frame can only be the card's own doing.
import { inField } from './shortcuts.js';

const { React } = window.__OpenUI;

/** For each card, when it last took the focus itself, and whether it still has it. Every frame of the card shares it, so
 * opening the card again clears nothing. */
const takes = new Map();
const NEVER = { at: -Infinity, held: false };
export const focusTaken = (cardId) => takes.get(cardId) || NEVER;

/** Fields whose text acts or is a secret: a PIN, a password, a secret, a one-time code or its key, an approval sentence.
 * No card's frame is on the page while one of them has the focus. */
const SENSITIVE = 'input[type=password], input[autocomplete=one-time-code], .codes-dialog input, .codes-dialog textarea, .approval-text';
const isSensitive = (el) => !!el?.matches?.(SENSITIVE);
const keepsKeys = (el) => !!el && el !== document.body && !/^(IFRAME|FRAME|EMBED|OBJECT)$/.test(el.tagName) && (inField(el) || el.matches(':focus-visible'));
/** How long after Tab the focus may arrive in the frame as the person's own move, unless Tab reached the page's own element. */
const TAB_MS = 500;
/** Keys that activate nothing, so no other key of the person's follows from them. */
const QUIET = new Set(['Escape', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);
/** How long Tab gets to move the focus by itself. */
const ENTER_MS = 100;

/**
 * Watch the focus for one card's frame. `lastGesture` gives the time of the page's own last gesture, whose activation
 * lasts `activationMs`. `drawn` says whether the frame has what it needs to be on the page. `onReturn` runs when a click
 * meant for the card only gave the focus back to the page. The result says whether the page stopped this version of the
 * card, or put it away while a sensitive field has the focus. Each card needs its own instance, which its `key` gives.
 */
export function useFrameFocus({ frameRef, card, drawn, lastGesture, activationMs, onReturn }) {
  const [stopped, setStopped] = React.useState(null);
  const [away, setAway] = React.useState(() => isSensitive(document.activeElement));
  // The page's element that last had the focus, and whether the person's keys belong to it until the focus moves on.
  const field = React.useRef(keepsKeys(document.activeElement) ? document.activeElement : null);
  const kept = React.useRef(keepsKeys(document.activeElement));
  const halted = stopped === card.version;
  const mounted = drawn && !halted && !away;
  const watch = React.useRef(null);
  watch.current = { lastGesture, onReturn, version: card.version };
  React.useEffect(() => {
    let tabAt = -Infinity;
    let keyUntil = -Infinity;
    let ends = null;
    // Whether the focus is in the frame since an arrival already judged. The window losing the focus then judges nothing.
    let inside = false;
    const timers = new Set();
    const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };
    const take = (held) => { takes.set(card.id, { at: performance.now(), held }); };
    // After a key outside a field, such as the one that steps to the next card, the next key may follow. The frame stays
    // inert until the mouse moves over it or the key's activation ends.
    const guard = () => {
      const now = performance.now();
      const left = watch.current.lastGesture() + activationMs - now;
      if (frameRef.current) frameRef.current.inert = left > 0 && (kept.current || now < keyUntil);
      if (ends !== null) { clearTimeout(ends); timers.delete(ends); ends = null; }
      if (left > 0) ends = later(() => { ends = null; guard(); }, left);
    };
    const stop = () => { inside = false; take(false); setStopped(watch.current.version); };
    const inFrame = () => !!frameRef.current && document.activeElement === frameRef.current;
    // The card took a focus that no field had. The page gives it back, so a later click in the card is seen to arrive.
    const giveBack = () => { take(true); later(() => { if (inFrame()) frameRef.current.blur(); }, 0); };
    const arrived = () => {
      if (!inFrame() || inside) return;
      inside = true;
      if (frameRef.current.inert) { stop(); return; }
      const now = performance.now();
      if (now - tabAt < TAB_MS) { kept.current = false; keyUntil = -Infinity; guard(); return; }
      // The frame should be inert here. One that is not yet took the focus all the same.
      if (kept.current && watch.current.lastGesture() + activationMs > now) { stop(); return; }
      if (!navigator.userActivation?.isActive) { if (kept.current) stop(); else giveBack(); return; }
      // Within the activation of the page's own gesture nothing tells a click from the card's script. Once it has run out,
      // a page that is not active had no click in the card.
      const left = watch.current.lastGesture() + activationMs - now;
      if (left > 0) later(() => { if (inFrame() && !navigator.userActivation?.isActive) giveBack(); }, left);
    };
    // The frame's process may learn that it is no longer inert only after the browser looked for the next element in it, and
    // Tab then moves nothing. The page moves the focus in that case, and the card's bridge gives it to an element.
    const enter = (e) => {
      const from = document.activeElement;
      const at = tabAt;
      const last = e.shiftKey;
      later(() => {
        const f = frameRef.current;
        if (!f || e.defaultPrevented || tabAt !== at || document.activeElement !== from || !document.hasFocus()) return;
        f.focus();
        f.contentWindow.postMessage({ yourAttention: 'enter', last }, '*');
      }, ENTER_MS);
    };
    const overFrame = (e) => {
      const f = frameRef.current;
      if (!f || !f.inert || !e.target.contains?.(f)) return false;
      const r = f.getBoundingClientRect();
      return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    };
    const on = {
      focusin: (e) => { if (e.target === frameRef.current) return; inside = false; tabAt = -Infinity; field.current = e.target; kept.current = keepsKeys(e.target); setAway(isSensitive(e.target)); guard(); },
      // The focus moves on, or goes to nothing, which sends no focusin.
      focusout: () => { later(() => { if (!document.hasFocus()) return; kept.current = keepsKeys(document.activeElement); if (!isSensitive(document.activeElement)) setAway(false); guard(); }, 0); },
      // A window that gets the focus back may still have it in the frame, and nothing arrived there then.
      focus: (e) => { if (e.target !== window || inFrame()) return; inside = false; const t = takes.get(card.id); if (t?.held) takes.set(card.id, { ...t, held: false }); },
      blur: (e) => { if (e.target === window) arrived(); },
      keydown: (e) => {
        if (!e.isTrusted) return;
        if (e.key === 'Tab') {
          tabAt = performance.now();
          if (frameRef.current?.inert) { frameRef.current.inert = false; enter(e); }
          later(guard, TAB_MS);
          return;
        }
        tabAt = -Infinity;
        if (QUIET.has(e.key) || kept.current) { guard(); return; }
        keyUntil = performance.now() + activationMs;
        guard();
      },
      pointermove: (e) => { if (overFrame(e)) { keyUntil = -Infinity; guard(); } },
      pointerdown: (e) => {
        if (!e.isTrusted || !overFrame(e)) { later(guard, 0); return; }
        keyUntil = -Infinity;
        document.activeElement?.blur?.();
        kept.current = false;
        guard();
        watch.current.onReturn();
      },
    };
    for (const [type, fn] of Object.entries(on)) window.addEventListener(type, fn, { capture: true, passive: true });
    guard();
    return () => { for (const [type, fn] of Object.entries(on)) window.removeEventListener(type, fn, { capture: true }); timers.forEach(clearTimeout); };
  }, [card.id]);
  // A frame that comes back starts inert when a field has the focus.
  React.useLayoutEffect(() => { if (mounted && frameRef.current) frameRef.current.inert = kept.current; }, [mounted, card.version]);
  // The page takes the keyboard back for the field the person was in.
  React.useLayoutEffect(() => { if (halted && field.current?.isConnected) field.current.focus({ preventScroll: true }); }, [halted]);
  return { halted, away, showAgain: () => setStopped(null) };
}
