// The one card the example triage agent posts for itself: a check that fails the same way on card after card. Each card
// it let through says which check did not run, and this one tells the person that the check itself needs a repair.
import crypto from 'node:crypto';
import type { NewCard } from '../../src/core/types.ts';
import { BYPASS_TAG, type TriageState } from './state.ts';

/** A check that failed the same way on `cards` cards in a row. `reason` is what the last failure said. */
export interface Outage { check: string; reason: string; cards: number }

/** The card for an outage. It carries a bypass code, because triage would check it with the check that is broken. */
export function outageCard(outage: Outage, agent: string, state: TriageState, configFile: string): NewCard {
  const { check, reason, cards } = outage;
  const id = crypto.randomBytes(8).toString('hex');
  const fence = '`'.repeat(Math.max(3, ...(reason.match(/`+/g) ?? []).map((run) => run.length + 1)));
  return {
    id,
    agent,
    title: `${check} cannot run, so triage lets cards through without it`,
    text: [
      `${check} failed the same way on the last ${cards} cards it had to check, and trying again did not help. Until it works, cards reach you without that check, and each one says so.`,
      `The last failure was:\n\n${fence}text\n${reason}\n${fence}`,
      `The commands that triage runs are in \`${configFile}\`. This card needs no answer. Triage posts no other card about this failure until ${check} has worked again.`,
    ].join('\n\n'),
    deliver: 'none',
    tags: { [BYPASS_TAG]: state.issueBypass({ id, agent }) },
  };
}
