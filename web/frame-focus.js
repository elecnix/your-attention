// Keeps the keyboard on the page's own fields while an HTML card shows, and remembers which card took the focus itself.
// The page cannot see a click or a key inside the card's frame, and a script there can take the focus, in an inert or a
// hidden frame too. A click in the card activates the page, and the card's script doesn't, so on a page with no activation
// of its own the two tell apart as the focus arrives. While the activation of the person's last key or click on the page
// lasts they don't. So for that time, with the person in a field or on a button they reached by keyboard, the frame is
// inert: a click lands on the page instead, and the focus arriving in the frame can only be the card's own doing.
import { inField } from './shortcuts.js';

const { React } = window.__OpenUI;

/** For each card, when a key may last have gone to a focus it took itself, and whether it still has that focus. Every frame of the card shares it, so
 * opening the card again clears nothing. */
const takes = new Map();
const NEVER = { at: -Infinity, held: false };
export const focusTaken = (cardId) => takes.get(cardId) || NEVER;

/** Fields whose text acts or is a secret: a PIN, a password, a secret, a one-time code or its key, an approval sentence.
 * No card's frame is on the page while one of them has the focus. */
const SENSITIVE = 'input[type=password], input[autocomplete=one-time-code], .codes-dialog input, .codes-dialog textarea, .approval-text';
/** Where the focus goes when no element of the page may have it back: the group around the frame, or the dialog that is
 * open over it, since a modal dialog makes the group inert. Enter and Space do nothing on either. */
function safePlace(group) {
  const dialog = [...document.querySelectorAll('dialog:modal')].at(-1);
  if (dialog) dialog.tabIndex = -1;
  return dialog || group;
}
/** What gets the focus back when the page stops a card: a field that the person types in, or the Approve toggle. The person
 * may be about to press Enter or Space for a button in the card. Any other button or link of the page, such as Send answer,
 * would act on that key, and so would a check box, a radio button or an input that submits its form. */
const isApprove = (el) => !!el?.matches('.approval-toggle');
const takesFocusBack = (el) => isApprove(el)
  || (inField(el) && !el.matches('input[type=checkbox], input[type=radio]') && !(el.tagName === 'INPUT' && el.form));
const isSensitive = (el) => !!el?.matches?.(SENSITIVE);
const keepsKeys = (el) => !!el && el !== document.body && !/^(IFRAME|FRAME|EMBED|OBJECT)$/.test(el.tagName) && (inField(el) || el.matches(':focus-visible'));
/** How long after Tab the focus may arrive in the frame as the person's own move, unless Tab reached the page's own element. */
const TAB_MS = 500;
/** Keys that activate nothing, so no other key of the person's follows from them. */
const QUIET = new Set(['Escape', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);
/** How long Tab gets to move the focus by itself. */
const ENTER_MS = 100;
/** A card that takes the focus this many times within this long, with no field in use, is stopped. */
const AGAIN = 5;
const AGAIN_MS = 1000;
/** A slower one is stopped too, since a screen reader would say the line about the keyboard again and again. Only the times
 * that no click or key of the person's can explain count here. A tool that moves the focus through the card for the person
 * may get there as well, so once they show the card again, this limit is off for that version. */
const SLOW = 10;
const SLOW_MS = 30_000;
/** For each card, the version that the person asked to see again. Every frame of the card shares it, as with `takes`. */
const wanted = new Map();

/**
 * Watch the focus for one card's frame. `lastGesture` gives the time of the page's own last gesture, whose activation
 * lasts `activationMs`. `otherFrame` changes when another frame of the page comes or goes. `drawn` says whether the frame has what it needs to be on the page. `placeRef` is the group around
 * the frame, which gets the focus when the page stops the card and the element that had it must not. `onReturn` runs when
 * a click meant for the card only gave the focus back to the page. `onMoved` runs with true when the page takes the focus
 * back from a card that stays, and with false when the focus may be in the card or moves on to another element. The result
 * says whether the page stopped this version of the card, whether that was for taking the focus again and again, whether the
 * focus then went back to an Approve toggle, whether the page put the card away while a sensitive field has the focus, and
 * whether a card that it stopped comes back by itself.
 * Each card needs its own instance, which its `key` gives.
 */
export function useFrameFocus({ frameRef, card, drawn, lastGesture, activationMs, placeRef, onReturn, onMoved, otherFrame }) {
  const [stopped, setStopped] = React.useState(null);
  // Whether the focus went back to an Approve toggle, where the person's next key may turn an approval on.
  const [onApprove, setOnApprove] = React.useState(false);
  // Whether the page stopped the card because it took the focus again and again.
  const [often, setOften] = React.useState(false);
  // Whether the page brings the stopped card back by itself, and when the person last pressed Show the page again. A press
  // allows it once.
  const [returning, setReturning] = React.useState(false);
  const pressed = React.useRef(-Infinity);
  const [away, setAway] = React.useState(() => isSensitive(document.activeElement));
  // The page's element that last had the focus, and whether the person's keys belong to it until the focus moves on.
  const field = React.useRef(keepsKeys(document.activeElement) ? document.activeElement : null);
  const kept = React.useRef(keepsKeys(document.activeElement));
  // Whether the person was in a field or on a button when the page stopped the card.
  const restore = React.useRef(false);
  const halted = stopped === card.version;
  const mounted = drawn && !halted && !away;
  const watch = React.useRef(null);
  const guardFrame = React.useRef(null);
  watch.current = { lastGesture, onReturn, onMoved, version: card.version, closed: !!card.closed };
  React.useEffect(() => {
    let tabAt = -Infinity;
    let keyUntil = -Infinity;
    // The same after the key that pressed Show the page again, which a mouse that moves over the frame doesn't end.
    let shownUntil = -Infinity;
    let ends = null;
    // Whether the focus is in the frame since an arrival already judged. The window losing the focus then judges nothing.
    let inside = false;
    const timers = new Set();
    const later = (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; };
    // After a key outside a field, such as the one that steps to the next card, the next key may follow. The frame stays
    // inert until the mouse moves over it or the key's activation ends.
    const guard = () => {
      const now = performance.now();
      const left = watch.current.lastGesture() + activationMs - now;
      // Tab may still be on its way into the frame, and the focus that leaves a page element for it runs this too.
      if (frameRef.current) frameRef.current.inert = left > 0 && now - tabAt >= TAB_MS && (kept.current || now < Math.max(keyUntil, shownUntil));
      if (ends !== null) { clearTimeout(ends); timers.delete(ends); ends = null; }
      if (left > 0) ends = later(() => { ends = null; guard(); }, left);
    };
    guardFrame.current = guard;
    let backs = [];
    let alone = [];
    let aloneOf = null;
    // A card may take the focus just after the key that pressed Show the page again, as one does that focuses its first field
    // once it has loaded. The page stops it then, and brings it back when the person's last key or click no longer counts.
    // It does that once for each press, and not when the person moved on, or when the card changed or closed meanwhile.
    let waiting = null;
    const endWait = () => { waiting = null; setReturning(false); };
    const comeBack = () => {
      if (!waiting) return;
      const { version, closed } = watch.current;
      if (waiting.version !== version || waiting.closed !== closed) { endWait(); return; }
      // The window's focus event runs this again.
      if (!document.hasFocus()) return;
      // A click in the card counts as the person's own only once the time since the card took the focus is over as well.
      const left = Math.max(watch.current.lastGesture(), focusTaken(card.id).at) + activationMs - performance.now();
      if (left > 0) { later(comeBack, left); return; }
      endWait();
      setStopped(null);
    };
    const stop = (again = false) => {
      inside = false;
      backs = [];
      alone = [];
      watch.current.onMoved(false);
      takes.set(card.id, { at: performance.now(), held: false });
      restore.current = kept.current;
      setOnApprove(kept.current && isApprove(field.current));
      setOften(again);
      setStopped(watch.current.version);
      const { version, closed } = watch.current;
      waiting = !kept.current && performance.now() < Math.min(shownUntil, pressed.current + activationMs) ? { version, closed } : null;
      pressed.current = -Infinity;
      setReturning(!!waiting);
      comeBack();
    };
    const inFrame = () => !!frameRef.current && document.activeElement === frameRef.current;
    // The group or the dialog that has the focus because the page moved it there. The person did not choose that place, so
    // their keys don't belong to it. Enter and Space do nothing on the group, so no key belongs to it either.
    let placed = null;
    const keeps = (el) => el !== placed && el !== placeRef.current && keepsKeys(el);
    // The card took a focus that no field had. The page takes it back, so a later click in the card is seen to arrive. The
    // group around the frame gets it, so the next Tab goes into the card.
    // One that takes it again and again would keep the page busy with that, so the page stops it.
    const giveBack = (byItself) => {
      const now = performance.now();
      backs = [...backs.filter((t) => now - t < AGAIN_MS), now];
      const { version } = watch.current;
      if (aloneOf !== version) { alone = []; aloneOf = version; }
      if (byItself) alone = [...alone.filter((t) => now - t < SLOW_MS), now];
      if (backs.length >= AGAIN || (alone.length >= SLOW && wanted.get(card.id) !== version)) { stop(true); return; }
      takes.set(card.id, { at: focusTaken(card.id).at, held: true });
      later(() => { if (inFrame()) {
        frameRef.current.blur();
        placed = safePlace(placeRef.current);
        placed?.focus({ preventScroll: true });
        // The line about it says that Tab goes into the card, which is true from the group alone.
        if (placed === placeRef.current) watch.current.onMoved(true);
      } }, 0);
    };
    // The focus is back. A page that is active now may have become so by a key in the card, and one that is not had none.
    const release = () => {
      const { at, held } = focusTaken(card.id);
      if (held) takes.set(card.id, { at: navigator.userActivation?.isActive ? performance.now() : at, held: false });
    };
    const arrived = () => {
      if (!inFrame() || inside) return;
      inside = true;
      if (frameRef.current.inert) { stop(); return; }
      const now = performance.now();
      if (now - tabAt < TAB_MS) { kept.current = false; keyUntil = shownUntil = -Infinity; guard(); watch.current.onMoved(false); return; }
      // The frame should be inert here. One that is not yet took the focus all the same.
      if (kept.current && watch.current.lastGesture() + activationMs > now) { stop(); return; }
      if (!navigator.userActivation?.isActive) { if (kept.current) stop(); else giveBack(true); return; }
      // A key that went to a focus the card took still keeps the page active, and the page had no gesture since.
      const { at } = focusTaken(card.id);
      if (at > watch.current.lastGesture() && now - at < activationMs) { giveBack(false); return; }
      watch.current.onMoved(false);
      // Within the activation of the page's own gesture nothing tells a click from the card's script. Once it has run out,
      // a page that is not active had no click in the card.
      const left = watch.current.lastGesture() + activationMs - now;
      if (left > 0) later(() => { if (inFrame() && !navigator.userActivation?.isActive) giveBack(true); }, left);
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
      focusin: (e) => { if (e.target === frameRef.current) return; inside = false; tabAt = -Infinity; field.current = e.target;
        if (waiting && e.target !== placeRef.current) endWait();
        // The focus is visible on the group after a key, not after a click or a tap on it.
        if (kept.current && e.target === placeRef.current && e.target.matches(':focus-visible')) shownUntil = watch.current.lastGesture() + activationMs;
        if (e.target !== placed) { placed = null; watch.current.onMoved(false); } kept.current = keeps(e.target); setAway(isSensitive(e.target)); guard(); },
      // The focus moves on, or goes to nothing, which sends no focusin.
      focusout: () => { later(() => { if (!document.hasFocus()) return; kept.current = keeps(document.activeElement); if (!isSensitive(document.activeElement)) setAway(false); guard(); }, 0); },
      // A window that gets the focus back may still have it in the frame, and nothing arrived there then.
      focus: (e) => { if (e.target !== window || inFrame()) return; inside = false; release(); comeBack(); },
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
        keyUntil = shownUntil = -Infinity;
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
  // A frame that comes back, or that a revision changes, starts inert when the person's last key or click may still count.
  // Once they have rested, it doesn't, so their first tap in it counts. The same goes when another frame of the page leaves.
  React.useLayoutEffect(() => {
    if (!mounted || !frameRef.current) return;
    if (guardFrame.current) guardFrame.current(); else frameRef.current.inert = kept.current;
  }, [mounted, card.version, otherFrame]);
  // The page takes the keyboard back for the field the person was in, or for the group beside Show the page again.
  React.useLayoutEffect(() => {
    if (!halted) return;
    const from = restore.current && field.current?.isConnected ? field.current : null;
    (from && takesFocusBack(from) ? from : safePlace(placeRef.current))?.focus({ preventScroll: true });
  }, [halted]);
  return { halted, often, onApprove, away, returning, showAgain: () => { pressed.current = performance.now(); wanted.set(card.id, card.version); setStopped(null); } };
}
