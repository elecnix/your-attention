export type OpenResult = 'open' | 'wrong' | 'signed-out' | 'none' | 'failed';
export interface InboxOpener {
  open(key: string | null): Promise<OpenResult>;
  seal(key: string): Promise<OpenResult>;
}
export function b64url(buffer: ArrayBuffer | Uint8Array): string;
export function newKey(random?: (n: number) => Uint8Array): string;
export function isKey(text: string): boolean;
export function keyInHash(hash: string): string | null;
export function hasKeyParam(hash: string): boolean;
export function hashWithoutKey(hash: string): string;
export function addressWithKey(address: string, key: string | null): string;
export function keyStore(storage: Storage | null, base: string): { get(): string | null; set(key: string): boolean };
export function inboxOpener(fetchFn: typeof fetch, base: string): InboxOpener;
export function retryLocked(fetchFn: typeof fetch, opener: InboxOpener, key: () => string | null, input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
