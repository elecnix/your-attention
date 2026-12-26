// A card's state, and who its answer goes to. Both follow from the card and its answer alone, which is why the live
// index (`live.ts`) derives them once, at the write, instead of every reader deriving them from a scan.
import type { CardSummary } from './summary.ts';
import type { Answer, Card, CardState } from './types.ts';

/** The states of a card its agent still waits on: the person has not answered it, or the agent has not read the answer. */
export const WAITING_STATES = new Set<CardState>(['in-triage', 'held', 'open', 'orphaned', 'answered', 'delivered']);

/** Whether an agent still waits on this card, which is the rule `openCards` and the `waiting` search filter share. The
 * system cards the inbox writes itself are never in an agent's open list. */
export function isWaiting(card: Pick<Card, 'closed' | 'triage' | 'kind'> | CardSummary, answer: Pick<Answer, 'savedAt' | 'readAt' | 'deliveredAt'> | undefined): boolean {
  return card.kind !== 'system' && WAITING_STATES.has(cardState(card, answer));
}

/** A card's state follows from its closure, its answer, and whether it has reached the person. */
export function cardState(card: Pick<Card, 'closed' | 'triage'> | CardSummary, answer: Pick<Answer, 'savedAt' | 'readAt' | 'deliveredAt'> | undefined): CardState {
  // An answer saved after the agent closed the card still goes to the agent.
  if (card.closed && !(answer && answer.savedAt > card.closed.at)) return 'closed';
  // `in-triage` says a card has not reached the person yet. A revision of a card that has goes through the hook again,
  // and the card stays theirs while it does: the queue draws no card in `in-triage`, so a card the person already had
  // must never derive it, or a revision takes the card off the page until the hook answers.
  if (!answer && card.triage?.state === 'pending' && !card.triage.again) return 'in-triage';
  if (!answer && card.triage?.state === 'held') return 'held';
  if (!answer) return 'open';
  if (answer.readAt) return 'read';
  if (answer.deliveredAt) return 'delivered';
  return 'answered';
}

/** The agent an answer goes to, or null for none. A guidance card closes as the person answers it, and its answer
 * still goes to the agent that proposed the text. */
export function recipient(card: Card, answer: Answer): string | null {
  if (card.kind === 'system' && card.broadcast) return card.broadcast.from && card.token ? card.broadcast.from : null;
  // A rule proposal travels the same way: the person answers it, and the agent that proposed it hears the outcome.
  if (card.kind === 'system' && card.requireCard) return card.requireCard.from && card.token ? card.requireCard.from : null;
  return card.deliver === 'stream' && cardState(card, answer) !== 'closed' ? card.agent : null;
}

/** Whether the person already had this card, so a revision of it never pushes. A card stored before pushes existed has no
 * mark, and the person had it, unless triage still screens it, holds it or sent it back. */
export function hadReached(card: Card): boolean {
  if (card.pushed) return true;
  const t = card.triage?.state;
  return t !== 'pending' && t !== 'held' && t !== 'returned' && card.closed?.kind !== 'returned';
}
