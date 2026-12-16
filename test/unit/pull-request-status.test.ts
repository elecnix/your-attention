// What gh monitor says about a pull request a card names: a merge conflict, failing checks and a review that requests
// changes. A stand-in runner answers each gh call, so the tests need neither gh nor a network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Card } from '../../src/core/types.ts';
import { cardPullRequests, monitorEvents, prAddress, prRef, readPullRequestStatus, requiredFailing, reviewRequired, runningChecks, STATUS_EVENTS, type GhRun } from '../../src/extensions/pull-request-status.ts';

const pr = { owner: 'acme', repo: 'api', number: 42 };
const card: Card = { id: 'c1', agent: 's1', kind: 'ask', priority: 'soon', deliver: 'stream', version: 1, createdAt: 1, updatedAt: 1, replies: [], title: 'Merge it?' };
const line = (ev: Record<string, unknown>): string => `${JSON.stringify({ pr_label: 'acme/api#42', pr_url: prAddress(pr), timestamp: '2026-11-28T00:00:00Z', ...ev })}\n`;

/** A runner that records each call and answers from `answer`. */
function runner(answer: (argv: string[]) => { code: number | null; stdout?: string; stderr?: string }): { run: GhRun; calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: async (argv) => {
      calls.push(argv);
      const a = answer(argv);
      return { code: a.code, stdout: a.stdout ?? '', stderr: a.stderr ?? '' };
    },
  };
}

describe('the pull requests a card names', () => {
  it('reads the pullRequests field as one object or a list', () => {
    assert.deepEqual(cardPullRequests({ ...card, pullRequests: pr }), [pr]);
    const other = { owner: 'acme', repo: 'web', number: 7 };
    assert.deepEqual(cardPullRequests({ ...card, pullRequests: [pr, other] }), [pr, other]);
  });

  it('adds the pr tag when asked, once, and ignores a tag that names no pull request', () => {
    assert.deepEqual(cardPullRequests({ ...card, tags: { pr: 'acme/api#42' } }, { tag: true }), [pr]);
    assert.deepEqual(cardPullRequests({ ...card, pullRequests: pr, tags: { pr: 'acme/api#42' } }, { tag: true }), [pr]);
    assert.deepEqual(cardPullRequests({ ...card, tags: { pr: 'the fix' } }, { tag: true }), []);
    assert.deepEqual(cardPullRequests({ ...card, tags: { pr: 'acme/api#42' } }), [], 'the tag counts only when the caller asks for it');
  });

  it('names a pull request as owner/repo#number and as its address', () => {
    assert.equal(prRef(pr), 'acme/api#42');
    assert.equal(prAddress(pr), 'https://github.com/acme/api/pull/42');
  });
});

describe('reading gh monitor events', () => {
  it('reads one event a line, and skips a line that is not an event', () => {
    const out = `${line({ type: 'conflict', message: 'Merge conflicts' })}not json\n${JSON.stringify({ message: 'no type' })}\n\n${line({ type: 'new-failing-checks', failing_checks: ['test'] })}`;
    assert.deepEqual(monitorEvents(out).map((e) => e.type), ['conflict', 'new-failing-checks']);
  });
});

describe('a one-off status check', () => {
  it('asks gh monitor once, for the three kinds of event only, so the check reacts to no comment', async () => {
    const { run, calls } = runner(() => ({ code: 0 }));
    const status = await readPullRequestStatus(pr, { run });
    assert.deepEqual(calls, [['gh', 'monitor', 'https://github.com/acme/api/pull/42', '--once', '--events', STATUS_EVENTS.join(',')]]);
    assert.deepEqual(status, { pr, conflict: false, failingChecks: [], changesRequested: [] });
  });

  it('reports a conflict, the failing checks and each review that requests changes', async () => {
    const { run } = runner(() => ({
      code: 0,
      stdout: line({ type: 'conflict', message: 'Merge conflicts detected' })
        + line({ type: 'new-failing-checks', failing_checks: ['test (unit, ubuntu-latest)', 'vale'] })
        + line({ type: 'review-changes-requested', message: '⛔ octocat requested changes on acme/api#42' }),
    }));
    assert.deepEqual(await readPullRequestStatus(pr, { run }), {
      pr, conflict: true, failingChecks: ['test (unit, ubuntu-latest)', 'vale'], changesRequested: ['⛔ octocat requested changes on acme/api#42'],
    });
  });

  it('runs the gh the caller names', async () => {
    const { run, calls } = runner(() => ({ code: 0 }));
    await readPullRequestStatus(pr, { run, gh: ['/opt/gh', '--hostname', 'github.com'] });
    assert.deepEqual(calls[0]?.slice(0, 4), ['/opt/gh', '--hostname', 'github.com', 'monitor']);
  });

  it('fails with what gh printed when gh monitor exits with an error', async () => {
    const { run } = runner(() => ({ code: 1, stderr: 'unknown command "monitor" for "gh"' }));
    await assert.rejects(readPullRequestStatus(pr, { run }), /gh monitor exited with 1: unknown command "monitor" for "gh"/);
  });
});

describe('the required checks among the failing ones', () => {
  it('counts a check as running only while it has no completion time', async () => {
    const list = [
      { name: 'unit', bucket: 'pending', completedAt: '0001-01-01T00:00:00Z' },
      { name: 'e2e', bucket: 'pending' },
      // GitHub can keep the status of a finished run at in_progress, which gh reads as pending.
      { name: 'gate', bucket: 'pending', completedAt: '2026-01-05T10:16:43Z' },
      { name: 'lint', bucket: 'pass', completedAt: '2026-01-05T10:00:00Z' },
    ];
    const { run, calls } = runner(() => ({ code: 8, stdout: JSON.stringify(list) }));
    assert.deepEqual(await runningChecks(pr, { run }), ['unit', 'e2e']);
    assert.deepEqual(calls, [['gh', 'pr', 'checks', 'https://github.com/acme/api/pull/42', '--json', 'name,bucket,completedAt']]);
  });

  it('keeps a failing check only when the pull request requires it and it still fails', async () => {
    const { run, calls } = runner(() => ({ code: 0, stdout: JSON.stringify([{ name: 'test', bucket: 'fail' }, { name: 'lint', bucket: 'pending' }, { name: 'build', bucket: 'pass' }]) }));
    assert.deepEqual(await requiredFailing(pr, ['test', 'lint', 'preview'], { run }), ['test']);
    assert.deepEqual(calls, [['gh', 'pr', 'checks', 'https://github.com/acme/api/pull/42', '--required', '--json', 'name,bucket']]);
  });

  it('keeps the ruleset\'s order, which is the order gh lists the checks in', async () => {
    // The asks come in another order, so a reader that echoed them would answer ['test', 'lint'] and fail this test.
    const { run } = runner(() => ({ code: 0, stdout: JSON.stringify([{ name: 'lint', bucket: 'fail' }, { name: 'test', bucket: 'fail' }]) }));
    assert.deepEqual(await requiredFailing(pr, ['test', 'lint'], { run }), ['lint', 'test']);
  });

  it('counts a cancelled required check as failing', async () => {
    const { run } = runner(() => ({ code: 0, stdout: JSON.stringify([{ name: 'test', bucket: 'cancel' }]) }));
    assert.deepEqual(await requiredFailing(pr, ['test'], { run }), ['test']);
  });

  it('finds none when the pull request requires no check, which gh reports with exit 1', async () => {
    const { run } = runner(() => ({ code: 1, stderr: "no required checks reported on the 'fix' branch" }));
    assert.deepEqual(await requiredFailing(pr, ['test'], { run }), []);
  });

  it('asks nothing when no check fails', async () => {
    const { run, calls } = runner(() => ({ code: 0, stdout: '[]' }));
    assert.deepEqual(await requiredFailing(pr, [], { run }), []);
    assert.equal(calls.length, 0);
  });

  it('fails with what gh printed when it cannot read the checks', async () => {
    const { run } = runner(() => ({ code: 1, stderr: 'HTTP 502' }));
    await assert.rejects(requiredFailing(pr, ['test'], { run }), /gh pr checks exited with 1: HTTP 502/);
  });
});

describe('whether a pull request still needs an approving review', () => {
  /** What gh pr view prints for a pull request that a ruleset holds for a requested review: no review decision. */
  const held = { reviewDecision: '', mergeStateStatus: 'BLOCKED', isDraft: false, reviewRequests: [{ __typename: 'User', login: 'owner' }], latestReviews: [] as { state: string }[] };
  const answers = async (view: Record<string, unknown>): Promise<boolean> => reviewRequired(pr, { run: runner(() => ({ code: 0, stdout: JSON.stringify(view) })).run });

  it('reads the review decision and what a ruleset leaves in its place, in one call', async () => {
    const { run, calls } = runner(() => ({ code: 0, stdout: JSON.stringify({ reviewDecision: 'REVIEW_REQUIRED' }) }));
    assert.equal(await reviewRequired(pr, { run }), true);
    assert.deepEqual(calls, [['gh', 'pr', 'view', 'https://github.com/acme/api/pull/42', '--json', 'reviewDecision,mergeStateStatus,isDraft,reviewRequests,latestReviews']]);
  });

  it('counts a blocked merge with a requested review and no approval, when GitHub names no review decision', async () => {
    assert.equal(await answers(held), true);
    assert.equal(await answers({ ...held, reviewDecision: null }), true);
    assert.equal(await answers({ ...held, latestReviews: [{ state: 'COMMENTED' }, { state: 'DISMISSED' }] }), true, 'a comment or a dismissed review approves nothing');
  });

  it('does not count an approved pull request, one with changes requested, a draft, or one with no review requested', async () => {
    assert.equal(await answers({ ...held, reviewDecision: 'APPROVED' }), false);
    assert.equal(await answers({ ...held, reviewDecision: 'CHANGES_REQUESTED' }), false);
    assert.equal(await answers({ ...held, latestReviews: [{ state: 'APPROVED' }] }), false);
    assert.equal(await answers({ ...held, latestReviews: [{ state: 'CHANGES_REQUESTED' }] }), false);
    assert.equal(await answers({ ...held, isDraft: true }), false);
    assert.equal(await answers({ ...held, reviewRequests: [] }), false);
    assert.equal(await answers({ ...held, reviewRequests: undefined }), false);
  });

  it('does not count a pull request whose merge nothing blocks, or whose state GitHub has not computed', async () => {
    for (const mergeStateStatus of ['CLEAN', 'UNSTABLE', 'BEHIND', 'DIRTY', 'UNKNOWN', undefined]) assert.equal(await answers({ ...held, mergeStateStatus }), false, String(mergeStateStatus));
  });

  it('fails with what gh printed when it cannot read the pull request', async () => {
    const { run } = runner(() => ({ code: 1, stderr: 'HTTP 502' }));
    await assert.rejects(reviewRequired(pr, { run }), /gh pr view exited with 1: HTTP 502/);
  });
});
