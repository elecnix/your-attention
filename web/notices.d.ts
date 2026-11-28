export const NOTICE_TAG: string;
export function noticeCardId(tag: unknown): string;
export function staleNotices<T extends { tag?: unknown }>(notifications: Iterable<T> | undefined, waiting: ReadonlySet<string>, known?: ReadonlySet<string> | null): T[];
export function knownIds(state: unknown): Set<string> | null;
export function sweepOutcome(result: { before: number; after: number; asked: number; gone?: number }): 'empty' | 'idle' | 'closed' | 'kept' | 'partial';
export function sweepKey(state: unknown, id?: string): string | null;
export function sweepLine(result: { before?: number; after?: number; asked?: number; gone?: number; outcome?: string } | undefined): string;
