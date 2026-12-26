// Hook points and their contract. Extensions use these messages, which are
// separate from the messages agents and cards exchange, so the extension
// contract can change without touching the agent protocol.
import { hex } from './crypto.ts';
import type { Answer, Card, CardState, PersonPresence } from './types.ts';

export const HOOK_VERSION = 1;

/** Each hook declares what an extension may do there. */
export const HOOKS = {
  /** Before the person sees a new or revised card. An extension may pass it, hold it, or return it to its agent. */
  'card.created': { verdicts: ['pass', 'hold', 'return'] as const, defaultTimeoutMs: 30_000 },
  /** After the person saves an answer. Observe only. */
  'answer.saved': { verdicts: [] as const, defaultTimeoutMs: 10_000 },
  /** Each time a card changes, from its post through its answer to its close. A card that changes many at once, as the page's clear does, sends none. Observe only, and the extension may send that card back to its agent
   * with `POST /v1/cards/<id>/return` while the card still waits for the person. */
  'card.changed': { verdicts: [] as const, defaultTimeoutMs: 10_000 },
  /** When the person opens or closes the inbox, comes back to it, or moves to another card. Observe only. */
  'person.changed': { verdicts: [] as const, defaultTimeoutMs: 10_000 },
} as const;

export type HookName = keyof typeof HOOKS;
export type Verdict = 'pass' | 'hold' | 'return';
export type FailurePolicy = 'fail-open' | 'fail-closed';

/** What an extension receives for each hook call. */
export type HookEvent =
  | { type: 'hook'; version: number; id: string; hook: 'card.created'; card: Card; deadline: number; person: PersonPresence }
  | { type: 'hook'; version: number; id: string; hook: 'answer.saved'; card: Card; answer: Answer }
  | { type: 'hook'; version: number; id: string; hook: 'card.changed'; card: Card; state: CardState }
  | { type: 'hook'; version: number; id: string; hook: 'person.changed'; person: PersonPresence };

/** Which cards a connection screens beyond the new ones: `new` leaves the open cards alone, and `open` screens them
 * too. A first connection with `new` screens nothing, so the cards the person already had stay as they are. */
export type ScreenMode = 'new' | 'open';

export interface ExtensionRegistration {
  name: string;
  hooks: HookName[];
  timeoutMs: number;
  policy: FailurePolicy;
  screen: ScreenMode;
}

export function isHook(name: string): name is HookName {
  return Object.hasOwn(HOOKS, name);
}

/** How long the inbox waited for a verdict, in human units: `30 s`, `5 min 10 s`, `10 min`. */
export function waitText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.floor(s / 60);
  const rest = s % 60;
  return rest ? `${min} min ${rest} s` : `${min} min`;
}


/** HMAC-SHA256 of the body with the webhook secret, as the x-your-attention-signature header carries it. */
export async function sign(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `sha256=${hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))}`;
}

export interface Webhook {
  id: string;
  hook: HookName;
  url: string;
  secret: string;
}

/** Send a signed observe-only hook call to an external service over HTTPS. A failure never reaches the caller. */
export async function deliverWebhook(hook: Webhook, payload: unknown, fetcher: typeof fetch = fetch): Promise<boolean> {
  return (await postSigned(hook.url, hook.secret, { 'x-your-attention-hook': hook.hook }, payload, HOOKS[hook.hook].defaultTimeoutMs, fetcher)).ok;
}

/** POST a JSON body with its HMAC signature. The caller's headers go first, so they never replace the inbox's own.
 * Returns whether the service answered 2xx, and why not. A redirect is a failure, because the owner approved this address
 * alone, and `redirected` says so. A failure never throws. */
export async function postSigned(url: string, secret: string, headers: Record<string, string>, payload: unknown, timeoutMs: number, fetcher: typeof fetch = fetch): Promise<{ ok: boolean; reason?: string; redirected?: true }> {
  const body = JSON.stringify(payload);
  try {
    const res = await fetcher(url, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...headers, 'content-type': 'application/json', 'x-your-attention-signature': await sign(secret, body) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status >= 300 && res.status < 400) return { ok: false, redirected: true, reason: `the webhook answered ${res.status}, a redirect, which the inbox does not follow` };
    return res.ok ? { ok: true } : { ok: false, reason: `the webhook answered ${res.status}` };
  } catch (e) {
    return { ok: false, reason: `the webhook did not answer: ${(e as Error).name === 'TimeoutError' ? `no answer in ${timeoutMs / 1000} seconds` : (e as Error).message}`.slice(0, 300) };
  }
}
