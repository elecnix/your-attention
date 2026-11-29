// The chain of ancestors of an agent, as `bellwether ancestry <agent> --json` reports it, and the plan that hands each
// card of a retired agent to its nearest living ancestor. Nothing here reads a file or calls the inbox: watch.ts does
// both, and this module holds the decision a test can read without either.
//
// Identity: a card names its agent as `<harness>:<session id>` (`claude:…`, `pi:…`, `opencode:…`), which is exactly the
// shape the command takes and answers with. A child's name and a handle such as `cc-swift-koala-42` are labels that two
// sessions can share, and a card never carries Bellwether's own child id, so the agent id is the key on both sides.
//
// Bellwether's fields, and what this module does with each, are in its docs/tools.md under "The agent tree". Two of them
// need a decision here, and this module makes it:
//
// - `stale: true`: the daemon did not answer, and the command read Bellwether's registry instead. The registry records
//   exits but not which sessions run, so every level without a recorded exit reads `alive: null`. No card moves on a
//   stale answer: the watcher asks again on its next pass, and the card stays where it is, and reads `orphaned` after
//   the hour like any card whose agent is gone.
// - `alive: null` on a level: no running service watches that session, so Bellwether cannot say whether it runs. The
//   inbox can: a session with an open stream runs, and one whose stream has been closed for less than the hour after
//   which a card reads orphaned counts as running, which is the rule the watcher had when it read Bellwether's files. A
//   level with no such presence is not a destination, and a card can still wait on the person for an hour it might have
//   been taken at once.
import { ORPHAN_MS } from '../../core/inbox.ts';
import type { Presence, Reassignment } from '../../core/types.ts';

/** One level of the answer: an agent, and what Bellwether can say about it. The fields not read here are dropped. */
export interface AncestryLevel {
  agent: string | null;
  harness: string;
  session: string;
  childId: string | null;
  childName: string | null;
  host: string;
  depth: number;
  alive: boolean | null;
  /** How Bellwether knows: `connected`, `watched`, `exited`, `disconnected`, `unwatched` or `stale`. */
  evidence: string;
  since: string | null;
  retiredAt: string | null;
}

/** The whole answer of `bellwether ancestry <agent> --json`, with only the fields this module reads. */
export interface AncestryAnswer {
  schema: number;
  query: string;
  stale: boolean;
  staleReason?: string;
  source: 'daemon' | 'registry';
  status: 'known' | 'unknown';
  /** The agent itself, or null when Bellwether has no record of it. */
  agent: AncestryLevel | null;
  /** Its ancestors, nearest first. A root has an empty chain. */
  chain: AncestryLevel[];
  /** The index in `chain` of the nearest level that runs, or null. */
  nearestAlive: number | null;
  /** Where the chain stops: `root` at a session with no parent, or `outside` at a session whose parent is on another
   * machine, whose registry this one cannot read. An unknown agent has none. */
  top: 'root' | 'outside' | null;
}

/** The answer, when it is one this module can read: a layout it knows, and an agent Bellwether has a record of. */
export function ancestryOf(a: AncestryAnswer): AncestryAnswer | undefined {
  if (a.schema !== 1 || a.status !== 'known' || !a.agent) return undefined;
  return a;
}

/** A card the plan reads, whole or as the summary GET /v1/state sends. */
export interface PlannedCard {
  id: string;
  agent: string;
  kind: string;
  deliver: string;
  reassignedFrom?: Reassignment[];
  lastReassignment?: Reassignment;
}

/** What to do with one card: give it to `to`, or, with no `to`, leave it to the person. */
export interface Move {
  card: string;
  from: string;
  to?: string;
  why: string;
}

const WAITING = new Set(['in-triage', 'held', 'open', 'orphaned', 'answered', 'delivered']);

/** The name a retired level carries: the one its parent gave the child, or, for a level that no file names, its own
 * agent id, which is still a label the person can match to a card. */
function nameOf(level: AncestryLevel): string {
  return level.childName || level.agent || 'its agent';
}

/** Whether the inbox counts a root as alive: its stream is connected, or left less than the hour after which the inbox
 * reads its cards as orphaned. This chooses where a card goes and never triggers anything: only a retirement does. */
export function presentRoot(p: Presence | undefined, now: number): boolean {
  if (!p) return false;
  // A closed connection keeps the row online for a short grace, with the moment it left in `leftAt`.
  if (p.online && p.leftAt === undefined) return true;
  return now - (p.leftAt ?? p.lastSeen) <= ORPHAN_MS;
}

/** Whether a level runs, by Bellwether's own answer where it has one, and by the inbox's presence where it does not:
 * an open stream proves the session runs, and Bellwether says `null` about a session no service watches. */
function running(level: AncestryLevel, presence: Record<string, Presence>, now: number): boolean {
  if (level.alive !== null) return level.alive;
  return level.agent ? presentRoot(presence[level.agent], now) : false;
}

/** The moves one pass makes. A card moves when its agent's chain says that Bellwether retired a level at or above it,
 * that the card's own agent no longer runs, and that an ancestor above that retirement still runs. With none, it waits
 * on the person. A descendant that still runs keeps its card, and an answer that cannot be trusted moves nothing. */
export function planFromAncestry(input: {
  cards: PlannedCard[];
  states: Record<string, string>;
  presence: Record<string, Presence>;
  now: number;
  ancestry: (agent: string) => AncestryAnswer;
}): Move[] {
  const { cards, states, presence, now, ancestry } = input;
  const moves: Move[] = [];
  for (const card of cards) {
    if (card.kind === 'system' || card.deliver !== 'stream' || !WAITING.has(states[card.id] ?? '')) continue;
    // A card already left to the person for this agent stays there: a retirement read twice changes nothing.
    if (leftWithoutAgent(card)) continue;
    const answer = ancestry(card.agent);
    if (answer.stale) continue;
    const known = ancestryOf(answer);
    if (!known || !known.agent) continue;
    // A descendant that still runs keeps its card: the retirement of a session above it changes nothing for it.
    if (running(known.agent, presence, now)) continue;
    // The levels from the card's own agent upward. The level that retired is the card's agent itself, or an ancestor whose
    // retirement ended the session above it, and it is the reason the card moves.
    const levels = [known.agent, ...known.chain];
    const retired = levels.findIndex((l) => l.retiredAt);
    if (retired === -1) continue;
    // The nearest ancestor of the card's own agent that runs. A level that retired never runs, so the card passes one
    // without stopping there, and a running ancestor between the card and the retirement still takes it.
    const to = levels.slice(1).find((l) => running(l, presence, now))?.agent ?? undefined;
    moves.push({ card: card.id, from: card.agent, ...(to ? { to } : {}), why: `${nameOf(levels[retired]!)} retired` });
  }
  return moves;
}

/** The reassignment that left this card without an agent: its agent retired and no ancestor of it was alive. A claim
 * gives the card another agent, and the card no longer reads orphaned for this reason. */
export function leftWithoutAgent(c: { agent: string; reassignedFrom?: Reassignment[]; lastReassignment?: Reassignment }): Reassignment | undefined {
  const last = c.lastReassignment ?? c.reassignedFrom?.at(-1);
  return last && !last.to && last.from === c.agent ? last : undefined;
}

/** A card is planned only while no session of its agent has an open stream: a stream that is open proves the session
 * runs, and no subprocess is worth starting to hear what the stream already says. */
export function worthAsking(card: PlannedCard, presence: Presence | undefined, states: Record<string, string>): boolean {
  if (card.kind === 'system' || card.deliver !== 'stream' || !WAITING.has(states[card.id] ?? '')) return false;
  if (leftWithoutAgent(card)) return false;
  return !(presence?.online && presence.leftAt === undefined);
}
