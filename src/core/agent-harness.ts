// The harness a start request names is the word a spawner lists, and a card's agent id starts with that word. An origin
// may stamp a longer name, as the Claude Code channel stamps `claude-code` while it connects as `claude:<session>`, so
// each such harness names its prefix here. A harness the table does not list is its own prefix.
const PREFIXES: Record<string, string> = { 'claude-code': 'claude', pi: 'pi', opencode: 'opencode' };

/** The word a harness's agent ids start with, before the colon and the session. */
export function agentPrefixOf(harness: string): string {
  return Object.hasOwn(PREFIXES, harness) ? PREFIXES[harness]! : harness;
}

/** The origin fields that decide which agent a card's origin describes. */
export interface OriginNames { harness?: string; session?: string }

/** Whether a card's origin describes the agent with the id `<prefix>:<session>`, so a start reads the origin and not
 * the presence row. An origin without a session names no agent. */
export function originNamesAgent(origin: OriginNames | undefined, agent: string): boolean {
  if (!origin?.harness || !origin.session) return false;
  return `${agentPrefixOf(origin.harness)}:${origin.session}` === agent;
}
