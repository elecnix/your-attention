// The capability interface: a widget whose answer acts is one object of this shape. The inbox calls each capability of
// its list in a loop, and names none of them. See docs/architecture.md, "The capability interface".
import type { TypeOutcome, TypingClient } from '../typing.ts';
import type { Answer, Card, NewCard } from '../types.ts';
import type { Caller } from '../inbox.ts';

/** The acts this inbox has a machine for. A build leaves out what it cannot do. */
export interface Machine {
  type?: TypingClient | undefined;
}

/** What a card asks of a machine: nothing, or one of its acts, with the sentence that refuses the card without it.
 * `unserved` refuses the card when the inbox has the act and no machine that does it for this card. */
export type Need = 'none' | { machine: keyof Machine; refusal: string; unserved?: string | undefined };

/** What `fields` gets when the card is being posted, and is not stored yet. */
export interface Posting {
  /** The version this post revises. */
  before: Card | undefined;
  /** What `prepare` returned for this post. */
  prepared: unknown;
}

export interface Decision {
  /** The answer as it is about to be stored: the version the person read, and whether the agent had closed the card. */
  answer: { version: number; late: boolean };
  /** The answer this one replaces. */
  before: Answer | undefined;
  /** Who sent the answer. */
  by: Caller | undefined;
  /** What the page signed and sealed for each approval of the card, by index, which only a carrier opens. The answer
   * never stores it. */
  sealed?: unknown;
  machine: Machine;
  now: () => number;
  /** One line for the inbox's log. */
  log: (line: string) => void;
}

/** The stored answer, for an act that records what it did. */
export interface AnswerAccess {
  read(): Answer | undefined;
  write(answer: Answer): void;
}

export interface Decided {
  /** What the answer stores for each of the capability's fields. A field left out is not stored. */
  values: Record<string, unknown>;
  /** What the capability keeps on the answer beside the values. */
  record?: Partial<Answer>;
  /** What runs once the answer, with `record`, is stored, so a crash leaves a pending record rather than none. */
  act?: (answer: AnswerAccess) => Promise<void>;
}

export interface Capability {
  /** The answer fields it covers on a card. With `post`, the card is a draft: the capability checks its part, which it
   * may rewrite in its stored form, or refuses the card with a sentence. */
  fields(card: Card, post?: Posting): string[];
  /** What a post needs from a machine. */
  needs(input: NewCard, machine: Machine): Need;
  /** What a post has to look up before the card is made, for a post that can wait. Its result reaches `fields`. */
  prepare?(input: NewCard, machine: Machine): Promise<unknown>;
  /** Before an answer does anything: refuses with an `InboxError` an answer this inbox could not carry out, so nothing
   * has run and nothing is stored when it does. It returns a promise only when a check has to wait. */
  check?(card: Card, values: Record<string, unknown>, context: Pick<Decision, 'answer' | 'before' | 'by' | 'sealed' | 'machine'>): void | Promise<void>;
  /** Inside an answer, before it is stored: `values` holds what the answer gives the capability's fields. It runs
   * without a wait, so nothing changes between what it reads and what the inbox stores. */
  decide(card: Card, values: Record<string, unknown>, context: Decision): Decided;
  /** What an observer, such as a hook or a webhook, may see of a field's value. */
  redact(field: string, value: unknown): unknown;
  /** What a widget response, a template the agent wrote, may say of a field's value. A capability that leaves it out lets
   * the value through. */
  inTemplate?(field: string, value: unknown): unknown;
  /** The line the agent reads for a field. Empty says the field has nothing to say, and undefined leaves it to be read
   * as any other value. */
  describe(card: Card, field: string, answer: Answer): string | undefined;
  /** Settles, at start, what an act left unfinished when the inbox stopped. It returns the answer to store, or nothing
   * when the answer stands. It starts no act. A capability may leave it out. */
  recover?(card: Card, answer: Answer, context: Pick<Decision, 'machine' | 'now' | 'log'>): Answer | undefined;
  /** The claims this answer still holds as on their way after a recovery, so the carrier keeps their lines. A claim that
   * `recover` settled is not among them, and its line may go. */
  pending?(answer: Answer): string[];
  /** Writes what a machine reported for a claim that waited for it, and returns the answer to store, or nothing when no
   * claim of this answer waits for that report. */
  settle?(card: Card, answer: Answer, outcome: TypeOutcome): Answer | undefined;
  /** Takes back what `decide` gave, when the card closes. */
  revoke(card: Card, field: string): void;
}
