// The agents this inbox knows, as the Agents section of the queue lists them: the name each connection reported, the
// working directory a card carried, the pane presence reported, the workspace the session runs in, and when the inbox
// last saw it. Only presence says an agent is connected, so an agent that went offline reads as offline, whatever its
// cards say. The list groups the agents by workspace, so a person picks a whole workspace or one agent in it.
import { cardAge } from './age.js';
import { pickerName } from './queue.js';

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

/** The agents of GET /v1/state, connected ones first, then the one seen most recently or the one that posted a card most
 * recently, then by the name each reports. */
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
      name: pickerName(id, cards, presence),
      cwd: reported.cwd || newestOrigin(cards, id, 'cwd'),
      // A pane is where a connection reported its session, so only presence knows one.
      pane: (p && p.origin && p.origin.herdrPane) || null,
      // The herdr workspace the session runs in: the one its connection reported, else the one its newest card carried.
      workspace: textOf((p && p.origin && p.origin.herdrWorkspace) || newestOrigin(cards, id, 'herdrWorkspace')),
      // What the heading of its group reads, filled in once every row is known, since a label two machines share names
      // the machine.
      workspaceLabel: '',
      // What the session runs on, as its connection reported it, so a row names the harness and the machine without
      // its id, and a copy of a card is sent to a session the person recognizes.
      harness: (p && p.origin && p.origin.harness) || null,
      // The machine the session runs on, from the connection that serves it, else from its newest card: two machines
      // can name a workspace alike, and a send to one must never reach the other.
      host: textOf((p && p.origin && p.origin.host) || newestOrigin(cards, id, 'host')),
      online,
      lastSeen,
      channelOff: !!p && p.channelOff === true,
      // Only a lost channel adds a field, so a healthy row keeps the shape every reader already expects.
      ...(p && p.lost ? { lost: true } : {}),
      status: online ? 'online' : lastSeen === null ? 'unknown' : 'offline',
      label: online
        ? (p.channelOff ? 'Connected, but its session drops channel notifications' : 'Connected now')
        : p && p.lost ? `Channel lost: ${p.lost.why}. Restart the session to listen again`
          : lastSeen === null ? 'Never connected' : `Last seen ${cardAge(now - lastSeen)}`,
    });
  }
  // A label two machines share says which machine it is, so a workspace send never mixes them; a label one machine has
  // keeps the name herdr gives it.
  const machines = new Map();
  for (const r of rows) if (r.workspace) {
    const set = machines.get(r.workspace) || new Set();
    set.add(r.host || '');
    machines.set(r.workspace, set);
  }
  for (const r of rows) {
    r.workspaceLabel = !r.workspace ? NO_WORKSPACE
      : machines.get(r.workspace).size > 1 && r.host ? `${r.workspace} on ${r.host}` : r.workspace;
  }
  // The list is alphabetical at both levels and never moves an agent above another one that connects: the person reads
  // the same order every time it is drawn, whatever presence does (DP5).
  // The label orders the headings, and the workspace and the machine order the rows inside a label: a group joins the rows
  // beside each other, so two workspaces that read alike must not interleave, or one of them draws twice.
  return rows.sort((a, b) => a.workspaceLabel.localeCompare(b.workspaceLabel)
    || (a.workspace ?? '').localeCompare(b.workspace ?? '')
    || (a.host ?? '').localeCompare(b.host ?? '')
    || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** A field of an origin as text, or null. A value is a string when the inbox cleaned it, and a build or a client that sent
 * a number still groups the row rather than throwing the sort, as the search reads a name as text. */
const textOf = (v) => (v === undefined || v === null || v === '' ? null : String(v));

/** The group an agent joins when its session reported no herdr workspace, which sorts by its label like every other group. */
export const NO_WORKSPACE = 'No herdr workspace';

/** The rows in the groups the section draws, in the list's own order: each workspace with the agents in it, and the
 * agents whose sessions reported none under the group named for that. A row's label is the heading it sits under, and a
 * row's key is the workspace and the machine, so two workspaces that read alike never share one heading. */
export function agentGroups(rows) {
  const groups = [];
  for (const row of rows) {
    // The key is the workspace and the machine, so two workspaces that read alike stay apart.
    const key = row.workspace ? `${row.workspace}\u0000${row.host ?? ''}` : row.workspaceLabel;
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.agents.push(row);
    else groups.push({ key, workspace: row.workspace, label: row.workspaceLabel, agents: [row] });
  }
  tellApart(groups);
  return groups;
}

/** A label that two workspaces would read alike names its machine beside its workspace, and a pair that still reads alike
 * takes its order, so one heading never covers two workspaces. A workspace can be named `main on hawthorne`, which reads
 * like `main` on hawthorne, and a message to one of them must reach the agents of that workspace alone. */
function tellApart(groups) {
  for (let pass = 0; pass < 2; pass += 1) {
    const count = new Map();
    for (const g of groups) count.set(g.label, (count.get(g.label) || 0) + 1);
    const shared = groups.filter((g) => count.get(g.label) > 1);
    if (!shared.length) return;
    // The workspace as herdr names it, then the machine: `main on hawthorne · hawthorne` and `main · hawthorne`.
    for (const g of shared) {
      const host = g.agents[0] && g.agents[0].host;
      // The group of agents with no workspace keeps its own name: a workspace can carry that name too, and `null` is no
      // heading for the group that has none.
      g.label = host && g.workspace ? `${g.workspace} · ${host}` : g.label;
    }
  }
  const seen = new Map();
  for (const g of groups) {
    const n = (seen.get(g.label) || 0) + 1;
    seen.set(g.label, n);
    if (n > 1) g.label = `${g.label} (${n})`;
  }
}

/** What the person reads after sending one message to every agent of a workspace: the agents the choice resolved to, by
 * name, then which cards are on their streams, which wait for a session, and which did not go. `outcomes` carries a row
 * per agent, with `deliveredAt` when a connection took its card, and `error` when the inbox refused it. */
export function workspaceNotice(label, outcomes) {
  const name = (o) => o.name;
  const list = (rows) => rows.map(name).join(', ');
  const agents = (n) => `${n} agent${n === 1 ? '' : 's'}`;
  const sent = outcomes.filter((o) => !o.error);
  const failed = outcomes.filter((o) => o.error);
  const waiting = sent.filter((o) => !o.deliveredAt);
  const parts = [];
  parts.push(sent.length ? `Sent to ${agents(sent.length)} in ${label}: ${list(sent)}.` : `No card went to an agent in ${label}.`);
  // A card that went needs no line of its own when another one waits or failed: the sentence above already named it.
  if (sent.length && !waiting.length && !failed.length) parts.push(sent.length === 1 ? 'The card is on its stream now.' : 'Their cards are on their streams now.');
  if (waiting.length) parts.push(`Waiting for ${list(waiting)}: the card${waiting.length === 1 ? '' : 's'} arrive${waiting.length === 1 ? 's' : ''} when ${waiting.length === 1 ? 'its session connects' : 'their sessions connect'}.`);
  for (const o of failed) parts.push(`The card did not go to ${name(o)}: ${o.error}.`);
  return parts.join(' ');
}

/** The harness as the person reads it, and nothing for one this page does not know. */
const HARNESS = { claude: 'Claude Code', pi: 'pi', opencode: 'OpenCode', herdr: 'herdr' };
export function harnessName(harness) {
  if (!harness) return '';
  // The name comes from a connection, so it can be any word: an own check keeps `constructor` and `toString` from
  // reaching Object.prototype, where they would print a function in the dialog instead of the name reported.
  return Object.hasOwn(HARNESS, harness) ? HARNESS[harness] : String(harness);
}

/** When this agent posted the newest card it carries, for an agent whose presence row the inbox pruned. */
function newestAt(cards, id) {
  let at = null;
  for (const c of cards) if (c.agent === id && typeof c.createdAt === 'number' && (at === null || c.createdAt > at)) at = c.createdAt;
  return at;
}

/** A field of the newest card of this agent that carried it, or null. The origin of a card is where a row learns what its
 * connection did not report: the herdr workspace of a session on another machine, the machine itself, and the working
 * directory the panel shows. */
function newestOrigin(cards, id, field) {
  let found = null;
  let at = -Infinity;
  for (const c of cards) {
    if (c.agent !== id) continue;
    const value = (c.origin || {})[field];
    const when = c.createdAt || 0;
    if (value && when >= at) { found = value; at = when; }
  }
  return found;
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
  return agents.filter((a) => [a.name, a.id, a.cwd, a.pane, a.workspaceLabel].some((v) => v !== undefined && v !== null && String(v).toLowerCase().includes(q)));
}

