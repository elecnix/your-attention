export function isIos(userAgent: string, touchPoints?: number): boolean;
export type PushSupport = { ok: true; mode: 'push' | 'page' } | { ok: false; reason: string };
export function pushSupport(env: { secure: boolean; ios: boolean; standalone: boolean; hasPush: boolean; hasNotification: boolean; permission: string }): PushSupport;
export function b64urlToBytes(text: string): Uint8Array;
/** Whether this browser tolerates a push that shows no notification: Firefox, and nothing this does not recognise. */
export function silentPushAllowed(userAgent: string | undefined, touchPoints?: number): boolean;
type Api = (path: string, body?: unknown, method?: string) => Promise<Response>;
export function enablePush(opts: { base: string; collapsed: Iterable<string>; api: Api; notification?: typeof Notification; serviceWorker?: ServiceWorkerContainer }): Promise<PushSubscription>;
export function disablePush(opts: { base: string; api: Api; serviceWorker?: ServiceWorkerContainer }): Promise<void>;
export function hasPushSubscription(opts: { base: string; serviceWorker?: ServiceWorkerContainer }): Promise<boolean>;
export type SweepResult = { before: number; after: number; closed?: number; gone?: number; outcome: string; reported?: boolean; announced?: boolean };
export function sweepNotices(opts: {
  base: string;
  waiting: ReadonlySet<string>;
  /** The ids of every card the page has state for; a notice outside this set is left alone. */
  known?: ReadonlySet<string> | null;
  api: Api;
  serviceWorker?: ServiceWorkerContainer;
  report?: boolean;
  /** Send the one sweep that had nothing to measure, so a page with nothing to close still says it looked. */
  announce?: boolean;
  log?: (line: string) => void;
  silent?: boolean;
}): Promise<SweepResult>;
