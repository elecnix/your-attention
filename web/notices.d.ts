export const NOTICE_TAG: string;
export function noticeCardId(tag: unknown): string;
export function staleNotices<T extends { tag?: unknown }>(notifications: Iterable<T> | undefined, waiting: ReadonlySet<string>): T[];
export function sweepOutcome(before: number, after: number, closed: number): 'empty' | 'idle' | 'closed' | 'kept';
export function sweepKey(state: unknown, id?: string): string | null;
export function sweepLine(result: { before?: number; after?: number; outcome?: string } | undefined): string;
