// The live index: one row per card that still owes someone something, so a request reads the live work of the inbox
// instead of its history. `flush` reads the answers that wait, `deadlines()` reads the moments that end a card, and
// neither grows with the cards already answered, acknowledged or cleared.
import { cardState, isWaiting, recipient } from './card-state.ts';
import type { Collection, SearchHit, Storage } from './storage.ts';
import type { Answer, Card } from './types.ts';

/** One card's live work, keyed by the card's id in the `live` collection. Each field names the reader that needs it, and
 * every row is derived from the card and its answer alone, so the write that changes either one derives the row again. */
export interface LiveCard {
  /** The card, which every reader that hands something over reads whole. */
  id: string;
  /** The agent the card names, which `openCards` and the revoke stream look up. */
  agent: string;
  /** The credential that wrote the card, which `openCards` and a reassignment notice match. */
  token: string;
  /** The agent that still has to take the answer, for the one reader that hands an answer to a stream. */
  to?: string;
  /** An answer no stream has taken, which `flush` and `deadLetters` report. */
  pending?: true;
  /** An answer its agent has not acknowledged, taken by a stream or not, which `unread` counts and `resend` sends again. */
  unread?: true;
  /** A card its agent still waits on, which `openCards` lists. */
  waiting?: true;
  /** A change of hands whose notice the new agent has not acknowledged, which `sendReassignments` sends. */
  notice?: { to: string; token: string };
  /** A hand-over an agent lost the card to whose notice it has not acknowledged, which `sendDepartures` sends. One entry for
   * each loss, because a notice that replaced the one before would leave the first agent waiting for an answer. */
  left?: { agent: string; token: string }[];
  /** A revoked grant the session has not heard of, which `sendRevokes` sends. */
  revoke?: true;
  /** A triage return its session has not acknowledged, which `sendReturns` sends again on each connection. */
  returned?: true;
  /** The moment triage stops waiting, and the moment the card expires. `deadlines()` and `sweep` read these. */
  triage?: number;
  expiry?: number;
}

/** Whether an answer carries a grant its session has not heard revoked yet. The shape `keepSecrets` writes and
 * `sendRevokes` reads. */
export function revokedUnannounced(answer: Pick<Answer, 'values'>): boolean {
  for (const value of Object.values(answer.values ?? {})) {
    const grant = value as Partial<{ grant: unknown; case: unknown; revokedAt: unknown; revokeSentAt: unknown }> | null;
    if (grant && typeof grant === 'object' && typeof grant.grant === 'string' && typeof grant.case === 'string'
      && grant.revokedAt !== undefined && grant.revokeSentAt === undefined) return true;
  }
  return false;
}

/** The row a card's current state needs, or undefined when the card owes nobody anything and no deadline ends it: a card
 * answered, acknowledged and cleared, or one that expired and closed. The predicates match the readers exactly, so a
 * reader asks the row the question it used to ask the whole collection. */
export function liveOf(card: Card, answer: Answer | undefined): LiveCard | undefined {
  const row: LiveCard = { id: card.id, agent: card.agent, token: card.token ?? '' };
  let live = false;
  // An answer some stream still has to take, which `recipient` decides: a card with a webhook, or a closed one, has none.
  const to = answer ? recipient(card, answer) ?? undefined : undefined;
  if (to) {
    row.to = to;
    if (answer && !answer.deliveredAt) { row.pending = true; live = true; }
  }
  // An answer its agent has not acknowledged. `unread` counts every card whose answer waits for that, a webhook's card
  // included, and skips a closed one the way it always has.
  const proposal = card.kind === 'system' && (card.broadcast ?? card.requireCard);
  if (answer && !answer.readAt && (proposal ? recipient(card, answer) !== null : cardState(card, answer) !== 'closed')) {
    row.unread = true;
    live = true;
  }
  // The system cards the inbox writes itself are never in an agent's open list.
  if (isWaiting(card, answer)) { row.waiting = true; live = true; }
  const last = card.reassignedFrom?.at(-1);
  if (last?.to && last.noticeReadAt === undefined) { row.notice = { to: last.to, token: card.token ?? '' }; live = true; }
  // Each hand-over the agent that held the card has not heard of, and only while that agent does not hold it again.
  const lost = (card.reassignedFrom ?? []).filter((r) => r.by === 'person' && r.to !== undefined && r.leftReadAt === undefined && r.from !== card.agent);
  if (lost.length) { row.left = lost.map((r) => ({ agent: r.from, token: r.fromToken ?? '' })); live = true; }
  if (card.returnNotices?.some((n) => n.readAt === undefined)) { row.returned = true; live = true; }
  if (answer && revokedUnannounced(answer)) { row.revoke = true; live = true; }
  if (card.triage?.state === 'pending' && card.triage.deadline) { row.triage = card.triage.deadline; live = true; }
  // An expiry ends a card nobody answered: an answer ends the wait instead, as `answer` and `sweep` both read it.
  if (card.expiresAt && !card.closed && !answer) { row.expiry = card.expiresAt; live = true; }
  return live ? row : undefined;
}

/** The earliest clock one live row holds: when its triage stops waiting, or when it expires, and the card it ends. */
export interface LiveClock { kind: 'triage' | 'expiry'; at: number; id: string }

/** The earlier of two clocks, either of which may be missing. */
export function earlier(a: LiveClock | null, b: LiveClock | null): LiveClock | null {
  if (!a) return b;
  if (!b) return a;
  return b.at < a.at ? b : a;
}

/** The earliest clock of one row, or null when no clock ends its card. */
export function clockOf(row: LiveCard | undefined): LiveClock | null {
  const triage = row?.triage ? { kind: 'triage' as const, at: row.triage, id: row.id } : null;
  const expiry = row?.expiry ? { kind: 'expiry' as const, at: row.expiry, id: row.id } : null;
  return earlier(triage, expiry);
}

/** The key of the earliest clock of every live row. A write that brings a clock before it records that one. A write
 * that moves the recorded card's clock later, or ends it, drops the record, and the next reader reads every row once
 * and records it again. So the record is the exact earliest whenever it is there. */
const LIVE_CLOCK = 'live-clock';

/** The key that says the index was built for this store. A store that predates it is migrated once, at the first Inbox
 * that opens it: the rows live in the same storage as the cards, so a restart or a hibernation finds them where it left
 * them, and only a store without them pays for the sweep that builds them. */
const LIVE_INDEX = 'live-index';
const LIVE_INDEX_VERSION = 1;

/** Storage that keeps the live index beside the card: every write to a card or an answer derives that card's row again,
 * so no code path forgets one, and the readers of live work list this collection in place of the whole history. */
export class LiveIndexStorage implements Storage {
  private readonly inner: Storage;

  /** The bytes the inner storage keeps, when it measures them. */
  readonly bytes?: () => number;

  constructor(inner: Storage) {
    this.inner = inner;
    if (inner.bytes) this.bytes = () => inner.bytes?.() ?? 0;
    if ((inner.get<{ version?: number }>('meta', LIVE_INDEX)?.version ?? 0) >= LIVE_INDEX_VERSION) return;
    // The rows the migration writes move the clock from none to their earliest.
    this.settleClock(null);
    // Every card of a store from before the index, one row each. The answers are read one at a time, as the migration of
    // `SummarizedStorage` reads them, so this is a pass over the cards and not a pass per card over everything.
    for (const card of inner.list<Card>('cards')) this.write(card.id, card, inner.get<Answer>('answers', card.id));
    inner.put('meta', LIVE_INDEX, { version: LIVE_INDEX_VERSION });
  }

  /** Write, or remove, the row of one card from what the card and its answer say now. A card that is gone leaves no row,
   * even when its answer is still stored: the flush skips an answer whose card went. */
  private write(id: string, card: Card | undefined, answer: Answer | undefined): void {
    const row = card ? liveOf(card, answer) : undefined;
    if (row) this.inner.put('live', id, row);
    else this.inner.delete('live', id);
    const known = this.clock();
    if (known === undefined) return;
    const clock = clockOf(row);
    if (clock && (!known || clock.at < known.at)) this.settleClock(clock);
    else if (known && known.id === id && (!clock || clock.at > known.at)) this.forgetClock();
  }

  /** The earliest clock of every live row: null when no row holds a clock, and undefined when nothing is recorded, which
   * the next reader of every row records. */
  clock(): LiveClock | null | undefined {
    return this.inner.get<{ next: LiveClock | null }>('meta', LIVE_CLOCK)?.next;
  }

  /** Drop the record, so the next reader reads every row. */
  forgetClock(): void {
    this.inner.delete('meta', LIVE_CLOCK);
  }

  /** Record the earliest clock a read of every row found. */
  settleClock(next: LiveClock | null): void {
    this.inner.put('meta', LIVE_CLOCK, { next });
  }

  get<T>(collection: Collection, id: string): T | undefined { return this.inner.get<T>(collection, id); }

  put<T>(collection: Collection, id: string, value: T): void {
    this.inner.put(collection, id, value);
    // The row is derived from the write itself and the other half of the pair, so a write costs one read and not two.
    if (collection === 'cards') this.write(id, value as Card, this.inner.get<Answer>('answers', id));
    else if (collection === 'answers') this.write(id, this.inner.get<Card>('cards', id), value as Answer);
  }

  delete(collection: Collection, id: string): void {
    this.inner.delete(collection, id);
    if (collection === 'cards') this.write(id, undefined, undefined);
    else if (collection === 'answers') this.write(id, this.inner.get<Card>('cards', id), undefined);
  }

  list<T>(collection: Collection): T[] { return this.inner.list<T>(collection); }
  first<T>(collection: Collection, limit: number): T[] { return this.inner.first<T>(collection, limit); }
  count(collection: Collection): number { return this.inner.count?.(collection) ?? this.inner.list(collection).length; }
  index(card: string, text: string): void { this.inner.index(card, text); }
  search(query: string, limit: number): SearchHit[] { return this.inner.search(query, limit); }
  close(): void { this.inner.close(); }
}
