// What GET /v1/state sends for each card: enough for the queue, the priority levels, presence and the answer states. The
// page and the terminal client fetch the whole card from GET /v1/cards/<id> when it opens. The inbox writes a card's
// summary each time the card or its answer changes, into its own collection, so the state reads only small rows, and
// only those of the cards it shows. A hosted request gets 10 ms of CPU time, too little to read every whole card.
import { randomId } from './crypto.ts';
import type { Collection, SearchHit, Storage } from './storage.ts';
import { MAX_TAG_CHARS_LIMIT, MAX_TAGS, type Answer, type Card, type Reassignment } from './types.ts';

/** The most cards the hosted inbox's state shows, so its request fits 10 ms of CPU time. wrangler.jsonc sets it in SHOWN_CARDS_LIMIT. */
export const HOSTED_SHOWN_CARDS = 500;
/** How much of the text a link to a card previews on hover. */
const PREVIEW_CHARS = 300;
const MAX_LINKS = 20;

/** A tag key or value as the inbox keeps it: one line, trimmed, and at most `max` characters. A reader passes the inbox's
 * `maxTagChars` setting, and a caller that passes none gets the longest limit the setting can hold. A line break an agent
 * wrote into a value would forge a line in another agent's card_guidance, which prints the tags in use, so each run of
 * spaces, tabs and breaks becomes one space. */
export function tagText(text: string, max = MAX_TAG_CHARS_LIMIT): string {
  // `\s` covers the line breaks a renderer honours except NEL, which JSON.stringify emits raw, so it goes too.
  return text.replace(/[\s\u0085\u2028\u2029]+/g, ' ').trim().slice(0, max);
}

/** One change of hands as a client reads it: without the credential the card left under, which only the agent that lost
 * the card uses to acknowledge the notice of the move. */
export function publicMove(r: Reassignment): Reassignment {
  const { fromToken: _fromToken, ...move } = r;
  return move;
}

/** A card's tags as a reader sees them: each side on one line, at most `max` characters, at most MAX_TAGS, with an
 * empty key dropped. A tag stored before the limit, or before the owner raised it, comes back cut rather than dropped. */
export function cleanTags(tags: Record<string, string> | undefined, max = MAX_TAG_CHARS_LIMIT): Record<string, string> | undefined {
  if (!tags) return undefined;
  const entries = Object.entries(tags).map(([k, v]): [string, string] => [tagText(String(k), max), tagText(String(v), max)]).filter(([k]) => k).slice(0, MAX_TAGS);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export interface AnswerSummary {
  version: number;
  savedAt: number;
  deliveredAt: number | null;
  readAt: number | null;
  forcedAt: number | null;
  /** Why the answer has not gone yet: a connection that cannot carry it, or the inbox owner holding it because no
   * session will take it. The page reads it from the state's answers and from the card it opens. */
  undelivered?: string;
  held?: { at: number; why: string };
}

export interface CardSummary {
  id: string;
  agent: string;
  kind: Card['kind'];
  title: string;
  priority: string;
  /** True on the card that answers the inbox's ask that this session post one, so the queue marks it and puts it last. */
  asked?: boolean;
  status?: string;
  /** When the agent set its state label, which the last-modified grouping reads. */
  statusAt?: number;
  rating?: number;
  tags?: Record<string, string>;
  /** The session name, for the agent's name in the list, its handle, which tells two sessions of one folder apart, its
   * harness, which priority rules read, and the working directory it reported, which the panel that sends an agent a
   * card shows. */
  origin?: { name?: string; handle?: string; harness?: string; cwd?: string; host?: string; herdrWorkspace?: string };
  /** On a system card an agent's request made: that agent, whose session the origin names. */
  proposedBy?: string;
  /** The series of the run that posted it, so the outbox says whether a later run can still take its answer. */
  series?: string;
  from?: string;
  follows?: string;
  followedBy?: string;
  deliver: Card['deliver'];
  version: number;
  createdAt: number;
  updatedAt: number;
  expiresAt?: number;
  closed?: Card['closed'];
  /** The hook's state, and whether this check follows a revision of a card the person already had. */
  triage?: { state: NonNullable<Card['triage']>['state']; again?: boolean };
  /** The cards its text links to with [[card-id]], for the cards that link to the one on screen. */
  links?: string[];
  /** The start of its text, for a link's hover preview. */
  preview?: string;
  answer?: AnswerSummary;
  /** The card's last change of hands, which says whether it waits on the person because no ancestor of its agent is alive. */
  lastReassignment?: NonNullable<Card['reassignedFrom']>[number];
  /** The newest change of hands the person made, which says the card is theirs no longer: a later retirement hands it to an
   * ancestor of the agent they chose, so the newest move of all says nothing about who gave the card away. */
  lastPersonMove?: NonNullable<Card['reassignedFrom']>[number];
  /** Changes with every change to the card or its answer, so a client knows its copy of the whole card is current. */
  rev: string;
}

/** A cleared card, by when the person cleared it, so the purge finds the cards it deletes without reading every card.
 * The inbox writes the row when the person clears the card, so the rows come in the order the cards were cleared. */
export interface ClearedCard {
  id: string;
  archivedAt: number;
}

export function summarize(card: Card, answer: Answer | undefined): CardSummary {
  // An inbox that checked less stored a text that is not a string, and such a card still needs its row.
  const text = typeof card.text === 'string' ? card.text : '';
  const links = [...new Set([...text.matchAll(/\[\[([\w.:-]{1,80})\]\]/g)].map((m) => m[1] as string))].slice(0, MAX_LINKS);
  // A summary keeps each tag up to the longest limit the setting can hold, and a reader cuts it to the setting in force,
  // so a row written under one limit reads correctly under the next, and a tag stored longer still reads as itself.
  const tags = cleanTags(card.tags, MAX_TAG_CHARS_LIMIT);
  // The person's own newest hand-over, so a client knows the card left their hands even after its agent retired to an ancestor,
  // which appends a move of its own with no `by`. A card has a handful of moves, so reading back from the end costs nothing.
  const given = [...(card.reassignedFrom ?? [])].reverse().find((m) => m.by === 'person');
  const o = card.origin;
  // The workspace and the machine ride with it, because the Agents section groups a session by where it runs even when
  // its presence row reported neither: a session on another machine, whose row this inbox never kept.
  const origin = o && (o.name || o.handle || o.harness || o.cwd || o.host || o.herdrWorkspace)
    ? { ...(o.name ? { name: o.name } : {}), ...(o.handle ? { handle: o.handle } : {}), ...(o.harness ? { harness: o.harness } : {}), ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.host ? { host: o.host } : {}), ...(o.herdrWorkspace ? { herdrWorkspace: o.herdrWorkspace } : {}) }
    : undefined;
  return {
    id: card.id, agent: card.agent, kind: card.kind, title: card.title, priority: card.priority, asked: card.asked, status: card.status, statusAt: card.statusAt, rating: card.rating, tags, origin,
    proposedBy: card.proposedBy, ...(card.series ? { series: card.series } : {}), from: card.from, follows: card.follows, followedBy: card.followedBy, deliver: card.deliver, version: card.version,
    createdAt: card.createdAt, updatedAt: card.updatedAt, expiresAt: card.expiresAt,
    // The whole outcome comes with the card. Triage or the page can write a long one. A dismissal's draft stays in the card:
    // only the owner reads it, and a summary is a small row.
    closed: card.closed ? { kind: card.closed.kind, outcome: card.closed.outcome.slice(0, PREVIEW_CHARS), at: card.closed.at } : undefined,
    triage: card.triage ? { state: card.triage.state, ...(card.triage.again ? { again: true } : {}) } : undefined,
    links: links.length ? links : undefined, preview: text ? text.slice(0, PREVIEW_CHARS) : undefined,
    answer: answer ? { version: answer.version, savedAt: answer.savedAt, deliveredAt: answer.deliveredAt, readAt: answer.readAt, forcedAt: answer.forcedAt, ...(answer.undelivered ? { undelivered: answer.undelivered } : {}), ...(answer.held ? { held: answer.held } : {}) } : undefined,
    lastReassignment: card.reassignedFrom?.at(-1) && publicMove(card.reassignedFrom.at(-1)!),
    lastPersonMove: given && publicMove(given),
    rev: randomId(6),
  };
}

/** Storage that keeps a summary of each card the state shows, beside the card: every write to a card or an answer rewrites
 * the summary, and a card cleared from the state has a `cleared` row instead. The inbox writes through it, so no code
 * path forgets one. */
export class SummarizedStorage implements Storage {
  private readonly inner: Storage;

  /** The bytes the inner storage keeps, when it measures them. */
  readonly bytes?: () => number;

  constructor(inner: Storage) {
    this.inner = inner;
    if (inner.bytes) this.bytes = () => inner.bytes?.() ?? 0;
    // An inbox from before summaries, before the cleared rows, before the person's last move, or before a summary kept
    // where a session runs writes them once: a row stored with fewer fields would leave its card grouped by nothing until
    // its agent wrote it again, or read a card the person gave away as one still waiting on them. Version 3 added
    // `lastPersonMove`, so the machine and the workspace take 4, and a store already at 3 is written again. A recurring
    // job's `series` takes 5, so the outbox's tip of a held answer names the later run that can still take it.
    if ((inner.get<{ version?: number }>('meta', 'summaries')?.version ?? 0) < 5) {
      // Oldest cleared first, so the cleared rows come in the order the cards were cleared.
      for (const c of inner.list<Card>('cards').sort((a, b) => (a.archivedAt ?? 0) - (b.archivedAt ?? 0))) this.sync(c.id, c);
      inner.put('meta', 'summaries', { key: 'summaries', version: 5 });
    }
  }

  /** A change to a card rewrites its summary, or its cleared row once the person cleared it. */
  private sync(id: string, card: Card | undefined): void {
    if (card && !card.archivedAt) {
      this.inner.put('summaries', id, summarize(card, this.inner.get<Answer>('answers', id)));
      this.inner.delete('cleared', id);
      return;
    }
    this.inner.delete('summaries', id);
    if (card?.archivedAt) this.inner.put<ClearedCard>('cleared', id, { id, archivedAt: card.archivedAt });
    else this.inner.delete('cleared', id);
  }

  /** A change to an answer rewrites the summary of its card when the card is on show. Other cards have no summary. */
  private syncAnswer(id: string): void {
    const card = this.inner.get<Card>('cards', id);
    if (card && !card.archivedAt) this.inner.put('summaries', id, summarize(card, this.inner.get<Answer>('answers', id)));
  }

  /** Write every summary again, which the inbox calls when the tag limit rises: a row written under the old limit cut a
   * tag that the card still holds whole. */
  resummarize(): void {
    for (const card of this.inner.list<Card>('cards')) if (!card.archivedAt) this.syncAnswer(card.id);
  }

  get<T>(collection: Collection, id: string): T | undefined { return this.inner.get<T>(collection, id); }
  put<T>(collection: Collection, id: string, value: T): void {
    this.inner.put(collection, id, value);
    if (collection === 'cards') this.sync(id, value as Card);
    else if (collection === 'answers') this.syncAnswer(id);
    // A start request is what the line under the card's presence pill reads, so a step makes the page fetch the card again.
    else if (collection === 'starts') this.syncAnswer((value as { card: string }).card);
  }
  delete(collection: Collection, id: string): void {
    this.inner.delete(collection, id);
    if (collection === 'cards') this.sync(id, undefined);
    else if (collection === 'answers') this.syncAnswer(id);
  }
  list<T>(collection: Collection): T[] { return this.inner.list<T>(collection); }
  first<T>(collection: Collection, limit: number): T[] { return this.inner.first<T>(collection, limit); }
  count(collection: Collection): number { return this.inner.count?.(collection) ?? this.inner.list(collection).length; }
  index(card: string, text: string): void { this.inner.index(card, text); }
  search(query: string, limit: number): SearchHit[] { return this.inner.search(query, limit); }
  close(): void { this.inner.close(); }
}
