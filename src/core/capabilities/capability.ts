// The capability interface: a widget whose answer acts is one object of this shape. The inbox calls each capability of
// its list in a loop, and names none of them. See docs/architecture.md, "The capability interface".
import type { Answer, ApprovalPlace, Card, NewCard } from '../types.ts';
import type { Caller } from '../inbox.ts';

/** Types one approved sentence into a herdr pane as the person's own message. It refuses a pane it does not know, and
 * one whose input box holds text the person typed. `describe` names the pane's agent and tab when herdr knows them. */
export interface ApprovalSender {
  send(pane: string, text: string): Promise<void>;
  describe?(pane: string): Promise<ApprovalPlace>;
}

/** The acts this inbox has a machine for. A build leaves out what it cannot do. */
export interface Machine {
  type?: ApprovalSender | undefined;
}

/** What a card asks of a machine: nothing, or one of its acts, with the sentence that refuses the card without it. */
export type Need = 'none' | { machine: keyof Machine; refusal: string };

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
  needs(input: NewCard): Need;
  /** What a post has to look up before the card is made, for a post that can wait. Its result reaches `fields`. */
  prepare?(input: NewCard, machine: Machine): Promise<unknown>;
  /** Inside an answer, before it is stored: `values` holds what the answer gives the capability's fields. It runs
   * without a wait, so nothing changes between what it reads and what the inbox stores. */
  decide(card: Card, values: Record<string, unknown>, context: Decision): Decided;
  /** What an observer, such as a hook or a webhook, may see of a field's value. */
  redact(field: string, value: unknown): unknown;
  /** The line the agent reads for a field. Empty says the field has nothing to say, and undefined leaves it to be read
   * as any other value. */
  describe(card: Card, field: string, answer: Answer): string | undefined;
  /** Takes back what `decide` gave, when the card closes. */
  revoke(card: Card, field: string): void;
}
