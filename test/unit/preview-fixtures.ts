// A stand-in gh and a stand-in Linear that answer one batch of all three kinds, and the answers a machine client owes
// for it. Every machine client that lists preview passes the same check.
import assert from 'node:assert/strict';
import type { PreviewClient } from '../../src/core/previews.ts';

export const PULL = 'https://github.com/octo/site/pull/12';
export const ISSUE = 'https://github.com/octo/site/issues/7';
export const MISSING = 'https://github.com/octo/site/issues/404';
export const TICKET = 'https://linear.app/octo/issue/ENG-123/fix-the-form';

export interface GraphQL { query: string; variables: Record<string, unknown> }

const PULL_NODE = {
  __typename: 'PullRequest', number: 12, title: 'Fix the form', state: 'OPEN', isDraft: false, author: { login: 'mona' },
  baseRefName: 'main', headRefName: 'fix-form', reviewDecision: 'CHANGES_REQUESTED', updatedAt: '2026-12-01T10:00:00Z',
  statusCheckRollup: { state: 'FAILURE', contexts: { checkRunCountsByState: [{ state: 'SUCCESS', count: 3 }, { state: 'FAILURE', count: 1 }, { state: 'IN_PROGRESS', count: 2 }], statusContextCountsByState: [{ state: 'SUCCESS', count: 1 }] } },
};
const ISSUE_NODE = {
  __typename: 'Issue', number: 7, title: 'The form loses text', state: 'CLOSED', author: { login: 'hubot' },
  labels: { nodes: [{ name: 'bug' }, { name: 'ready' }] }, assignees: { nodes: [{ login: 'mona' }] }, comments: { totalCount: 4 }, updatedAt: '2026-11-30T09:00:00Z',
};

/** Answers the GitHub query by the number each alias asks for, as `gh api graphql` prints it, errors included. */
export function githubAnswer(body: GraphQL): { code: number; stdout: string } {
  const data: Record<string, unknown> = {};
  const errors: unknown[] = [];
  for (const m of body.query.matchAll(/(\w+): repository\(owner: \$(\w+), name: \$(\w+)\) \{[^{]*?issueOrPullRequest\(number: \$(\w+)\)/g)) {
    const [, alias, , , number] = m;
    const n = body.variables[number!];
    const node = n === 12 ? PULL_NODE : n === 7 ? ISSUE_NODE : null;
    data[alias!] = { nameWithOwner: 'octo/site', issueOrPullRequest: node };
    if (!node) errors.push({ type: 'NOT_FOUND', path: [alias, 'issueOrPullRequest'], message: 'Could not resolve' });
  }
  return { code: errors.length ? 1 : 0, stdout: JSON.stringify({ data, ...(errors.length ? { errors } : {}) }) };
}

export const linearData = {
  organization: { urlKey: 'octo' },
  issues: { nodes: [{ identifier: 'ENG-123', title: 'Fix the form', updatedAt: '2026-12-02T08:00:00.000Z', priorityLabel: 'High', state: { name: 'In Progress' }, assignee: { name: 'Mona Lisa' } }] },
};

export const EXPECTED = {
  [PULL]: { kind: 'pull', repository: 'octo/site', number: 12, title: 'Fix the form', state: 'open', author: 'mona', base: 'main', head: 'fix-form', checks: { state: 'failing', passed: 4, failed: 1, pending: 2 }, review: 'changes requested', updated: Date.parse('2026-12-01T10:00:00Z') },
  [ISSUE]: { kind: 'issue', repository: 'octo/site', number: 7, title: 'The form loses text', state: 'closed', author: 'hubot', labels: ['bug', 'ready'], assignees: ['mona'], comments: 4, updated: Date.parse('2026-11-30T09:00:00Z') },
  [TICKET]: { kind: 'linear', identifier: 'ENG-123', title: 'Fix the form', state: 'In Progress', assignee: 'Mona Lisa', priority: 'High', updated: Date.parse('2026-12-02T08:00:00.000Z') },
  [MISSING]: { unavailable: 'not found' },
};

export async function readsAllThreeKinds(client: PreviewClient): Promise<void> {
  assert.deepEqual([...client.kinds()].sort(), ['github', 'linear']);
  assert.deepEqual(await client.read([PULL, ISSUE, TICKET, MISSING]), EXPECTED);
}
