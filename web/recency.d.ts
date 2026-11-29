/** The headings of the last-modified groups, newest first. */
export const RECENCY_GROUPS: string[];
/** When a card last changed: its revision, its agent's status label, the saved answer or its close, whichever is newest. */
export function lastModified(card: { updatedAt: number; statusAt?: number; closed?: { at: number } }, answer?: { savedAt: number }): number;
/** The locale's first day of the week, with 0 for Sunday and 1 for Monday, and Monday when the runtime cannot say. */
export function firstDayOfWeek(locale?: string): number;
/** The last-modified group a card's change falls in, on the person's own calendar. */
export function recencyGroup(at: number, opts?: { now?: number; timeZone?: string; firstDay?: number }): string;
/** The groups for one drawing of the list, as a function from a card's last change to its heading. */
export function recencyBuckets(opts?: { now?: number; timeZone?: string; firstDay?: number }): (at: number) => string;
