// The pull requests a card names, as a post and a patch give them.
import { InboxError } from './errors.ts';
import { MAX_PULL_REQUESTS, type PullRequest } from './types.ts';

/** One pull request an agent names on a card: the owner, the repo and the number, and nothing else. The identifier is
 * all the inbox keeps, because GitHub holds the title, the address and the state, and they go stale here. */
function checkPullRequest(raw: unknown, at: string): PullRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InboxError(400, `${at} must be an object with owner, repo and number`);
  const extra = Object.keys(raw as object).filter((k) => k !== 'owner' && k !== 'repo' && k !== 'number');
  if (extra.length) throw new InboxError(400, `${at} takes only owner, repo and number, and names ${extra.join(', ')}`);
  const fields = raw as Record<string, unknown>;
  for (const key of ['owner', 'repo'] as const) {
    const v = fields[key];
    if (typeof v !== 'string' || !/^[\w.-]{1,100}$/.test(v)) throw new InboxError(400, `${at}.${key} must be 1 to 100 letters, digits, dots, dashes or underscores`);
  }
  const number = fields['number'];
  if (!Number.isInteger(number) || (number as number) < 1) throw new InboxError(400, `${at}.number must be a positive whole number`);
  return { owner: fields['owner'] as string, repo: fields['repo'] as string, number: number as number };
}

/** The pullRequests field as a card post gives it: one object, or an array of 1 to 20. The shape is stored as given, so
 * a reader sees whether the card names one pull request or several. An empty array or object names nothing, and is a 400. */
export function checkPullRequests(raw: unknown): PullRequest | PullRequest[] {
  if (Array.isArray(raw)) {
    if (!raw.length) throw new InboxError(400, `pullRequests must name 1 to ${MAX_PULL_REQUESTS} pull requests, and the array is empty`);
    if (raw.length > MAX_PULL_REQUESTS) throw new InboxError(400, `pullRequests takes at most ${MAX_PULL_REQUESTS} pull requests, and this list has ${raw.length}`);
    return raw.map((r, i) => checkPullRequest(r, `pullRequests[${i}]`));
  }
  return checkPullRequest(raw, 'pullRequests');
}
