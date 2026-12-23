// The queue, built from the card summaries of GET /v1/state: each card's state, its priority level, the sections of the list, and the order Skip for now and Send
// answer move through. The page and the terminal client share this file, so both show the same queue.

import { lastModified, recencyBuckets, RECENCY_GROUPS } from './recency.js';

export const CLOSED_LABEL = { retracted: 'Retracted by agent', 'self-answered': 'Answered by agent', 'answered-in-terminal': 'Answered in the terminal', resolved: 'No longer waiting', expired: 'Expired', returned: 'Sent back to its agent', dismissed: 'Dismissed', cleared: 'Cleared', forwarded: 'Forwarded' };
export const STATE_LABEL = { open: 'to answer', 'in-triage': 'being checked by triage', held: 'held by an extension', orphaned: 'not connected', answered: 'stored', delivered: 'delivered', read: 'read', closed: 'closed' };
/** The ids of the sections that every Group by choice shows, so a collapsed one keeps its state across the choices. */
export const SECTION_ID = { system: 'section: system', outbox: 'section: outbox', sent: 'section: sent', agents: 'section: agents' };

/** What the broom on the Sent heading clears: the read and closed cards, and `held`, the answers in the outbox that no
 * session will read. The outbox keeps every other answer, since it waits for its agent. */
export const BROOM_STATES = ['read', 'closed', 'held'];

/** The broom's tip, with the cards it clears from Sent and the answers nobody will read that it clears from the outbox. */
export function broomTip(cards, held, messages = 0, closedMessages = 0) {
  const parts = [
    cards > 0 && `${cards} read or closed card${cards === 1 ? '' : 's'}`,
    closedMessages > 0 && `${closedMessages} forwarded or handled message${closedMessages === 1 ? '' : 's'}`,
    held > 0 && `${held} answer${held === 1 ? '' : 's'} nobody will read`,
    messages > 0 && `${messages} message${messages === 1 ? '' : 's'} nobody will read`,
  ].filter(Boolean);
  // The page draws the broom only with something to clear, and a caller with nothing still gets a sentence.
  if (!parts.length) return 'Nothing to clear';
  return `Clear ${parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0]}`;
}

/** The tip of a closed card's row: its close kind, and for a card the owner cleared, the reason with it. */
export function closedTip(closed) {
  if (closed.kind === 'cleared') return `Cleared: ${closed.outcome}`;
  if (closed.kind === 'forwarded') return closed.outcome || CLOSED_LABEL.forwarded;
  return CLOSED_LABEL[closed.kind];
}

/** The icon of a closed row, card or message, one per close kind: the kind's own icon, or for a kind that names none,
 * the glyph a link to such a card draws. */
const CLOSED_ICON = { forwarded: 'forward', expired: 'link-expired', returned: 'link-taken-back' };
export const closedIcon = (closed) => CLOSED_ICON[closed.kind] ?? closed.kind;

/** The icon and tip of a message the person sent, from `state.sent`: the not-connected icon for one no session will read,
 * the close's own icon for one the owner forwarded or cleared, and nothing for one still on its way. A message can't be
 * claimed, so only a later run of its target's series takes it. */
export function messageMark(m) {
  if (!m) return undefined;
  if (m.closed) return [closedIcon(m.closed), closedTip(m.closed)];
  if (!m.held) return undefined;
  return ['not-connected', m.series
    ? 'No session is waiting for this message. A later run of its series can still take it.'
    : 'No session is waiting for this message.'];
}

/** The line under an entry in Sent: what the owner recorded when they forwarded it or marked it handled. */
export function handledOutcome(closed) {
  if (!closed || (closed.kind !== 'cleared' && closed.kind !== 'forwarded')) return undefined;
  return closedTip(closed);
}

/** Whether no session will read this card's answer: it waits in the outbox, no stream took it, and the inbox holds it. */
export const heldAnswer = (card, state) => {
  const a = state.answers && state.answers[card.id];
  return !!(a && a.held && !a.deliveredAt && state.states[card.id] === 'answered');
};

/** The icon and tip an outbox row shows in place of its state's for an answer nobody will read, or undefined. A card
 * of a series can still go to a later run of it, so its tip says so, and a card without one leaves that out. */
export function outboxMark(card, state) {
  if (!card || !heldAnswer(card, state)) return undefined;
  return ['not-connected', card.series
    ? 'No session is waiting for this answer. A later run of its series or a claim can still take it.'
    : 'No session is waiting for this answer.'];
}

// A group's id is its kind and value, such as tag: topic: billing. The ':' and '%' of a part are escaped, because an
// agent picks tag keys and values: without the escape, a tag named `section: outbox` would take the outbox's id.
const idPart = (s) => String(s).replace(/[%:]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const groupId = (kind, ...parts) => [kind, ...parts.map(idPart)].join(': ');

// An agent's name for people: the name its connection reports, else the session name its newest card carries, else its
// id. A session that has posted no card still has a name, because presence keeps the one its connection sent. A system
// card an agent asked for carries that agent's session, so it names the agent in `proposedBy`, never the system.
//
// An agent that reports a handle is named by it, because Claude Code names a session after the last part of its working
// directory plus two characters, so every session in a `main` checkout carries the same `main-9c`. A pi session names
// itself after its handle already, `ripe-snake-11: the task`, so its handle alone would say less than that name does.
function ownName(origin) {
  const handle = String(origin && origin.handle || '').trim();
  const name = String(origin && origin.name || '').trim();
  if (handle && name.toLowerCase().startsWith(handle.toLowerCase())) return name;
  return handle || name;
}

export function agentName(id, cards, presence = {}) {
  const origin = originOf(id, cards, presence);
  return origin ? ownName(origin) : id;
}

/** The origin that names an agent: what its connection reports, else its newest card's. Null when none names it. */
function originOf(id, cards, presence) {
  const reported = presence[id] && presence[id].origin;
  if (ownName(reported)) return reported;
  let best = null;
  for (const c of cardsNaming(id, cards)) if (ownName(c.origin) && (!best || c.createdAt > best.createdAt)) best = c;
  return best ? best.origin : null;
}

/**
 * The cards whose origin describes this agent's own session. A card that moved to this agent carries the origin of the
 * session that posted it, which names another agent. An origin that says its session names this agent when the session is
 * the one in the agent's id, `claude:<session>` for a Claude Code origin whose harness is `claude-code`, so a card handed
 * back keeps the name. Without a session, a whole card's first move names its poster. A summary carries only the last
 * move, and a move to this agent then says the origin is another's: a card this agent proposed keeps naming it after a
 * move, and a retirement that no ancestor took has no `to`.
 */
function cardsNaming(id, cards) {
  const session = id.includes(':') ? id.slice(id.indexOf(':') + 1) : '';
  const moved = (c) => [...(c.reassignedFrom || []), ...(c.lastReassignment ? [c.lastReassignment] : [])].some((m) => m && m.to === id);
  const names = (c) => c.origin.session ? c.origin.session === session
    : c.reassignedFrom && c.reassignedFrom.length && !c.proposedBy ? c.reassignedFrom[0].from === id : !moved(c);
  return cards.filter((c) => (c.proposedBy || c.agent) === id && c.origin && names(c));
}

/** Whether a session name is the folder name Claude Code gave it: the last part of the cwd, with or without `-xx`. */
function isFolderName(name, cwd) {
  const folder = String(cwd || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop().toLowerCase();
  if (!folder) return false;
  const n = name.toLowerCase();
  return n === folder || new RegExp(`^${folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[a-z0-9]{2}$`).test(n);
}

/** An agent's label in a picker: `First Mate (cc-rustic-lark-57)`, so a person tells sessions apart and finds the handle. */
export function pickerName(id, cards, presence = {}) {
  const origin = originOf(id, cards, presence);
  if (!origin) return id;
  const handle = String(origin.handle || '').trim();
  const name = String(origin.name || '').trim();
  if (!handle) return name || id;
  // Presence keeps no cwd, so the newest card that carries this session says which folder it runs in. A card from the command line names that command's directory. With none, the name counts as chosen.
  let cwd = origin.cwd || '';
  if (!cwd) {
    let at = -Infinity;
    for (const c of cardsNaming(id, cards)) if (c.origin.harness !== 'cli' && c.origin.cwd && (c.createdAt || 0) >= at) { cwd = c.origin.cwd; at = c.createdAt || 0; }
  }
  if (!name || isFolderName(name, cwd)) return handle;
  if (name.toLowerCase().startsWith(handle.toLowerCase())) return name;
  return `${name} (${handle})`;
}

/** Whether `text` says `part` whole: `pi` is not said by `spider`, and `ya-363` is said inside a longer line. */
function saysPart(text, part) {
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${part.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}_])`, 'u').test(text.toLowerCase());
}

/**
 * Who asks, in the words a card shows: `from` is what follows "From", `where` is the origin line under it, and `herdr`
 * is the `herdr:` span beside that line. The three follow one order, the handle first, then the session name, then the
 * harness and the host, so the two lines never call one session by two different names, and no name shows twice.
 *
 * A card with no `from` is named by its agent handle and its herdr tab, since the session name of a `main` checkout is
 * the same for every session started there and tells the person nothing. The session name follows the handle, and
 * stands alone only when the inbox knows no handle: then the harness, the host or the tab go beside it, so the person
 * still has something to tell that session from another. A `from` that only repeats the session name is no `from`.
 */
export function attribution(card, presence = {}) {
  const o = card.origin || {};
  // A card with no origin is one the person wrote, and a card that changed hands carries the origin of the session that
  // posted it, so the row of the agent holding it now says nothing about who asks. Only a card its agent posted, and that
  // nobody else holds, takes the handle from that row. A move with no `to` is a retirement nobody above the agent took,
  // which leaves the card with the agent that posted it. A summary keeps the last move alone, a whole card keeps them all.
  const moves = [...(card.reassignedFrom || []), ...(card.lastReassignment ? [card.lastReassignment] : [])];
  const kept = card.origin && !moves.some((m) => m && m.to) && presence[card.agent] ? presence[card.agent].origin : undefined;
  const handle = String(o.handle || (kept && kept.handle) || '').trim();
  const name = String(o.name || '').trim();
  const harness = String(o.harness || '').trim();
  const host = String(o.host || '').trim();
  const tab = String(o.herdrTab || '').trim();
  const workspace = String(o.herdrWorkspace || '').trim();
  const stated = String(card.from || '').trim();
  // A `from` that says no more than the session name is the name Claude Code gave the folder, not one the agent chose.
  const own = stated && stated.toLowerCase() !== name.toLowerCase() ? stated : '';

  // The name a session gives itself: a pi session names itself after its handle, `ripe-snake-11: the review`, so that
  // whole name says more than the handle, and a Claude Code session's handle says more than its folder's name.
  const label = name && handle && name.toLowerCase().startsWith(handle.toLowerCase()) ? name : handle || name;
  const runs = harness && host ? `${harness} on ${host}` : harness || host;

  let from = own;
  if (!from && label) from = tab ? `${label} in herdr tab ${tab}` : name && !handle && runs ? `${label} (${runs})` : label;
  if (!from) {
    // Neither a handle nor a name: the session falls back to a noun of its own, so the article matches the word after it,
    // with the tab that tells two sessions apart, or the harness and the host.
    const noun = harness ? `${/^[aeiou]/i.test(harness) ? 'an' : 'a'} ${harness} session${host ? ` on ${host}` : ''}`
      : host ? `a session on ${host}`
      : tab ? 'the session'
      : '';
    from = [noun, tab && `in herdr tab ${tab}`].filter(Boolean).join(' ');
  }

  // The origin line says each part of who asks once, in the same order the From line takes, and leaves out what the From
  // line already says. A pi name that starts with its handle keeps the part the handle left out.
  const named = name && handle && name.toLowerCase().startsWith(handle.toLowerCase()) ? name.slice(handle.length).replace(/^[\s:·—-]+/, '').trim() : name;
  const said = (part) => saysPart(from, part);
  const rest = (part) => part && !said(part) ? part : '';
  const where = [rest(handle), rest(named), rest(harness), rest(host), rest(String(o.cwd || '').trim())].filter(Boolean).join(' · ');
  const herdr = [workspace && `workspace ${workspace}`, tab && !said(`tab ${tab}`) && `tab ${tab}`].filter(Boolean).join(' › ');
  return { from, where, herdr };
}

/**
 * Who sent a card, as the page's header says it under the Agent chip, whose label is `chip`. `from` is the line the agent
 * wrote, and empty when it wrote none: the chip names the agent, so the page makes no From line up from its handle.
 * `where` is the quiet line's names, then `cwd` the folder and `herdr` the place in herdr. None of them says what the chip
 * or the stated `from` already says. The terminal client has no chip, so it keeps `attribution`.
 */
export function cardOrigin(card, presence = {}, chip = '') {
  const o = card.origin || {};
  const moves = [...(card.reassignedFrom || []), ...(card.lastReassignment ? [card.lastReassignment] : [])];
  const kept = card.origin && !moves.some((m) => m && m.to) && presence[card.agent] ? presence[card.agent].origin : undefined;
  const handle = String(o.handle || (kept && kept.handle) || '').trim();
  const name = String(o.name || '').trim();
  const stated = String(card.from || '').trim();
  const from = stated && stated.toLowerCase() !== name.toLowerCase() ? stated : '';
  const said = (part) => saysPart(`${chip} ${from}`, part);
  const rest = (part) => part && !said(part) ? part : '';
  // A pi name that starts with its handle keeps the part the handle left out, since either the chip or this line names
  // the handle already.
  const named = name && !said(name) && handle && name.toLowerCase().startsWith(handle.toLowerCase())
    ? rest(name.slice(handle.length).replace(/^[\s:·—-]+/, '').trim()) : rest(name);
  const where = [rest(handle), named, rest(String(o.harness || '').trim()), rest(String(o.host || '').trim())].filter(Boolean);
  const workspace = String(o.herdrWorkspace || '').trim();
  const tab = String(o.herdrTab || '').trim();
  const herdr = [workspace && `workspace ${workspace}`, tab && !said(`tab ${tab}`) && `tab ${tab}`].filter(Boolean).join(' › ');
  return { from, where, cwd: String(o.cwd || '').trim(), herdr };
}

/** A folder in two parts, so the page shortens the first and keeps the second whole: the last two parts of the path stay,
 * since they name the checkout. A path of two parts or fewer has nothing to shorten. */
export function splitPath(path) {
  const sep = path.includes('/') ? '/' : '\\';
  const parts = path.split(sep);
  if (parts.filter(Boolean).length <= 2) return ['', path];
  const head = parts.slice(0, -2).join(sep);
  return [head, path.slice(head.length)];
}

// The change of hands that left a card with no agent: its agent retired, and no agent above it was alive to take it.
// A full card carries every change, and a summary its last one.
function leftWithoutAgent(card) {
  const last = card.lastReassignment || (card.reassignedFrom || []).at(-1);
  return last && !last.to && last.from === card.agent ? last : null;
}

// Each time a card changed hands, oldest first, worded for the person: a move the person made reads as theirs, and a
// retirement says why. A change that found no living agent is not here: the card's presence notice says it, once. A
// hand-over the person wrote a note with keeps the note on the entry, so the card shows what they said with it.
export function reassignments(card, cards, presence = {}) {
  const all = card.reassignedFrom || [];
  // The agent that posted the card may have no other card left to name it, and the card's origin still names it.
  const poster = all.length ? all[0].from : null;
  const name = (id) => {
    const n = agentName(id, cards, presence);
    return n === id && id === poster && card.origin && ownName(card.origin) ? ownName(card.origin) : n;
  };
  return all.filter((r) => r.to).map((r) => ({
    at: r.at,
    text: r.by === 'person'
      ? `Handed over from ${name(r.from)} to ${name(r.to)} by you`
      : `Reassigned from ${name(r.from)} to ${name(r.to)}, because ${r.why}`,
    // Only a move that carries a note has the key, so every card moved before notes reads exactly as it did.
    ...(r.note ? { note: r.note } : {}),
  }));
}

// The pill says what the inbox knows, which is whether the agent has a connection: it cannot know whether the
// session itself still runs, so it never calls the agent gone or offline. The one exception is a retirement, which
// Bellwether reported: a card whose agent retired with no living agent above it waits on the person.
export function presenceOf(card, state) {
  if (card.deliver === 'none') return null;
  const left = leftWithoutAgent(card);
  if (left) return ['off', `No agent left: ${left.why}, and no agent above it is alive. The answer waits until another session takes the card`];
  const p = state.presence[card.agent];
  // The session still runs: it stopped listening because the inbox kept refusing its stream, so the person reads a lost
  // channel and not an agent that is away.
  if (p && p.lost) return ['off', `Channel lost: ${p.lost.why}. Restart the session to listen again`];
  // A consultation connects as the same agent id and never takes an answer, so it is neither listening nor busy (DP18).
  if (p && !p.online && p.consulting) return ['consult', 'Open as a consultation, which never takes the answer: it waits until this session reconnects'];
  if (!p || !p.online) {
    // An orphaned card, and one whose answer the owner already holds, has no session coming back for it, so the answer
    // is kept for whichever session takes the card. The card's state label says nothing more, so the person reads one
    // notice for one fact.
    const answer = state.answers && state.answers[card.id];
    const kept = state.states[card.id] === 'orphaned' || !!(answer && answer.held);
    return ['off', kept
      ? 'Not connected: no session is coming back for this card, so the answer is kept for whichever session takes the card'
      : 'Not connected: the answer waits until this session reconnects'];
  }
  if (p.channelOff) return ['off', 'Channel off: this session started without a channels option naming this plugin, so answers cannot reach it'];
  const unread = state.cards.some((c) => c.agent === card.agent && state.states[c.id] === 'delivered');
  return unread ? ['busy', 'Agent busy: it has an answer it has not read yet'] : ['on', 'Agent listening'];
}

/** What the receipt says about an answer that has not gone yet: the sentence for the reason the owner holds it, then the
 * one the inbox recorded for a connection that cannot carry it, and the plain one for a session with no connection. */
export function waitingAnswer(answer) {
  if (answer.held) return answer.held.why;
  return answer.undelivered || 'Not delivered yet: its session is not connected';
}

/** A span of time in the units the inbox writes its own waits in: `30 s`, `5 min 10 s`, `10 min`. It reads the same
 * milliseconds the inbox's `waitText` in src/core/hooks.ts reads, and `test/unit/triage-status.test.ts` holds the two
 * together, since the page cannot import that module. */
export function spanText(ms) {
  const s = Math.max(0, Math.round(Number(ms) / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  const rest = s % 60;
  return rest ? `${min} min ${rest} s` : `${min} min`;
}

/** How triage treated a card, for the badge in its header: `none` when no extension checked it, `checking` while one is
 * deciding, `done` when one did, and `bypass` when a pass reported that a bypass code skipped the checks. The second
 * value is the sentence the badge shows as its tooltip, which says how long the run took when the inbox recorded that. */
export function triageState(card) {
  const t = card.triage;
  const by = t && t.by ? t.by : 'an extension';
  const span = t && typeof t.tookMs === 'number' ? ` in ${spanText(t.tookMs)}` : '';
  const why = String((t && t.reason) || '').trim();
  if (t && t.timedOut) {
    // The badge says what the run did not do, with the time the sweep measured: the wait the inbox set is in the
    // card's own note, and the duration here is the one that run actually took. A card from an inbox that stored no
    // span shows none rather than one worked out from a timestamp.
    const after = typeof t.tookMs === 'number' ? ` after ${spanText(t.tookMs)}` : '';
    const held = t.state === 'held';
    return ['done', `Triage did not check this card: ${by} timed out${after}${held ? ', and its policy holds the card' : ', so the card went through'}`];
  }
  if (t && t.bypass) return ['bypass', `Bypassed: ${by} ran no checks${span}, because the agent used a bypass code`];
  if (!t || t.state === 'skipped') return ['none', `Not triaged: ${(t && t.reason) || 'no triage extension checked this card'}`];
  if (t.state === 'pending') return ['checking', t.again ? `${by} is checking this card again, after you already had it` : `Not triaged yet: ${by} is checking this card`];
  const short = why && why.length <= 140 ? ` (${why.replace(/\.$/, '')})` : '';
  if (t.state === 'returned') return ['done', `Triaged by ${by}${span}: it sent this card back to its agent${short}`];
  if (t.state === 'held') return ['done', `Triaged by ${by}${span}: it held this card${short}`];
  // A pass may carry advice, which the card keeps beside its returns: the badge says so, since advice is the one
  // outcome whose reason the person does not read under the card. Only the deciding extension's own advice counts,
  // because another extension may advise the same version and the badge would credit the triager with its words.
  const advice = (card.pushback || []).find((p) => p && p.kind === 'advice' && p.by === t.by && (card.version === undefined || p.version === card.version));
  const tip = advice ? `: it passed this card with advice (${String(advice.reason || '').trim().replace(/\.$/, '')})` : '';
  return ['done', `Triaged by ${by}${span}${tip}${advice ? '' : short}`];
}

/** The queue for GET /v1/state, grouped by nothing, priority, agent or tag:<key>./** The queue for GET /v1/state, grouped by nothing, priority, agent or tag:<key>. `pins` lists the pins, oldest first: a tag pin as [key, value], an agent pin as {agent}. `collapsed` holds the ids of the groups the person muted, each the group's kind and value. */
/** The note above a card that went through without every check: the checks that did not run, or that none did. Nothing
 * when the checks all ran, and when the card did not pass, since its own note says why. */
export function triageNote(card) {
  const t = card.triage;
  if (!t || t.state !== 'passed') return undefined;
  const reason = String(t.reason || '');
  const parts = reason.match(/[^.]*\bfailed to run, so [^.]*\./g);
  if (parts) return parts.join('').trim();
  return /did not answer|failed/.test(reason) ? `Triage did not check this card: ${reason}` : undefined;
}

/** Two pins are the same pin when they name the same tag and value, or the same agent. */
export const samePin = (a, b) => (Array.isArray(a) && Array.isArray(b) ? a[0] === b[0] && a[1] === b[1] : !Array.isArray(a) && !Array.isArray(b) && a.agent === b.agent);

/** The pins with one pin and the neighbour it moves toward swapped, so its group goes one place up or down the queue.
 * The list comes back as it was when the pin is not in it or has nowhere to go, so a click at either end changes
 * nothing. The pins are the inbox's settings, oldest first, so the order also decides which pin a card that matches
 * two of them joins. */
export function movePin(pins, pin, delta) {
  const i = pins.findIndex((p) => samePin(p, pin));
  const j = i + delta;
  if (i < 0 || j < 0 || j >= pins.length) return pins;
  const next = pins.slice();
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

/** The most characters a tag key or value has, as the inbox reports it, or its default when an older inbox does not. */
export const tagChars = (state) => (Number.isInteger(state && state.settings && state.settings.maxTagChars) ? state.settings.maxTagChars : 64);

/** A tag key or value cut to the limit, the way the inbox cuts it: `slice` counts the same units its own `tagText` counts,
 * so the page never keeps a length the inbox would store or show another way. */
export const tagSide = (text, chars) => String(text ?? '').trim().slice(0, chars);

/** Whether a Group by value is one the inbox takes: the choices it knows, or a tag key that fits the tag limit, counted
 * the way the inbox counts it. The page copies a device's stored choice only through this, so a key the inbox would
 * refuse never reaches it. */
export function groupByFits(groupBy, maxTagChars) {
  if (['none', 'priority', 'agent', 'recency'].includes(groupBy)) return true;
  if (typeof groupBy !== 'string' || !groupBy.startsWith('tag:')) return false;
  const key = groupBy.slice(4).trim();
  const chars = tagChars({ settings: { maxTagChars } });
  return key.length >= 1 && tagSide(key, chars).length === key.length;
}

/** The card states that wait for the person. A notice for a card in any other state has outlived its card. */
export const WAITING_STATES = ['open', 'orphaned', 'held'];

/** Whether the person gave this card away and an agent holds it now: the person made a change of hands at some point, and the
 * card still reads open. The person is done with it, so the queue draws it with the cards they are done with rather than with
 * the ones that wait, and the page never moves to it on its own. A later retirement does not undo that: it hands the card to an
 * ancestor of the agent the person chose, which still answers the person. An answer, a close, or a retirement with no ancestor
 * alive leaves the card to the person, and its state says so. */
export const handedOver = (card, state) => {
  const reads = (state.states || {})[card.id];
  return reads === 'open' && !!card.lastPersonMove;
};

/** The ids of the cards that wait for the person: what a notice sweep compares the notices it finds against. */
export function waitingIds(state) {
  const states = state.states || {};
  return new Set((state.cards || []).filter((c) => WAITING_STATES.includes(states[c.id]) && !handedOver(c, state)).map((c) => c.id));
}

/** The state as the page draws it, with the hand-overs the page made that this state has not caught up with: a read from
 * before a move carries an older move or none, and its `at`, the moment the inbox stamps, says which. `moves` holds
 * `{ [cardId]: { agent, move } }`. */
export function withMoves(state, moves) {
  const ids = Object.keys(moves || {});
  if (!ids.length) return state;
  const states = { ...state.states };
  return {
    ...state,
    states,
    cards: state.cards.map((c) => {
      const made = moves[c.id];
      // The page's own move wins while the state's own change of hands is older, or missing.
      if (!made || (c.lastPersonMove && made.move.at <= c.lastPersonMove.at)) return c;
      // A hand-over leaves the card open for the person to answer, so the fold carries that state with the move: a card that
      // read orphaned or closed without an answer reopens, and the card in triage or held by an extension stays as it is.
      if (states[c.id] === 'orphaned' || (states[c.id] === 'closed' && !c.answer)) states[c.id] = 'open';
      return { ...c, agent: made.agent, lastPersonMove: made.move, lastReassignment: made.move };
    }),
  };
}

export function buildQueue(state, groupBy, pins = [], collapsed = new Set(), opts = {}) {
  const answers = state.answers;
  const byId = Object.fromEntries(state.cards.map((c) => [c.id, c]));
  const st = (c) => state.states[c.id];
  const visible = state.cards;
  const levels = state.levels || [];
  const levelOf = (c) => (state.priorities || {})[c.id] || c.priority;
  const rank = (c) => { const i = levels.findIndex((l) => l.id === levelOf(c)); return i < 0 ? levels.length : i; };
  const label = (id) => (levels.find((l) => l.id === id) || {}).label || id;
  const waiting = (s) => WAITING_STATES.includes(s);
  // A card that answers the inbox's ask goes below every card the session chose to send, whatever their levels: the
  // person never asked for it, so it never takes the top of the queue.
  const asked = (c) => (c.asked ? 1 : 0);
  // A card triage still checks has no verdict yet: it does not wait for the person, so the queue leaves it out. Under the
  // last-modified grouping, newest first comes before the priority, since the person asked for the recent cards first.
  const changedAt = (c) => lastModified(c, answers[c.id]);
  const recency = groupBy === 'recency';
  const compare = recency
    ? (a, b) => asked(a) - asked(b) || changedAt(b) - changedAt(a) || rank(a) - rank(b) || a.id.localeCompare(b.id)
    : (a, b) => asked(a) - asked(b) || rank(a) - rank(b) || a.createdAt - b.createdAt;
  const pending = visible.filter((c) => waiting(st(c)) && !handedOver(c, state)).sort(compare);
  // A tag reads cut to the inbox's tag limit, which is what the inbox stores and what a card's summary carries, so the
  // page groups and pins the same value the person sees, even on a tag stored longer before the limit.
  const chars = tagChars(state);
  const tagOf = (c, key) => tagSide((c.tags || {})[key], chars);
  // The inbox's own cards come first, above every pinned group and every Group by choice, so an approval never waits
  // behind a pin. A system card keeps out of the groups, even when it carries the tag a pin matches.
  const systems = pending.filter((c) => c.kind === 'system');
  const others = pending.filter((c) => c.kind !== 'system');
  // Each pin is a group below them, and a card that matches two pins goes to the oldest one. A tag pin matches the tag
  // it names, and an agent pin the agent that posted the card. Its heading names the tag and value, or the agent as the
  // person knows it: the name its session reports, else the one on its newest card, else its id.
  // Each side of a tag pin is cut to the same limit, so a pin stored before a lower limit still matches the card whose tag
  // the person sees, and its heading reads the length the summary carries.
  const pinMatches = (pin, c) => (Array.isArray(pin) ? tagOf(c, pin[0]) === tagSide(pin[1], chars) && tagSide(pin[0], chars).length > 0 : c.agent === pin?.agent);
  const pinOf = (c) => pins.findIndex((pin) => pinMatches(pin, c));
  const pinned = pins.map((pin, i) => ({
    pin,
    title: Array.isArray(pin) ? `${tagSide(pin[0], chars)}: ${tagSide(pin[1], chars)}` : agentName(pin?.agent ?? '', visible, state.presence),
    id: Array.isArray(pin) ? groupId('pin', pin[0], pin[1]) : groupId('agent-pin', pin?.agent ?? ''),
    items: others.filter((c) => pinOf(c) === i),
  }));
  const unpinned = others.filter((c) => pinOf(c) < 0);
  const sentAt = (c) => (c.closed ? c.closed.at : answers[c.id] ? answers[c.id].savedAt : (c.lastPersonMove?.at ?? c.lastReassignment?.at ?? 0));
  const outbox = visible.filter((c) => ['answered', 'delivered'].includes(st(c))).sort((a, b) => sentAt(b) - sentAt(a));
  // A closed card, and one the person handed to another agent, are the cards the person is done with. A handed-over card
  // keeps its open state, since the agent that took it receives the person's answer, but it no longer waits on them.
  const sent = visible.filter((c) => ['read', 'closed'].includes(st(c)) || handedOver(c, state)).sort((a, b) => sentAt(b) - sentAt(a));
  // No grouping by default. The choices follow the properties the cards carry.
  const tagKeys = [...new Set(visible.flatMap((c) => Object.keys(c.tags || {})))].sort();
  const tagKey = groupBy.startsWith('tag:') ? groupBy.slice(4) : null;
  const bucketOf = recency ? recencyBuckets(opts) : null;
  const groupKey = (c) => (groupBy === 'priority' ? label(levelOf(c)) : groupBy === 'agent' ? agentName(c.agent, visible, state.presence) : bucketOf ? bucketOf(changedAt(c)) : tagKey !== null ? tagOf(c, tagKey) || `No ${tagKey}` : 'Waiting for you');
  // The cards the inbox clears: answered or closed. Search still finds them.
  const dealt = visible.filter((c) => ['closed', 'answered', 'delivered', 'read'].includes(st(c)));
  // The cards the broom clears, which is what Sent holds but a handed-over card, since its new agent still waits on it.
  // `held` in the broom's states names an answer nobody will read, counted below, and never a card that triage holds,
  // whose state shares the word and which waits for the person.
  const clearable = visible.filter((c) => st(c) === 'read' || st(c) === 'closed');
  // The answers in the outbox the broom clears too: the ones no session will read.
  const held = outbox.filter((c) => heldAnswer(c, state));
  // The messages the person sent: the Outbox shows each one no session acknowledged, and Sent each one the owner
  // forwarded or marked handled, newest first. The broom clears the held ones and the closed ones.
  const messages = state.sent || [];
  const outboxMessages = messages.filter((m) => !m.closed).sort((a, b) => b.sentAt - a.sentAt);
  const sentMessages = messages.filter((m) => m.closed).sort((a, b) => b.closed.at - a.closed.at);
  const heldMessages = outboxMessages.filter((m) => m.held);
  // The last-modified groups keep their order whatever order the cards arrived in, and a group with no card is left out.
  const byGroup = unpinned.reduce((m, c) => m.set(groupKey(c), [...(m.get(groupKey(c)) || []), c]), new Map());
  const grouped = groupBy === 'none' ? [['Waiting for you', unpinned]] : recency ? RECENCY_GROUPS.filter((name) => byGroup.has(name)).map((name) => [name, byGroup.get(name)]) : [...byGroup];
  // A group is named by its kind and its value, so another Group by choice has its own collapsed groups and switching
  // back restores them. Under a tag grouping, a group of one value names its tag, so its heading can pin it. A group of
  // cards with no value has no value part, so it can't share the id of a group whose value reads `(none)`.
  const groups = grouped.map(([title, items]) => {
    const value = tagKey !== null ? tagOf(items[0], tagKey) : '';
    const tag = tagKey !== null && value ? [tagKey, value] : undefined;
    const id = tagKey !== null ? groupId('tag', tagKey, ...(value ? [value] : [])) : groupBy === 'priority' ? groupId('priority', label(levelOf(items[0]))) : groupId(groupBy, title);
    return [title, items, tag, id];
  });
  // The group each card sits in, so a card that arrives knows whether its group is collapsed, and the terminal
  // client's key can collapse the group of the card on screen.
  const groupOf = {};
  for (const c of systems) groupOf[c.id] = SECTION_ID.system;
  for (const p of pinned) for (const c of p.items) groupOf[c.id] = p.id;
  for (const [, items, , id] of groups) for (const c of items) groupOf[c.id] = id;
  for (const c of outbox) groupOf[c.id] = SECTION_ID.outbox;
  for (const c of sent) groupOf[c.id] = SECTION_ID.sent;
  // A collapsed group keeps its heading and its cards, for the count, but its cards leave the queue order: Skip for
  // now and the card after an answer pass over them, while a card opened by a link still opens.
  const hidden = new Set(Object.keys(groupOf).filter((id) => collapsed.has(groupOf[id])));
  const order = [
    ...(collapsed.has(SECTION_ID.system) ? [] : systems),
    ...pinned.flatMap((p) => (collapsed.has(p.id) ? [] : p.items)),
    ...groups.flatMap(([, items, , id]) => (collapsed.has(id) ? [] : items)),
  ];
  return { byId, st, levelOf, label, waiting, pending, systems, pinned, outbox, sent, tagKeys, dealt, clearable, held, outboxMessages, sentMessages, heldMessages, groups, groupOf, hidden, order };
}

/** Whether a card that just arrived raises a notification. A card in a collapsed group raises none, unless it is at the highest
 * level: muting a group must never hide an urgent card. The page decides this for the Notification API, and the inbox for
 * each device it pushes to, so both follow one rule. `groupBy` and `pins` default to the inbox's settings. */
export function notifies(state, card, collapsed = new Set(), groupBy = (state.settings || {}).groupBy || 'none', pins = (state.settings || {}).pins || [], clock) {
  if (!collapsed.size) return true;
  const q = buildQueue(state, groupBy, pins, collapsed, clock);
  const top = (state.levels || [])[0];
  return !q.hidden.has(card.id) || (!!top && q.levelOf(card) === top.id);
}

/** The card after `id` in queue order, wrapping around at the end. */
export function after(order, id) {
  const i = order.findIndex((c) => c.id === id);
  const rest = i < 0 ? order : [...order.slice(i + 1), ...order.slice(0, i)];
  return (rest[0] || {}).id || null;
}

/** The card one step before (-1) or after (1) this one, in the order the queue shows, or null past either end and for a
 * card the queue does not list. Unlike `after`, it never wraps: the keys that step through cards stop at the first and the last. */
export function beside(order, id, step) {
  const i = order.findIndex((c) => c.id === id);
  if (i < 0) return null;
  return (order[i + step] || {}).id || null;
}

/** How many cards a queue draws, which is what a search above it counts. A card in `in-triage` has no row and no
 * heading, so the count leaves it out: a count that promises a card the list refuses to draw is a lie. */
export const drawnCards = (queue) => Object.keys(queue.groupOf).length;

/** The line above a search: how many cards and how many of the person's messages it draws. */
export function searchCount(cards, messages = 0) {
  const n = (k, word) => `${k} ${word}${k === 1 ? '' : 's'}`;
  if (!messages) return cards ? `${n(cards, 'card')} match${cards === 1 ? 'es' : ''}` : 'No card matches';
  const parts = [cards && n(cards, 'card'), n(messages, 'message')].filter(Boolean);
  return `${parts.join(' and ')} match${cards + messages === 1 ? 'es' : ''}`;
}
