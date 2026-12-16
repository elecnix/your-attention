// What gh monitor says about a pull request that a card names: a merge conflict, failing checks and a review that
// requests changes. Triage reads it once, before it decides on the card, and the pull request watcher reads the same
// events from a watch it holds open. The whole module runs one command and reads its lines, so a stand-in runner
// answers the tests without gh or a network.
import { spawn } from 'node:child_process';
import type { Card, PullRequest } from '../core/types.ts';

/** The event kinds both a one-off check and a watch ask gh monitor for: the three that mean the pull request broke. */
export const STATUS_EVENTS = ['conflict', 'new-failing-checks', 'review-changes-requested'] as const;
export type StatusEvent = (typeof STATUS_EVENTS)[number];

/** One event of gh monitor's JSON Lines output, with the fields this module reads. */
export interface MonitorEvent {
  type: string;
  message?: string;
  pr_label?: string;
  pr_url?: string;
  failing_checks?: string[];
  timestamp?: string;
  [field: string]: unknown;
}

/** What a command printed: its exit code, and its two streams. `code` is null when a signal ended it. */
export interface GhResult { code: number | null; stdout: string; stderr: string }

/** Runs one program with its arguments, without a shell. `signal` ends it with the card's deadline. */
export type GhRun = (argv: string[], signal?: AbortSignal) => Promise<GhResult>;

export interface GhOptions {
  /** The gh command and the flags before its own, such as `['/opt/gh', '--hostname', 'github.com']`. Defaults to `gh`. */
  gh?: string[];
  run?: GhRun;
  signal?: AbortSignal;
  /** How long one command may take. A one-off check answers in seconds; a stalled gh is not worth waiting out. */
  timeoutMs?: number;
}

const TIMEOUT_MS = 120_000;

/** The most output one command may print, so a runaway gh cannot fill the agent's memory. */
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

/** Run gh as every caller of this module does: no shell, a deadline, and its whole process group ended when that
 * deadline passes or `signal` aborts. */
export const ghRun: GhRun = (argv, signal) => new Promise((resolve, reject) => {
  const [program, ...args] = argv;
  if (!program) { reject(new Error('the gh command is empty')); return; }
  if (signal?.aborted) { reject(new Error('the check stopped before it ran')); return; }
  // gh monitor is a gh extension, so gh runs it itself: the arguments go to gh, never through a shell.
  const groups = process.platform !== 'win32';
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: groups });
  const out = { stdout: '', stderr: '' };
  const stop = (): void => {
    try { if (groups && child.pid) process.kill(-child.pid, 'SIGTERM'); else child.kill('SIGTERM'); } catch { /* it ended already */ }
    setTimeout(() => {
      try { if (groups && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { /* it ended already */ }
    }, 2000).unref();
  };
  const timer = setTimeout(stop, TIMEOUT_MS);
  const done = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
  const onAbort = (): void => stop();
  signal?.addEventListener('abort', onAbort, { once: true });
  let bytes = 0;
  for (const name of ['stdout', 'stderr'] as const) {
    child[name].on('data', (d: Buffer) => {
      bytes += d.length;
      if (bytes > MAX_OUTPUT_BYTES) { stop(); return; }
      out[name] += String(d);
    });
  }
  child.on('error', (e) => { done(); reject(new Error(`could not run ${program} (${e.message})`)); });
  child.on('close', (code) => { done(); resolve({ code, ...out }); });
});

export const prRef = (pr: PullRequest): string => `${pr.owner}/${pr.repo}#${pr.number}`;
export const prAddress = (pr: PullRequest): string => `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`;

const PR_TAG = /^([\w.-]{1,100})\/([\w.-]{1,100})#(\d+)$/;

/** The pull requests a card names as structured data, and with `tag` the one its `pr` tag names, once each. The tag
 * is text an agent wrote, so a tag that names no pull request adds nothing. */
export function cardPullRequests(card: Card, opts: { tag?: boolean } = {}): PullRequest[] {
  const stored = card.pullRequests === undefined ? [] : Array.isArray(card.pullRequests) ? card.pullRequests : [card.pullRequests];
  const tag = opts.tag ? PR_TAG.exec(card.tags?.['pr'] ?? '') : null;
  const fromTag: PullRequest[] = tag ? [{ owner: tag[1]!, repo: tag[2]!, number: Number(tag[3]) }] : [];
  const seen = new Set<string>();
  return [...stored, ...fromTag].filter((pr) => {
    const ref = prRef(pr);
    if (seen.has(ref)) return false;
    seen.add(ref);
    return true;
  });
}

/** The events in gh monitor's output, one a line, without a line that is not an event. */
export function monitorEvents(stdout: string): MonitorEvent[] {
  const events: MonitorEvent[] = [];
  for (const line of stdout.split('\n')) {
    const text = line.trim();
    // A line that is not an object, or that names no event kind, is not one this module reads.
    if (!text.startsWith('{')) continue;
    try {
      const ev = JSON.parse(text) as unknown;
      if (ev && typeof ev === 'object' && !Array.isArray(ev) && typeof (ev as MonitorEvent).type === 'string') events.push(ev as MonitorEvent);
    } catch {
      // A truncated last line of a stream that ended early is not an event.
    }
  }
  return events;
}

/** A command this module runs, with the label its failure reads as and what gh printed. */
async function gh(argv: string[], label: string, run: GhRun, signal?: AbortSignal): Promise<string> {
  const res = await run(argv, signal);
  if (res.code === 0) return res.stdout;
  const why = (res.stderr.trim() || res.stdout.trim()).slice(0, 300);
  throw new Error(`${label} exited with ${res.code === null ? 'a signal' : res.code}${why ? `: ${why}` : ''}`);
}

/** The pull request as it stands right now, in one call: whether it conflicts with its base, which checks fail, and each
 * review that asks for changes. gh monitor's kinds go on the command, so a comment on the pull request is not an event
 * this check pays for or reacts to. */
export async function readPullRequestStatus(pr: PullRequest, opts: GhOptions = {}): Promise<{
  pr: PullRequest;
  conflict: boolean;
  failingChecks: string[];
  changesRequested: string[];
}> {
  const stdout = await gh([...(opts.gh ?? ['gh']), 'monitor', prAddress(pr), '--once', '--events', STATUS_EVENTS.join(',')], 'gh monitor', opts.run ?? ghRun, opts.signal);
  const events = monitorEvents(stdout);
  const checks = events.flatMap((e) => (e.type === 'new-failing-checks' && Array.isArray(e.failing_checks) ? e.failing_checks.map(String) : []));
  return {
    pr,
    conflict: events.some((e) => e.type === 'conflict'),
    failingChecks: [...new Set(checks)],
    changesRequested: events.filter((e) => e.type === 'review-changes-requested').map((e) => e.message ?? 'A review requested changes.'),
  };
}

const FAILING_BUCKETS = new Set(['fail', 'cancel']);

/** The checks of the pull request that have not finished, by name. gh pr checks exits 8 while one is pending and still
 * prints its list, so the list is read whatever the exit code. A pull request with no checks runs none. GitHub can keep
 * the status of a finished run at in_progress, which gh reads as pending, so a check with a completion time has
 * finished whatever its bucket. gh prints year 1 for a check with no completion time. */
export async function runningChecks(pr: PullRequest, opts: GhOptions = {}): Promise<string[]> {
  const res = await (opts.run ?? ghRun)([...(opts.gh ?? ['gh']), 'pr', 'checks', prAddress(pr), '--json', 'name,bucket,completedAt'], opts.signal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    if (/no checks reported/i.test(`${res.stderr}\n${res.stdout}`)) return [];
    const why = (res.stderr.trim() || res.stdout.trim()).slice(0, 300);
    throw new Error(`gh pr checks exited with ${res.code === null ? 'a signal' : res.code}${why ? `: ${why}` : ''}`);
  }
  if (!Array.isArray(parsed)) throw new Error('gh pr checks printed what is not a list of checks');
  const completed = (at: unknown): boolean => typeof at === 'string' && at !== '' && !at.startsWith('0001-');
  const names = parsed.flatMap((c) => {
    if (!c || typeof c !== 'object') return [];
    const { name, bucket, completedAt } = c as { name?: unknown; bucket?: unknown; completedAt?: unknown };
    return typeof name === 'string' && bucket === 'pending' && !completed(completedAt) ? [name] : [];
  });
  return [...new Set(names)];
}

/** What `reviewRequired` reads about a pull request, in one call. */
const REVIEW_FIELDS = 'reviewDecision,mergeStateStatus,isDraft,reviewRequests,latestReviews';

/** The review states that settle a pull request one way or the other, so it no longer waits for a first verdict. */
const REVIEW_VERDICTS = new Set(['APPROVED', 'CHANGES_REQUESTED']);

/** True when the pull request still needs an approving review before it can merge, such as one from a code owner.
 * `gh pr view` answers a review decision of REVIEW_REQUIRED for it. GitHub can leave that decision empty when a
 * repository ruleset asks for the review, so an empty decision also counts when the rest of the same answer says so:
 * the merge is blocked, the pull request is not a draft, a review is requested, and no reviewer's latest review
 * approves or requests changes. A draft reads as blocked too, which is why the draft flag is read apart. An approved
 * pull request, one with changes requested, one with no review requested, and one whose merge state GitHub has not
 * computed yet all answer false. */
export async function reviewRequired(pr: PullRequest, opts: GhOptions = {}): Promise<boolean> {
  const res = await (opts.run ?? ghRun)([...(opts.gh ?? ['gh']), 'pr', 'view', prAddress(pr), '--json', REVIEW_FIELDS], opts.signal);
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    const why = (res.stderr.trim() || res.stdout.trim()).slice(0, 300);
    throw new Error(`gh pr view exited with ${res.code === null ? 'a signal' : res.code}${why ? `: ${why}` : ''}`);
  }
  if (!parsed || typeof parsed !== 'object') return false;
  const view = parsed as { reviewDecision?: unknown; mergeStateStatus?: unknown; isDraft?: unknown; reviewRequests?: unknown; latestReviews?: unknown };
  if (view.reviewDecision === 'REVIEW_REQUIRED') return true;
  // Any other decision GitHub names is its answer. Only an empty one leaves the question to the rest of the read.
  if (view.reviewDecision) return false;
  if (view.mergeStateStatus !== 'BLOCKED' || view.isDraft === true) return false;
  if (!Array.isArray(view.reviewRequests) || !view.reviewRequests.length) return false;
  const reviews = Array.isArray(view.latestReviews) ? view.latestReviews : [];
  return !reviews.some((r) => !!r && typeof r === 'object' && REVIEW_VERDICTS.has(String((r as { state?: unknown }).state)));
}

/** The failing checks that the pull request requires, among `names`. A failing check that the ruleset does not require
 * blocks no merge, so it is not the card's problem. A repository with no required checks answers none, and gh prints
 * that on stderr as its exit code 1. */
export async function requiredFailing(pr: PullRequest, names: string[], opts: GhOptions = {}): Promise<string[]> {
  if (!names.length) return [];
  const argv = [...(opts.gh ?? ['gh']), 'pr', 'checks', prAddress(pr), '--required', '--json', 'name,bucket'];
  const res = await (opts.run ?? ghRun)(argv, opts.signal);
  if (res.code !== 0) {
    // gh pr checks treats both a pending check and an unreadable answer as a failure, so only the wording tells them apart.
    if (/no required checks/i.test(`${res.stderr}\n${res.stdout}`)) return [];
    const why = (res.stderr.trim() || res.stdout.trim()).slice(0, 300);
    throw new Error(`gh pr checks exited with ${res.code === null ? 'a signal' : res.code}${why ? `: ${why}` : ''}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new Error(`gh pr checks printed what is not JSON: ${res.stdout.trim().slice(0, 200)}`);
  }
  if (!Array.isArray(parsed)) throw new Error('gh pr checks printed what is not a list of checks');
  const required = parsed.flatMap((c) => (c && typeof c === 'object' && typeof (c as { name?: unknown }).name === 'string' && FAILING_BUCKETS.has(String((c as { bucket?: unknown }).bucket)) ? [(c as { name: string }).name] : []));
  return required.filter((name) => names.includes(name));
}
