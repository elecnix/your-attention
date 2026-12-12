// The built-in machine client of your own inbox for link previews: it reads GitHub with this computer's `gh`, and Linear
// with LINEAR_API_KEY or a secret source that releases it without a person. SPEC.md, "Link previews".
import { execFile } from 'node:child_process';
import { previewLink, type CheckSummary, type Preview, type PreviewClient, type PreviewLink } from '../core/previews.ts';
import { newSealKeys, openSealed } from '../core/sealed.ts';
import type { SecretSources } from '../core/secret-sources.ts';

export interface BuiltinPreviews {
  /** Run gh with these arguments and this standard input. */
  gh?: (args: string[], input: string) => Promise<{ code: number | null; stdout: string }>;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  /** Where the Linear key comes from when the environment has none. */
  sources?: SecretSources | undefined;
  log?: (line: string) => void;
}

const TIMEOUT_MS = 10_000;
const KEY = 'LINEAR_API_KEY';
const NOT_FOUND = { unavailable: 'not found' };
const NO_ACCESS = { unavailable: 'no access' };

const runGh: NonNullable<BuiltinPreviews['gh']> = (args, input) => new Promise((resolve) => {
  const child = execFile('gh', args, { timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
    const code = (error as { code?: unknown } | null)?.code;
    resolve({ code: !error ? 0 : typeof code === 'number' ? code : null, stdout });
  });
  // A gh that is not installed closes the pipe before the query is written, which the callback above reports.
  child.stdin?.on('error', () => {});
  child.stdin?.end(input);
});

type Node = Record<string, any>;
const time = (v: unknown): number | undefined => (typeof v === 'string' ? Date.parse(v) : undefined);

const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'STALE']);
const ROLLUP: Record<string, CheckSummary['state']> = { SUCCESS: 'passing', FAILURE: 'failing', ERROR: 'failing', PENDING: 'pending', EXPECTED: 'pending' };

function summary(rollup: Node | null | undefined): CheckSummary | undefined {
  const state = rollup && ROLLUP[rollup['state']];
  if (!state) return undefined;
  const out: CheckSummary = { state, passed: 0, failed: 0, pending: 0 };
  const contexts = rollup['contexts'] ?? {};
  for (const { state: s, count } of [...(contexts.checkRunCountsByState ?? []), ...(contexts.statusContextCountsByState ?? [])]) {
    out[PASSED.has(s) ? 'passed' : FAILED.has(s) ? 'failed' : 'pending'] += count;
  }
  return out;
}

function githubPreview(repository: string, n: Node): Preview {
  const common = { repository, number: n['number'], title: n['title'], author: n['author']?.login, updated: time(n['updatedAt']) };
  if (n['__typename'] === 'PullRequest') {
    const state = n['state'] === 'MERGED' ? 'merged' : n['state'] === 'CLOSED' ? 'closed' : n['isDraft'] ? 'draft' : 'open';
    const review = n['reviewDecision']?.toLowerCase().replaceAll('_', ' ');
    return { kind: 'pull', ...common, state, base: n['baseRefName'], head: n['headRefName'], checks: summary(n['statusCheckRollup']), review };
  }
  return {
    kind: 'issue', ...common, state: n['state'] === 'CLOSED' ? 'closed' : 'open',
    labels: (n['labels']?.nodes ?? []).map((l: Node) => l['name']), assignees: (n['assignees']?.nodes ?? []).map((a: Node) => a['login']), comments: n['comments']?.totalCount ?? 0,
  };
}

const PULL_FIELDS = 'number title state isDraft author { login } baseRefName headRefName reviewDecision updatedAt statusCheckRollup { state contexts(first: 1) { checkRunCountsByState { state count } statusContextCountsByState { state count } } }';
const ISSUE_FIELDS = 'number title state author { login } labels(first: 10) { nodes { name } } assignees(first: 10) { nodes { login } } comments { totalCount } updatedAt';

/** One query with an alias for each link. Every value of a link goes in a variable, never in the query text. */
export function githubQuery(links: Extract<PreviewLink, { kind: 'github' }>[]): { query: string; variables: Record<string, unknown> } {
  const variables: Record<string, unknown> = {};
  const declared: string[] = [];
  const parts = links.map((l, i) => {
    declared.push(`$o${i}: String!, $n${i}: String!, $k${i}: Int!`);
    Object.assign(variables, { [`o${i}`]: l.owner, [`n${i}`]: l.repo, [`k${i}`]: l.number });
    return `g${i}: repository(owner: $o${i}, name: $n${i}) { nameWithOwner issueOrPullRequest(number: $k${i}) { __typename ... on PullRequest { ${PULL_FIELDS} } ... on Issue { ${ISSUE_FIELDS} } } }`;
  });
  return { query: `query(${declared.join(', ')}) { ${parts.join(' ')} }`, variables };
}

const LINEAR_QUERY = 'query($filter: IssueFilter) { organization { urlKey } issues(filter: $filter, first: 50) { nodes { identifier title updatedAt priorityLabel state { name } assignee { name } } } }';

export function builtinPreviews(opts: BuiltinPreviews = {}): PreviewClient {
  const gh = opts.gh ?? runGh;
  const call = opts.fetch ?? fetch;
  const env = opts.env ?? process.env;
  const log = opts.log ?? (() => {});
  let released: string | undefined;
  let toldNoKey = false;
  // One request at a time to each API, so a page that asks twice never doubles the load on it.
  const queue = <T>(): ((run: () => Promise<T>) => Promise<T>) => {
    let last: Promise<unknown> = Promise.resolve();
    return (run) => {
      const next = last.then(run);
      last = next.catch(() => {});
      return next;
    };
  };
  const oneGithub = queue<Record<string, Preview>>();
  const oneLinear = queue<Record<string, Preview>>();

  /** The key from a source the person marked unattended, since a release anywhere else may ask them for a fingerprint. */
  async function fromSources(): Promise<string | undefined> {
    if (released || !opts.sources) return released;
    const { candidates, sources } = await opts.sources.lookup({ name: KEY });
    const found = candidates.find((c) => sources.some((s) => s.name === c.source && s.unattended));
    if (!found) return undefined;
    const { publicKey, privateKey } = await newSealKeys();
    released = await openSealed(privateKey, await opts.sources.release(found.source, found.id, publicKey));
    return released;
  }

  async function github(urls: [string, Extract<PreviewLink, { kind: 'github' }>][]): Promise<Record<string, Preview>> {
    if (!urls.length) return {};
    const res = await gh(['api', '--hostname', 'github.com', 'graphql', '--input', '-'], JSON.stringify(githubQuery(urls.map(([, l]) => l))));
    // gh exits 1 when any alias failed, and still prints the others.
    let body: { data?: Record<string, Node | null>; errors?: { type?: string; path?: string[] }[] } | undefined;
    try { body = JSON.parse(res.stdout); } catch { body = undefined; }
    const data = body?.data;
    if (!data) {
      log(`link previews: gh exited with ${res.code ?? 'no status'}, so GitHub links have none`);
      return {};
    }
    return Object.fromEntries(urls.map(([url], i) => {
      const repo = data[`g${i}`];
      const node = repo?.['issueOrPullRequest'];
      if (repo && node) return [url, githubPreview(repo['nameWithOwner'], node)];
      const error = body?.errors?.find((e) => e.path?.[0] === `g${i}`);
      return [url, error?.type === 'FORBIDDEN' ? NO_ACCESS : NOT_FOUND];
    }));
  }

  async function linear(urls: [string, Extract<PreviewLink, { kind: 'linear' }>][]): Promise<Record<string, Preview>> {
    if (!urls.length) return {};
    const key = env[KEY] || await fromSources();
    if (!key) {
      if (!toldNoKey) log(`link previews: Linear links have none. Set ${KEY} for the inbox, or mark a secret source that holds it "unattended": true in sources.jsonl`);
      toldNoKey = true;
      return {};
    }
    const or = urls.map(([, l]) => {
      const [team, number] = l.identifier.split('-');
      return { team: { key: { eq: team } }, number: { eq: Number(number) } };
    });
    const res = await call('https://api.linear.app/graphql', {
      method: 'POST', signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error',
      headers: { 'content-type': 'application/json', authorization: key },
      body: JSON.stringify({ query: LINEAR_QUERY, variables: { filter: { or } } }),
    });
    const body = await res.json().catch(() => undefined) as { data?: Node } | undefined;
    const data = body?.data;
    if (!data) {
      // A key that stopped working is read again from its source on the next request.
      released = undefined;
      log(`link previews: Linear answered ${res.status}, so its links have none`);
      return {};
    }
    const found = new Map<string, Node>((data['issues']?.nodes ?? []).map((n: Node) => [n['identifier'], n]));
    return Object.fromEntries(urls.map(([url, l]) => {
      // The same identifier in another workspace is another ticket.
      if (l.workspace.toLowerCase() !== String(data['organization']?.urlKey).toLowerCase()) return [url, NO_ACCESS];
      const n = found.get(l.identifier);
      if (!n) return [url, NOT_FOUND];
      return [url, { kind: 'linear', identifier: n['identifier'], title: n['title'], state: n['state']?.name, assignee: n['assignee']?.name, priority: n['priorityLabel'], updated: time(n['updatedAt']) } satisfies Preview];
    }));
  }

  return {
    kinds: () => ['github', 'linear'],
    async read(links) {
      const fromGithub: [string, Extract<PreviewLink, { kind: 'github' }>][] = [];
      const fromLinear: [string, Extract<PreviewLink, { kind: 'linear' }>][] = [];
      for (const url of links) {
        const link = previewLink(url);
        if (link?.kind === 'github') fromGithub.push([url, link]);
        else if (link) fromLinear.push([url, link]);
      }
      // One API that cannot be reached leaves the other's answers. The message may quote a link, so only its class goes on.
      const or = (name: string) => (e: unknown): Record<string, Preview> => { log(`link previews: ${name} could not be read (${e instanceof Error ? e.name : typeof e})`); return {}; };
      const answers = await Promise.all([oneGithub(() => github(fromGithub)).catch(or('GitHub')), oneLinear(() => linear(fromLinear)).catch(or('Linear'))]);
      // A field with no value is left out, as the inbox stores it.
      return JSON.parse(JSON.stringify(Object.assign({}, ...answers))) as Record<string, unknown>;
    },
  };
}
