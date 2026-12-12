// The list of capabilities. A new one is one module and one entry here.
import type { Answer, Card } from '../types.ts';
import { approvals } from './approvals.ts';
import type { Capability } from './capability.ts';

export const CAPABILITIES: readonly Capability[] = [approvals];

/** The answer as an observer may see it: each capability's fields redacted, on it and on the answers before it. */
export function redacted(card: Card, answer: Answer, capabilities: readonly Capability[] = CAPABILITIES): Answer {
  const covered = capabilities.flatMap((c) => c.fields(card).map((field) => ({ c, field })));
  const strip = (values: Record<string, unknown>): Record<string, unknown> => {
    const out = { ...values };
    for (const { c, field } of covered) if (Object.hasOwn(out, field)) out[field] = c.redact(field, out[field]);
    return out;
  };
  return { ...answer, values: strip(answer.values), previous: (answer.previous ?? []).map((p) => ({ ...p, values: strip(p.values ?? {}) })) };
}
