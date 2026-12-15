// Each change to the default card guidance, as edits against the default before it. An inbox that stored its own
// guidance reads no later default, so it proposes these to the person on a card.
import type { GuidanceEdit, ReleaseChange, ReleaseEdit } from './types.ts';

export interface GuidanceChange {
  /** The `DEFAULT_GUIDANCE_VERSION` this change made. */
  version: number;
  /** Why the default changed, which the person reads on the card. */
  reason: string;
  edits: GuidanceEdit[];
}

/** The default version that guidance stored without a `defaultVersion` counts as having seen. */
export const GUIDANCE_BASELINE_VERSION = 10;

/**
 * Add an entry here with every change to `DEFAULT_GUIDANCE`, one per version. `old` is a passage of the default before
 * it, long enough to occur once, and an added sentence quotes the line it follows.
 */
export const GUIDANCE_CHANGES: GuidanceChange[] = [
  {
    version: 11,
    reason: 'The page draws the card\'s title above its text, so a heading that repeats the title shows it twice.',
    edits: [{
      old: 'Write each card so the person can answer it without opening the session.',
      new: 'Write each card so the person can answer it without opening the session.\nThe page draws the card\'s title above its text, so start the text with its first sentence, never with a heading that repeats or rewords the title. Use a heading only above a second section. For example, under the title `Restored 35 messages`, don\'t open the text with `## Restored: 35 messages`.',
    }],
  },
];

/** Whether a text already holds what an edit makes of it, so applying it again would repeat or lose words. */
function alreadyThere(text: string, e: GuidanceEdit): boolean {
  if (!e.new) return !text.includes(e.old);
  return text.includes(e.new) && (e.new.includes(e.old) || !text.includes(e.old));
}

/**
 * The changes against one guidance text, applied in order. Each edit applies when its `old` occurs once. One whose
 * result the text already holds is `present`, and one whose `old` the person changed is `missing`: neither changes the
 * text, and the others still apply.
 */
export function planRelease(text: string, changes: ReleaseChange[]): { text: string; changes: ReleaseChange[] } {
  let next = text;
  const planned = changes.map((c) => ({
    ...c,
    edits: c.edits.map(({ old, new: to }): ReleaseEdit => {
      const e = { old, new: to };
      if (alreadyThere(next, e)) return { ...e, state: 'present' };
      if (next.split(old).length !== 2) return { ...e, state: 'missing' };
      next = next.replace(old, () => to);
      return e;
    }),
  }));
  return { text: next, changes: planned };
}
