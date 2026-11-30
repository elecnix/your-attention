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
