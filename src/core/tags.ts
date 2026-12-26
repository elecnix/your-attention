// The rules for the tags a card stores: which key the inbox keeps for itself, how long a side may be, how an agent's
// default tags go under a card's own, and which setters stay on record.
import { InboxError } from './errors.ts';
import { MAX_TAGS } from './types.ts';

/** The tag key the inbox owns. A card's level is stored once, in its `priority`, and the tag filter reads that, so a tag
 * of this name could only say something the level does not: a card at `later` with `priority=P4` is how one sorted to
 * the bottom of the queue. No caller and no default tag sets it, and the filter takes a level of this inbox as its value. */
export const PRIORITY_TAG = 'priority';

/** What a caller hears when it tries to write the inbox's priority tag, or to filter on a value that is not a level.
 * A card's level is the one place a card says how soon it needs an answer, and the tag filter reads that level, so a tag
 * of the same name could only disagree with it. `level` names the level the card is at, when the caller is writing one. */
export function priorityTagMessage(level?: string): string {
  const reads = `the priority tag belongs to the inbox: a card's level is its priority, and the search reads that as priority=<level>`;
  return level === undefined ? reads : `${reads}, which is priority=${level} on this card`;
}

/** One tag key or value the inbox is asked to keep, refused past the limit with a sentence that names the setting and
 * its value, so the agent that wrote it knows which number to fit and where the number comes from. */
export function checkTagSide(side: string, what: string, limit: number): void {
  if (side.length > limit) throw new InboxError(400, `${what} is ${side.length} characters, past this inbox's maxTagChars setting of ${limit}`);
}

/** The tags a write sends, as an object of keys and values. A post, a tag write and a default tag write all refuse
 * anything else with one sentence. */
export function tagObject(tags: unknown): Record<string, string> {
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) throw new InboxError(400, 'tags must be an object of tag keys and values');
  return tags as Record<string, string>;
}

/**
 * The tags a card stores: the agent's default tags under the card's own. A key on the card wins, and a key the card
 * passes with an empty string drops that default for that card alone. Defaults past the tag limit lose, so the card's
 * own tags always fit. Returns the merged tags, and the keys the card took from the defaults.
 */
export function mergeDefaultTags(defaults: Record<string, string>, own: Record<string, string> | undefined): { tags: Record<string, string> | undefined; inherited: string[] } {
  const tags: Record<string, string> = {};
  const inherited: string[] = [];
  for (const [k, value] of Object.entries(defaults)) {
    // A plain object answers `toString` for every key, so the card's own tags are read by their own key only.
    const mine = own !== undefined && Object.hasOwn(own, k) ? own[k] : undefined;
    if (mine === '') continue;
    if (mine !== undefined) { tags[k] = String(mine); continue; }
    tags[k] = value;
    inherited.push(k);
  }
  for (const [k, value] of Object.entries(own ?? {})) {
    // `in` would see `constructor` and `toString` on any object, so a tag by those names would be dropped.
    if (Object.hasOwn(defaults, k) || value === '') continue;
    tags[k] = String(value);
  }
  // The card's own tags come last in insertion order, so the defaults give way at the limit, and a card that names
  // more than the limit is refused rather than cut.
  while (Object.keys(tags).length > MAX_TAGS && inherited.length) delete tags[inherited.pop() as string];
  if (Object.keys(tags).length > MAX_TAGS) throw new InboxError(400, `a card takes at most ${MAX_TAGS} tags, with its agent's defaults`);
  return { tags: Object.keys(tags).length ? tags : undefined, inherited };
}

/** Which client set each tag, kept for the keys a card still carries after a revision. A repost may drop a tag, and
 * its record goes with it. */
export function keptTagFrom(from: Record<string, string> | undefined, tags: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!from || !tags) return undefined;
  const kept = Object.entries(from).filter(([k]) => Object.hasOwn(tags, k));
  return kept.length ? Object.fromEntries(kept) : undefined;
}
