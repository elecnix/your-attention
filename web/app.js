// The built-in front-end. It is one client of the protocol among others:
// it reads GET /v1/state, listens on the page WebSocket or GET /v1/events, and posts answers.
import { BASE, CLOSED_LABEL, ICONS, Icon, J, PUSH_KEY, STATE_LABEL, VIEWER, api, h, inboxKey, notify, report, store, time, unlockToken, withUnlock } from './env.js';
import { addressWithKey, hashWithoutKey } from './inbox-key.js';
import { PinForm, PinUnlock, lockTab, neverAsk, readCarrier, signApprovals } from './pin.js';
import { BarTipButton, PasskeysLink, SettingsPane } from './settings.js';
import { clearPasted, installPaste, pastedImages } from './paste-images.js';
import { ImageZoomHost, StartLine, OneTimeCodesLink, Approvals, AgentMessageDialog, AgentPin, AgentSendIcon, CardBoundary, CardHeader, CardProse, GrantRevoke, CodeSignIn, Attachments, BroadcastForm, CardView, ClosedCard, DevicesLink, Drawn, DrawFaults, drawFaultsOf, HtmlCard, LinkedText, NotifyToggle, openSession, openSessionLink, PhoneLink, PinMove, SecretHoldings, TagPin, UsageNotice, AllAgents, ForwardDialog, MAX_FORWARD_NOTE, answerValues, approvalValues, forgetComment, forgetDrafts, holdsSealedField, unsentComment, forgetSecrets, refusePrivileged, sealSecrets, secretFieldsOf, useTelemetry, describe, hasCommentField, formValues, presenceOf, recommendedOptions, waitingAnswer } from './components.js';
import { CardMarks, PresencePill } from './card-marks.js';
import { after, agentName, beside, broomTip, buildQueue, closedIcon, closedTip, drawnCards, searchCount, groupByFits, handedOver, handledOutcome, messageMark, movePin, notifies, outboxMark, reassignments, samePin, BROOM_STATES, SECTION_ID, triageNote, withMoves } from './queue.js';
import { knownIds, sweepKey } from './notices.js';
import { sweepNotices } from './push.js';
import { TemplatesLink } from './saved-view.js';
import { cardDetails, linkIds, linkLookup, ownLinkIds, summaryOutcome } from './details.js';
import { highlightParts, matchCard, searchTerms } from './search.js';
import { LinkPreviews } from './link-previews.js';
import { clearCardHighlight, highlightCard } from './card-highlight.js';
import { arrivals, notifiable, readFocusMode, releaseNotice } from './focus.js';
import { IS_MAC, bindCardStepKeys, bindSkipKey, inField } from './shortcuts.js';
import { Anchors, clearRemarks, readRemarks } from './remarks.js';
import { settingsWrites } from './settings-writes.js';
import { answerOpen } from './otp-device.js';
import { clock, isFilled, offersForward, offersHandOver } from './answers.js';
import { SaveAddress, SealedInbox, SealedMark, openLocked, pairingKey, reopenIfLocked, settleKey } from './sealed-inbox.js';

const { React, createRoot } = window.__OpenUI;

/** The first key open that rejects gets one line; the page still retries, and a socket that opens writes the next one. */
let openFailureLogged = false;
const logOpenFailure = (err) => {
  if (openFailureLogged) return;
  openFailureLogged = true;
  console.warn('your-attention: could not open the sealed inbox; the page retries its connection', err);
};

export function App() {
  const [state, setState] = React.useState(null);
  const stateRef = React.useRef(state);
  stateRef.current = state;
  // Focus mode, `{ids, pageY, queueY}`: the cards the person has seen since focus began, and where the page
  // and the queue were scrolled. Each tab keeps its own, under its viewer id, so a reload keeps it and another tab does not share it.
  const [focusMode, setFocusMode] = React.useState(() => readFocusMode(store.get(FOCUS_KEY)));
  const focusModeRef = React.useRef(focusMode);
  focusModeRef.current = focusMode;
  // Where to scroll once the page draws the layout that focus mode enters or leaves.
  const scrollAfterFocusRef = React.useRef(null);
  // Leaving focus mode is defined with each render, because it reads the state and the queue settings.
  const leaveFocusRef = React.useRef(() => {});
  const toggleFocusRef = React.useRef(() => {});
  // The approvals the person turned on, by card version: a revision may change the sentences, so it starts with all off.
  // They live in the device store, so an idle reload of the page for new code keeps them, as it keeps a comment draft.
  // How many times the person discarded the draft of a closed card, by card, so its form draws empty again.
  const [discarded, setDiscarded] = React.useState({});
  // The version of each card at which the person began to answer it, by typing in it, picking an option or picking an approval. A revision
  // after that tells them above Send, until they send or dismiss the notice, which moves the mark to the version on show.
  // A ref, because a render in the middle of a keystroke would disturb the field: the revision that shows the notice
  // renders the page anyway. The marks live in storage beside the drafts, so a reload for new page code, which brings
  // the draft back, brings the notice back with it.
  const begunAt = React.useRef((() => { try { return JSON.parse(store.get('begunAt') || '{}'); } catch { return {}; } })());
  const [, setDismissals] = React.useState(0);
  const markBegun = (id, version) => {
    const { [id]: _old, ...rest } = begunAt.current;
    begunAt.current = version === undefined ? rest : { ...rest, [id]: version };
    store.set('begunAt', JSON.stringify(begunAt.current));
  };
  const begin = (c) => { if (begunAt.current[c.id] === undefined) markBegun(c.id, c.version); };
  const dismissRevised = (c) => { markBegun(c.id, c.version); setDismissals((n) => n + 1); };
  // The secrets the person unchecked on the card on screen, by card id: each goes with that card's answer as
  // `revokeSecrets`, and never on its own. The marks belong to one card, so opening another drops them.
  const [secretMarks, setSecretMarks] = React.useState({});
  // The secrets the person forgot from this page, by card id. A DELETE answers with the record alone, and the card's copy
  // still lists it, so the page leaves the record out until a reload fetches the card again.
  const [forgottenSecrets, setForgottenSecrets] = React.useState({});
  const markSecret = (card, id, on) => setSecretMarks((all) => {
    const marks = all[card] || [];
    return { ...all, [card]: on ? marks.filter((x) => x !== id) : [...marks, id] };
  });
  const clearSecretMarks = (card) => setSecretMarks((all) => ({ ...all, [card]: [] }));
  const [approvalPicks, setApprovalPicks] = React.useState(() => { try { return JSON.parse(store.get('approvalPicks') || '{}'); } catch { return {}; } });
  // The approval sentences the person edited, by card and index. A revision turns the approval off and leaves the edit in
  // its field, beside what the agent asks for now.
  const [approvalEdits, setApprovalEdits] = React.useState(() => store.get('approvalEdits') || {});
  // The answer whose passkey prompt is open, or null.
  const signingRef = React.useRef(null);
  // GET /v1/state sends card summaries. The whole card on screen, and the one after it, come from GET /v1/cards/<id>.
  const [, setLoaded] = React.useState(0);
  const detailsRef = React.useRef(null);
  // The card on screen, which the selection over its text is read against.
  const cardBoxRef = React.useRef(null);
  // On a phone, the card that opens scrolls to the top once its whole copy draws.
  const scrollToRef = React.useRef(null);
  detailsRef.current ??= cardDetails((id) => fetch(`${BASE}v1/cards/${encodeURIComponent(id)}`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`the inbox answered ${r.status}`)))), () => setLoaded((n) => n + 1));
  const details = detailsRef.current;
  // A link to a card the state leaves out, such as a cleared one, gets its title from one request for every such link on screen.
  const linkedRef = React.useRef(null);
  linkedRef.current ??= linkLookup((ids) => fetch(`${BASE}v1/cards?ids=${ids.map(encodeURIComponent).join(',')}`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`the inbox answered ${r.status}`)))).then((r) => r.cards), () => setLoaded((n) => n + 1));
  const linked = linkedRef.current;
  // The card the state leaves out that the person opened from a link, and the card they read before it.
  const outsideRef = React.useRef(null);
  const previousRef = React.useRef(null);
  const [auth, setAuth] = React.useState('checking');
  // A sealed hosted inbox (#510): whether it is, and whether the key this browser keeps failed to open it.
  const [sealed, setSealed] = React.useState(false);
  const [sealedWhy, setSealedWhy] = React.useState('none');
  // The search field filters the queue in the browser, so it never asks the inbox for anything. Command+K (Control+K off a Mac) focuses it.
  const [query, setQuery] = React.useState('');
  const searchRef = React.useRef(null);
  // The words the queue filters by, and the card on screen marks, as a value that a layout effect can follow.
  const terms = React.useMemo(() => searchTerms(query), [query]);
  // Where focus was before the shortcut moved it, so Escape can give it back.
  const beforeSearchRef = React.useRef(null);
  // The search shortcut ended focus mode, so the field takes focus once the queue shows again.
  const searchAfterFocusRef = React.useRef(false);
  const [up, setUp] = React.useState(false);
  // When the last state request answered. The pill calls the inbox reconnecting while this stays fresh, and
  // unreachable only once even the plain requests stop arriving.
  const reachedRef = React.useRef(0);
  const [reach, setReach] = React.useState('unreachable');
  // New page code waits until the person pauses: a reload under their typing would take the field away.
  const [codeReady, setCodeReady] = React.useState(false);
  // A card in the address is one the person asked for. The card from the last visit comes back only while it waits for them.
  const [focus, setFocus] = React.useState(() => cardInAddress());
  // The secrets the person unchecked are kept per card, like a draft: leaving a card, or entering focus mode, does not
  // throw the choice away, and an answer clears it for the card it answered.
  const lastVisitRef = React.useRef(cardInAddress() ? null : store.get('focus:current'));
  const [closing, setClosing] = React.useState({});
  const [fresh, setFresh] = React.useState({});
  // The cards whose answer the page sent and has not heard about: the queue reads them as answered at the click, so the
  // card leaves at once and the card after it opens. The inbox's own state replaces that guess as it arrives.
  const [sending, setSending] = React.useState({});
  /** The hand-overs this page made, by card, until the inbox's own state carries each move: see `withMoves`. */
  const movesRef = React.useRef({});
  // The reason the inbox gave for refusing an answer, by card, until the person sends it again.
  const [answerErrors, setAnswerErrors] = React.useState({});
  // The forward or hand-over whose dialog is open, with the answer it takes along, and what each forwarded card says.
  const [outgoing, setOutgoing] = React.useState(null);
  const [forwardNotes, setForwardNotes] = React.useState({});
  // Why herdr did not open the session a card points at, by card id.
  const [openErrors, setOpenErrors] = React.useState({});
  const openFailed = (id) => (error) => setOpenErrors((m) => ({ ...m, [id]: error }));
  const pinnedRef = React.useRef(null);
  const focusRef = React.useRef(null);
  // Skip for now for the key, while a card is on screen: the button's own handler, or nothing without a card.
  const skipRef = React.useRef(null);
  // Steps to the card before or after the one on screen, and answers whether the page took the key.
  const stepRef = React.useRef(null);
  // The last time the person pressed a key, the pointer or a field, so a failed answer puts its card back only while they
  // have not moved on to reading or typing on the card it opened.
  const touchedRef = React.useRef(0);
  React.useEffect(() => {
    const touch = () => { touchedRef.current = Date.now(); };
    // A wheel or a finger on the page counts too: a refusal must not pull the person back in the middle of a scroll.
    const events = ['keydown', 'pointerdown', 'input', 'wheel', 'touchstart'];
    for (const e of events) window.addEventListener(e, touch, true);
    return () => { for (const e of events) window.removeEventListener(e, touch, true); };
  }, []);
  React.useEffect(() => installPaste(() => focusRef.current), []);
  const knownRef = React.useRef(null);
  const reportedFocus = React.useRef(undefined);
  // Escape clears the card pane; nothing takes the pane again until the person picks a card.
  const [cleared, setCleared] = React.useState(false);
  // Group by and the pins are the inbox's settings, so every page and the terminal client share them.
  // This page reads them from GET /v1/state and changes them with PUT /v1/settings.
  const [groupBy, setGroupBy] = React.useState('none');
  // Under Group by last modified, cards cross a boundary as the clock passes an hour, local midnight or the start of the
  // week. A tick once a minute redraws the list under the same keys, so a card that stays in its group keeps its place.
  const [, setMinute] = React.useState(0);
  React.useEffect(() => {
    if (groupBy !== 'recency') return undefined;
    const timer = setInterval(() => setMinute((n) => n + 1), 60_000);
    return () => clearInterval(timer);
  }, [groupBy]);
  // The pins, oldest first: a tag pin as [key, value], an agent pin as {agent}.
  const [pins, setPins] = React.useState([]);
  // What the inbox said after a send from a pinned heading, shown under that heading until the next one.
  const [sentNotes, setSentNotes] = React.useState({});
  // The agent a pinned heading's paper plane writes to, while its composer is open. The dialog renders beside the
  // queue rather than inside the heading, so it does not inherit the heading's small uppercase type.
  const [sendTo, setSendTo] = React.useState(null);
  // The groups the person muted, by the group's kind and value, kept on this device next to the pins.
  const [collapsedGroups, setCollapsedGroups] = React.useState(() => storedCollapsedGroups());
  const toggleGroup = (id) => setCollapsedGroups((groups) => {
    const next = new Set(groups);
    if (next.has(id)) next.delete(id); else next.add(id);
    store.set('collapsedGroups', [...next]);
    return next;
  });
  const isPinned = (tag) => pins.some((p) => Array.isArray(p) && p[0] === tag[0] && p[1] === tag[1]);
  const isAgentPinned = (agent) => pins.some((p) => !Array.isArray(p) && p.agent === agent);
  // The page shows a Group by or pin change at once, and the inbox stores it a moment later. The writes go one at a time,
  // and a state applies its settings only when its request started after the last write settled, as in the terminal
  // client. After each write the page reads the state again, which shows the inbox's value, a refused write's included.
  const writesRef = React.useRef(null);
  if (!writesRef.current) writesRef.current = settingsWrites((patch) => api(`${BASE}v1/settings`, patch, 'PUT'));
  const saveSettings = (patch) => { writesRef.current.save(patch).catch(() => {}).finally(() => refreshRef.current()); };
  const togglePin = (pin) => setPins((pins) => {
    const next = pins.some((p) => samePin(p, pin)) ? pins.filter((p) => !samePin(p, pin)) : [...pins, pin];
    saveSettings({ pins: next });
    return next;
  });
  // Move a pin one place up or down. The pins are the inbox's settings, oldest first, so the order is the groups'
  // order and it decides which pin a card that matches two of them joins.
  const movePinBy = (pin, delta) => setPins((pins) => {
    const next = movePin(pins, pin, delta);
    if (next === pins) return pins;
    saveSettings({ pins: next });
    return next;
  });
  const [queueWidth, setQueueWidth] = React.useState(() => clampWidth(Number(store.get('queueWidth')) || QUEUE_WIDTH));
  const [telemetry, changeTelemetry] = useTelemetry(auth === 'ok');
  // The PIN state, read once the page is signed in. `pinForm` is the form on screen: the offer to set one, or a change.
  const [pin, setPin] = React.useState(null);
  const [pinForm, setPinForm] = React.useState(null);
  // The settings pane takes the card column while the address is #settings, so Back closes it.
  const [settingsOpen, setSettingsOpen] = React.useState(() => hashWithoutKey(location.hash) === '#settings');
  const settingsOpenRef = React.useRef(settingsOpen);
  settingsOpenRef.current = settingsOpen;
  // The change form lives in the pane, so every way out of the pane closes it: the x, Escape, Back and a card click.
  React.useEffect(() => { if (!settingsOpen) setPinForm((f) => (f === 'change' ? null : f)); }, [settingsOpen]);
  const closeSettingsRef = React.useRef(() => {});
  // While the page sets a PIN, the inbox closes the page socket, and the page must not show the lock screen meanwhile.
  const settingPinRef = React.useRef(false);
  const connRef = React.useRef(null);
  // This browser's device id, when it stores a key for the codes a hosted inbox asks it for.
  // A locked tab keeps its connections closed, even when the address changes.
  const lockedRef = React.useRef(false);
  lockedRef.current = auth === 'locked';

  // A notice for a card the person already answered has no business staying on the phone. The page closes it when the
  // state shows that the card no longer waits, when the page resumes, and the moment an answer goes, unless it closed
  // the same set of waiting cards already. The first sweep that measured close() reports what the browser did, so the
  // inbox learns whether this phone's close() works before it sends a push that shows nothing. A page that opens with
  // nothing to close sends that sweep instead, once, so a device whose page never swept is the only one the owner route
  // shows with `sweep: null`.
  const sweptRef = React.useRef({ waiting: null, reported: false, announced: false });
  const sweepNow = (snapshot, force = false, answeredId = '') => {
    if (store.get(PUSH_KEY) !== true) return;
    // No state yet means no way to tell a stale notice from one the person still has to answer, so the page waits.
    const key = sweepKey(snapshot, answeredId);
    if (key === null) return;
    if (!force && key === sweptRef.current.waiting) return;
    sweptRef.current.waiting = key;
    const waiting = new Set(key === '' ? [] : key.split(','));
    const first = !sweptRef.current.reported;
    // A notice whose card the state does not name yet, such as one that arrived while the tab was hidden, is left alone.
    sweepNotices({ base: BASE, waiting, known: knownIds(snapshot), api, report: first, announce: !sweptRef.current.announced, ...(first ? { log: (line) => console.log(line) } : {}) })
      .then((saw) => { if (saw.reported) sweptRef.current.reported = true; if (saw.announced) sweptRef.current.announced = true; })
      .catch(() => {});
  };
  const sweepRef = React.useRef(sweepNow);
  sweepRef.current = sweepNow;

  // Refreshes overlap, and their answers may arrive in either order, so a state whose request started before the last
  // one applied is dropped.
  const refresh = React.useCallback(() => { const sent = unlockToken.get(); const started = writesRef.current.started(); return fetch(BASE + 'v1/state').then((r) => {
    if (r.status === 401) { setAuth('needed'); return null; }
    // A refusal for an unlock token this tab has since replaced is stale.
    if (r.status === 423) { if (!settingPinRef.current && unlockToken.get() === sent) setAuth('locked'); return null; }
    // The fetch already tried this browser's key: a lock that stays means it holds none that opens the inbox.
    if (r.status === 428) { setSealed(true); setAuth('sealed'); return null; }
    return r.json();
  }).then((s) => {
    if (!s || !writesRef.current.newest(started)) return;
    reachedRef.current = Date.now();
    setAuth('ok');
    const ids = new Set(s.cards.map((c) => c.id));
    if (knownRef.current) {
      const added = s.cards.filter((c) => !knownRef.current.has(c.id) && !c.closed);
      if (added.length) {
        setFresh((f) => ({ ...f, ...Object.fromEntries(added.map((c) => [c.id, true])) }));
        // A card that arrives in a collapsed group raises no notification, unless it is at the highest level:
        // muting a group must never hide an urgent card. The inbox applies the same rule to each push.
        // Focus mode raises none: when it ends, one notification names every card that arrived meanwhile.
        if (!focusModeRef.current) added.forEach((c) => {
          if (!notifies(s, c, collapsedGroups, groupBy, pins)) return;
          notify(c.kind === 'blocked' ? 'An agent is blocked' : 'An agent asked you something', c.title, c.id);
        });
      }
      for (const c of s.cards) {
        if (c.closed && focusRef.current === c.id && !closing[c.id] && state && !state.cards.find((x) => x.id === c.id)?.closed) setClosing((x) => ({ ...x, [c.id]: true }));
      }
    }
    knownRef.current = ids;
    // The record goes when the state has caught up with it, not when the state mentions the card: a read from between two
    // hand-overs carries the earlier move, and only its `at` says whether the state has that move or is behind it.
    for (const [id, made] of Object.entries(movesRef.current)) {
      const shown = s.cards.find((c) => c.id === id && c.lastPersonMove)?.lastPersonMove;
      if (!shown) continue;
      if (shown.at === made.move.at) delete movesRef.current[id];
      else if (shown.at > made.move.at) {
        const card = s.cards.find((c) => c.id === id);
        if (card) movesRef.current[id] = { agent: card.agent, move: shown };
      }
    }
    // A cleared card opened from a link keeps its copy, though the state leaves it out, from its fetch on.
    details.keep(outsideRef.current ? new Set([...ids, outsideRef.current]) : ids);
    // Each state carries the inbox's Group by and pins, so a change on another page reaches this one without a reload.
    if (writesRef.current.settingsCurrent(started)) {
      const settings = s.settings || {};
      setGroupBy(typeof settings.groupBy === 'string' ? settings.groupBy : 'none');
      setPins((pins) => (Array.isArray(settings.pins) && JSON.stringify(pins) !== JSON.stringify(settings.pins) ? settings.pins : pins));
    }
    setState(s);
    // A card whose answer the inbox now holds needs no guess of the page's: the queue and the outbox read the inbox.
    setSending((guess) => {
      const known = Object.entries(guess).filter(([id]) => !['answered', 'delivered', 'read', 'closed'].includes(s.states[id]));
      return known.length === Object.keys(guess).length ? guess : Object.fromEntries(known);
    });
    // A card answered in the terminal, closed by its agent, expired or dismissed leaves its notice behind until now. The
    // page's own hand-overs count too: the notice of a card it gave away closes, since nothing waits on the person for it.
    sweepRef.current(withMoves(s, movesRef.current));
  }); }, [state, closing, groupBy, pins, collapsedGroups]);
  const refreshRef = React.useRef(refresh);
  refreshRef.current = refresh;
  // An answer sends two changes in a row, and a busy inbox sends many. The page reads the whole state once for the burst:
  // a change starts a short timer, and every change before it fires joins the same read.
  const burstRef = React.useRef(null);
  const refreshSoon = React.useCallback(() => {
    if (burstRef.current) return;
    burstRef.current = setTimeout(() => { burstRef.current = null; refreshRef.current(); }, CHANGE_BURST_MS);
  }, []);
  const refreshSoonRef = React.useRef(refreshSoon);
  refreshSoonRef.current = refreshSoon;
  // The answer the inbox saved, folded into the page's state at once, so the outbox reads it without another read of the
  // whole state. The delivery it does not carry yet comes with the next one.
  const applyAnswer = (id, saved) => {
    if (!saved || typeof saved.savedAt !== 'number') return;
    // The reason an answer that has not gone is held or waiting travels with the reply, so the receipt tells the truth at
    // once instead of waiting for the next read of the whole state.
    const reason = (a) => ({ ...(a && a.undelivered ? { undelivered: a.undelivered } : {}), ...(a && a.held ? { held: a.held } : {}) });
    const answer = { version: saved.version ?? 0, savedAt: saved.savedAt, deliveredAt: saved.deliveredAt ?? null, readAt: saved.readAt ?? null, forcedAt: saved.forcedAt ?? null, ...reason(saved) };
    setState((s) => {
      if (!s) return s;
      // A read that landed first may hold this answer and a delivery the reply does not carry: the fold keeps those marks.
      const held = s.answers[id];
      const newer = held && held.savedAt >= answer.savedAt;
      const merged = newer ? { ...answer, deliveredAt: held.deliveredAt ?? answer.deliveredAt, readAt: held.readAt ?? answer.readAt, forcedAt: held.forcedAt ?? answer.forcedAt, ...reason(held) } : answer;
      // The card keeps a state it already went past: delivered, read, or the closed state its agent gave a late answer.
      const state = s.states[id];
      const kept = ['answered', 'delivered', 'read', 'closed'].includes(state) ? state : 'answered';
      return { ...s, answers: { ...s.answers, [id]: merged }, states: { ...s.states, [id]: kept } };
    });
  };

  // The build the inbox runs, read once: GET /v1/state carries no version, and the GitHub mark names it on hover. The
  // short commit tells apart two builds of one release.
  // The request is aborted on the way out, so a page that closes takes no half-open socket with it.
  const [release, setRelease] = React.useState('');
  React.useEffect(() => {
    if (auth !== 'ok') return;
    const stop = new AbortController();
    fetch(BASE + 'v1/info', { signal: stop.signal }).then((r) => (r.ok ? r.json() : null)).then((info) => {
      if (info && typeof info.version === 'string') setRelease(typeof info.commit === 'string' ? `${info.version} (${info.commit.slice(0, 7)})` : info.version);
    }).catch(() => {});
    return () => stop.abort();
  }, [auth]);

  // A page that finds Group by or the pins in this device's storage and none in the inbox copies them over once,
  // then reads the inbox. A value the inbox already has is never overwritten, and each device copies once.
  const copiedRef = React.useRef(false);
  React.useEffect(() => {
    if (!state || copiedRef.current) return;
    copiedRef.current = true;
    const s = state.settings || {};
    const copy = {};
    if (typeof s.groupBy !== 'string' && store.get('groupBy:copied') !== true) {
      store.set('groupBy:copied', true);
      const device = store.get('groupBy');
      if (typeof device === 'string' && groupByFits(device, s.maxTagChars)) copy.groupBy = device;
    }
    if (!Array.isArray(s.pins) && store.get('tagPins:copied') !== true) {
      store.set('tagPins:copied', true);
      const device = storedTagPins();
      if (device.length) copy.pins = device;
    }
    if (Object.keys(copy).length) saveSettings(copy);
  }, [state]);

  // New page code loads at once in a hidden tab. In a tab the person looks at, it loads once they have
  // done nothing for a moment and no field has focus. A send in flight finishes within that moment.
  // A session link anywhere on a card, in its text, its body or its Markdown files, opens that session in herdr.
  React.useEffect(() => {
    const click = (e) => {
      const a = e.target.closest && e.target.closest('a[href^="https://herdr.invalid/v1/"]');
      if (!a || e.button !== 0) return;
      e.preventDefault();
      // The card that holds the link says which machine it is on, and the card on screen shows why it did not open.
      const shown = a.closest('.focus-card')?.dataset.card;
      openSessionLink(a.href, a, a.closest('[data-card]')?.dataset.card, shown && openFailed(shown));
    };
    document.addEventListener('click', click, true);
    return () => document.removeEventListener('click', click, true);
  }, []);

  // Command+Enter, or Control+Enter, in a field of the card on screen sends the answer. Enter alone and Shift+Enter add a line.
  React.useEffect(() => {
    const key = (e) => {
      if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.isComposing) return;
      const card = e.target.closest && e.target.closest('.focus-card');
      if (!card || !e.target.closest('textarea, input')) return;
      const send = [...card.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Send answer' && !b.disabled);
      if (!send) return;
      e.preventDefault();
      send.click();
    };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, []);

  // Command+period on a Mac, Control+period elsewhere, turns focus mode on or off, from anywhere on the page.
  React.useEffect(() => {
    const key = (e) => {
      if (e.key !== '.' || (IS_MAC ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.isComposing) return;
      e.preventDefault();
      toggleFocusRef.current();
    };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, []);

  // The skip key, as `SKIP_KEY` in shortcuts.js spells it, skips the open card as its Skip for now button does. The
  // button's tooltip names the key, and a key pressed in a field belongs to the field.
  React.useEffect(() => bindSkipKey(document, IS_MAC, () => skipRef.current && skipRef.current()), []);

  // Alt+↑ opens the card before the one on screen and Alt+↓ the card after it, as `CARD_STEP_KEYS` in shortcuts.js
  // spells them, in focus mode and outside it. A key pressed in a field belongs to the field.
  React.useEffect(() => bindCardStepKeys(document, (step) => !!stepRef.current && stepRef.current(step)), []);

  // Command+K on a Mac, Control+K elsewhere, focuses the search field from anywhere on the page, a field of the card included.
  // The other modifier is left alone: Control+K on a Mac deletes to the end of the line in a text field. Focus mode hides
  // the field, so there the key ends focus as Escape does, and the field takes focus once the queue shows again.
  React.useEffect(() => {
    const key = (e) => {
      if (e.defaultPrevented || e.key.toLowerCase() !== 'k' || (IS_MAC ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.isComposing) return;
      const field = searchRef.current;
      if (!field) return;
      e.preventDefault();
      if (document.activeElement !== field) beforeSearchRef.current = document.activeElement;
      if (focusModeRef.current) { searchAfterFocusRef.current = true; leaveFocusRef.current(); return; }
      field.focus();
      field.select();
    };
    document.addEventListener('keydown', key, true);
    return () => document.removeEventListener('keydown', key, true);
  }, []);

  // A page that comes back to the screen is exactly when the person answers cards, so its notices are swept then, even
  // when the state has not changed since the last sweep.
  React.useEffect(() => {
    const onShow = () => { if (document.visibilityState === 'visible' && stateRef.current) sweepRef.current(withMoves(stateRef.current, movesRef.current), true); };
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
  }, []);

  React.useEffect(() => {
    if (!codeReady) return undefined;
    let last = Date.now();
    const busy = () => { last = Date.now(); };
    const editing = () => inField(document.activeElement);
    const check = () => {
      // New page code waits until focus ends, since a reload would lose where the page and the queue were scrolled.
      if (focusModeRef.current) return;
      if (document.visibilityState === 'hidden' || (Date.now() - last >= IDLE_RELOAD_MS && !editing())) reloadPage();
    };
    const events = ['keydown', 'pointerdown', 'input', 'focusin', 'focusout'];
    for (const e of events) window.addEventListener(e, busy, true);
    document.addEventListener('visibilitychange', check);
    const timer = setInterval(check, 500);
    check();
    return () => {
      for (const e of events) window.removeEventListener(e, busy, true);
      document.removeEventListener('visibilitychange', check);
      clearInterval(timer);
    };
  }, [codeReady]);

  React.useEffect(() => {
    const back = () => { setSettingsOpen(hashWithoutKey(location.hash) === '#settings'); const id = cardInAddress(); setCleared(!id && !!(history.state && history.state.cleared)); pinnedRef.current = id; setFocus(id); };
    // Escape in a field belongs to the field, so a half-typed answer stays on screen. Escape in a dialog closes the dialog.
    // A switch, a radio or a select holds no typing, so Escape there still closes an open settings pane, wherever the
    // control sits.
    const escape = (e) => {
      const choice = settingsOpenRef.current && !!e.target.matches?.('input[type=checkbox], input[type=radio], select');
      if (e.key !== 'Escape' || e.defaultPrevented || (inField(e.target) && !choice) || e.target.closest?.('dialog')) return;
      // The settings pane closes first, and gives back the card it covered.
      if (settingsOpenRef.current) { closeSettingsRef.current(); return; }
      // In focus mode, Escape ends focus and leaves the card on screen. A second Escape clears the pane.
      if (focusModeRef.current) { leaveFocusRef.current(); return; }
      // The sign-in token or code stays in the address until the sign-in request has used it.
      const kept = location.hash.replace(/^#/, '').split('&').filter((p) => /^(token|signin|k)=/.test(p));
      if (!(history.state && history.state.cleared)) history.pushState({ cleared: true }, '', location.pathname + (kept.length ? `#${kept.join('&')}` : ''));
      pinnedRef.current = null;
      setFocus(null);
      setCleared(true);
    };
    window.addEventListener('popstate', back);
    window.addEventListener('keydown', escape);
    return () => { window.removeEventListener('popstate', back); window.removeEventListener('keydown', escape); };
  }, []);

  React.useEffect(() => {
    let es;
    let last = 0;
    // Sign in with the token in the address, then drop it from the address.
    // Sign in with the owner token, or the one-time code a phone scanned, then drop it from the address.
    const signIn = () => {
      const m = /(?:^#|&)(token|signin)=([^&]+)/.exec(location.hash);
      if (!m) return Promise.resolve();
      const body = m[1] === 'token' ? { token: decodeURIComponent(m[2]) } : { code: decodeURIComponent(m[2]) };
      return fetch(BASE + 'v1/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: J(body) })
        .then(() => history.replaceState(history.state, '', location.pathname + location.hash.replace(/(^#|&)(token|signin)=[^&]*/, '$1').replace(/^#&?$/, '').replace(/^#&/, '#')));
    };
    let ws;
    let ping;
    let retry;
    let closed = false;
    const onEvent = (type, event) => {
      if (type === 'beat' || type === 'pong') { last = Date.now(); setUp(true); }
      if (type === 'change' || type === 'presence') refreshSoonRef.current();
      if (type === 'code') setCodeReady(true);
      // A sealed inbox that woke without its key keeps the socket and says so with one frame. The page opens it at once,
      // with nothing on screen, and reads the state, which then answers; without a key that opens it, the state read
      // shows the sealed screen.
      if (type === 'locked') openLocked().then(() => refreshRef.current(), (err) => { logOpenFailure(err); refreshRef.current(); });
      // The inbox asks this browser for the opening secret that seals its keys, for one mint. It computes the code
      // itself and drops the secret before it answers, so the answer holds no word the person reads.
      if (type === 'otp.open' && event) answerOpen(event, BASE);
    };
    // Each stop starts a new generation, so a close handler that awaited across a stop schedules nothing after it.
    let generation = 0;
    const stop = () => {
      generation++;
      if (es) es.close();
      if (ws) { ws.onclose = null; ws.close(); }
      clearInterval(ping);
      clearTimeout(retry);
    };
    // The server-sent event stream, for an inbox that serves no page socket. It is not a resting place: the hosted
    // build refuses it with 410, so a stream that fails sends the page back to the socket instead of leaving it dead.
    const overStream = () => {
      es = new EventSource(withUnlock(`${BASE}v1/events?viewer=${encodeURIComponent(VIEWER)}`));
      es.onopen = () => refreshRef.current();
      es.onerror = () => {
        if (closed) return;
        refreshRef.current();
        if (es) es.close();
        es = undefined;
        retry = setTimeout(overSocket, 5000);
      };
      for (const type of ['beat', 'change', 'presence', 'code']) es.addEventListener(type, () => onEvent(type));
      es.addEventListener('otp.open', (e) => { try { onEvent('otp.open', JSON.parse(e.data)); } catch {} });
    };
    // Where a socket is served, a plain request on its address answers 200. The status classifies a failed upgrade,
    // which the browser reports without one: 410, 404 and 426 mean this inbox serves no page socket, and 423 means
    // the PIN, so anything else leaves the page retrying the socket, which is what a refused upgrade needs.
    const classification = async () => {
      try {
        const r = await fetch(new URL(`${BASE}v1/ws`, location.href).href, { method: 'GET', headers: { 'x-your-attention-probe': '1' } });
        if (r.status === 423) return 'locked';
        if (r.status === 428) return 'sealed';
        if (r.status === 410 || r.status === 404 || r.status === 426) return 'none';
        return 'socket';
      } catch {
        // A probe that cannot reach the inbox says nothing about sockets, so the page keeps trying its own.
        return 'socket';
      }
    };
    // A WebSocket lets a cloud inbox sleep between events: its pings get their answer without waking it.
    let refusals = 0;
    const overSocket = () => {
      let opened = false;
      ws = new WebSocket(new URL(withUnlock(`${BASE}v1/ws?page=1&viewer=${encodeURIComponent(VIEWER)}`), location.href).href.replace(/^http/, 'ws'));
      ws.onopen = () => {
        opened = true;
        refusals = 0;
        openFailureLogged = false;
        refreshRef.current();
        const beat = () => { if (ws.readyState === 1) ws.send('{"type":"ping"}'); };
        beat();
        ping = setInterval(beat, 2000);
      };
      ws.onmessage = (m) => { try { const ev = JSON.parse(m.data); onEvent(ev.type, ev); } catch {} };
      ws.onclose = async () => {
        clearInterval(ping);
        if (closed) return;
        const mine = generation;
        const stale = () => closed || generation !== mine;
        // A sealed inbox that fell asleep closes its sockets: the page reads whether it is locked, and opens it first.
        // A failed open still lets the reconnect below run, or one refusal would leave the page without a socket.
        try { await reopenIfLocked(); } catch (err) { logOpenFailure(err); }
        if (stale()) return;
        refreshRef.current();
        if (opened) { retry = setTimeout(overSocket, 1000); return; }
        refusals++;
        const where = await classification();
        if (stale()) return;
        if (where === 'locked') { setUp(false); window.dispatchEvent(new Event('your-attention-locked')); return; }
        // The probe already tried this browser's key, so the state read shows the sealed screen.
        if (where === 'sealed') { setUp(false); refreshRef.current(); return; }
        if (where === 'none') { retry = setTimeout(overStream, Math.min(500 * 2 ** refusals, 15000)); return; }
        retry = setTimeout(overSocket, Math.min(500 * 2 ** refusals, 15000));
      };
    };
    const connect = async () => {
      // The key opens a sealed inbox before anything reads its content, and a browser with none shows the sealed screen.
      return signIn().then(settleKey).then(({ sealed: isSealed, result }) => {
        stop();
        setSealed(isSealed);
        setSealedWhy(result);
        if (isSealed && ['none', 'wrong', 'cut-short'].includes(result)) { setAuth('sealed'); return; }
        refreshRef.current();
        overSocket();
      });
    };
    connRef.current = { connect, stop };
    connect();
    const onHash = () => { if (!lockedRef.current) connect(); };
    window.addEventListener('hashchange', onHash);
    const watchdog = setInterval(() => {
      if (Date.now() - last <= 5000) return;
      setUp(false);
      setReach(Date.now() - reachedRef.current < 15000 ? 'reconnecting' : 'unreachable');
    }, 1000);
    return () => { closed = true; stop(); clearInterval(watchdog); window.removeEventListener('hashchange', onHash); };
  }, []);

  // A locked tab stops its connections until the PIN unlocks it. A signed-in tab reads the PIN state once, and offers to set one.
  React.useEffect(() => {
    if ((auth === 'locked' || auth === 'sealed') && connRef.current) connRef.current.stop();
    if (auth !== 'ok' || pin) return;
    fetch(`${BASE}v1/pin`).then((r) => (r.ok ? r.json() : null)).then((s) => {
      if (!s) return;
      setPin(s);
      if (!s.set && !s.neverAsk) setPinForm('offer');
    }, () => {});
  }, [auth]);
  const reloadPin = () => fetch(`${BASE}v1/pin`).then((r) => (r.ok ? r.json() : null)).then((s) => s && setPin(s), () => {});
  const unlocked = () => { setAuth('checking'); setPin(null); if (connRef.current) connRef.current.connect(); };

  React.useEffect(() => {
    if (!state) return;
    const y = store.get('scroll:y');
    if (y != null) { store.del('scroll:y'); requestAnimationFrame(() => window.scrollTo(0, y)); }
  }, [!!state]);

  // The card on screen marks every word the search matched, in the fill the queue's own <mark> takes (web/card-highlight.js).
  // The marks are ranges in the browser's highlight registry, never elements, so a field the person types in keeps its
  // text and its caret, and a query typed after a card opened never moves the page under them: only the card that opens
  // under a query scrolls to its first match, and only when that match is out of sight. The card is drawn again as its
  // whole copy arrives, so one observer marks the new text without waiting for the next draw of the page.
  const markedCardRef = React.useRef(null);
  const scrollMarkRef = React.useRef(null);
  const markKeyRef = React.useRef('');
  React.useLayoutEffect(() => {
    const box = document.querySelector('.focus-card');
    const id = box && box.getAttribute('data-card');
    const key = terms.join(' ');
    markKeyRef.current = key;
    if (id !== markedCardRef.current) {
      markedCardRef.current = id;
      scrollMarkRef.current = id && terms.length ? id : null;
    }
    if (!box || !id || !terms.length) { clearCardHighlight(); return; }
    let frame = 0;
    let scrollFrame = 0;
    const run = () => {
      frame = 0;
      const ranges = highlightCard(box, terms);
      if (scrollMarkRef.current !== id) return;
      // The card's first pass with an id has its whole copy drawn, so it decides whether to scroll: a card that matches
      // only text it does not draw marks nothing now, and a query typed later must not move the page then (DP5).
      scrollMarkRef.current = null;
      if (!ranges.length) return;
      // The card scrolls its own top into view in this same frame, ahead of this callback, so the match is measured
      // here, after that scroll: a relative scroll measured before would add to it and push the match off the screen.
      // The ranges are registered again first, since a draw between the mark and this frame leaves them in text that
      // has left the page. The match itself is measured, not the paragraph that holds it: a long paragraph centred in
      // the window can still leave its last line off the screen. A query typed in this frame draws its own marks, and
      // the frame that belonged to the old one has nothing left to place, so the draw stops it and the cleanup cancels it.
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        if (markKeyRef.current !== key) return;
        const fresh = highlightCard(box, terms);
        const one = fresh[0] && fresh[0].getBoundingClientRect();
        if (!one || (one.top >= 0 && one.bottom <= window.innerHeight)) return;
        window.scrollBy(0, one.top - (window.innerHeight - one.height) / 2);
      });
    };
    run();
    const watch = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(run); });
    watch.observe(box, { childList: true, subtree: true, characterData: true });
    return () => {
      watch.disconnect();
      if (frame) cancelAnimationFrame(frame);
      if (scrollFrame) cancelAnimationFrame(scrollFrame);
    };
  });

  // Focus mode hides everything but the card, through a class on the body. Entering it keeps the part of the card the
  // person read at the top of the screen, and leaving it scrolls the page and the queue back to where they were.
  React.useLayoutEffect(() => {
    document.body.classList.toggle('focus-mode', !!focusMode);
    const to = scrollAfterFocusRef.current;
    scrollAfterFocusRef.current = null;
    if (to && to.cardShare !== undefined) {
      const card = document.querySelector('.focus-card');
      if (card) window.scrollTo(0, card.getBoundingClientRect().top + window.scrollY + to.cardShare * card.offsetHeight);
    } else if (to) {
      const queue = document.querySelector('.queue');
      if (queue) queue.scrollTop = to.queueY;
      window.scrollTo(0, to.pageY);
    }
    // The search shortcut ended focus: the field shows again, and takes focus without moving the scroll just restored.
    const field = searchRef.current;
    if (!focusMode && searchAfterFocusRef.current && field) { field.focus({ preventScroll: true }); field.select(); }
    searchAfterFocusRef.current = false;
  }, [!!focusMode]);

  // The key skips the card on screen, and the sign-in, lock and loading screens hold none: they clear the handler the
  // page drew before them, so the key does nothing there.
  if (auth !== 'ok' || !state) { skipRef.current = null; stepRef.current = null; }
  if (auth === 'needed') {
    const phone = h('p', null, 'On a phone: on a page that is signed in, tap the phone button at the top, then scan its QR code, or type its code above. The code works once, within 5 minutes.');
    // A device with no address bar, such as an iPhone Home Screen app, signs in with a typed code or a pasted link.
    const field = h(CodeSignIn, { onSignedIn: unlocked });
    // The page cannot sign itself in. The steps depend on where the inbox runs: on a computer, or in the cloud.
    if (LAPTOP_HOST.test(location.hostname)) {
      return h('div', { className: 'signin' }, h('h2', null, 'Sign in to your inbox'), field,
        h('p', null, 'This inbox runs on a computer. To sign in this browser from that computer:'),
        h('ol', null,
          h('li', null, 'Open a terminal on the computer that runs the inbox.'),
          h('li', null, 'Run ', h('code', null, 'your-attention open --link'), '. It prints a sign-in link and a code, which work once, within 5 minutes.'),
          h('li', null, 'Open that link in this browser, or type the code above.')),
        h('p', null, 'In your usual browser, ', h('code', null, 'your-attention open'), ' opens the page signed in, with no link to copy.'),
        phone);
    }
    // The address the person bookmarks carries no token: the page drops it from the address bar on sign-in.
    return h('div', { className: 'signin' }, h('h2', null, 'Sign in to your inbox'), field,
      h('p', null, 'This inbox runs in the cloud. This address does not sign a browser in by itself. To sign in this browser:'),
      h('ol', null,
        h('li', null, 'On a computer paired with this inbox as owner, run ', h('code', null, 'your-attention open --link'), '. It prints a sign-in link and a code, which work once, within 5 minutes.'),
        h('li', null, 'Open that link in this browser, or type the code above.')),
      h('p', null, 'To pair a computer as owner, run ', h('code', null, `your-attention pair ${location.origin}${location.pathname.replace(/\/$/, '')} --role owner`), ' on it, then approve its card in a browser that is signed in.'),
      phone);
  }
  if (auth === 'locked') return h(PinUnlock, { onUnlocked: unlocked });
  if (auth === 'sealed') return h(SealedInbox, { why: sealedWhy, onOpened: unlocked });
  if (!state) return h('div', { className: 'done' }, 'Loading…');

  // The person's own hand-overs whose move the inbox's state has not carried back yet, so a read from before the move cannot
  // put the card back among the waiting ones.
  const read = withMoves(state, movesRef.current);
  const all = buildQueue(awaitingAnswer(read, sending), groupBy, pins, collapsedGroups);
  const { byId, st, levelOf, label, waiting, pending, tagKeys, clearable, held: heldOutbox, sentMessages: closedMessages, heldMessages } = all;
  // A search shows the cards that match, from the summaries and from every whole card the page has fetched. The counts that
  // belong to the whole inbox, such as how many cards Clear removes, still come from the unfiltered queue.
  const matches = new Map();
  if (terms.length) for (const c of read.cards) { const m = matchCard(terms, c, details.get(c)); if (m) matches.set(c.id, m); }
  const found = terms.length ? buildQueue({ ...awaitingAnswer(read, sending), cards: read.cards.filter((c) => matches.has(c.id)) }, groupBy, pins, collapsedGroups) : all;
  const { systems, pinned: pinnedGroups, outbox, sent, groups, order } = found;
  // A search shows the messages whose title carries every term, as it shows the cards that match.
  const titled = (m) => terms.every((t) => m.title.toLowerCase().includes(String(t).toLowerCase()));
  const outboxMessages = found.outboxMessages.filter(titled);
  const sentMessages = found.sentMessages.filter(titled);
  // The count above the search reads the queue it filtered, so it never promises a card the list refuses to draw: a card
  // triage is still checking has no row, and a card the person never had counts for nothing.
  const hits = terms.length ? drawnCards(found) : 0;
  const visible = state.cards;
  const levels = state.levels || [];
  // The tab icon gets a red dot while a card waits for you.
  const icon = document.querySelector('link[rel="icon"]');
  const iconHref = pending.length ? 'favicon-waiting.svg' : 'favicon.svg';
  if (icon && icon.getAttribute('href') !== iconHref) icon.setAttribute('href', iconHref);
  const pinned = pending.find((c) => c.id === pinnedRef.current);
  // A card in a collapsed group stays out of sight until the person picks it, so the queue opens a group's first card only.
  // The groups the person collapsed decide this, so the whole inbox's hidden set applies, never the search's.
  const firstInSight = (cards) => cards.find((c) => !all.hidden.has(c.id));
  const lastVisit = firstInSight(pending.filter((c) => c.id === lastVisitRef.current));
  // A card the state leaves out, such as a cleared one, opens from a link to it, and the page fetches it on its own. Until
  // the fetch ends the pane waits for it, and a card the inbox does not have leaves the card read before on screen.
  const outside = !cleared && focus && !byId[focus] ? focus : null;
  outsideRef.current = outside;
  if (outside) details.want([{ id: outside, rev: (details.get({ id: outside }) || {}).rev ?? 0 }]);
  const outsideDetail = outside ? details.get({ id: outside }) : undefined;
  const away = outsideDetail && outsideDetail.card ? { ...outsideDetail.card, rev: outsideDetail.rev ?? 0 } : null;
  const fetchingOutside = outside && !details.tried(outside);
  // A card the inbox does not have leaves the card the person read before on screen, or the pane says so.
  const notFound = outside && !fetchingOutside && !away ? outside : null;
  const shown = cleared ? null : byId[focus] || away || (fetchingOutside ? null : notFound ? byId[previousRef.current] || null : pinned || lastVisit || firstInSight(pending) || null);
  // The card after this one loads ahead, and so does the card it follows, which the fold below it shows.
  details.want([shown, shown && byId[after(order, shown.id)], shown && shown.follows && byId[shown.follows]]);
  const detail = details.get(shown);
  // Until its first copy arrives, the card on screen is its summary, and the pane says it is loading. The reply carries
  // the secrets this agent holds at its root, which the card itself never holds: its own `secrets` names the fields the
  // card asks for, so the records go under another key.
  const current = detail && detail.card ? { ...detail.card, rev: shown.rev, heldSecrets: detail.secrets || [], replaces: detail.replaces || [] } : shown;
  pinnedRef.current = current ? current.id : null;
  lastVisitRef.current = null;
  focusRef.current = current ? current.id : null;
  if (current && store.get('focus:current') !== current.id) store.set('focus:current', current.id);
  if (reportedFocus.current !== (current ? current.id : null)) {
    reportedFocus.current = current ? current.id : null;
    report({ focus: reportedFocus.current, active: true });
  }
  if (current && !settingsOpen && cardInAddress() !== current.id && !/(?:token|signin)=/.test(location.hash)) history.replaceState({ card: current.id }, '', cardAddress(current.id));

  // Focus mode. Turning it on keeps this card on screen, alone, and each card the person moves on to fills the screen the
  // same way. Turning it off gives the page back as the person left it, with one notification for the cards that arrived
  // meanwhile and that the person has not opened.
  // A card the person opens in focus mode is seen: it leaves the count and the notification at the end, which only name
  // the cards the person has not read yet. React allows this update during the draw, and draws again before it paints.
  if (focusMode && current && !focusMode.ids.includes(current.id)) {
    const mode = { ...focusMode, ids: [...focusMode.ids, current.id] };
    store.set(FOCUS_KEY, mode);
    focusModeRef.current = mode;
    setFocusMode(mode);
  }
  const arrived = focusMode ? arrivals(focusMode.ids, state, current && current.id) : [];
  const enterFocus = () => {
    if (!current) return;
    const queue = document.querySelector('.queue');
    const mode = { ids: state.cards.map((c) => c.id), pageY: window.scrollY, queueY: queue ? queue.scrollTop : 0 };
    const card = document.querySelector('.focus-card');
    if (card) { const r = card.getBoundingClientRect(); scrollAfterFocusRef.current = { cardShare: Math.max(0, -r.top) / (r.height || 1) }; }
    store.set(FOCUS_KEY, mode);
    setFocus(current.id);
    setFocusMode(mode);
  };
  const leaveFocus = () => {
    const mode = focusModeRef.current;
    if (!mode) return;
    const notice = releaseNotice(notifiable(state, arrived, groupBy, pins, collapsedGroups));
    if (notice) notify(notice.title, notice.body);
    focusModeRef.current = null;
    scrollAfterFocusRef.current = { pageY: mode.pageY, queueY: mode.queueY };
    store.del(FOCUS_KEY);
    setFocusMode(null);
  };
  leaveFocusRef.current = leaveFocus;
  toggleFocusRef.current = () => (focusModeRef.current ? leaveFocus() : enterFocus());
  // Focus belongs to the page, not to one card: an answer, Skip, a dismissal, a link to another card and the back button
  // move to that card and keep focus on. Only the focus button, its shortcut, Escape and the search shortcut end it.

  // Each card you open is a step in the browser's history, so back and forward move between them.
  const go = (id) => {
    // A card the person opens from the queue takes the column back from the settings pane.
    if (id && (id !== (current && current.id) || settingsOpen)) history.pushState({ card: id }, '', cardAddress(id));
    setSettingsOpen(false);
    if (current && current.id !== id) previousRef.current = current.id;
    setCleared(false);
    setFocus(id);
    // On a phone the card sits above the queue, so the page scrolls up to the card that opened. In focus mode the page
    // scrolls the card, so the next one opens at its top.
    if (id && (focusModeRef.current || window.matchMedia('(max-width: 760px)').matches)) scrollToRef.current = id;
  };
  // The card after this one, in the order the queue shows, wrapping around at the end.
  const next = (id) => after(order, id);
  // Skip opens the next card.
  const skip = () => { pinnedRef.current = null; go(next(current && current.id)); };
  // The shortcut runs the same handler, and a page with no card on screen has nothing to skip.
  skipRef.current = current ? skip : null;
  // The step keys take the key whenever a card is open, even at either end of the queue, where they open nothing, so the
  // page never scrolls under the card the person stays on. With no card open the key goes on to the browser.
  stepRef.current = current ? (step) => {
    const id = beside(order, current.id, step);
    if (id) { pinnedRef.current = null; go(id); }
    return true;
  } : null;
  // Open the card after the answered one, and say which card that was, for a caller that may have to come back.
  const moveOn = (id) => {
    // The queue of the draw the person answered in: the reply may already have moved their card to the outbox, and the
    // newest queue would no longer know where it stood.
    const then = next(id);
    const nextCard = then === id ? null : then;
    if (focusRef.current !== id) return { then: nextCard, touched: touchedRef.current, opened: false };
    pinnedRef.current = null;
    if (nextCard) go(nextCard);
    else {
      setFocus(null);
      // In focus mode the pane says nothing needs you, from the top of the screen.
      if (focusModeRef.current) window.scrollTo(0, 0);
    }
    return { then: nextCard, touched: touchedRef.current, opened: true };
  };
  // An answer opens the card after the answered one as soon as the inbox has it, so a card you skipped stays skipped.
  // Nothing it draws waits for the answer's reply: the next card is on screen, and its whole copy arrived ahead of time.
  const answered = (id, taken = true) => {
    // An answer the inbox refused leaves the card waiting, with what the person typed, so its notice stays and nothing moves.
    if (!taken) return;
    // The answer goes first, and its notice goes with it, without waiting for the state to catch up.
    sweepRef.current(stateRef.current, true, id);
    moveOn(id);
  };
  // A hand-over moves the card to another agent, which receives the answer, so the person is done with it: the page opens the
  // next card as it does after an answer, and draws the moved card from its own record of the move until the inbox's state
  // carries that move.
  const handedOverTo = (card) => {
    if (!card || !card.id) return;
    const move = card.reassignedFrom && card.reassignedFrom[card.reassignedFrom.length - 1];
    if (!move) return;
    // A read that started before this move answers without it, and would put the card back among the waiting ones. A
    // `lastPersonMove` never goes away, so the page keeps its own copy until a state arrives carrying it.
    movesRef.current[card.id] = { agent: card.agent, move };
    moveOn(card.id);
    refreshSoonRef.current();
  };
  // A card whose answer is on its way opens the next card now, before the answer leaves the page. What the next card shows
  // came from the inbox already, so the reply only decides whether this card comes back.
  const sendCard = (c) => {
    const entry = { at: Date.now(), version: c.version, ...moveOn(c.id) };
    setSending((all) => ({ ...all, [c.id]: entry }));
    setAnswerErrors((all) => (all[c.id] ? { ...all, [c.id]: '' } : all));
    return entry;
  };
  // A refused answer puts the card back with what the person typed, unless they have moved on to another card or typed
  // since the click. The form reads its draft, which this page kept because the inbox did not take the answer.
  const restore = (c, entry, why) => {
    setSending((all) => { if (!(c.id in all)) return all; const left = { ...all }; delete left[c.id]; return left; });
    // A value the page could not seal says why in its own field, so the card comes back without a second explanation.
    if (why) setAnswerErrors((all) => ({ ...all, [c.id]: why }));
    if (entry.opened && focusRef.current === entry.then && touchedRef.current === entry.touched) go(c.id);
  };
  // Why the inbox refused an answer, in the words it chose.
  const refusal = async (res) => {
    const body = await res.json().catch(() => ({}));
    return body.error || `the inbox answered ${res.status}`;  };
  // Send an answer. A request that gets no reply reads as one the inbox refused, so the card comes back with its draft.
  const noReply = () => new Response(JSON.stringify({ error: 'the inbox did not answer. Try again in a moment' }), { status: 503, headers: { 'content-type': 'application/json' } });
  const postAnswer = (id, body) => api(`${BASE}v1/cards/${id}/answer`, body).catch(noReply);
  const open = (id) => { go(id); setFresh((f) => ({ ...f, [id]: false })); };
  // Dismiss closes the card without telling the agent, and the inbox keeps what the person had on screen as a draft that
  // only the owner reads. The card leaves the queue for Sent, as an answer does.
  const dismiss = async (c, values, comment) => {
    const waited = withdrawPrompt(c.id);
    const res = await api(`${BASE}v1/cards/${c.id}/dismiss`, { values, comment }).catch(noReply);
    if (!res.ok) {
      if (waited) saysWhy(c.id, `the inbox did not dismiss the card (${await refusal(res)}), and the answer that waited for your passkey did not go. Send it again, or dismiss the card again`);
      return;
    }
    store.del(`draft:${c.id}:${c.version}`);
    store.del(`draft:${c.id}:comment`);
    forgetEdits(c.id);
    // The remarks were the person's own words, and a dismissal tells the agent nothing.
    clearRemarks(c.id);
    forgetSecrets(c.id);
    clearSecretMarks(c.id);
    answered(c.id);
  };
  const picksOf = (c) => approvalPicks[`${c.id}:${c.version}`] || {};
  const toggleApproval = (c, i, on) => { answerChanged(c); begin(c); if (on) readCarrier(c); setPick(c, i, on); };
  const setPick = (c, i, on) => setApprovalPicks((all) => {
    const next = { ...all, [`${c.id}:${c.version}`]: { ...(all[`${c.id}:${c.version}`] || {}), [i]: on } };
    store.set('approvalPicks', JSON.stringify(next));
    return next;
  });
  const changeEdits = (change) => setApprovalEdits((all) => {
    const next = change(all);
    store.set('approvalEdits', next);
    return next;
  });
  // An emptied sentence turns its approval off, so words typed after it wait for a click of their own.
  const editApproval = (c, i, pane, text) => {
    answerChanged(c);
    changeEdits((all) => ({ ...all, [c.id]: { ...all[c.id], [i]: { pane, text } } }));
    if (!text.trim()) toggleApproval(c, i, false);
  };
  // Once the inbox has the answer, or the person let the card go, the edits leave this device. One that was not typed stays.
  const forgetEdits = (id, answer) => { if (begunAt.current[id] !== undefined) markBegun(id, undefined); return changeEdits(({ [id]: edits, ...rest }) => {
    const kept = Object.entries(edits || {}).filter(([i]) => answer?.approvalResults?.[i]?.error);
    return kept.length ? { ...rest, [id]: Object.fromEntries(kept) } : rest;
  }); };

  // A secret the agent holds ends on a click, from a card already answered. The inbox records the end, and the agent's
  // stream tells the session, which finds the variable empty at its next command.
  const forgetSecret = async (c, id) => {
    const res = await api(`${BASE}v1/secrets/${encodeURIComponent(id)}`, {}, 'DELETE');
    if (!res.ok) return (await res.json().catch(() => ({}))).error || `the inbox answered ${res.status}`;
    setForgottenSecrets((all) => ({ ...all, [c.id]: [...(all[c.id] || []), id] }));
    // The record ended, so the inbox's own state and the card's copy follow it.
    refreshRef.current();
    return null;
  };

  // Forward and Hand over take what the person filled in with them, unless a field on the card acts for the asking
  // session alone: then the answer stays, and the card goes without it.
  const answerStays = (c) => holdsSealedField(c) || (!c.closed && Object.values(picksOf(c)).some(Boolean)) || (secretMarks[c.id] || []).length > 0;
  const passOn = (c, mode, values, comment) => {
    withdrawPrompt(c.id, 'you chose to pass the card on while its passkey prompt was open. Send the answer again if you still want to');
    const stays = answerStays(c);
    const images = pastedImages.payload(c.id);
    const comments = readRemarks(c.id);
    const all = { ...values, ...(c.closed ? {} : approvalValues(c, picksOf(c), approvalEdits[c.id])) };
    const filled = !!(comment || images.length || comments.length) || isFilled(all);
    const answer = !stays && filled ? { values: all, comment, ...(comments.length ? { comments } : {}), version: c.version, ...(images.length ? { images } : {}) } : null;
    // A comment that does not travel in an answer can travel as the note of a hand-over, which starts from it.
    setOutgoing({ card: c, mode, stays, answer, typed: mode === 'hand-over' && !answer ? unsentComment(c) : '' });
  };
  const passedOn = ({ card: c, mode, answer }, name, noted, moved, carried) => {
    setOutgoing(null);
    if (answer) {
      forgetEdits(c.id);
      clearPasted(c.id);
      forgetDrafts(c.id);
      clearRemarks(c.id);
    } else if (carried === true) forgetComment(c);
    // A hand-over moved the card, so it carries the move for the next time the person opens it, and needs no line.
    if (mode === 'hand-over') return handedOverTo(moved);
    const holder = agentName(c.agent, state.cards, state.presence);
    const sent = `Sent a copy to ${name}${noted ? ', with your note' : ''}. `;
    const gets = c.deliver === 'none' ? 'and sends its answer to no agent' : answer ? 'which received your answer' : 'which still gets its answer';
    setForwardNotes((all) => ({ ...all, [c.id]: `${sent}The card stays with ${holder}, ${gets}.` }));
    if (answer) answered(c.id);
    else { pinnedRef.current = null; go(next(c.id)); }
    refreshSoonRef.current();
  };

  // What an open passkey prompt belongs to: the card as it stood at the click, and what the answer says. What the person
  // does to that card next replaces the answer that waits, so it withdraws the prompt.
  const standing = (id) => {
    const { cards, answers, states } = stateRef.current;
    const c = cards.find((x) => x.id === id);
    return JSON.stringify([c && c.version, c && c.agent, states[id] === 'closed', answers[id] && answers[id].savedAt]);
  };
  // The drafts an answer is made of, as this device keeps them. A value typed in a sealed field is in none, since only the
  // page's memory has it: a change to one withdraws the prompt as it happens, like any other input on the card.
  const draftsOf = (c) => ({
    form: JSON.stringify(store.get(`draft:${c.id}:${c.version}`)),
    comment: JSON.stringify(store.get(`draft:${c.id}:comment`)),
    remarks: JSON.stringify(readRemarks(c.id)),
    images: JSON.stringify(pastedImages.list(c.id).map((x) => x.key)),
    edits: JSON.stringify((store.get('approvalEdits') || {})[c.id]),
  });
  // Once the inbox has an answer, the drafts it was made of leave this device. One that changed since is not in it.
  const forgetSent = (c, sent, saved, revoked = []) => {
    const now = draftsOf(c);
    const same = (k) => now[k] === sent[k];
    if (same('edits')) forgetEdits(c.id, saved);
    if (same('images')) clearPasted(c.id);
    if (same('remarks')) clearRemarks(c.id);
    if (same('form')) store.del(`draft:${c.id}:${c.version}`);
    setSecretMarks((all) => ({ ...all, [c.id]: (all[c.id] || []).filter((x) => !revoked.includes(x)) }));
  };
  const saysWhy = (id, why) => setAnswerErrors((all) => ({ ...all, [id]: why }));
  const isWaiting = (id) => { const open = signingRef.current; return !!open && open.id === id && !open.abort.signal.aborted; };
  const withdrawPrompt = (id, why) => {
    if (!isWaiting(id)) return false;
    signingRef.current.abort.abort();
    if (why) saysWhy(id, why);
    return true;
  };
  // The prompt goes at once, and the reason shows after the event: a redraw in the middle of an input event would put back
  // the field's old text over what the person typed.
  const answerChanged = (c) => { if (withdrawPrompt(c.id)) setTimeout(() => saysWhy(c.id, ANSWER_CHANGED)); };

  // An approval that a carrier types goes out signed. The passkey signs before the card leaves the screen, over the values
  // this answer sends. `said` is the form and the comment, so a second click on the same answer does nothing, while another
  // answer to the card replaces the one that waits. `reread` reads an HTML card's fields again, which the page cannot watch.
  // It answers null when nothing goes: the person cancelled the prompt, or did something else with the card, or the card
  // changed.
  const signed = async (c, approved, said, reread) => {
    const what = JSON.stringify([said, approved]);
    const waiting = signingRef.current;
    if (isWaiting(c.id)) {
      if (waiting.what === what) return null;
      withdrawPrompt(c.id);
    }
    if (!Object.values(approved).some(Boolean)) return {};
    if (waiting && !waiting.abort.signal.aborted) {
      saysWhy(c.id, `the passkey prompt of “${waiting.title}” is still open. Finish or cancel it, then send this answer again`);
      return null;
    }
    const mine = { id: c.id, title: c.title, what, abort: new AbortController() };
    const before = standing(c.id);
    const drafts = JSON.stringify(draftsOf(c));
    let stuck = false;
    signingRef.current = mine;
    mine.done = (async () => {
      // A browser opens one prompt at a time, so this one waits until the withdrawn one is gone. A browser or a password
      // manager may keep that one open, and then only the person can close it.
      if (waiting) stuck = await Promise.race([waiting.done.then(() => false), new Promise((r) => { setTimeout(r, PROMPT_CLOSE_MS, true); })]);
      if (stuck) throw new Error('the earlier passkey prompt is still open. Close it, then send the answer again');
      // A result says which version it describes. A patch of the pull requests alone carries it to the new version, so a
      // sentence typed before one needs no passkey again, while a revision that asks again does.
      const last = detail && detail.card && detail.card.id === c.id && detail.answer;
      const results = last ? (last.approvalResults || []).map((r) => (r && (r.version ?? last.version) === c.version ? r : null)) : undefined;
      const approvals = await signApprovals(c, approved, results, mine.abort.signal);
      if (approvals.sealed && reread && JSON.stringify(await reread()) !== JSON.stringify(said[0])) throw new Error(ANSWER_CHANGED);
      return approvals;
    })().then((approvals) => ({ approvals }), (e) => ({ why: String((e && e.message) || e) }));
    mine.done.then(() => { if (signingRef.current === mine) signingRef.current = stuck ? waiting : null; });
    const { approvals, why } = await mine.done;
    if (mine.abort.signal.aborted) return null;
    if (why) saysWhy(c.id, why);
    else if (standing(c.id) !== before) saysWhy(c.id, 'the card changed while its passkey prompt was open. Read it again, then send your answer');
    else if (approvals.sealed && JSON.stringify(draftsOf(c)) !== drafts) saysWhy(c.id, ANSWER_CHANGED);
    else return approvals;
    return null;
  };

  async function onAction(c, ev) {
    if (ev.humanFriendlyMessage === 'skip' || ev.humanFriendlyMessage === 'Skip for now') return skip();
    const { values: picked, comment } = formValues(ev.formState);
    if (ev.humanFriendlyMessage === 'dismiss') return dismiss(c, answerValues(c, picked), comment);
    if (ev.humanFriendlyMessage === 'forward') return passOn(c, 'forward', answerValues(c, picked), comment);
    if (ev.humanFriendlyMessage === 'hand over') return passOn(c, 'hand-over', answerValues(c, picked), comment);
    if (c.kind === 'blocked' && ev.humanFriendlyMessage !== 'send answer') return openSession(`v1/cards/${c.id}/open`, {}).then(openFailed(c.id));
    // Approvals on a closed card are never sent, so an answer to one carries none.
    const approved = c.closed ? {} : approvalValues(c, picksOf(c), approvalEdits[c.id]);
    const approvals = await signed(c, approved, [picked, comment]);
    if (!approvals) return;
    // The next card opens now, and the answer goes behind it. Nothing the page draws reads the reply.
    const sent = draftsOf(c);
    const entry = sendCard(c);
    let sealed;
    // A secret that cannot be sealed stops the answer, and its field says why: the person typed it to send it.
    try { sealed = await sealSecrets(c.id, secretFieldsOf(c), c.version); } catch { return restore(c, entry, ''); }
    const values = { ...answerValues(c, picked), ...sealed, ...approved };
    const images = pastedImages.payload(c.id);
    // The remarks the person anchored to text on the card travel with the answer that carries them, each with its quote.
    const comments = readRemarks(c.id);
    // The secrets the person unchecked on this card go with the answer, which is the only thing that revokes them.
    const revokeSecrets = secretMarks[c.id] || [];
    // Approving a pairing on a sealed inbox hands the client the inbox key, sealed to the public key it sent.
    let pairing;
    try { pairing = await pairingKey(c, values); } catch (e) { return restore(c, entry, `The inbox key could not be sealed to this client: ${e.message || e}`); }
    const res = await postAnswer(c.id, { values, ...approvals, ...pairing, comment, ...(comments.length ? { comments } : {}), version: c.version, ...(images.length ? { images } : {}), ...(revokeSecrets.length ? { revokeSecrets } : {}) });
    // A refusal brings the card back, with its text and the reason, and the answers the person sends next still go.
    if (!res.ok) {
      const why = await refusal(res);
      // A card with a privileged action says why nothing ran in the field that asked for the password, and on the card.
      if (c.privileged?.length) refusePrivileged(c.id, c.privileged, why);
      return restore(c, entry, why);
    }
    // The reply carries the answer, so the outbox shows it now instead of waiting for the next read of the whole state.
    const saved = await res.json().catch(() => null);
    applyAnswer(c.id, saved);
    // The inbox has it, so its notice goes and the draft the person sent leaves this device.
    sweepRef.current(stateRef.current, true, c.id);
    forgetSecrets(c.id);
    forgetSent(c, sent, saved, revokeSecrets);
  }

  // Send the draft of a card its agent took back, as a late answer. The page stays on the card, which then shows the
  // answer and says it went after the card closed. It answers why it failed, or nothing once it is sent.
  const sendLate = async (c, draft) => {
    let sealed;
    try { sealed = await sealSecrets(c.id, secretFieldsOf(c), c.version); } catch (e) { return String(e.message || e); }
    const images = pastedImages.payload(c.id);
    const revokeSecrets = secretMarks[c.id] || [];
    // The remarks the card waited with travel with the late answer, as the answer draft does.
    const comments = readRemarks(c.id);
    const res = await postAnswer(c.id, { values: { ...draft.values, ...sealed }, comment: draft.comment, ...(comments.length ? { comments } : {}), version: c.version, ...(images.length ? { images } : {}), ...(revokeSecrets.length ? { revokeSecrets } : {}) });
    if (!res.ok) return (await res.json().catch(() => ({}))).error || `the inbox answered ${res.status}`;
    clearPasted(c.id);
    forgetSecrets(c.id);
    clearSecretMarks(c.id);
    forgetDrafts(c.id);
    clearRemarks(c.id);
    return null;
  };
  // Discard the draft of a card its agent took back. The form under the closed line starts empty again.
  const discardLate = (c) => {
    clearPasted(c.id);
    forgetSecrets(c.id);
    forgetDrafts(c.id);
    setDiscarded((d) => ({ ...d, [c.id]: (d[c.id] || 0) + 1 }));
  };

  // A text with each match of the search drawn as a <mark>.
  const marked = (text) => (terms.length ? highlightParts(text, terms).map((p, i) => (p.hit ? h('mark', { key: i }, p.text) : p.text)) : text);
  // The inbox asked this session for a card, and this one answers. A card the session chose to send carries no mark, so
  // the chip says why this card is here. It stays quieter than the priority beside it.
  const askedChip = () => h('span', { className: 'asked', title: 'The inbox asked this session for a card, and this one answers. A card the session chose to send carries no mark.' }, 'Asked for');
  // A card shows its new label while it arrived since the page opened and still waits for the person. An answer ends the
  // wait at the click, whether the card was clicked or opened by the answer to the card before it, so the label leaves it
  // then. A card handed to another agent is not waiting for the person either.
  const isFresh = (c) => !!fresh[c.id] && waiting(st(c)) && !handedOver(c, read);
  const item = (c, dim) => {
    const s = st(c);
    // A card the person handed to another agent moved to that agent, so it raises no hand and shows no level: the person is
    // done with it, and the row says where it went instead.
    const handed = handedOver(c, read);
    const prio = h('span', { className: `prio small ${levelOf(c)}` }, label(levelOf(c)));
    // Every card that waits for you raises its hand.
    const hand = current && current.id === c.id ? 'open-filled' : 'open';
    // An answer in the outbox that no session will read shows the not-connected icon in place of the saved one.
    const mark = outboxMark(c, read);
    const icon = s === 'closed' ? closedIcon(c.closed) : handed ? 'moved' : waiting(s) ? hand : mark ? mark[0] : s;
    const tip = s === 'closed' ? closedTip(c.closed)
      : handed ? `Handed over to ${agentName(c.lastReassignment?.to ?? '', state.cards, state.presence)}`
        : mark ? mark[1] : STATE_LABEL[s];
    // A raised hand takes the color of the card's priority level.
    const color = icon === hand ? (levels.find((l) => l.id === levelOf(c)) || {}).color : undefined;
    const snippet = (matches.get(c.id) || {}).snippet;
    return h('button', { key: c.id, className: `q${current && current.id === c.id ? ' focus' : ''}${dim ? ' dim' : ''}`, onClick: () => open(c.id) },
      h('span', { className: 't' }, h('span', { className: 't-title' }, marked(c.title)), isFresh(c) && h('span', { className: 'new' }, 'new'), waiting(s) && !handed && groupBy !== 'priority' && prio, c.asked && askedChip(),
        snippet && h('span', { className: 'snippet' }, h('span', { className: 'snippet-label' }, `${snippet.label}: `), snippet.before, h('mark', null, snippet.hit), snippet.after),
        s === 'closed' && handledLine(c.closed)),
      h(Icon, { name: icon, tip, cls: `s ${s}`, color }));
  };
  // What the owner recorded when they forwarded an entry or marked it handled, under the entry in Sent.
  const handledLine = (closed) => { const text = handledOutcome(closed); return text && h('span', { className: 'handled' }, text); };
  // A message the person sent is no card of the queue, so its row opens nothing. It names the agent it went to, and its
  // icon says where it stands: on its way, held because its target has gone, or closed by the owner.
  const messageItem = (m, dim) => {
    const to = agentName(m.agent, state.cards, state.presence);
    const [icon, tip] = messageMark(m) ?? (m.deliveredAt ? ['delivered', `Delivered to ${to}, not acknowledged yet`] : ['answered', `Waiting for ${to} to connect`]);
    return h('div', { key: `message:${m.id}`, className: `q message${dim ? ' dim' : ''}`, 'data-message': m.id },
      h('span', { className: 't' }, h('span', { className: 't-title' }, m.title), h('span', { className: 'to' }, `To ${to}`), m.closed && handledLine(m.closed)),
      h(Icon, { name: icon, tip, cls: `s ${m.closed ? 'closed' : m.held ? 'not-connected' : 'answered'}` }));
  };
  // A group heading is a button: a triangle at the left of its name opens or collapses the group, and a collapsed
  // group keeps its heading and its count while its cards hide. A collapsed group that holds a card new since the page
  // opened shows the card's own new label once on its heading, never a count of new cards.
  // A heading's tip says what the group holds, and its lead sits right after the name, such as a pinned agent's send icon.
  const group = (title, items, empty, cls, action, collapseId, key = title, note, { tip, lead, messages = [] } = {}) => {
    const shut = !!collapseId && collapsedGroups.has(collapseId);
    if (terms.length && !items.length && !messages.length) return null;
    const hidesNew = shut && items.some(isFresh);
    return h(React.Fragment, { key },
      // A group heading folds like the Agents section above it, so both share the fold-heading rules; the level tells
      // the section apart from the groups of cards it holds.
      h('h3', { className: cls ? `${cls} fold-heading` : 'fold-heading' },
        // A click on the blank part after a lead folds the group as the button does; the button itself takes the keys.
        h('span', collapseId && lead
          ? { className: 'fold-lead folds', onClick: (e) => { if (e.target === e.currentTarget) toggleGroup(collapseId); } }
          : { className: 'fold-lead' },
          collapseId
            ? h('button', { type: 'button', className: 'fold', 'aria-expanded': !shut, 'data-tip': tip, onClick: () => toggleGroup(collapseId) },
              h('span', { className: 'fold-tri', 'aria-hidden': 'true' }, '▸'),
              h('span', { className: 'fold-name' }, title, shut && items.length + messages.length > 0 && ` (${items.length + messages.length})`),
              hidesNew && h('span', { className: 'new' }, 'new'))
            : title,
          lead),
        action),
      note && h('p', { className: 'note ok agent-sent', role: 'status' }, note),
      // The cards you sent are done with: they read dimmer than the ones that wait for you.
      !shut && (items.length || messages.length ? [...items.map((c) => item(c, cls === 'sent')), ...messages.map((m) => messageItem(m, cls === 'sent'))] : h('div', { className: 'empty' }, empty)));
  };

  // A pin's control: a tag pin reads its key and value, and an agent pin the name the person knows that agent by.
  const pinControl = (pin, on) => (Array.isArray(pin)
    ? h(TagPin, { tag: pin, on, onToggle: togglePin })
    : h(AgentPin, { agent: pin.agent, name: agentName(pin.agent, state.cards, state.presence), on, onToggle: togglePin }));
  // A tag key saved as Group by stays on offer after its last card leaves, so the choice still reads.
  const groupTags = groupBy.startsWith('tag:') && !tagKeys.includes(groupBy.slice(4)) ? [...tagKeys, groupBy.slice(4)] : tagKeys;
  // The search sits in the queue beside Group by, next to the list it filters, so the pointer travels less between them.
  const searchField = h('input', {
    ref: searchRef, type: 'search', className: 'search-field', value: query, autoComplete: 'off', spellCheck: false,
    'aria-label': 'Search cards', 'aria-keyshortcuts': IS_MAC ? 'Meta+K' : 'Control+K',
    placeholder: IS_MAC ? 'Search  ⌘K' : 'Search  Ctrl+K',
    onChange: (e) => setQuery(e.target.value),
    onKeyDown: (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setQuery('');
      const back = beforeSearchRef.current;
      beforeSearchRef.current = null;
      if (back && back.isConnected && back !== document.body) back.focus(); else e.currentTarget.blur();
    },
  });
  const queue = h('nav', { className: 'queue' },
    terms.length > 0 && h('div', { className: 'search-count', role: 'status' }, searchCount(hits, outboxMessages.length + sentMessages.length)),
    h('div', { className: 'queue-head' },
      h('label', { className: 'group-by' }, 'Group by ',
      h('select', { value: groupBy, onChange: (e) => { setGroupBy(e.target.value); saveSettings({ groupBy: e.target.value }); } },
        h('option', { value: 'none' }, 'nothing'), h('option', { value: 'priority' }, 'priority'), h('option', { value: 'agent' }, 'agent'),
        h('option', { value: 'recency' }, 'last modified'),
        groupTags.map((k) => h('option', { key: k, value: `tag:${k}` }, k)))),
      searchField),
    systems.length > 0 && group('Needs your approval', systems, '', 'system', undefined, SECTION_ID.system),
    pinnedGroups.map(({ pin, title, id, items }, i) => group(title, items, 'Nothing waiting', 'pinned',
      h(React.Fragment, null,
        h(PinMove, { title, up: i > 0, down: i < pinnedGroups.length - 1, onMove: (delta) => movePinBy(pin, delta) }),
        pinControl(pin, true)),
      id, id,
      !Array.isArray(pin) && sentNotes[pin.agent],
      // A tag pin names a value, and only an agent pin has a session to write to, so only it carries the paper plane,
      // right after the name it sends to.
      { lead: !Array.isArray(pin) && h(AgentSendIcon, { agent: pin.agent, name: title, onOpen: setSendTo }) })),
    groups.length ? groups.map(([title, items, tag, id]) => group(title, items, 'Nothing waiting', undefined, tag && h(TagPin, { tag, on: false, onToggle: togglePin }), id)) : group('Waiting for you', [], 'Nothing waiting'),
    group('Outbox', outbox, 'Empty', 'sent', undefined, SECTION_ID.outbox, undefined, undefined, { tip: 'Answered or sent, not read by the agent yet', messages: outboxMessages }),
    group('Sent', sent, 'Nothing sent yet', 'sent', (clearable.length + closedMessages.length > 0 || heldOutbox.length + heldMessages.length > 0) && h(ClearButton, { count: clearable.length, held: heldOutbox.length, messages: heldMessages.length, closedMessages: closedMessages.length }), SECTION_ID.sent, undefined, undefined, { tip: 'Newest first', messages: sentMessages }),
    // Every agent the inbox knows, at the foot of the column below the cards: the column holds the list, so no dialog
    // hides it, and this device remembers whether it is folded.
    h(AllAgents, { state, pins, onTogglePin: togglePin, open: !collapsedGroups.has(SECTION_ID.agents), onToggleOpen: () => toggleGroup(SECTION_ID.agents) }));

  // The gear opens the pane as a step in the history, and closing it steps back, so Back and the gear agree. A pane the
  // address opened has no step of its own to go back to, so closing it leaves the address without #settings.
  const openSettings = () => { history.pushState({ settings: true }, '', addressWithKey(`${location.pathname}#settings`, inboxKey.get())); setSettingsOpen(true); };
  const closeSettings = () => {
    if (history.state && history.state.settings) { history.back(); return; }
    history.replaceState(null, '', current ? cardAddress(current.id) : addressWithKey(location.pathname, inboxKey.get()));
    setSettingsOpen(false);
  };
  closeSettingsRef.current = closeSettings;
  const pinDone = () => { settingPinRef.current = false; setPinForm(null); reloadPin(); if (connRef.current) connRef.current.connect(); };
  const pinFormOf = (offer) => h(PinForm, {
    set: !!(pin && pin.set),
    offer,
    onDone: pinDone,
    onBusy: (busy) => { settingPinRef.current = busy; },
    // Skip asks again the next time the page opens. Never ask again is stored in the inbox.
    onSkip: () => setPinForm(null),
    onNever: () => neverAsk().then(() => { setPinForm(null); reloadPin(); }),
    ...(offer ? {} : { className: 'pin-form settings-pin-form' }),
  });

  let main;
  // The settings pane comes first, so a card that is still loading never hides it.
  if (settingsOpen) {
    main = h(SettingsPane, {
      resume: (state.settings || {}).resume, onResume: (resume) => api(`${BASE}v1/settings`, { resume }, 'PUT'),
      telemetry, onTelemetry: changeTelemetry,
      pin, pinForm: pinForm === 'change' && pinFormOf(false), onPin: () => setPinForm('change'),
      onClose: closeSettings,
    });
  } else if (!current && fetchingOutside) {
    main = h('div', { className: 'focus-card done', 'aria-busy': 'true' }, 'Loading the card…');
  } else if (!current && notFound) {
    main = h('div', { className: 'focus-card done' }, `This inbox has no card ${notFound}. The inbox deletes a cleared card 30 days after you clear it.`);
  } else if (!current) {
    // Every waiting card can sit out of sight in a collapsed group, so the pane says that instead of reporting an empty inbox.
    const allHidden = pending.length > 0 && pending.every((c) => all.hidden.has(c.id));
    // In focus mode the pane fills the screen with the button that leaves focus, and the next card that arrives opens here.
    main = h('div', { className: 'focus-card done' },
      focusMode && h('div', { className: 'meta' }, h(FocusToggle, { on: true, arrived: arrived.length, onToggle: () => toggleFocusRef.current() })),
      cleared && pending.length ? 'No card selected. Pick a card from the list.'
        : allHidden ? 'Every waiting card is in a collapsed group. Open the group in the list to see its cards.'
          : 'Nothing needs you. New cards appear here on their own.');
  } else if (!detail || !detail.card) {
    main = h('div', { className: 'focus-card done', 'aria-busy': 'true' }, `Loading ${current.title}…`);
  } else {
    const draw = () => {
    const a = detail.answer;
    // The secrets this agent holds, from the reply's own list of live records, less the ones the person forgot here.
    const heldSecrets = (current.heldSecrets || []).filter((s) => s.state === 'live' && !(forgottenSecrets[current.id] || []).includes(s.id));
    // The secrets the person unchecked on this card: they go with its answer, and with a late one.
    const revokeSecrets = secretMarks[current.id] || [];
    // A card the state leaves out has its state in its own copy.
    const s = st(current) || detail.state;
    const pres = presenceOf(current, state);
    const prevDetail = current.follows ? details.get(byId[current.follows]) : undefined;
    const prev = prevDetail && prevDetail.card;
    const texts = [current.text, current.recommendation, ...current.replies.map((r) => r.text), prev && prev.text];
    // A body's prose draws card links too, so the cards it names load with the ones the text names.
    if (detail.card.body) texts.push(detail.card.body);
    linked.want([...new Set([...linkIds(...texts), ...ownLinkIds(location.href, ...texts)])].filter((id) => !byId[id]));
    // Each card link says how its card ended: from the state for a card on show, from the lookup for one it leaves out.
    const links = { byId, open, lookup: linked.get, outcomeOf: (id) => summaryOutcome(byId[id], state.states[id], state.answers[id]) };
    const after = current.followedBy && byId[current.followedBy];
    const draftKey = `draft:${current.id}:${current.version}`;
    const backlinks = visible.filter((c) => c.id !== current.id && (c.links || []).includes(current.id));
    const o = current.origin || {};
    const recommendationText = (text) => h(LinkedText, { ...links, text, diagrams: current.kind !== 'system', files: current.localFiles ? current.id : undefined });
    // A body's prose draws as the card's text does, and keeps the heading levels it writes, as a body always drew them.
    const proseText = (text) => h(LinkedText, { ...links, text, diagrams: current.kind !== 'system', files: current.localFiles ? current.id : undefined, headings: 0 });
    // Approvals are the person's input, so they sit in the answer area, before the comment field, and never between the
    // parts the agent wrote. Approvals on a closed card are never sent, so a card closed before a live answer offers none.
    const approvals = current.approvals && current.approvals.length > 0 && !(current.closed && (!a || a.late))
      ? h(Approvals, { card: current, answer: a, picks: picksOf(current), edits: approvalEdits[current.id], onToggle: (i, on) => toggleApproval(current, i, on), onEdit: (i, pane, text) => editApproval(current, i, pane, text) })
      : null;
    // A revision of a card the person began to answer: the words above Send may not be the ones they began on.
    const revised = !a && begunAt.current[current.id] !== undefined && current.version > begunAt.current[current.id]
      ? h('div', { className: 'note warn revised-note', role: 'status' },
        h('span', null, `The agent revised this card at ${clock(current.updatedAt)}. Read it again${current.approvals && current.approvals.length && !Object.values(picksOf(current)).some(Boolean) ? ': your approvals are off.' : ' before you send.'}`),
        h('button', { type: 'button', onClick: () => dismissRevised(current) }, 'Dismiss'))
      : null;
    const beforeSend = revised || approvals ? h(React.Fragment, null, revised, approvals) : null;
    // A form with no comment field, and a card that takes no answer, show them where the form is or would be.
    const inForm = !current.archivedAt && !(current.broadcast && !current.closed) && (current.html !== undefined || hasCommentField(current));
    // The remarks on the card's own words and the ones on its HTML page are two lists of the same answer.
    const remarks = { sent: a ? a.comments : undefined, resetAt: a ? a.savedAt : 0, enabled: !current.archivedAt && !current.broadcast && current.closed?.kind !== 'dismissed' };
    const card = h('div', { className: 'focus-card', 'data-card': current.id, onInputCapture: () => { answerChanged(current); begin(current); }, onClickCapture: (e) => { if (e.target instanceof Element && e.target.closest('[role="radio"], [role="checkbox"]')) { answerChanged(current); begin(current); } }, ref: (el) => {
      cardBoxRef.current = el;
      if (!el || scrollToRef.current !== current.id) return;
      scrollToRef.current = null;
      requestAnimationFrame(() => el.scrollIntoView({ block: 'start' }));
    } },
      // The header: the card's state and its actions, who sent it, and its own tags.
      h(CardHeader, { key: `head:${current.id}`, card: current, state, lead: h(React.Fragment, null,
        h('span', { className: `prio ${levelOf(current)}`, title: (levels.find((l) => l.id === levelOf(current)) || {}).definition }, label(levelOf(current))),
        current.asked && askedChip(),
        // The state carries only the triage state on each card summary, so the mark reads the full card the pane loaded.
        h(CardMarks, { card: current, loaded: detail.card })),
        status: h(React.Fragment, null,
        current.status && h('span', { className: 'status' }, current.status),
        // An orphaned card's one notice is its presence pill, which says both that the session is not connected
        // and that another session can take the card.
        STATE_LABEL[s] && ['in-triage', 'held'].includes(s) && h('span', { className: 'status warn' }, STATE_LABEL[s]),
        pres && !current.archivedAt && h(PresencePill, { pres })),
        focusToggle: h(FocusToggle, { on: !!focusMode, arrived: arrived.length, onToggle: () => toggleFocusRef.current() }),
        onOpenSession: o.herdrPane && current.kind !== 'blocked' ? () => openSession(`v1/cards/${current.id}/open`, {}).then(openFailed(current.id)) : undefined,
        // A system card an agent asked for names that agent, as the agent's own card does, and the person still answers it.
        tags: { tags: current.tags, isPinned, onToggle: togglePin, maxChars: (state.settings || {}).maxTagChars, agentPinned: isAgentPinned(current.proposedBy || current.agent) } }),
      forwardNotes[current.id] && h('div', { className: 'note ok forward-sent', role: 'status' }, forwardNotes[current.id]),
      openErrors[current.id] && h('div', { className: 'note warn', role: 'alert' }, `The session did not open: ${openErrors[current.id]}`),
      // Under the pill, what happens to the answer of a session with no connection, and the command that starts it. Its key
      // differs from the form's: two siblings with the same key make React mount the first again on each render.
      !current.archivedAt && h(StartLine, { key: `start:${current.id}`, card: current, start: detail.start, presence: state.presence[current.agent], answer: a }),
      // The inbox refused the answer this card sent, and the card came back with what the person typed.
      answerErrors[current.id] && h('div', { className: 'note warn', role: 'alert' }, `Your answer did not reach the inbox: ${answerErrors[current.id]}. What you typed is still on the card.`),
      triageNote(current) && h('div', { className: 'note' }, triageNote(current)),
      current.triage && ['held', 'returned'].includes(current.triage.state) && h('div', { className: 'note warn' },
        `${current.triage.by || 'An extension'} ${current.triage.state === 'held' ? 'held this card' : 'sent this card back'}: ${current.triage.reason || 'no reason given'}`,
        current.triage.state === 'held' && h('button', { className: 'btn', style: { marginLeft: 8 }, onClick: () => api(`${BASE}v1/cards/${current.id}/release`, {}) }, 'Release')),
      // A cleared card opens only from a link to it. It shows what it asked, under the line that says how it ended, and
      // takes no answer, since the outbox would never show one.
      current.archivedAt && h('div', { className: 'note' }, `Cleared on ${new Date(current.archivedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}. It takes no answer.`),
      // A card that changed hands says so, each time, with why: one that moved silently would read as the new agent's own.
      // A hand-over the person wrote a note with shows the note under the line, so they read what they said with it.
      reassignments(current, state.cards, state.presence).flatMap((r) => [
        h('div', { className: 'note reassigned', key: `reassigned-${r.at}` }, `${r.text} · ${time(r.at)}`),
        r.note && h('div', { className: 'note hand-over-note-text', key: `hand-over-note-${r.at}` }, r.note),
      ]),
      // A name this card asks for that its agent already holds from another card: a value sent here replaces that one, and
      // the person reads so above the form rather than learning it from the agent's next command.
      !a && !current.archivedAt && (current.replaces || []).map((r) => h('div', { key: `replaces-${r.secret.id}`, className: 'note warn', role: 'note' },
        `The agent already holds ${r.secret.name} from "${(state.cards.find((c) => c.id === r.secret.card) || {}).title || r.secret.card}", until ${new Date(r.secret.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}. A value you send here replaces it.`)),
      after && h('div', { className: 'chain' }, 'Followed by ', h('a', { onClick: () => open(after.id) }, after.title)),
      // Replies agents sent before linked follow-ups stay on the card. No new reply can appear: a follow-up is a card that follows this one.
      current.replies.slice().reverse().map((r) => h('div', { className: 'reply-msg', key: r.at }, h('b', null, `Agent reply · ${time(r.at)}`), h(LinkedText, { ...links, text: r.text, diagrams: false }))),
      a && a.late && h('div', { className: 'note late' }, `You sent this answer after the agent took the card back (${CLOSED_LABEL[a.late.kind] || 'Closed'}: ${a.late.outcome}). It went to the agent marked as a late answer, with that outcome quoted.`),
      a && h('div', { className: 'note ok' }, `Your answer: ${describe(current, a)}`),
      // A grant stays revocable on a card in the outbox or Sent until its ceiling passes, and a secret the agent holds
      // ends here too, on a click, since an answered card takes no answer to carry the revocation.
      a && h(GrantRevoke, { card: current, answer: a }),
      a && h(SecretHoldings, { secrets: heldSecrets, cards: state.cards, onForget: (id) => forgetSecret(current, id) }),
      a && a.images && a.images.length > 0 && h(Attachments, { files: a.images }),
      h('h2', { className: 'card-title' }, current.title),
      !current.broadcast && current.text && h(LinkedText, { ...links, text: current.text, diagrams: current.kind !== 'system', files: current.localFiles ? current.id : undefined }),
      // The agent's recommendation, drawn by the page on every kind of card, so it reads as the conclusion and never gets lost.
      // When it names one of the options, it sits inside that option instead, so the card says it once.
      current.recommendation && !recommendedOptions(current).inside && h('div', { className: 'recommendation' }, h('strong', { className: 'label' }, 'Recommendation'), recommendationText(current.recommendation)),
      current.attachments && h(Attachments, { files: current.attachments, card: current.id }),
      // The remarks on the card's text, each under the words it quotes, so the person sees what the answer will carry before
      // the form that sends it. The icon they add one with is drawn over the selection itself.
      h(Anchors, { key: `anchors:${current.id}`, card: current, boxRef: cardBoxRef, ...remarks }),
      !inForm && beforeSend,
      current.archivedAt ? null
        : current.broadcast && !current.closed
        ? h(BroadcastForm, { key: current.id, card: current, cards: state.cards, presence: state.presence, guidance: state.guidance, onDone: skip, onSkip: skip, onDismiss: (comment) => dismiss(current, {}, comment) })
        : current.html !== undefined
        ? h(HtmlCard, { key: current.id, card: current, remarks, onOpenError: openFailed(current.id), beforeComment: beforeSend, onBegin: () => begin(current), onSkip: skip, answerStays: () => answerStays(current),
          onForward: offersForward(current) ? (values, comment) => passOn(current, 'forward', values, comment) : undefined,
          onHandOver: offersHandOver(current) ? (values, comment) => passOn(current, 'hand-over', values, comment) : undefined, allowed: !!(state.settings && state.settings.allowHtml), onAnswer: async (values, comment, { fromFrame = false, collect } = {}) => {
          // The page sends an approval with its own Send answer, so a frame's answer has none and asks for no passkey.
          const approved = approvalValues(current, fromFrame || current.closed ? {} : picksOf(current), approvalEdits[current.id]);
          const approvals = await signed(current, approved, [values, comment], collect);
          if (!approvals) return false;
          const images = pastedImages.payload(current.id);
          const comments = readRemarks(current.id);
          // The card opens the next one now, as any other card does, and comes back if the inbox refuses.
          const sent = draftsOf(current);
          const entry = sendCard(current);
          const res = await postAnswer(current.id, { values: { ...values, ...approved }, ...approvals, comment, ...(comments.length ? { comments } : {}), version: current.version, ...(images.length ? { images } : {}), ...(revokeSecrets.length ? { revokeSecrets } : {}) });
          if (!res.ok) { restore(current, entry, await refusal(res)); return false; }
          const saved = await res.json().catch(() => null);
          applyAnswer(current.id, saved);
          sweepRef.current(stateRef.current, true, current.id);
          forgetSent(current, sent, saved, revokeSecrets);
          return true;
        }, onDismiss: (values, comment) => dismiss(current, values, comment) })
        : h(CardProse.Provider, { value: proseText }, h(CardView, { key: `${current.id}:${a ? a.savedAt : 0}:${discarded[current.id] || 0}`, draftKey, card: current, recommendationText, beforeComment: beforeSend, answerStays: () => answerStays(current), onAction: (ev) => onAction(current, ev) })),
      // The secrets this agent holds, after the form that answers the card and before its receipt: an unchecked one is
      // taken back with that answer.
      !a && !current.archivedAt && h(SecretHoldings, { secrets: heldSecrets, cards: state.cards, marks: revokeSecrets, onMark: (id, on) => markSecret(current.id, id, on) }),
      a && !a.deliveredAt && (a.undelivered || a.held) && h('div', { className: 'note' }, waitingAnswer(a)),
      a && h('div', { className: 'receipt' },
        h(Icon, { name: 'answered', cls: 's answered', tip: `Stored at ${time(a.savedAt)}` }),
        h(Icon, { name: 'delivered', cls: 's delivered', dim: !a.deliveredAt, tip: a.deliveredAt ? `Delivered at ${time(a.deliveredAt)}` : waitingAnswer(a) }),
        h(Icon, { name: 'read', cls: 's read', dim: !a.readAt, tip: a.readAt ? `Read by the agent at ${time(a.readAt)}` : 'Not read by the agent yet' }),
        !a.readAt && h('button', { className: 'btn', onClick: () => api(`${BASE}v1/cards/${current.id}/force`, {}) }, a.forcedAt ? `Force-sent at ${time(a.forcedAt)}. Send again` : 'Force-send')),
      backlinks.length > 0 && h('div', { className: 'chain' }, 'Linked from ', backlinks.map((c, i) => h(React.Fragment, { key: c.id }, i ? ', ' : '', h('a', { onClick: () => open(c.id) }, c.title)))),
      prev && h(CardBoundary, { card: prev, line: 'The page couldn\'t draw the card before this one.' }, h(Drawn, { draw: () => h('details', { className: 'earlier', 'data-card': prev.id },
        h('summary', null, 'The card before this one, and your answer'),
        h('div', { className: 'turn' },
          h('h4', null, h('a', { onClick: () => open(prev.id) }, prev.title)),
          prev.text && h(DrawFaults.Provider, { value: drawFaultsOf(prev) }, h(LinkedText, { ...links, text: prev.text, diagrams: prev.kind !== 'system' })),
          h('div', { className: 'ans' }, prevDetail.answer ? describe(prev, prevDetail.answer) : 'You did not answer it.'))) })));
    // A diagram or a body the page cannot draw goes back to the card's agent.
    return h(DrawFaults.Provider, { value: drawFaultsOf(current) }, s === 'closed'
      // The summary has the closure as soon as the state does, before the whole card arrives again. In focus mode the card
      // stays open under its closed line, since the person is reading it.
      ? h(ClosedCard, { key: `closed:${current.id}`, closed: current.closed || shown.closed, card: current, onNext: skip, animate: !!closing[current.id], open: !!current.archivedAt || !!focusMode,
        ...(current.archivedAt || current.broadcast ? {} : { onSendLate: (draft) => sendLate(current, draft), onDiscardLate: () => discardLate(current) }) }, card)
      : card);
    };
    main = h(CardBoundary, { card: current, onDismiss: () => dismiss(current, {}, '') }, h(Drawn, { draw }));
  }

  return h(React.Fragment, null,
    h(ImageZoomHost),
    outgoing && h(ForwardDialog, {
      card: outgoing.card, state, mode: outgoing.mode, answer: outgoing.answer, stays: outgoing.stays,
      // The note starts from what the dialog can send, and the dialog says when it cut the comment. The page clears the
      // answer box only when the whole comment fitted the note.
      note: outgoing.typed.slice(0, MAX_FORWARD_NOTE), longer: outgoing.typed.length > MAX_FORWARD_NOTE,
      whole: outgoing.typed.length <= MAX_FORWARD_NOTE,
      onClose: () => setOutgoing(null),
      onForwarded: (...result) => passedOn(outgoing, ...result),
    }),
    h('div', { className: 'bar' }, h('div', { className: 'bar-inner' },
      h('h1', null, 'Your attention'),
      h(NotifyToggle, { collapsed: collapsedGroups }),
      h('span', { className: `pill status-pill ${up ? 'on' : 'down'}`, title: up ? 'Inbox connected' : reach === 'reconnecting' ? 'Inbox reconnecting' : 'Inbox unreachable' }, h('span', { className: 'pill-text' }, up ? 'Inbox connected' : reach === 'reconnecting' ? 'Inbox reconnecting' : 'Inbox unreachable')),
      h(TemplatesLink, { cards: state ? state.cards : [], presence: state ? state.presence : {} }),
      h(DevicesLink),
      h(OneTimeCodesLink, { onKek: () => { if (connRef.current) connRef.current.connect(); } }),
      // Passkeys and the lock need a PIN, so they show once the inbox has one.
      pin && pin.set && h(PasskeysLink),
      pin && pin.set && h(BarTipButton, { className: 'lock-tab', label: 'Lock this tab', icon: 'lock', onClick: () => lockTab().then(() => setAuth('locked')) }),
      h(PhoneLink),
      sealed && h(SealedMark),
      h(BarTipButton, { className: 'settings-open', label: 'Settings', icon: 'settings', pressed: settingsOpen, onClick: () => (settingsOpen ? closeSettings() : openSettings()) }),
      // The release the inbox runs, on hover, so a deployment can be told apart without opening anything.
      h('a', { className: 'repo', href: 'https://github.com/elecnix/your-attention', target: '_blank', rel: 'noopener noreferrer', 'aria-label': 'Your Attention on GitHub', title: release ? `Your Attention ${release} on GitHub` : 'Your Attention on GitHub' },
        h('svg', { viewBox: '0 0 16 16', width: 22, height: 22, 'aria-hidden': 'true', fill: 'currentColor' }, h('path', { d: OCTOCAT }))))),
    sealed && h(SaveAddress),
    h(UsageNotice, { telemetry, onChange: changeTelemetry }),
    pinForm === 'offer' && pinFormOf(true),
    h('div', { className: 'layout', style: { '--queue-w': `${queueWidth}px` } },
      queue, h(QueueResizer, { width: queueWidth, onResize: setQueueWidth }), h('main', null,
        // On a phone the queue sits below the card, so a button above the card says how many wait and jumps there.
        main && pending.length > 0 && h('button', { type: 'button', className: 'btn to-queue', onClick: () => document.querySelector('.queue')?.scrollIntoView({ behavior: 'smooth' }) }, `${pending.length} waiting · show the queue`),
        main)),
    h(LinkPreviews, { card: current }),
    sendTo && h(AgentMessageDialog, {
      agent: sendTo.agent, name: sendTo.name,
      onClose: () => setSendTo(null),
      onSent: (notice) => { setSentNotes((all) => ({ ...all, [sendTo.agent]: notice })); setSendTo(null); },
    }));
}

const IDLE_RELOAD_MS = 3000;
// How long a change from the page socket waits for the changes beside it, so one answer reads the state once.
const CHANGE_BURST_MS = 120;
const FOCUS_KEY = `focusMode:${VIEWER}`;
// An inbox at a loopback, private network or .local address runs on a computer, where `your-attention open` signs in.
const LAPTOP_HOST = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|\[f[cd][0-9a-f:]*\]|\[fe80:[0-9a-f:]*\]|[\w-]+\.local)$/i;

// Reload for new page code, back at the same scroll position. Drafts live in storage, so typed text comes back.
function reloadPage() {
  store.set('scroll:y', window.scrollY);
  location.reload();
}

// The state the page draws while answers are on their way: a card being answered reads as answered, so it leaves the
// queue at the click and the card after it is the next one. The inbox's own state replaces the guess as it arrives.
function awaitingAnswer(state, sending) {
  const ids = Object.keys(sending);
  if (!ids.length) return state;
  const answers = { ...state.answers };
  const states = { ...state.states };
  for (const id of ids) {
    answers[id] = { version: sending[id].version, savedAt: sending[id].at, deliveredAt: null, readAt: null, forcedAt: null };
    states[id] = 'answered';
  }
  return { ...state, answers, states };
}

// The pins an older page kept on this device, as [key, value] pairs. A page that finds them here and none in the inbox
// copies them into the inbox once. Anything else in the store reads as no pins.
function storedTagPins() {
  const pins = store.get('tagPins');
  return Array.isArray(pins) ? pins.filter((p) => Array.isArray(p) && p.length === 2 && p.every((x) => typeof x === 'string' && x)) : [];
}

// The groups this device collapsed, by the group's kind and value. Anything else in the store reads as none.
function storedCollapsedGroups() {
  const groups = store.get('collapsedGroups');
  return new Set(Array.isArray(groups) ? groups.filter((x) => typeof x === 'string' && x) : []);
}

// The button at the top right of the open card that turns focus mode on and off. While focus is on, it is the one control
// on screen besides the card, and a count on it says how many cards arrived meanwhile that the person has not opened.
const FOCUS_SHORTCUT = IS_MAC ? '⌘.' : 'Ctrl+.';
function FocusToggle({ on, arrived, onToggle }) {
  const waiting = arrived ? `, ${arrived} new card${arrived === 1 ? '' : 's'} waiting` : '';
  const tip = on ? `Leave focus mode${waiting} (${FOCUS_SHORTCUT} or Escape)` : `Turn on focus mode: fill the screen with this card, then with each card you move on to, and hold notifications until you leave (${FOCUS_SHORTCUT})`;
  return h('button', { type: 'button', className: `icon-btn focus-toggle${on ? ' on' : ''}`, 'data-tip': tip, 'aria-label': on ? `Leave focus mode${waiting}` : 'Turn on focus mode', 'aria-pressed': on, 'aria-keyshortcuts': IS_MAC ? 'Meta+.' : 'Control+.', onClick: onToggle },
    h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS.focus.map((d) => h('path', { key: d, d }))),
    on && arrived > 0 && h('span', { className: 'focus-count', 'aria-hidden': 'true' }, arrived > 99 ? '99+' : String(arrived)));
}

// A broom beside the Sent header, the one control that clears. It clears the read and closed cards, and the answers in
// the outbox that no session will read, which close as cleared. It never clears an answer that still waits for its agent,
// nor a handed-over card, which waits for the agent that took it.
function ClearButton({ count, held = 0, messages = 0, closedMessages = 0 }) {
  const tip = broomTip(count, held, messages, closedMessages);
  return h('button', { type: 'button', className: 'icon-btn clear-sent', 'data-tip': tip, 'aria-label': tip, onClick: () => api(`${BASE}v1/archive`, { states: BROOM_STATES }) },
    h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS.broom.map((d) => h('path', { key: d, d }))));
}

// GitHub's mark, from Octicons (mark-github).
const OCTOCAT = 'M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z';

// The card on screen is in the address as #card=<id>, beside the sign-in token while it is there.
// Why an answer that waited for the passkey did not go, and how long a withdrawn prompt has to close.
const ANSWER_CHANGED = 'you changed the answer while its passkey prompt was open. Send the answer again';
const PROMPT_CLOSE_MS = 1_000;
const cardInAddress = () => {
  const m = /(?:^#|&)card=([^&]+)/.exec(location.hash);
  try { return m ? decodeURIComponent(m[1]) : null; } catch { return null; }
};
// A sealed inbox's key stays after the #, beside the card, so the address bar always holds it.
const cardAddress = (id) => addressWithKey(`${location.pathname}#card=${encodeURIComponent(id)}`, inboxKey.get());

const QUEUE_WIDTH = 290;
const clampWidth = (w) => Math.round(Math.min(Math.max(w, 200), Math.max(200, window.innerWidth - 360)));

// The border between the queue and the card. Drag it, or focus it and press the arrow keys,
// to change the queue's width. A double click restores the default. The page keeps the width.
function QueueResizer({ width, onResize }) {
  const [dragging, setDragging] = React.useState(false);
  const set = (w) => { const v = clampWidth(w); onResize(v); store.set('queueWidth', v); };
  const down = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    const start = e.clientX - width;
    el.setPointerCapture(e.pointerId);
    setDragging(true);
    const move = (m) => onResize(clampWidth(m.clientX - start));
    const up = (u) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setDragging(false);
      set(u.clientX - start);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  const key = (e) => {
    // A key the page already took, such as the skip shortcut, is not this one's to act on too.
    if (e.defaultPrevented) return;
    const step = e.shiftKey ? 64 : 16;
    if (e.key === 'ArrowLeft') set(width - step);
    else if (e.key === 'ArrowRight') set(width + step);
    else return;
    e.preventDefault();
  };
  return h('div', {
    className: `resizer${dragging ? ' dragging' : ''}`, role: 'separator', tabIndex: 0, 'aria-orientation': 'vertical',
    'aria-label': 'Resize the card list', 'aria-valuenow': width, 'aria-valuemin': 200, title: 'Drag to resize the card list',
    onPointerDown: down, onKeyDown: key, onDoubleClick: () => set(QUEUE_WIDTH),
  });
}

// Grow each comment box to fit its text where the browser lacks CSS field-sizing.
if (!CSS.supports('field-sizing', 'content')) {
  const grow = (el) => { el.style.height = 'auto'; el.style.height = `${el.scrollHeight}px`; };
  document.addEventListener('input', (e) => { if (e.target.tagName === 'TEXTAREA') grow(e.target); });
}

const root = document.getElementById('app');
if (root) createRoot(root).render(h(App));
