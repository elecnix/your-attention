// A card's state, and who its answer goes to. Both follow from the card and its answer alone, which is why the live
// index (`live.ts`) derives them once, at the write, instead of every reader deriving them from a scan.
import type { CardSummary } from './summary.ts';
import type { Answer, Card, CardState } from './types.ts';

/** The states of a card its agent still waits on: the person has not answered it, or the agent has not read the answer. */
export const WAITING_STATES = new Set<CardState>(['in-triage', 'held', 'open', 'orphaned', 'answered', 'delivered']);

/** A card's state follows from its closure and its answer. */
export function cardState(card: Pick<Card, 'closed' | 'triage'> | CardSummary, answer: Pick<Answer, 'savedAt' | 'readAt' | 'deliveredAt'> | undefined): CardState {
  // An answer saved after the agent closed the card still goes to the agent.
  if (card.closed && !(answer && answer.savedAt > card.closed.at)) return 'closed';
  if (!answer && card.triage?.state === 'pending') return 'in-triage';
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
