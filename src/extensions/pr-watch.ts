// The pull request watcher: it follows the pull requests that the cards waiting for the person name, holds one gh
// monitor watch on each, and sends a card back to its agent when its pull request gains a conflict or starts failing a
// check the ruleset requires, so the agent can fix it before the person looks.
import { spawn } from 'node:child_process';
import type { Card, CardState, PullRequest } from '../core/types.ts';
import { endProcessTree } from './child.ts';
import { inboxCaller, runExtensionStream, type ExtensionStreamConfig, type InboxCall } from './card-hook.ts';
import { cardPullRequests, monitorEvents, prAddress, prRef, readPullRequestStatus, requiredFailing, type MonitorEvent } from './pull-request-status.ts';

/** What a watch knows about its pull request: a conflict it has reported, and each failing check it has seen. */
export interface WatchState { conflict: boolean; failing: Set<string> }

export const newWatchState = (status: { conflict: boolean; failingChecks: string[] }): WatchState => ({ conflict: status.conflict, failing: new Set(status.failingChecks) });

export type WatchAction = { kind: 'none' } | { kind: 'return'; reason: string } | { kind: 'end' };

/** The most gh monitor events the watcher holds for one card before it stops reading the rest. */
const MAX_LINES = 200;

/** What one gh monitor event does to a watch. A conflict and a failing required check each send the card back once, and
 * a new commit or a green run makes the same break news again. `ask` names the checks the ruleset requires among the
 * ones the event reports, and a watch that cannot read them keeps the card, as triage does when its check fails. */
export async function onMonitorEvent(pr: PullRequest, state: WatchState, ev: MonitorEvent, ask: (names: string[]) => Promise<string[]>): Promise<{ state: WatchState; action: WatchAction }> {
  const ref = prRef(pr);
  switch (ev.type) {
    case 'conflict':
      return state.conflict
        ? { state, action: { kind: 'none' } }
        : { state: { ...state, conflict: true }, action: { kind: 'return', reason: `${ref} now conflicts with its base branch. Resolve the conflict and push, then patch this card to say what changed.` } };
    case 'new-failing-checks': {
      const named = (Array.isArray(ev.failing_checks) ? ev.failing_checks : []).map(String);
      const fresh = named.filter((name) => !state.failing.has(name));
      const state2: WatchState = { conflict: state.conflict, failing: new Set([...state.failing, ...named]) };
      if (!fresh.length) return { state: state2, action: { kind: 'none' } };
      const required = await ask(fresh);
      if (!required.length) return { state: state2, action: { kind: 'none' } };
      return { state: state2, action: { kind: 'return', reason: `${ref} now fails a check its ruleset requires: ${required.join(', ')}. Fix it, then patch this card to say what changed.` } };
    }
    // A new head, or a green run, may have fixed either break, so the next one is news again.
    case 'ci-all-green':
      return { state: { conflict: state.conflict, failing: new Set() }, action: { kind: 'none' } };
    case 'new-commit':
      return { state: { conflict: false, failing: new Set() }, action: { kind: 'none' } };
    // The pull request is done, so its watch has nothing left to report.
    case 'merged':
    case 'closed':
      return { state, action: { kind: 'end' } };
    default:
      return { state, action: { kind: 'none' } };
  }
}

/** One watch on one pull request of one card. */
interface Running {
  pr: PullRequest;
  state: WatchState;
  /** The watch ended, so nothing more reaches its card. */
  ended: boolean;
  /** Ends the watch: marks it ended, and stops the gh monitor behind it once that started. */
  end: () => void;
  /** The gh monitor exited by itself this many times, so a crash loop gives up instead of running for ever. */
  restarts: number;
}

/** Everything the watcher does outside itself, so the tests answer it without gh and without an inbox. */
export interface WatchDeps {
  /** The name the connection registered, which the return route asks for when the token holds more than one. */
  name: string;
  call: InboxCall;
  log: (...a: unknown[]) => void;
  /** The pull request as it stands when a watch starts, so a break that predates the card does not return it again. */
  status: (pr: PullRequest) => Promise<{ conflict: boolean; failingChecks: string[] }>;
  /** The failing checks among `names` that the ruleset requires. */
  required: (pr: PullRequest, names: string[]) => Promise<string[]>;
  /** Start a gh monitor watch on one pull request, and return the function that ends it. */
  watch: (pr: PullRequest, onEvent: (ev: MonitorEvent) => void, onExit: () => void) => () => void;
}

/** The most gh monitor watches one card may hold, so a card that names twenty pull requests stays a small cost. */
const MAX_WATCHES = 20;

/** The most times one pull request's watch restarts after gh monitor exits without a terminal event. */
const MAX_RESTARTS = 5;

/** How long to wait before restarting a watch that exited. */
const RESTART_MS = 5000;

/** Follow the cards of one inbox. A card leaves the watch when it leaves `open`, which covers an answer, a close, a
 * dismissal and the owner's clear. */
export class PrWatches {
  private readonly perCard = new Map<string, Map<string, Running>>();
  /** The watches that ended with their pull request merged or closed, so a card that stays open is not watched again. */
  private readonly finished = new Map<string, Set<string>>();
  private chain: Promise<void> = Promise.resolve();
  private stopped = false;

  private readonly deps: WatchDeps;

  constructor(deps: WatchDeps) {
    this.deps = deps;
  }

  /** Take the cards the inbox lists as waiting for the person, as a fresh connection does. */
  async seed(cards: { card: Card; state: CardState }[]): Promise<void> {
    for (const { card, state } of cards) this.changed(card, state);
    await this.settled();
  }

  /** Follow one card as it now reads. Each call runs after the one before, so two events never start the same watch twice. */
  changed(card: Card, state: CardState): void {
    this.queue(() => this.reconcile(card, state));
  }

  /** Resolves when the calls so far have finished, which a test and a shutdown both wait on. */
  settled(): Promise<void> {
    return this.chain;
  }

  /** End every watch, as the service stops. */
  stop(): void {
    this.stopped = true;
    this.dropAll();
  }

  /** End every watch without stopping the watcher: a dropped connection lists the cards again when it reopens, so no
   * watch outlives the card it follows while the service cannot hear that the card moved. The drop runs after the card
   * calls already queued, so a start that waits on its first read cannot put its watch back once that read answers. */
  dropAll(): void {
    this.queue(async () => {
      for (const runs of this.perCard.values()) for (const run of runs.values()) run.end();
      this.perCard.clear();
    });
  }

  private queue(task: () => Promise<void>): void {
    this.chain = this.chain.then(task).catch((e: Error) => this.deps.log('watch failed:', e.message));
  }

  private async reconcile(card: Card, state: CardState): Promise<void> {
    if (this.stopped) return;
    const wanted = new Map((state === 'open' ? cardPullRequests(card) : []).slice(0, MAX_WATCHES).map((pr) => [prRef(pr), pr]));
    const have = this.perCard.get(card.id) ?? new Map<string, Running>();
    for (const [ref, run] of [...have]) {
      if (wanted.has(ref)) continue;
      run.end();
      have.delete(ref);
    }
    if (have.size) this.perCard.set(card.id, have);
    else this.perCard.delete(card.id);
    for (const [ref, pr] of wanted) {
      if (have.has(ref) || this.finished.get(card.id)?.has(ref)) continue;
      const run: Running = { pr, state: { conflict: false, failing: new Set() }, ended: false, restarts: 0, end: () => { run.ended = true; } };
      have.set(ref, run);
      this.perCard.set(card.id, have);
      await this.start(card.id, ref, run);
    }
  }

  /** Read the pull request once before the watch starts, so the state the person already saw does not return the card. */
  private async start(cardId: string, ref: string, run: Running): Promise<void> {
    try {
      const status = await this.deps.status(run.pr);
      if (run.ended) return;
      run.state = newWatchState(status);
      if (status.conflict || status.failingChecks.length) this.deps.log(`${ref}: ${status.conflict ? 'conflicts' : 'fails'} before the watch starts, so only a later change returns the card`);
    } catch (e) {
      if (run.ended) return;
      this.deps.log(`${ref}: the first read failed (${(e as Error).message}), so the watch starts with nothing known`);
    }
    this.spawn(cardId, ref, run);
  }

  private spawn(cardId: string, ref: string, run: Running): void {
    if (run.ended || this.stopped) return;
    const stop = this.deps.watch(run.pr, (ev) => this.event(cardId, ref, run, ev), () => this.exit(cardId, ref, run));
    run.end = (): void => {
      run.ended = true;
      stop();
    };
  }

  private event(cardId: string, ref: string, run: Running, ev: MonitorEvent): void {
    this.queue(async () => {
      if (run.ended || this.stopped) return;
      // An event proves the watch is alive, so a run of exits hours apart is not the crash loop the counter bounds.
      run.restarts = 0;
      const { state, action } = await onMonitorEvent(run.pr, run.state, ev, (names) => this.deps.required(run.pr, names));
      if (run.ended) return;
      run.state = state;
      if (action.kind === 'none') return;
      if (action.kind === 'end') { this.endRun(cardId, ref, run, true); return; }
      await this.sendBack(cardId, action.reason);
    });
  }

  /** gh monitor exited. A terminal event already ended the watch; anything else, such as a dropped connection, restarts it. */
  private exit(cardId: string, ref: string, run: Running): void {
    this.queue(async () => {
      if (run.ended || this.stopped) return;
      run.restarts++;
      if (run.restarts > MAX_RESTARTS) {
        // The pull request itself is fine, so the next connection starts this watch again rather than forget it.
        this.deps.log(`${prRef(run.pr)}: gh monitor exited ${run.restarts} times, so the card is not watched until the service reconnects`);
        this.endRun(cardId, ref, run, false);
        return;
      }
      this.deps.log(`${prRef(run.pr)}: gh monitor exited, so the watch restarts in ${RESTART_MS / 1000} s`);
      await new Promise((r) => setTimeout(r, RESTART_MS));
      this.spawn(cardId, ref, run);
    });
  }

  /** Send the card back to its agent, then end every watch of it, since the card leaves the person. A refusal about the
   * card's state, such as the person's answer that raced this call, ends the watches just the same. When the inbox
   * cannot take the return, the card stays with the person and the watch keeps running. */
  private async sendBack(cardId: string, reason: string): Promise<void> {
    const waits = [0, 2000, 5000];
    let failed: Error | undefined;
    for (const [i, wait] of waits.entries()) {
      if (wait) await new Promise((r) => setTimeout(r, wait));
      try {
        await this.deps.call(`/v1/cards/${encodeURIComponent(cardId)}/return`, { name: this.deps.name, reason });
        failed = undefined;
        this.deps.log(`returned ${cardId} to its agent: ${reason}`);
        break;
      } catch (e) {
        failed = e as Error;
        this.deps.log(`returning ${cardId} failed (${failed.message}), try ${i + 1} of ${waits.length}`);
        // A refusal about the card's state, such as the answer that raced this call, needs no second try.
        if (/\b(403|404|409)\b/.test(failed.message)) break;
      }
    }
    if (failed && !/\b(403|404|409)\b/.test(failed.message)) {
      this.deps.log(`${cardId} stays with the person, since the inbox did not take the return`);
      return;
    }
    for (const [ref, run] of [...(this.perCard.get(cardId) ?? [])]) this.endRun(cardId, ref, run, false);
  }

  /** Forget one watch. `done` keeps a pull request that merged or closed from being watched again while its card stays open. */
  private endRun(cardId: string, ref: string, run: Running, done: boolean): void {
    run.end();
    const runs = this.perCard.get(cardId);
    runs?.delete(ref);
    if (runs && !runs.size) this.perCard.delete(cardId);
    if (!done) return;
    const finished = this.finished.get(cardId) ?? new Set<string>();
    finished.add(ref);
    this.finished.set(cardId, finished);
  }
}

/** The gh monitor watch the service holds: one process, its JSON Lines fed to `onEvent`, and `onExit` when it ends. */
export function startGhWatch(gh: string[], pr: PullRequest, onEvent: (ev: MonitorEvent) => void, onExit: () => void, log: (...a: unknown[]) => void): () => void {
  const [program, ...rest] = gh;
  if (!program) throw new Error('the gh command is empty');
  const child = spawn(program, [...rest, 'monitor', prAddress(pr), '--interval', '60'], { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  let stopped = false;
  let lines = 0;
  let buf = '';
  const read = (line: string): void => {
    if (stopped || lines >= MAX_LINES) return;
    const [ev] = monitorEvents(line);
    if (!ev) return;
    lines++;
    onEvent(ev);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let at: number;
    while ((at = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      read(line);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { const why = String(chunk).trim(); if (why) log(`${prRef(pr)}: ${why.slice(0, 300)}`); });
  child.on('error', (e: Error) => { if (!stopped) { log(`${prRef(pr)}: could not run ${program} (${e.message})`); onExit(); } });
  child.on('close', (code) => {
    // A last line without its newline is still an event.
    if (buf) read(buf);
    buf = '';
    if (!stopped) { if (code !== 0) log(`${prRef(pr)}: gh monitor exited with ${code}`); onExit(); }
  });
  return () => {
    stopped = true;
    endProcessTree(child);
  };
}

export interface PrWatchConfig {
  url: string;
  token: string;
  name?: string;
  /** The gh command and the flags before its own, such as `['/opt/homebrew/bin/gh']`. Defaults to `gh`. */
  gh?: string[];
  log?: (...a: unknown[]) => void;
  fetcher?: typeof fetch;
}

/** A page of `GET /v1/search`, as the watcher lists the open cards. */
interface SearchPage { results: { card: Card; state: CardState }[]; nextCursor?: string }

/** Follow the pull requests of the cards waiting for the person until `signal` aborts. */
export async function runPrWatch(cfg: PrWatchConfig, signal: AbortSignal): Promise<void> {
  const log = cfg.log ?? ((...a: unknown[]) => console.error(new Date().toISOString(), `[${cfg.name ?? 'pr-watch'}]`, ...a));
  const fetcher = cfg.fetcher ?? fetch;
  const gh = cfg.gh ?? ['gh'];
  const name = cfg.name ?? 'pr-watch';
  const call = inboxCaller(cfg.url, cfg.token, fetcher);
  const watcher = new PrWatches({
    name,
    call,
    log,
    status: (pr) => readPullRequestStatus(pr, { gh, signal }),
    required: (pr, names) => requiredFailing(pr, names, { gh, signal }),
    watch: (pr, onEvent, onExit) => startGhWatch(gh, pr, onEvent, onExit, log),
  });
  /** List the cards that wait for the person, page by page, and give them to the watcher. */
  const seed = async (): Promise<void> => {
    const cards: { card: Card; state: CardState }[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await call<SearchPage>(`/v1/search?q=*&state=open&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}&format=page`);
      cards.push(...page.results);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    await watcher.seed(cards);
    log(`${cards.length} card${cards.length === 1 ? '' : 's'} waiting for the person, and ${cards.filter((c) => cardPullRequests(c.card).length).length} naming a pull request`);
  };
  const stream: ExtensionStreamConfig = { url: cfg.url, token: cfg.token, name, hooks: ['card.changed'], log, fetcher, signal, onOpen: seed, onClose: () => watcher.dropAll() };
  try {
    await runExtensionStream(stream, (ev) => { if (ev.type === 'hook' && ev.hook === 'card.changed') watcher.changed(ev.card, ev.state); });
  } finally {
    watcher.stop();
    await watcher.settled();
  }
}
