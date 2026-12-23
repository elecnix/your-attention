// The loop every card.created extension runs: dial in on the extension stream, give each new card to a check, and
// send its verdict back. Triage uses it, and so does the example in examples/triage-agent. A check that throws runs
// again until the card's deadline. Then the loop answers nothing, and the inbox applies the policy of the connection,
// so a card nobody checked reaches the person with a mark that says so.
import type { FailurePolicy, HookEvent, HookName, ScreenMode } from '../core/hooks.ts';
import { createLog } from '../log.ts';

export interface Ruling {
  verdict: 'pass' | 'return';
  reason: string;
  /** On a pass, text the inbox sends the card's agent as an `advice` event. */
  advice?: string;
  /** On a pass whose checks did not run, because the agent used a bypass code. */
  bypass?: boolean;
}

export type CardCreated = Extract<HookEvent, { hook: 'card.created' }>;

/** A GET (no body) or POST to the inbox with the extension's token. */
export type InboxCall = <T>(route: string, body?: unknown) => Promise<T>;

/** `signal` aborts when the extension stops, the card's deadline passes or a newer call for the card arrives, so a check
 * can cancel the work it started. The loop drops whatever the check answers after that. */
export type CardCheck = (ev: CardCreated, call: InboxCall, signal: AbortSignal) => Promise<Ruling>;

export interface CardHookConfig {
  url: string;
  token: string;
  name: string;
  /** How long the inbox waits for a verdict before it passes the card. The inbox caps it at ten minutes. */
  timeoutMs?: number;
  /** Checks at once. A burst of cards waits its turn instead of hitting a model's rate limit. */
  concurrency?: number;
  /** Which cards this connection screens: `open` also takes the open cards that have no verdict yet. Defaults to `new`. */
  screen?: ScreenMode;
  /** The pause before a check that threw runs again. It doubles after each try, up to 16 times this. Defaults to one second. */
  retryMs?: number;
  log?: (...a: unknown[]) => void;
  fetcher?: typeof fetch;
}

/** After this many cards in a row ran out of time on a check that throws, a card gets one try, so an outage doesn't
 * hold every card until its deadline. */
const OUTAGE_CARDS = 3;

/** Run at most `limit` tasks at once, in arrival order. A limit below one runs one at a time. */
export function limiter(asked: number): <T>(task: () => Promise<T>) => Promise<T> {
  const limit = Math.max(1, Math.floor(asked) || 1);
  let active = 0;
  const queue: (() => void)[] = [];
  return async (task) => {
    // A finishing task hands its slot to the first waiter, so a task that arrives meanwhile can't take it too.
    if (active >= limit) await new Promise<void>((r) => queue.push(r));
    else active++;
    try {
      return await task();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}

/** The GET and POST a connection makes to the inbox with its token. */
export function inboxCaller(url: string, token: string, fetcher: typeof fetch = fetch): InboxCall {
  const base = url.replace(/\/$/, '');
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  return async <T>(route: string, body?: unknown): Promise<T> => {
    const res = await fetcher(`${base}${route}`, { method: body === undefined ? 'GET' : 'POST', headers: auth, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!res.ok) throw new Error(`${route} answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  };
}

/** Run `check` on each new card until `signal` aborts. Reconnects after a drop, and the inbox resends calls it missed. */
export async function runCardHook(cfg: CardHookConfig, check: CardCheck, signal: AbortSignal): Promise<void> {
  const log = cfg.log ?? createLog(cfg.name);
  const fetcher = cfg.fetcher ?? fetch;
  const base = cfg.url.replace(/\/$/, '');
  const auth = { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' };
  const run = limiter(cfg.concurrency ?? 3);
  const call = inboxCaller(cfg.url, cfg.token, fetcher);
  /** The call being checked for each card. The inbox keeps one call per card, so a newer one makes the older one void. */
  const running = new Map<string, { call: string; replaced: AbortController }>();
  let outOfTime = 0;
  const decide = async (ev: CardCreated): Promise<void> => {
    const older = running.get(ev.card.id);
    // A reconnection brings a pending call again while its check still runs here.
    if (older?.call === ev.id) return;
    const mine = { call: ev.id, replaced: new AbortController() };
    running.set(ev.card.id, mine);
    older?.replaced.abort();
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(), Math.max(0, ev.deadline - Date.now()));
    const ends = AbortSignal.any([signal, late.signal, mine.replaced.signal]);
    // A check that ignores its abort still gives up its slot, and must not keep the process alive after a stop.
    const ended = new Promise<undefined>((r) => { if (ends.aborted) r(undefined); else ends.addEventListener('abort', () => r(undefined), { once: true }); });
    let ruling: Ruling | undefined;
    let failure = '';
    try {
      for (let pause = cfg.retryMs ?? 1000, tries = 0; !ruling && !ends.aborted; tries++) {
        if (tries) {
          await Promise.race([ended, new Promise<void>((r) => { const t = setTimeout(r, pause); void ended.then(() => { clearTimeout(t); r(); }); })]);
          if (ends.aborted) break;
          pause = Math.min(pause * 2, (cfg.retryMs ?? 1000) * 16);
        }
        try {
          ruling = await run(async () => ends.aborted ? undefined : Promise.race([check(ev, call, ends), ended]));
          if (ruling) failure = '';
        } catch (e) {
          failure = (e as Error | undefined)?.message || 'it gave no reason';
          // The older check of this card was stopped for this call, so only a check that ran may let the card through.
          if (!ends.aborted && !older && outOfTime >= OUTAGE_CARDS) ruling = { verdict: 'pass', reason: `${cfg.name} failed (${failure}), so the card went through.` };
          else if (!ends.aborted) log('check failed, trying again:', ev.card.id, failure);
        }
      }
    } finally {
      clearTimeout(timer);
      if (running.get(ev.card.id) === mine) running.delete(ev.card.id);
    }
    // What a stopped check answered is void: its commands were cut short, and it would pass a card nobody checked.
    if (ends.aborted || !ruling) {
      if (failure && late.signal.aborted) outOfTime++;
      const why = mine.replaced.signal.aborted ? 'a newer call for the card replaced this one' : signal.aborted ? 'the extension stopped' : 'the deadline of the card passed';
      log('no verdict for', ev.card.id, `since ${why}${failure ? `, and the last check failed (${failure})` : ''}`);
      return;
    }
    if (!failure) outOfTime = 0;
    try {
      await call(`/v1/hooks/${ev.id}`, ruling);
      log(ruling.verdict, ev.card.id, ruling.reason);
    } catch (e) {
      log('verdict failed:', ev.card.id, (e as Error).message);
    }
  };
  await runExtensionStream({
    url: cfg.url, token: cfg.token, name: cfg.name, hooks: ['card.created'], timeoutMs: cfg.timeoutMs, screen: cfg.screen ?? 'new',
    log, fetcher: cfg.fetcher, signal,
  }, (ev) => { if (ev.type === 'hook' && ev.hook === 'card.created') void decide(ev); });
}

/** A connection to the extension stream: the hooks it registers, what each event does, and the work a fresh connection starts. */
export interface ExtensionStreamConfig {
  url: string;
  token: string;
  name: string;
  hooks: HookName[];
  /** How long the inbox waits for a card.created verdict. The inbox caps it at ten minutes. */
  timeoutMs?: number;
  /** Which cards a card.created connection screens: `open` also takes the open cards that have no verdict yet. */
  screen?: ScreenMode;
  policy?: FailurePolicy;
  log?: (...a: unknown[]) => void;
  fetcher?: typeof fetch;
  signal: AbortSignal;
  /** Runs once on each successful connection, before the stream carries its first event. A failure ends the connection,
   * and the loop reconnects, which runs it again. */
  onOpen?: () => Promise<void>;
  /** Runs when a connection ends, whatever ended it. A service that follows cards drops the work a connection held. */
  onClose?: () => void;
}

/** Hold the extension stream open until `signal` aborts, reconnecting after a drop. The inbox resends a card.created
 * call that the drop lost, and a hook that observes changes lists the state it missed when `onOpen` runs. */
export async function runExtensionStream(cfg: ExtensionStreamConfig, onEvent: (ev: HookEvent) => void): Promise<void> {
  const log = cfg.log ?? createLog(cfg.name);
  const fetcher = cfg.fetcher ?? fetch;
  const base = cfg.url.replace(/\/$/, '');
  const auth = { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' };
  const q = new URLSearchParams({ name: cfg.name, hooks: cfg.hooks.join(','), policy: cfg.policy ?? 'fail-open', timeoutMs: String(cfg.timeoutMs ?? 120_000), ...(cfg.screen ? { screen: cfg.screen } : {}) });
  const signal = cfg.signal;
  while (!signal.aborted) {
    try {
      const res = await fetcher(`${base}/v1/extensions/stream?${q}`, { headers: auth, signal });
      if (!res.ok || !res.body) throw new Error(`stream: ${res.status} ${await res.text()}`);
      // The body is cut and cancelable before the first await on it, so a connection that cannot list its state leaves
      // no body open behind it.
      const reader = res.body.getReader();
      const cancel = (): void => { void reader.cancel().catch(() => {}); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        if (cfg.onOpen) await cfg.onOpen();
        log('connected to', base);
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let end: number;
          while ((end = buf.indexOf('\n\n')) >= 0) {
            const data = buf.slice(0, end).split('\n').find((l) => l.startsWith('data: '));
            buf = buf.slice(end + 2);
            if (!data) continue;
            let ev: HookEvent | { type: 'beat' } | undefined;
            try {
              ev = JSON.parse(data.slice(6)) as HookEvent | { type: 'beat' } | undefined;
            } catch {
              ev = undefined;
            }
            if (!ev || typeof ev !== 'object') { log('skipped a frame it could not read:', data.slice(0, 100)); continue; }
            if (ev.type === 'hook') onEvent(ev);
          }
        }
      } finally {
        signal.removeEventListener('abort', cancel);
        // A stream that ends for any reason closes its connection before the next one opens.
        cancel();
        cfg.onClose?.();
      }
    } catch (e) {
      if (signal.aborted) return;
      log('stream failed:', (e as Error).message);
    }
    if (signal.aborted) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
}
