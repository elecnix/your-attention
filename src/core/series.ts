// The name every run of one recurring job shares, which a post and a stream may give.
import { InboxError } from './errors.ts';

/** What a series is: the stable name every run of one recurring job shares. */
const SERIES_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether a name is a series. */
export function validSeries(v: string): boolean {
  return SERIES_PATTERN.test(v);
}

/** A series a post or a stream names, checked, or undefined when it names none. */
export function seriesOf(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || !SERIES_PATTERN.test(v)) throw new InboxError(400, 'series must be 1 to 64 letters, digits, dashes or underscores');
  return v;
}
