import type { CardSummary } from '../src/core/summary.ts';
import type { Presence } from '../src/core/types.ts';

/** What the inbox says about one agent: connected, offline, or never heard from. */
export type ListedAgentStatus = 'online' | 'offline' | 'unknown';

/** One agent, as the Agents section of the queue lists it. */
export interface ListedAgent {
  id: string;
  /** The session name its connection reported, else the name on its newest card, else its id. */
  name: string;
  /** The working directory a card carried, when the inbox has one. */
  cwd: string | null;
  /** The herdr pane the session reported with its connection, when presence carries one. */
  pane: string | null;
  /** The herdr workspace the session runs in: the one its connection reported, else the one its newest card carried. */
  workspace: string | null;
  /** The heading its group reads: the workspace label, `label on host` where two machines share a label, or the name of
   * the group an agent with no workspace belongs to. */
  workspaceLabel: string;
  /** The harness and the machine the session reported with its connection, when presence carries them. */
  harness: string | null;
  host: string | null;
  online: boolean;
  /** When the inbox last saw this agent, or when it posted the newest card it carries, or null while it is connected. */
  lastSeen: number | null;
  /** The session drops channel notifications, so a card pushed there never reaches its model. */
  channelOff: boolean;
  status: ListedAgentStatus;
  /** The agent's state as the person reads it, such as `Connected now` or `Last seen 4 h 30 min ago`. */
  label: string;
}

/** The state's presence with the rows a server search found folded under it, by agent id. */
export function withPresence(presence?: Record<string, Presence>, rows?: Presence[]): Record<string, Presence>;

/** The harness as the person reads it, such as `Claude Code`, or an empty string for one nobody knows. */
export function harnessName(harness?: string | null): string;

export function agentList(state: { cards?: CardSummary[]; presence?: Record<string, Presence> }, now?: number): ListedAgent[];

/** The rows the section shows: the agents online now while the search is empty, and every agent the inbox knows when a
 * search reads names, ids, directories and panes, offline ones included. `keep` names the agent whose message field
 * is open, whose row stays even after it goes offline. */
export function visibleAgents(agents: ListedAgent[], query: string, keep?: string | null): ListedAgent[];

/** The agents whose name, id, working directory or pane carries the search, in the order the list has them. A match
 * reads anywhere in a field and ignores case, and an empty search keeps every agent. */
export function searchAgents(agents: ListedAgent[], query: string): ListedAgent[];

/** The group an agent joins when its session reported no herdr workspace. */
export const NO_WORKSPACE: string;

/** One workspace of the section, with the agents in it, in the list's own order. */
export interface AgentGroup {
  /** The heading, which is also the key of the group. */
  key: string;
  /** The herdr workspace the group's agents run in, or null for the agents that reported none. */
  workspace: string | null;
  label: string;
  agents: ListedAgent[];
}

/** The rows in the groups the section draws: each workspace with the agents in it, and the agents that reported none in a
 * group of their own, which sorts by its label with the rest. */
export function agentGroups(rows: ListedAgent[]): AgentGroup[];

/** What the person reads after one message went to every agent of a workspace: the agents the choice resolved to by
 * name, then which cards are on their streams, which wait for a session, and which did not go. */
export function workspaceNotice(label: string, outcomes: { name: string; deliveredAt?: number; error?: string }[]): string;
