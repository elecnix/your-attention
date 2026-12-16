// The Machine concept's typing act: one request to type one approved sentence into a pane, and the rule every carrier
// follows so that no sentence is typed twice. SPEC.md, "Approvals".
import type { ApprovalPlace, Origin, Sealed } from './types.ts';

/** Why a carrier did not type, or does not know whether it did. `refused` is a check of the sealed approval that failed,
 * and `expired` is one whose time ran out before the carrier saw it: SPEC.md, "Delivering to a carrier". */
export const TYPE_FAILURES = ['no-pane', 'wrong-harness', 'busy', 'error', 'uncertain', 'refused', 'expired'] as const;
export type TypeFailure = (typeof TYPE_FAILURES)[number];

export interface TypeRequest {
  /** `<card>@<version>#<index>/<claim>`: a re-approval is a new claim and so a new id. */
  id: string;
  card: string;
  version: number;
  index: number;
  pane: string;
  text: string;
  /** What the page sealed and signed, for a client on another machine. That client types what it opens, never `text`. */
  sealed?: Sealed;
}

export type TypeOutcome =
  | { type: 'type-sent'; id: string; at: number }
  | { type: 'type-failed'; id: string; reason: TypeFailure; detail: string };

/** What the inbox asks of a machine that types: your own inbox's built-in client is one. */
export interface TypingClient {
  /** Whether it types into the panes of the machine a card came from. */
  serves(origin: Origin | undefined): boolean;
  type(request: TypeRequest): Promise<TypeOutcome>;
  /** What became of the request a claim made, from the carrier's journal, or undefined when it never started to type it.
   * It types nothing. */
  recall(claim: string): TypeOutcome | undefined;
  /** The pane's agent and tab, when the machine knows them. */
  describe?(pane: string): Promise<ApprovalPlace>;
  /** Drops the journal lines of the claims the inbox has settled, keeping the recent ones and every claim in `live`,
   * which the inbox still holds as on its way. A start and the server's alarm call it. */
  prune?(live: ReadonlySet<string>, life: number): void;
}

export const requestId = (card: string, version: number, index: number, claim: string): string => `${card}@${version}#${index}/${claim}`;

/** The claim an id names, after its last slash. A revision re-stamps the claim with the card's new version, so the sweep
 * and the recall both go by this part alone. */
export const claimOf = (id: string): string => id.slice(id.lastIndexOf('/') + 1);

/** A check that failed before any typing, so the same id may be tried again. */
export class TypeRefusal extends Error {
  readonly reason: TypeFailure;
  constructor(reason: TypeFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** How a carrier reaches a pane. `open` checks the pane and its input box, and returns the one call that types. It throws
 * before anything is typed. */
export interface PaneTyper {
  open(pane: string, text: string): Promise<() => Promise<void>>;
  describe?(pane: string): Promise<ApprovalPlace>;
}

export interface JournalEntry {
  id: string;
  /** `started` is written before typing, and `sent` after. */
  state: 'started' | 'sent';
  at: number;
}

/** A carrier's record of what it typed, which lasts across restarts. */
export interface Journal {
  read(id: string): JournalEntry | undefined;
  /** The entry of the request a claim made. */
  find(claim: string): JournalEntry | undefined;
  write(id: string, state: JournalEntry['state'], at: number): void;
  /** Drops the lines of the claims the inbox has settled, once a line is older than `life`, and keeps the last line of
   * each id. A line whose claim is in `live`, one the inbox still holds as on its way, stays however old it is, because
   * the next start reads the journal for it. */
  prune(live: ReadonlySet<string>, life: number): void;
}

export function memoryJournal(now: () => number = Date.now): Journal {
  const entries = new Map<string, JournalEntry>();
  return {
    read: (id) => entries.get(id),
    find: (claim) => [...entries.values()].find((e) => claimOf(e.id) === claim),
    write: (id, state, at) => { entries.set(id, { id, state, at }); },
    prune(live, life) {
      for (const [id, e] of entries) if (!live.has(claimOf(id)) && now() - e.at > life) entries.delete(id);
    },
  };
}

/** The sentence a request reports when the text may be in the pane. */
export const UNCERTAIN = 'it may have been typed: check the pane, then approve again';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The journal rule around a typer. A sent id is never typed again and is reported sent again. An id that started and
 * never finished is never typed again either, because the text may be in the pane. */
export function carrier(typer: PaneTyper, journal: Journal, now: () => number = Date.now): Omit<TypingClient, 'serves'> {
  const running = new Map<string, Promise<TypeOutcome>>();
  const past = (e: JournalEntry): TypeOutcome => (e.state === 'sent'
    ? { type: 'type-sent', id: e.id, at: e.at }
    : { type: 'type-failed', id: e.id, reason: 'uncertain', detail: UNCERTAIN });

  const once = async ({ id, pane, text }: TypeRequest): Promise<TypeOutcome> => {
    const failed = (reason: TypeFailure, detail: string): TypeOutcome => ({ type: 'type-failed', id, reason, detail });
    const before = journal.read(id);
    if (before) return past(before);
    let submit: () => Promise<void>;
    try {
      submit = await typer.open(pane, text);
      journal.write(id, 'started', now());
    } catch (e) {
      return failed(e instanceof TypeRefusal ? e.reason : 'error', message(e));
    }
    try {
      await submit();
    } catch (e) {
      return failed('uncertain', `${UNCERTAIN} (${message(e)})`);
    }
    const at = now();
    // The text is in the pane, so a journal that cannot take this line does not change the report. It keeps `started`,
    // which types nothing again.
    try { journal.write(id, 'sent', at); } catch { /* the entry stays started */ }
    return { type: 'type-sent', id, at };
  };

  return {
    type(request) {
      const open = running.get(request.id);
      if (open) return open;
      const run = once(request).finally(() => running.delete(request.id));
      running.set(request.id, run);
      return run;
    },
    recall(claim) {
      const entry = journal.find(claim);
      return entry && past(entry);
    },
    ...(typer.describe ? { describe: typer.describe.bind(typer) } : {}),
    prune: journal.prune,
  };
}
