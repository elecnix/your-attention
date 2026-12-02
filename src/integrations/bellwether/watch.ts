// `your-attention bellwether`: ask Bellwether which ancestor of a waiting card's agent still runs, and hand the card to
// the nearest one, or to the person when none does.
//
// Only a retirement triggers a move. A stream that disconnects is not one: a parent that closes a laptop, or a daemon
// that restarts, looks the same to the inbox as a child that finished, and only Bellwether knows the difference.
//
// The seam is one command, `bellwether ancestry <agent> --json`, whose answer Bellwether documents and keeps stable.
// Nothing here reads Bellwether's home: its parent records and its retire.log can change in any release, and a watcher
// bound to that layout breaks with no warning. The command also knows whether a root session is connected, which no file
// records. Its answer sorts out two records on one session the way Bellwether itself does, and reports what it cannot
// judge as `stale` or `alive: null`, which ancestry.ts decides on.
//
// The command reports a tree, not an event, so the watcher asks it about each waiting card whose agent has no open
// stream. A retirement is read as a level with `retiredAt` set, which is the same moment Bellwether appends a line to
// its retire.log. A card whose agent's session merely ends, without a retirement, stays where it is.
import { execFileSync } from 'node:child_process';
import type { CardState, Presence } from '../../core/types.ts';
import { planFromAncestry, worthAsking, type AncestryAnswer, type Move, type PlannedCard } from './ancestry.ts';

/** How long the command may take before its answer counts as stale. Bellwether answers from its daemon, or reads its
 * registry itself, and either takes a fraction of a second. */
const COMMAND_TIMEOUT_MS = 5_000;

/** The owner calls the watcher makes, over HTTP or on the inbox itself. */
export interface ReassignInbox {
  state(): Promise<{ cards: PlannedCard[]; states: Record<string, CardState>; presence: Record<string, Presence> }>;
  reassign(id: string, input: { to: string | null; why: string; from: string }): Promise<unknown>;
}

/** A stale answer, which moves nothing: the command did not print one this module can read. */
function stale(agent: string, why: string): AncestryAnswer {
  return { schema: 1, query: agent, stale: true, staleReason: why, source: 'registry', status: 'unknown', agent: null, chain: [], nearestAlive: null, top: 'root' };
}

/** The words the watcher passes the command: `bellwether ancestry <agent> --json`. */
export function ancestryArgs(agent: string): string[] {
  return ['ancestry', agent, '--json'];
}

/** The command's answer, read from what it printed. A program that wraps the command may print a warning first, so the
 * answer is everything from the first `{` to the last `}`. Anything else, including nothing, reads as stale. */
export function parseAncestry(out: string, agent: string): AncestryAnswer {
  const from = out.indexOf('{');
  const to = out.lastIndexOf('}');
  if (from === -1 || to < from) return stale(agent, 'the command printed no answer');
  try {
    const a = JSON.parse(out.slice(from, to + 1)) as AncestryAnswer;
    return a && typeof a === 'object' && typeof a.query === 'string' ? a : stale(agent, 'the command printed no answer');
  } catch {
    return stale(agent, 'the command printed no answer');
  }
}

/** Ask Bellwether for the tree above one agent. `command` is the executable, `bellwether` on PATH unless `BELLWETHER`
 * names another, as a test does. The command exits 0 whenever it prints an answer, `unknown` and `stale` included, so a
 * non-zero exit is a failure. */
export function bellwetherAncestry(agent: string, command = process.env['BELLWETHER'] || 'bellwether'): AncestryAnswer {
  let out: string;
  try {
    out = execFileSync(command, ancestryArgs(agent), { encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e: unknown) {
    const { code, message } = e as { code?: string; message?: string };
    return stale(agent, code === 'ENOENT' ? 'bellwether is not installed' : `the command failed: ${message ?? 'no output'}`);
  }
  return parseAncestry(out, agent);
}

/** One line for a move, as the watcher logs it. */
export function describeMove(m: Move): string {
  return m.to ? `card ${m.card}: ${m.from} to ${m.to}, because ${m.why}` : `card ${m.card}: left to the person, because ${m.why} and no ancestor of ${m.from} is alive`;
}

/** One pass over the inbox: ask about each waiting card's agent once, plan, and reassign each card. Answers the moves it
 * made. A card already with the person plans nothing the second time. An answer the watcher cannot read, because the
 * daemon is down or the layout is newer than this watcher, says so once per agent and pass, and moves nothing. */
export async function applyPass(inbox: ReassignInbox, ancestry: (agent: string) => AncestryAnswer, now = Date.now(), log?: (line: string) => void): Promise<Move[]> {
  const { cards, states, presence } = await inbox.state();
  const asked = new Map<string, AncestryAnswer>();
  const cards_ = cards.filter((c) => worthAsking(c, presence[c.agent], states));
  for (const card of cards_) {
    if (asked.has(card.agent)) continue;
    const answer = ancestry(card.agent);
    // An answer this watcher cannot read is planned as stale, so the plan moves nothing for that agent and the log says
    // why. A layout newer than this watcher is the case a `schema` raise announces.
    if (answer.schema !== 1) {
      log?.(`bellwether ancestry ${card.agent}: the answer is layout ${String(answer.schema)}, which this watcher does not know, so no card moves`);
      asked.set(card.agent, stale(card.agent, 'a layout this watcher does not know'));
      continue;
    }
    asked.set(card.agent, answer);
    if (answer.stale) log?.(`bellwether ancestry ${card.agent}: ${answer.staleReason ?? 'a stale answer'}, so no card moves`);
  }
  const moves = planFromAncestry({ cards: cards_, states, presence, now, ancestry: (agent) => asked.get(agent) ?? stale(agent, 'no answer') });
  const made: Move[] = [];
  for (const m of moves) {
    try {
      // The move names the agent the plan read the card from, so a card the person handed over meanwhile stays where they
      // put it, and the refusal is one line in the log rather than a move the person did not ask for.
      await inbox.reassign(m.card, { to: m.to ?? null, why: m.why, from: m.from });
      made.push(m);
    } catch (e) {
      log?.(`card ${m.card}: the move planned for ${m.from} did not apply, ${(e as Error).message}`);
    }
  }
  return made;
}

/** Ask Bellwether every interval, and apply each pass. A pass that fails, as when the inbox does not answer, is logged
 * and tried again. With `once`, return after one pass. */
export async function runWatch(opts: {
  inbox: ReassignInbox;
  ancestry: (agent: string) => AncestryAnswer;
  signal: AbortSignal;
  log: (line: string) => void;
  moved?: (move: Move) => void;
  now?: () => number;
  intervalMs?: number;
  once?: boolean;
}): Promise<void> {
  const pass = async (): Promise<void> => {
    for (const m of await applyPass(opts.inbox, opts.ancestry, (opts.now ?? Date.now)(), opts.log)) {
      opts.log(describeMove(m));
      opts.moved?.(m);
    }
  };
  if (opts.once) return pass();
  while (!opts.signal.aborted) {
    await pass().catch((e: unknown) => opts.log(`bellwether ancestry: ${(e as Error).message}`));
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, opts.intervalMs ?? 10_000);
      opts.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }
}
