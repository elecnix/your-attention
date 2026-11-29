// The pull request watcher: it follows the pull requests a card names, and sends the card back to its agent when one
// of them gains a conflict or starts failing a check the ruleset requires.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Card, CardState, PullRequest } from '../../src/core/types.ts';
import { monitorEvents, type MonitorEvent } from '../../src/extensions/pull-request-status.ts';
import { newWatchState, onMonitorEvent, PrWatches, type WatchDeps } from '../../src/extensions/pr-watch.ts';

const pr = { owner: 'acme', repo: 'api', number: 42 };
const card: Card = {
  id: 'c1', agent: 's1', kind: 'ask', priority: 'soon', deliver: 'stream', version: 1, createdAt: 1, updatedAt: 1, replies: [],
  title: 'Merge it?', pullRequests: pr,
};
const event = (type: string, fields: Record<string, unknown> = {}): MonitorEvent => ({ type, pr_label: 'acme/api#42', ...fields });
const noRequired = async (): Promise<string[]> => [];

describe('what one gh monitor event does to a watch', () => {
  it('returns the card on a conflict, once, with the pull request and what to do about it', async () => {
    const first = await onMonitorEvent(pr, newWatchState({ conflict: false, failingChecks: [] }), event('conflict'), noRequired);
    assert.equal(first.action.kind, 'return');
    assert.match(first.action.kind === 'return' ? first.action.reason : '', /^acme\/api#42 now conflicts with its base branch\./);
    assert.match(first.action.kind === 'return' ? first.action.reason : '', /patch this card/);
    assert.equal(first.state.conflict, true);
    const again = await onMonitorEvent(pr, first.state, event('conflict'), noRequired);
    assert.equal(again.action.kind, 'none', 'a conflict the watch already knows fires no second return');
  });

  it('returns the card for a newly failing required check, names only the required one, and asks about only the new names', async () => {
    const state = newWatchState({ conflict: false, failingChecks: ['preview'] });
    const asked: string[][] = [];
    const out = await onMonitorEvent(pr, state, event('new-failing-checks', { failing_checks: ['preview', 'slow', 'test'] }), async (names) => {
      asked.push(names);
      return ['test'];
    });
    assert.deepEqual(asked, [['slow', 'test']], 'preview was already known, so the check is not asked about it again');
    assert.equal(out.action.kind, 'return');
    const reason = out.action.kind === 'return' ? out.action.reason : '';
    assert.match(reason, /fails a check its ruleset requires: test\./);
    assert.doesNotMatch(reason, /preview|slow/);
    assert.deepEqual([...out.state.failing].sort(), ['preview', 'slow', 'test']);
  });

  it('keeps the card when the failing checks are ones the ruleset does not require, and forgets them so a rerun is news', async () => {
    const failing = event('new-failing-checks', { failing_checks: ['preview'] });
    const none = await onMonitorEvent(pr, newWatchState({ conflict: false, failingChecks: [] }), failing, noRequired);
    assert.equal(none.action.kind, 'none');
    assert.deepEqual([...none.state.failing], ['preview']);
    const green = await onMonitorEvent(pr, none.state, event('ci-all-green'), noRequired);
    assert.deepEqual([...green.state.failing], [], 'a green run clears what the red one reported');
    const red = await onMonitorEvent(pr, green.state, failing, async () => ['preview']);
    assert.equal(red.action.kind, 'return', 'the same check failing again after a green run is news');
  });

  it('clears the conflict and the failing checks on a new commit, since a new head may fix either', async () => {
    const state = { conflict: true, failing: new Set(['test']) };
    const out = await onMonitorEvent(pr, state, event('new-commit'), noRequired);
    assert.equal(out.action.kind, 'none');
    assert.equal(out.state.conflict, false);
    assert.deepEqual([...out.state.failing], []);
  });

  it('ends the watch when the pull request merges or closes, and leaves the card to the person', async () => {
    for (const type of ['merged', 'closed']) {
      const out = await onMonitorEvent(pr, newWatchState({ conflict: false, failingChecks: [] }), event(type), noRequired);
      assert.equal(out.action.kind, 'end', type);
    }
  });

  it('ignores every other event, such as a comment or a review', async () => {
    for (const type of ['new-general-comments', 'new-unresolved-threads', 'review-changes-requested', 'first-poll']) {
      assert.equal((await onMonitorEvent(pr, newWatchState({ conflict: false, failingChecks: [] }), event(type), noRequired)).action.kind, 'none', type);
    }
  });

  it('asks about a check the ruleset requires even when the event names it among others', async () => {
    const out = await onMonitorEvent(pr, newWatchState({ conflict: false, failingChecks: [] }), event('new-failing-checks', { failing_checks: ['a', 'b'] }), async (names) => names.filter((n) => n === 'b'));
    assert.equal(out.action.kind, 'return');
    assert.match(out.action.kind === 'return' ? out.action.reason : '', /requires: b\./);
  });
});

describe('the watcher follows the cards it hears about', () => {
  interface Setup {
    watcher: PrWatches;
    started: PullRequest[];
    stopped: PullRequest[];
    returns: { id: string; body: unknown }[];
    emit: (ev: MonitorEvent) => void;
    endLast: () => void;
    log: string[];
  }
  /** A watcher whose gh, status, required-check and inbox calls are all in the test. `onReturn` answers the return route. */
  function watcher(opts: { onReturn?: (id: string) => Promise<unknown>; status?: () => Promise<{ conflict: boolean; failingChecks: string[] }>; required?: (pr: PullRequest, names: string[]) => Promise<string[]> } = {}): Setup {
    const started: PullRequest[] = [];
    const stopped: PullRequest[] = [];
    const returns: Setup['returns'] = [];
    const log: string[] = [];
    let push: ((ev: MonitorEvent) => void) | undefined;
    const deps: WatchDeps = {
      name: 'pr-watch',
      log: (...a) => log.push(a.map(String).join(' ')),
      call: async <T>(route: string, body?: unknown): Promise<T> => {
        const id = /^\/v1\/cards\/([^/]+)\/return$/.exec(route)?.[1] ?? '';
        returns.push({ id, body });
        return (await (opts.onReturn?.(id) ?? Promise.resolve({}))) as T;
      },
      status: opts.status ?? (async () => ({ conflict: false, failingChecks: [] })),
      required: opts.required ?? noRequired,
      watch: (p, onEvent) => {
        push = onEvent;
        started.push(p);
        return () => { stopped.push(p); };
      },
    };
    return { watcher: new PrWatches(deps), started, stopped, returns, emit: (ev) => push?.(ev), endLast: () => push?.(event('merged')), log };
  }

  it('starts one watch per pull request an open card names, and none for a card with no pull request', async () => {
    const s = watcher();
    await s.watcher.seed([{ card, state: 'open' }, { card: { ...card, id: 'c2', pullRequests: undefined }, state: 'open' }]);
    assert.deepEqual(s.started, [pr]);
  });

  it('starts no watch for a card that waits in triage or is answered, and stops one when its card is answered', async () => {
    const s = watcher();
    await s.watcher.seed([{ card, state: 'in-triage' }]);
    assert.equal(s.started.length, 0);
    s.watcher.changed(card, 'open');
    await s.watcher.settled();
    assert.deepEqual(s.started, [pr]);
    s.watcher.changed(card, 'answered');
    await s.watcher.settled();
    assert.deepEqual(s.stopped, [pr], 'the answer ends the watch');
  });

  it('returns the card through the inbox on a conflict, then stops every watch of that card', async () => {
    const other = { owner: 'acme', repo: 'web', number: 7 };
    const s = watcher();
    await s.watcher.seed([{ card: { ...card, pullRequests: [other, pr] }, state: 'open' }]);
    assert.deepEqual(s.started, [other, pr]);
    // The second pull request reports the conflict, and both watches end, since the card left the person.
    s.emit(event('conflict'));
    await s.watcher.settled();
    assert.deepEqual(s.returns.map((r) => r.id), ['c1']);
    const body = s.returns[0]?.body as { name?: string; reason?: string };
    assert.equal(body.name, 'pr-watch');
    assert.match(body.reason ?? '', /acme\/api#42 now conflicts/);
    assert.deepEqual(s.stopped, [other, pr]);
  });

  it('stops quietly when the person answered the card before the return arrived', async () => {
    const s = watcher({ onReturn: async () => { throw new Error('/v1/cards/c1/return answered 409: the person answered the card'); } });
    await s.watcher.seed([{ card, state: 'open' }]);
    s.emit(event('conflict'));
    await s.watcher.settled();
    assert.match(s.log.join('\n'), /409/);
    assert.deepEqual(s.stopped, [pr], 'the card is done, so the watch ends');
  });

  it('takes the state at the first read as known, so a pull request that already conflicts does not return the card again', async () => {
    const s = watcher({ status: async () => ({ conflict: true, failingChecks: ['test'] }), required: async (_pr, names) => names });
    await s.watcher.seed([{ card, state: 'open' }]);
    s.emit(event('conflict'));
    s.emit(event('new-failing-checks', { failing_checks: ['test'] }));
    await s.watcher.settled();
    assert.equal(s.returns.length, 0);
    s.emit(event('new-failing-checks', { failing_checks: ['test', 'vale'] }));
    await s.watcher.settled();
    assert.equal(s.returns.length, 1, 'a check the watch did not know yet is news');
  });

  it('forgets a watch whose pull request merged, and starts none again for that pull request', async () => {
    const s = watcher();
    await s.watcher.seed([{ card, state: 'open' }]);
    s.endLast();
    await s.watcher.settled();
    s.emit(event('conflict'));
    await s.watcher.settled();
    assert.equal(s.returns.length, 0, 'a watch that ended hears nothing more');
    s.watcher.changed({ ...card, version: 2 }, 'open');
    await s.watcher.settled();
    assert.equal(s.started.length, 1, 'a merged pull request is not watched again');
  });

  it('drops every watch when the connection does, and starts them again from the cards it lists on reconnect', async () => {
    const s = watcher();
    await s.watcher.seed([{ card, state: 'open' }]);
    s.watcher.dropAll();
    await s.watcher.settled();
    assert.deepEqual(s.stopped, [pr], 'a dropped connection leaves no watch behind');
    await s.watcher.seed([{ card, state: 'open' }]);
    assert.deepEqual(s.started, [pr, pr], 'the reconnect lists the card again, so its watch comes back');
  });

  it('ends a watch a card call started while the connection dropped, so no start outlives the drop', async () => {
    const other = { owner: 'acme', repo: 'web', number: 7 };
    const s = watcher();
    const seed = s.watcher.seed([{ card: { ...card, pullRequests: [pr, other] }, state: 'open' as CardState }]);
    s.watcher.dropAll();
    await seed;
    await s.watcher.settled();
    assert.equal(s.started.length, 2, 'the call started both watches before the drop ran');
    assert.equal(s.stopped.length, 2, 'the queued drop ends every watch the call started');
  });

  it('reads the cards still open when it reconnects, and keeps the watches it already has', async () => {
    const s = watcher();
    await s.watcher.seed([{ card, state: 'open' }]);
    await s.watcher.seed([{ card, state: 'open' }]);
    assert.equal(s.started.length, 1, 'a seed over the same card starts no second watch');
    s.watcher.stop();
    await s.watcher.settled();
    assert.deepEqual(s.stopped, [pr]);
  });
});
