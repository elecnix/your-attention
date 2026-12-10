// A secret the person approved for one agent, held in this process and nowhere else, for as long as the approval
// lasts. Two clocks decide when it dies: an idle window that each use restarts, and an absolute ceiling chosen on
// the card. No use can push the ceiling later, which is what makes "until 18:30" mean 18:30 rather than "18:30 as
// long as something keeps touching it" (gpg-agent's documented contract, and the reason a pinentry cache expires
// even when it is used every minute).
//
// Nothing here writes the value anywhere: a grant lives in memory, and the caller hands it to the environment of a
// command it is about to spawn. A grant nobody takes dies on its idle window, which is the difference between a
// forgotten approval and a session-long one.
import { randomId } from '../core/crypto.ts';

/** Fifteen minutes idle is long enough to read a doc between two commands, short enough that a forgotten tab dies. */
export const DEFAULT_IDLE_MS = 15 * 60_000;

/** A day is the ceiling the requester cannot exceed, whatever the card asks for. */
export const MAX_UNTIL_MS = 24 * 60 * 60_000;

export interface Grant {
  name: string;
  agent: string;
  value: string;
  /** Absolute deadline in epoch ms. `take` never moves it. */
  until: number;
  /** Inactivity window in ms; each `take` restarts it. */
  idleMs: number;
  /** When this grant was last taken, or approved when it never was. */
  usedAt: number;
  /** When the person approved it, which tells a late end from one that belongs to a newer grant of the name. */
  grantedAt: number;
  /** A short handle for this approval, meant to be copied into a message or a log line. */
  caseId: string;
  /** The card whose answer gave this value, or `''` for a caller that names none. Two cards that ask for one variable
   * name give two different values, and the name alone cannot say which answer a command is about to read. */
  card: string;
  /** When that card was posted, which decides the name: the newest card that asked for it owns the value, whatever
   * order the answers arrive in. */
  askedAt: number;
  /** Where the card falls among the ones that asked for the name, when the posting session knows. It parts two cards
   * posted in the same millisecond, which `askedAt` alone cannot. */
  order: number;
}

export interface HoldOptions {
  name: string;
  agent: string;
  value: string;
  /** Epoch ms after which the grant is dead whatever happens. Clamped to `MAX_UNTIL_MS` from now. */
  until: number;
  idleMs?: number;
  now?: number;
  /** The case id the inbox gave this approval, which the person sees on the card. A new one when absent. */
  caseId?: string;
  /** The card whose answer this value is, when that card was posted, and where it falls among the cards that asked for
   * the name. */
  card?: string;
  askedAt?: number;
  order?: number;
}

/** The card a value came from, as the store compares two answers that arrive under one name. */
export type CardRef = Pick<Grant, 'card' | 'askedAt' | 'order'>;

/** Whether the card behind `a` was posted after the one behind `b`. The moment decides, and the order parts two cards
 * whose moments are the same millisecond, such as two cards a session posts in one turn. */
export function postedAfter(a: CardRef, b: CardRef): boolean {
  return a.askedAt !== b.askedAt ? a.askedAt > b.askedAt : a.order > b.order;
}

/** What one `hold` did. A value that arrives under a name the store already holds is never swapped in silently: the
 * caller learns which value it took over, or that a newer card's value stands and this one was not held. */
export interface Hold {
  /** The grant this call made, whether or not the store kept it. */
  grant: Grant;
  /** The grant whose value this one took over, when the two differ. */
  replaced?: Grant;
  /** The grant the store kept instead, because a card posted after this one already gave the value. `grant` is not held. */
  kept?: Grant;
}

const key = (agent: string, name: string): string => `${agent}\u0000${name}`;

export class Grants {
  /** Keyed by agent and name: two agents may hold the same secret, each on its own approval. */
  private readonly held = new Map<string, Grant>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /**
   * Hold `value` for `agent` until `until`. Holding a name again from the same card, or from a card posted after the one
   * that gave the value, replaces the earlier grant and its case id, since a second approval of the same secret is a new
   * decision and the old handle must stop meaning anything. An answer from a card posted *before* the one whose value is
   * held does not take the name back: a duplicate of that answer must not put an older value in place of a newer one.
   */
  hold(options: HoldOptions): Hold {
    const now = options.now ?? this.now();
    const grant: Grant = {
      name: options.name,
      agent: options.agent,
      value: options.value,
      until: Math.min(options.until, now + MAX_UNTIL_MS),
      idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
      usedAt: now,
      grantedAt: now,
      caseId: options.caseId ?? randomId(4),
      card: options.card ?? '',
      askedAt: options.askedAt ?? now,
      order: options.order ?? 0,
    };
    const at = key(grant.agent, grant.name);
    const current = this.held.get(at);
    if (current && this.alive(current, now) && current.card !== grant.card && postedAfter(current, grant)) {
      return { grant, kept: current };
    }
    this.held.set(at, grant);
    // A value the same card sent again, unchanged, takes over nothing, so a comment added to the card reads as before.
    const replaced = current && (current.card !== grant.card || current.value !== grant.value) ? current : undefined;
    return { grant, ...(replaced ? { replaced } : {}) };
  }

  /**
   * The value for `name`, or undefined when no grant is live. A live grant has its idle window restarted here; a
   * dead one is dropped as it is found. Both clocks are checked against the same instant, so a grant that has
   * reached its ceiling is dead even if it was used a moment ago.
   */
  take(agent: string, name: string, now = this.now()): string | undefined {
    const grant = this.held.get(key(agent, name));
    if (!grant) return undefined;
    if (!this.alive(grant, now)) {
      this.held.delete(key(agent, name));
      return undefined;
    }
    grant.usedAt = now;
    return grant.value;
  }

  /** Whether a live grant exists for `name`, without taking it or restarting its clock. */
  live(agent: string, name: string, now = this.now()): boolean {
    return this.grant(agent, name, now) !== undefined;
  }

  /** The live grant of `name`, with the card that gave it, without taking it or restarting its clock. */
  grant(agent: string, name: string, now = this.now()): Grant | undefined {
    const grant = this.held.get(key(agent, name));
    return grant !== undefined && this.alive(grant, now) ? grant : undefined;
  }

  /** The names this agent may use right now, for a caller about to inject each of them. */
  names(agent: string, now = this.now()): string[] {
    return [...this.held.values()]
      .filter((grant) => grant.agent === agent && this.alive(grant, now))
      .map((grant) => grant.name);
  }

  /**
   * Every live grant of this agent as `{name: value}`, for the environment of one command it is about to start. Each
   * one counts as a use, so its idle window restarts, and a dead one is dropped as it is found. `allow` leaves out a
   * name whose value a newer card's answer is about to decide.
   */
  env(agent: string, now = this.now(), allow?: (name: string) => boolean): Record<string, string> {
    const entries: [string, string][] = [];
    for (const name of this.names(agent, now)) {
      if (allow && !allow(name)) continue;
      const value = this.take(agent, name, now);
      if (value !== undefined) entries.push([name, value]);
    }
    this.sweep(now);
    // fromEntries defines each name as an own key, so a name such as __proto__ is an ordinary one.
    return Object.fromEntries(entries);
  }

  /** Ends the grant of `name` for `agent` only when the person approved it at or before `at`. A late end for an older
   * record then leaves a newer grant of the same name alone. Says whether one was live. */
  endBefore(agent: string, name: string, at: number, now = this.now()): boolean {
    const grant = this.held.get(key(agent, name));
    if (!grant || grant.grantedAt > at) return false;
    this.held.delete(key(agent, name));
    return this.alive(grant, now);
  }

  /** Ends the grant of `name` for `agent` unless a card posted after the one `ref` names gave the value it holds, and
   * says whether one was live. A decision on an earlier card is not a decision about a later card's approval, so it
   * leaves that value alone. */
  endUnlessNewer(agent: string, name: string, ref: CardRef, now = this.now()): boolean {
    const grant = this.held.get(key(agent, name));
    if (!grant || postedAfter(grant, ref)) return false;
    return this.end(agent, name, now);
  }

  /** Ends the grant of `name` for `agent`, whatever its case id, and says whether one was live. A later answer that
   * declines the same name is the newer decision, so it ends the earlier grant as a new approval would replace it. */
  end(agent: string, name: string, now = this.now()): boolean {
    const grant = this.held.get(key(agent, name));
    if (!grant) return false;
    this.held.delete(key(agent, name));
    return this.alive(grant, now);
  }

  /** Kills the grant with this case id, and says whether one was found. Takes effect on the next `take`. */
  revoke(caseId: string): boolean {
    // A case id from the inbox may name more than one grant, so every one that carries it ends.
    let found = false;
    for (const [k, grant] of this.held) {
      if (grant.caseId !== caseId) continue;
      this.held.delete(k);
      found = true;
    }
    return found;
  }

  /** Drops every dead grant. Nothing depends on this: `take` checks both clocks itself. */
  sweep(now = this.now()): number {
    let dropped = 0;
    for (const [k, grant] of this.held) {
      if (this.alive(grant, now)) continue;
      this.held.delete(k);
      dropped++;
    }
    return dropped;
  }

  /** What a card's answer may say about a grant: the case id and both clocks, never the value. */
  describe(grant: Grant): string {
    const until = new Date(grant.until).toISOString().slice(0, 16).replace('T', ' ');
    // A grant with no idle window lasts until its ceiling, the session's end or a revoke, so the line names only those.
    if (!Number.isFinite(grant.idleMs)) return `${grant.name} is available to this session until ${until} UTC, or until the session ends or the grant is revoked (case ${grant.caseId}).`;
    const idle = Math.round(grant.idleMs / 60_000);
    return `${grant.name} is available to this session until ${until} UTC, and dies after ${idle} min unused (case ${grant.caseId}).`;
  }

  private alive(grant: Grant, now: number): boolean {
    return now < grant.until && now - grant.usedAt < grant.idleMs;
  }
}
