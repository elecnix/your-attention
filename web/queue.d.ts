import type { CardState, Guidance, Origin, Pin, Presence, PriorityLevel, Reassignment, Settings } from '../src/core/types.ts';
import type { AnswerSummary, CardSummary } from '../src/core/summary.ts';

type Card = CardSummary;

/** GET /v1/state. */
export interface InboxState {
  cards: Card[];
  answers: Record<string, AnswerSummary>;
  presence: Record<string, Presence>;
  /** How many presence rows the state left out, which tells the Agents section that its search has rows to find. */
  presenceHidden?: number;
  states: Record<string, CardState>;
  priorities?: Record<string, string>;
  levels?: PriorityLevel[];
  settings?: Settings;
  /** The current card guidance, which a guidance card diffs its proposal against. */
  guidance?: Guidance;
  /** The messages the person sent that no session acknowledged, and the ones the owner closed and has not cleared. */
  sent?: SentMessage[];
}
export type ShownState = CardState;
export const CLOSED_LABEL: Record<string, string>;
export const STATE_LABEL: Record<string, string>;
/** The ids of the sections every Group by choice shows. */
export const SECTION_ID: { system: string; outbox: string; sent: string; agents: string };
export const BROOM_STATES: readonly string[];
/** The broom's tip, with the read or closed cards and the answers nobody will read that it clears. */
export function broomTip(cards: number, held: number, messages?: number, closedMessages?: number): string;
/** The tip of a closed card's row, `Cleared: <reason>` for a card the owner cleared. */
export function closedTip(closed: { kind: string; outcome?: string }): string;
/** A message the person sent, as `state.sent` carries it. */
export interface SentMessage { id: string; agent: string; title: string; sentAt: number; deliveredAt?: number; series?: string; held?: { at: number; why: string }; closed?: { kind: string; outcome?: string; at: number }; movedFrom?: { from: string; to: string; at: number; why: string }[] }
/** The icon of a closed card or message: the close kind's own, and `forward` for a forward. */
export function closedIcon(closed: { kind: string }): string;
/** The icon and tip of a message the person sent, or undefined for one still on its way. */
export function messageMark(m: SentMessage | undefined): [string, string] | undefined;
/** The line under an entry in Sent that the owner forwarded or marked handled. */
export function handledOutcome(closed: { kind: string; outcome?: string } | undefined): string | undefined;
/** Whether no session will read this card's answer. */
export function heldAnswer(card: Pick<Card, 'id'>, state: InboxState): boolean;
/** The icon and tip of an outbox row whose answer nobody will read, or undefined for any other row. */
export function outboxMark(card: Pick<Card, 'id' | 'series'> | undefined, state: InboxState): [string, string] | undefined;
export function agentName(id: string, cards: Card[], presence?: Record<string, Presence>): string;
/** An agent's label in a picker: its session name with its handle, `First Mate (cc-rustic-lark-57)`. */
export function pickerName(id: string, cards: Card[], presence?: Record<string, Presence>): string;
/** Who asks on a card, as the page and the terminal client name it: `from` follows "From", `where` is the origin line,
 * and `herdr` is the herdr span beside it. Empty strings for a card that says nothing about its session. */
export function attribution(card: { agent: string; from?: string; origin?: Origin; lastReassignment?: Reassignment; reassignedFrom?: Reassignment[] }, presence?: Record<string, Presence>): { from: string; where: string; herdr: string };
/** Who sent a card, as the page's header says it under the Agent chip, whose label is `chip`: the `from` the agent
 * wrote, the quiet line's names, the folder and the place in herdr, none of which repeats what the chip says. */
export function cardOrigin(card: { agent: string; from?: string; origin?: Origin; lastReassignment?: Reassignment; reassignedFrom?: Reassignment[] }, presence?: Record<string, Presence>, chip?: string): { from: string; where: string[]; cwd: string; herdr: string };
/** A folder in two parts: the head, which shortens, and its last two parts, which stay whole. */
export function splitPath(path: string): [string, string];
export function presenceOf(card: Pick<Card, 'id' | 'agent' | 'deliver'> & { lastReassignment?: Reassignment; reassignedFrom?: Reassignment[] }, state: InboxState): ['off' | 'busy' | 'on' | 'consult', string] | null;
/** Each change of hands that found a living agent, oldest first, as a sentence for the person, with the note the person
 * wrote when they handed it over. */
export function reassignments(card: { reassignedFrom?: Reassignment[]; origin?: { name?: string } }, cards: Card[], presence?: Record<string, Presence>): { at: number; text: string; note?: string }[];
/** What the receipt says about an answer that has not gone yet: why the owner holds it, why no connection carries it, or
 * the plain sentence for a session with no connection. */
export function waitingAnswer(answer: { deliveredAt?: number | null; undelivered?: string; held?: { at: number; why: string } }): string;
/** A span of time as the inbox writes its own waits: `30 s`, `5 min 10 s`, `10 min`. */
export function spanText(ms: number): string;
/** How triage treated a card, and the sentence the header badge shows as its tooltip, which says how long the run took
 * when the inbox recorded it. */
export function triageState(card: {
  version?: number;
  triage?: { state: string; by?: string; reason?: string; bypass?: boolean; tookMs?: number; timedOut?: boolean; again?: boolean };
  pushback?: { kind: string; by: string; reason: string; version: number }[];
}): ['none' | 'checking' | 'done' | 'bypass', string];
/** The note above a card that went through without every check, or nothing when they all ran. */
export function triageNote(card: { triage?: { state: string; reason?: string } }): string | undefined;
export interface Queue {
  byId: Record<string, Card>;
  st(c: Card): ShownState;
  levelOf(c: Card): string;
  label(id: string): string;
  waiting(s: ShownState): boolean;
  pending: Card[];
  /** The inbox's own cards among them, which sit above every pinned group and every group. */
  systems: Card[];
  /** One group per pin, in pin order: the pin, the heading it reads, its collapse id, and the waiting cards it holds. */
  pinned: { pin: Pin; title: string; id: string; items: Card[] }[];
  outbox: Card[];
  /** The cards the person is done with, newest first: the ones whose answer the agent has read, the closed ones, and the ones
   * they handed to another agent, which keep their own open state. */
  sent: Card[];
  tagKeys: string[];
  dealt: Card[];
  /** The cards the broom clears: read and closed, never the outbox, and never a handed-over card that still waits. */
  clearable: Card[];
  /** The answers in the outbox that no session will read, which the broom clears with Sent. */
  held: Card[];
  outboxMessages: SentMessage[];
  sentMessages: SentMessage[];
  heldMessages: SentMessage[];
  /** Each waiting group as [title, cards], with [key, value] third under a tag grouping when the group has a value, and its collapse id fourth. */
  groups: [string, Card[], [string, string] | undefined, string][];
  /** The collapse id of the group each card sits in: a pinned group, a grouped group, or a section. */
  groupOf: Record<string, string>;
  /** The cards of a collapsed group: the heading and the count keep them, the queue order does not. */
  hidden: Set<string>;
  order: Card[];
}
export const WAITING_STATES: string[];
/** Whether the person gave the card away and an agent holds it now: they made a change of hands at some point and the card
 * still reads open. A later retirement to a running ancestor keeps the card out of the waiting cards. */
export function handedOver(card: Pick<Card, 'id' | 'lastPersonMove'>, state: Pick<InboxState, 'states'>): boolean;
/** The state as the page draws it, with the hand-overs the page made whose cards the inbox's state has not carried back yet:
 * a read that started before a move answers without it. */
export function withMoves(state: InboxState, moves: Record<string, { agent: string; move: Reassignment }>): InboxState;
/** The ids of the cards that wait for the person. */
export function waitingIds(state: InboxState): Set<string>;
/** The tag limit the inbox reports, or the default when an older inbox sends none. */
export function tagChars(state: Pick<InboxState, 'settings'> | undefined): number;
/** A tag key or value cut to the limit, the way the inbox cuts it. */
export function tagSide(text: string | undefined, chars: number): string;
/** Whether a Group by value is one the inbox takes: a choice it knows, or a tag key that fits the tag limit. */
export function groupByFits(groupBy: string, maxTagChars?: number): boolean;
/** The clock, time zone and first day of the week the last-modified grouping reads. They default to this runtime's,
 * so the inbox's own build of the queue (for pushes) and the page both land on the same groups. */
export interface QueueClock {
  now?: number;
  timeZone?: string;
  firstDay?: number;
}
export function buildQueue(state: InboxState, groupBy: string, pins?: Pin[], collapsed?: ReadonlySet<string>, clock?: QueueClock): Queue;
/** Whether two pins name the same tag and value, or the same agent. */
export function samePin(a: Pin, b: Pin): boolean;
/** The pins with one pin swapped with the neighbour it moves toward, or the same list when it cannot move that way. */
export function movePin(pins: Pin[], pin: Pin, delta: number): Pin[];
export function after(order: Card[], id: string | null): string | null;
/** The card one step before (-1) or after (1) this one in the queue's order, or null past either end: it never wraps. */
export function beside(order: { id: string }[], id: string | null, step: number): string | null;
/** How many cards the queue draws, which is what a search above it counts: a card in `in-triage` has no row. */
export function drawnCards(queue: Queue): number;
/** The line above a search: how many cards and how many of the person's messages it draws. */
export function searchCount(cards: number, messages?: number): string;
/** Whether a card that just arrived raises a notification: not when its group is collapsed, unless it is at the highest level. */
export function notifies(state: InboxState, card: Card, collapsed?: ReadonlySet<string>, groupBy?: string, pins?: Pin[], clock?: QueueClock): boolean;
