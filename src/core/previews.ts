// Link previews: the current state of a pull request, an issue or a Linear ticket a card links to, read by a machine
// client that holds the credentials (the Machine concept). The inbox keeps each answer in memory for 90 seconds, and
// never writes one to storage or its log. SPEC.md, "Link previews".
import { InboxError } from './errors.ts';

export type PreviewKind = 'github' | 'linear';

/** What a machine client does for previews. */
export interface PreviewClient {
  /** The kinds it can read. */
  kinds(): readonly PreviewKind[];
  /** The answer for each link it read. A link it left out has no preview. */
  read(links: string[]): Promise<Record<string, unknown>>;
}

export interface CheckSummary { state: 'passing' | 'failing' | 'pending'; passed: number; failed: number; pending: number }

export type Preview =
  | { kind: 'pull'; repository: string; number: number; title: string; state: 'open' | 'draft' | 'merged' | 'closed'; author?: string; base?: string; head?: string; checks?: CheckSummary; review?: string; updated?: number }
  | { kind: 'issue'; repository: string; number: number; title: string; state: 'open' | 'closed'; author?: string; labels: string[]; assignees: string[]; comments: number; updated?: number }
  | { kind: 'linear'; identifier: string; title: string; state: string; assignee?: string; priority?: string; updated?: number }
  | { unavailable: string };

export type PreviewLink =
  | { kind: 'github'; owner: string; repo: string; number: number }
  | { kind: 'linear'; workspace: string; identifier: string };

export const MAX_PREVIEW_LINKS = 50;
export const PREVIEW_TTL_MS = 90_000;
const MAX_LINK_CHARS = 2000;
const MAX_CACHED = 500;

const GITHUB = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/(\d{1,9})(?:[/?#]\S*)?$/;
const LINEAR = /^https:\/\/linear\.app\/([\w-]+)\/issue\/([A-Za-z][A-Za-z0-9]*-\d{1,9})(?:[/?#]\S*)?$/;

/** What an address names, or nothing when it has no preview. */
export function previewLink(url: string): PreviewLink | undefined {
  if (url.length > MAX_LINK_CHARS) return undefined;
  const g = GITHUB.exec(url);
  if (g) return { kind: 'github', owner: g[1]!, repo: g[2]!, number: Number(g[3]) };
  const l = LINEAR.exec(url);
  return l ? { kind: 'linear', workspace: l[1]!, identifier: l[2]!.toUpperCase() } : undefined;
}

const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v ? v.slice(0, max) : undefined);
const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);
const words = (v: unknown, max: number): string[] => (Array.isArray(v) ? v.flatMap((w) => text(w, max) ?? []).slice(0, 10) : []);
const oneOf = <T extends string>(v: unknown, all: readonly T[]): T | undefined => all.find((a) => a === v);
/** The object without the fields that have no value. */
const given = (o: Record<string, unknown>): Preview => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Preview;

function checks(v: unknown): CheckSummary | undefined {
  const c = (v ?? {}) as Record<string, unknown>;
  const state = oneOf(c['state'], ['passing', 'failing', 'pending'] as const);
  return state && { state, passed: count(c['passed']), failed: count(c['failed']), pending: count(c['pending']) };
}

/** A client's answer, rebuilt from the fields of its kind alone, each one cut to its length. Undefined when it is not an
 * answer at all. */
export function cleanPreview(raw: unknown): Preview | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  const unavailable = text(r['unavailable'], 120);
  if (unavailable) return { unavailable };
  const title = text(r['title'], 200) ?? '';
  const updated = typeof r['updated'] === 'number' && Number.isFinite(r['updated']) ? r['updated'] : undefined;
  if (r['kind'] === 'linear') {
    const identifier = text(r['identifier'], 40);
    const state = text(r['state'], 60);
    return identifier && state ? given({ kind: 'linear', identifier, title, state, assignee: text(r['assignee'], 60), priority: text(r['priority'], 30), updated }) : undefined;
  }
  const repository = text(r['repository'], 140);
  const number = count(r['number']);
  if (!repository || !/^[\w.-]+\/[\w.-]+$/.test(repository) || !number) return undefined;
  if (r['kind'] === 'pull') {
    const state = oneOf(r['state'], ['open', 'draft', 'merged', 'closed'] as const);
    return state && given({ kind: 'pull', repository, number, title, state, author: text(r['author'], 60), base: text(r['base'], 120), head: text(r['head'], 120), checks: checks(r['checks']), review: text(r['review'], 30), updated });
  }
  if (r['kind'] !== 'issue') return undefined;
  const state = oneOf(r['state'], ['open', 'closed'] as const);
  return state && given({ kind: 'issue', repository, number, title, state, author: text(r['author'], 60), labels: words(r['labels'], 50), assignees: words(r['assignees'], 60), comments: count(r['comments']), updated });
}

export class Previews {
  private readonly client: PreviewClient | undefined;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** Memory only, so nothing here reaches a sealed inbox's storage or a log. */
  private readonly cache = new Map<string, { at: number; preview: Preview }>();

  constructor(client: PreviewClient | undefined, now: () => number, log: (line: string) => void = () => {}) {
    this.client = client;
    this.now = now;
    this.log = log;
  }

  /** Forget every answer, so the next read asks the client again. */
  clear(): void {
    this.cache.clear();
  }

  /** The preview of each link that has one. A link is left out when no client reads its kind, or the client failed. */
  async read(input: unknown): Promise<Record<string, Preview>> {
    if (!Array.isArray(input) || input.some((l) => typeof l !== 'string')) throw new InboxError(400, 'links must be a list of addresses');
    if (input.length > MAX_PREVIEW_LINKS) throw new InboxError(400, `a preview request takes at most ${MAX_PREVIEW_LINKS} links`);
    const out: Record<string, Preview> = {};
    const client = this.client;
    if (!client) return out;
    for (const [url, held] of this.cache) if (this.now() - held.at >= PREVIEW_TTL_MS) this.cache.delete(url);
    const kinds = client.kinds();
    const missing = [...new Set(input as string[])].filter((url) => {
      const kind = previewLink(url)?.kind;
      if (!kind || !kinds.includes(kind)) return false;
      const held = this.cache.get(url);
      if (held) out[url] = held.preview;
      return !held;
    });
    if (!missing.length) return out;
    let read: Record<string, unknown>;
    try {
      read = await client.read(missing);
    } catch (e) {
      // The message may quote a link or a repository, so the log gets the class alone.
      this.log(`link previews: the client failed (${e instanceof Error ? e.name : typeof e})`);
      return out;
    }
    for (const url of missing) {
      const preview = Object.hasOwn(read, url) ? cleanPreview(read[url]) : undefined;
      if (!preview) continue;
      out[url] = preview;
      this.cache.set(url, { at: this.now(), preview });
      // A map keeps the order of insertion, so the first key is the oldest.
      if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    }
    return out;
  }
}
