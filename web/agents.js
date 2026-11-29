// The agents this inbox knows, as the Agents section of the queue lists them: the name each connection reported, the
// working directory a card carried, the pane presence reported, and when the inbox last saw it. Only presence says an
// agent is connected, so an agent that went offline reads as offline, whatever its cards say.
import { cardAge } from './age.js';
import { agentName } from './queue.js';

/** The agent id the inbox itself posts under, which is no session to send a card to. */
const SYSTEM_AGENT = 'system';

/** The state's presence with the rows a server search found folded under it: a session that left days ago keeps its row
 * on the server, and GET /v1/state leaves it out, so a found row is what makes that agent a row of the list. A row the
 * state sends wins, because the state is the later read: an agent that reconnects while a query stands reads online. */
export function withPresence(presence = {}, rows = []) {
  const missing = rows.filter((p) => p && p.agent && !(p.agent in presence));
  if (!missing.length) return presence;
  return { ...presence, ...Object.fromEntries(missing.map((p) => [p.agent, p])) };
}

/** The agents of GET /v1/state, connected ones first, then the one seen most recently, then by the name each reports. */
export function agentList(state, now = Date.now()) {
  const cards = state.cards || [];
  const presence = state.presence || {};
  const rows = [];
  for (const id of new Set([...Object.keys(presence), ...cards.map((c) => c.agent)])) {
    if (!id || id === SYSTEM_AGENT) continue;
    const p = presence[id];
    const online = !!p && p.online === true;
    // An agent whose presence row the inbox pruned, and one that never connected, have no time to show.
    const lastSeen = online ? null : (p && (p.leftAt ?? p.lastSeen)) || null;
    // A session that has posted no card still has a name, because presence keeps the one its connection sent.
    const reported = (p && p.origin) || {};
    rows.push({
      id,
      name: agentName(id, cards, presence),
      cwd: reported.cwd || newestCwd(cards, id),
      // A pane is where a connection reported its session, so only presence knows one.
      pane: (p && p.origin && p.origin.herdrPane) || null,
      online,
      lastSeen,
      channelOff: !!p && p.channelOff === true,
      status: online ? 'online' : lastSeen === null ? 'unknown' : 'offline',
      label: online
        ? (p.channelOff ? 'Connected, but its session drops channel notifications' : 'Connected now')
        : lastSeen === null ? 'Never connected' : `Last seen ${cardAge(now - lastSeen)}`,
    });
  }
  return rows.sort((a, b) => Number(b.online) - Number(a.online) || (b.lastSeen ?? 0) - (a.lastSeen ?? 0) || a.name.localeCompare(b.name));
}

/** The working directory of the newest card of this agent that carried one. A presence row keeps no directory, so a
 * card is where the panel learns it. */
function newestCwd(cards, id) {
  let cwd = null;
  let at = -Infinity;
  for (const c of cards) {
    if (c.agent !== id) continue;
    const o = c.origin || {};
    const when = c.createdAt || 0;
    if (o.cwd && when >= at) { cwd = o.cwd; at = when; }
  }
  return cwd;
}

/** The rows the section shows. While the search is empty it lists the agents presence reports online now, because the
 * list is where a card is sent and only a connection takes one. A search reads every agent the inbox knows, offline
 * ones included, so a person still finds a session that left by its name, id, directory or pane. `keep` names the
 * agent whose message field is open: presence that moves can take it offline while the person writes, and its row
 * must not vanish with the draft. */
export function visibleAgents(agents, query, keep = null) {
  const shown = query.trim() ? searchAgents(agents, query) : agents.filter((a) => a.online);
  if (!keep || shown.some((a) => a.id === keep)) return shown;
  // The row whose field is open stays even when the search does not name it, so a query typed while the person
  // writes does not take the draft with it.
  const ids = new Set(shown.map((a) => a.id));
  return agents.filter((a) => ids.has(a.id) || a.id === keep);
}

/** The agents whose name, id, working directory or pane carries this search, in the order the list has them, so the
 * section filters as the person types without moving a row. A match reads anywhere in a field, never only at its start,
 * and it ignores case. An empty search keeps every agent. */
export function searchAgents(agents, query) {
  const q = query.trim().toLowerCase();
  if (!q) return agents;
  // A field is lowercased as text: a row may carry a number or nothing where a name belongs, and a search must not throw.
  return agents.filter((a) => [a.name, a.id, a.cwd, a.pane].some((v) => v !== undefined && v !== null && String(v).toLowerCase().includes(q)));
}

