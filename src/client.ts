// A client for agents and integrations. It finds the inbox in this order:
// 1. YOUR_ATTENTION_URL and YOUR_ATTENTION_TOKEN
// 2. ~/.your-attention/client.json, written by `your-attention pair`
// 3. the inbox running on this machine, with its local agent token
import type { Capability } from './core/capabilities/capability.ts';
import { CAPABILITIES } from './core/capabilities/index.ts';
import type { PrivilegedRun } from './core/privileged.ts';
import { isOtpApproval, isOtpDecline, TICKET_MS, utc, type OtpKeyInfo } from './core/otp.ts';
import fs from 'node:fs';
import path from 'node:path';
import { bodyProblemsMessage, checkDiagrams, findDiagrams } from './core/diagrams.ts';
import { InboxError, type SearchFilters, type SearchPage, type TriageFeedbackRecord } from './core/inbox.ts';
import { isSealed, secretAccesses } from './core/sealed.ts';
import type { AccessGrant, Candidate, SecretQuery, SourceInfo } from './core/secret-sources.ts';
import type { AgentEvent, Answer, Card, CardGuidance, CardReplace, CardState, CloseKind, DefaultTags, DefaultTagsWrite, FeedbackFinding, FeedbackVerdict, Guidance, GuidanceEdit, NewCard, OpenCards, Origin, PublicSubscription, PullRequest, Sealed, SecretInfo, SentCard, StartView, Template } from './core/types.ts';
import type { InboxKind } from './core/version.ts';
import { homeDir } from './node/home.ts';
import { InboxOpener, isInboxKey, KeyMissing, KeyRefused, keyForUrl, StillLocked } from './inbox-key.ts';
import { questionLines, remarkLine } from '../web/answers.js';
import { answerFields, cardAt, cardFields, describeFields, type FieldId } from '../web/field-ids.js';
import { cardAge } from '../web/age.js';

export interface ClientConfig {
  url: string;
  token: string;
  /** More links to the same inbox: a relay, a bridge, or an SSH tunnel. The client switches when one fails. */
  urls?: string[];
  /** The inbox id from GET /v1/info. Pairing saves it. Without it, the client learns it from the first link only. */
  id?: string;
  /** The key of a sealed inbox, which opens it when it answers 428. Only a pairing file holds it, beside the token. */
  key?: string;
  /** The file or variable this config came from, as `loadConfig` fills it in: `YOUR_ATTENTION_URL`, `client.json` or
   * `server.json`. A running client follows an address change only within the source it began with. */
  source?: string;
  /** How long a request waits for an answer when its caller gives no signal of its own. A hook that must never hold a
   * session sets it: a link that accepts and never answers would otherwise keep it waiting for ever. */
  deadlineMs?: number;
  /** The series of this session's recurring job, which every card it posts and every stream it opens names. Without
   * it, the client reads `YOUR_ATTENTION_SERIES`. */
  series?: string;
}

/** What `GET /v1/info` answers, as a client reads it. */
export interface InboxInfo {
  name?: string;
  id?: string;
  protocol?: number;
  /** Which inbox this is. A build from before the field answers none, and `inboxKindOf` reads that one. */
  kind?: string;
  /** What the inbox checks itself before it takes a card. */
  checks?: { diagrams: boolean; body: boolean };
}

/** Which inbox answers at an address, read from `GET /v1/info` alone. A build that names `kind` is what it says. An
 * older build left the field out, and the hosted one is the only build that checks neither diagrams nor bodies itself:
 * your own inbox parses both before it takes a card, so it answers `true` to both, or names no `checks` at all. */
/** Whether this process is a consultation, which never takes an answer: YOUR_ATTENTION_DELIVER=off, as a session
 * started to answer questions about another session sets it. Every integration streams through `stream`, so the Claude
 * Code channel, the pi extension and OpenCode all follow it. */
export function deliverOffFromEnv(env: Record<string, string | undefined> = process.env): boolean {
  return env['YOUR_ATTENTION_DELIVER']?.trim().toLowerCase() === 'off';
}

/** The series a recurring job's session belongs to, from YOUR_ATTENTION_SERIES: the stable name each of its runs shares,
 * such as `friction-report`, so the next run receives the answers to the cards of a run that ended. */
export function seriesFromEnv(env: Record<string, string | undefined> = process.env): string | undefined {
  return env['YOUR_ATTENTION_SERIES']?.trim() || undefined;
}

export function inboxKindOf(info: InboxInfo | undefined): InboxKind {
  if (info?.kind === 'hosted' || info?.kind === 'own') return info.kind;
  const checks = info?.checks;
  return checks && checks.diagrams === false && checks.body === false ? 'hosted' : 'own';
}

/** The inbox and token for an extension: YOUR_ATTENTION_URL with YOUR_ATTENTION_TOKEN, or the local extension token. */
export function loadExtensionConfig(home = homeDir()): ClientConfig | undefined {
  const url = process.env['YOUR_ATTENTION_URL'];
  const token = process.env['YOUR_ATTENTION_TOKEN'];
  if (url && token) {
    // As for an agent: the key of a sealed inbox comes from this machine's pairing of that address, never the environment.
    const key = keyForUrl(url, home);
    return { url, token, source: 'YOUR_ATTENTION_URL', ...(key ? { key } : {}) };
  }
  try {
    const server = JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8')) as { url: string };
    return { url: server.url, token: fs.readFileSync(path.join(home, 'extension-token'), 'utf8').trim() };
  } catch {
    return undefined;
  }
}

/** The inbox a client uses, in the documented order. `only` names one source, for a running client that follows the
 * source it began with even after a pairing in a preferred source appears: `YOUR_ATTENTION_URL`, `client.json` or
 * `server.json`. */
export function loadConfig(home = homeDir(), opts: { only?: string } = {}): ClientConfig | undefined {
  const from = (source: string): boolean => opts.only === undefined || opts.only === source;
  const url = process.env['YOUR_ATTENTION_URL'];
  const token = process.env['YOUR_ATTENTION_TOKEN'];
  if (url && token && from('YOUR_ATTENTION_URL')) {
    // The key never travels in the environment: a client the environment points at an inbox takes the key that a
    // pairing of this machine keeps for that same address.
    const key = keyForUrl(url, home);
    return { url, token, source: 'YOUR_ATTENTION_URL', ...(key ? { key } : {}) };
  }
  const read = (f: string): string | undefined => {
    try { return fs.readFileSync(path.join(home, f), 'utf8').trim(); } catch { return undefined; }
  };
  // A file that does not parse is a file this machine cannot use, the same as a missing one: `status` reports it as
  // unreadable, and every other caller answers "no inbox" rather than a stack trace.
  const parse = (text: string | undefined): unknown => {
    if (!text) return undefined;
    try { return JSON.parse(text); } catch { return undefined; }
  };
  // A file that parses to anything but a pair of strings is a pairing this machine cannot use, the same as a missing
  // one: `status` reports it as unreadable or addressless, and every other caller answers "no inbox" rather than
  // failing on `undefined.replace` or on a URL of 42.
  const usable = (value: unknown): ClientConfig | undefined => {
    if (typeof value !== 'object' || value === null) return undefined;
    const { url, token, urls, id, key } = value as { url?: unknown; token?: unknown; urls?: unknown; id?: unknown; key?: unknown };
    if (typeof url !== 'string' || url === '' || typeof token !== 'string' || token === '') return undefined;
    // `urls` reaches `Client`, which calls `.replace` on each entry, so anything but a list of strings is dropped here
    // rather than crashing there. So is every other field a file may carry.
    const mirrors = Array.isArray(urls) ? urls.filter((u): u is string => typeof u === 'string' && u !== '') : [];
    return { url, token, ...(mirrors.length ? { urls: mirrors } : {}), ...(typeof id === 'string' ? { id } : {}), ...(isInboxKey(key) ? { key } : {}) };
  };
  const paired = usable(read('client.json') === undefined ? undefined : parse(read('client.json')));
  if (paired && from('client.json')) return { ...paired, source: 'client.json' };
  const server = usable({ url: (parse(read('server.json')) as { url?: unknown } | undefined)?.url, token: read('agent-token') });
  if (server && from('server.json')) return { ...server, source: 'server.json' };
  return undefined;
}

/** Why a tool call cannot reach the inbox, for a session that starts while this machine knows of none. The session
 * waits for an inbox instead of ending, so the error says that a start is all it takes. */
export const NO_INBOX = 'The inbox is not running, and this machine is not paired with one. This session connects when an inbox starts, so start one with `your-attention serve`, or pair with `your-attention pair <url>`.';

/** The config of this machine once an inbox is there: `loadConfig` reads again on an interval until it finds one, or
 * `signal` aborts. An integration calls this at start rather than giving up, because a session that Claude Code saw
 * close its channel never gets the channel back, and the inbox it waits for may start a moment later. */
export async function waitForConfig(opts: { signal?: AbortSignal; everyMs?: number; home?: string } = {}): Promise<ClientConfig | undefined> {
  for (;;) {
    const config = loadConfig(opts.home);
    if (config) return config;
    if (opts.signal?.aborted) return undefined;
    await new Promise<void>((resolve) => { setTimeout(resolve, opts.everyMs ?? 1000); });
    if (opts.signal?.aborted) return undefined;
  }
}

/** The inbox this machine paired with as owner, for the commands that act as the person: owner.json, written by
 * `your-attention pair --role owner`, or an owner pairing that an older version saved in client.json. */
export function ownerPairing(home = homeDir()): (ClientConfig & { source: string }) | undefined {
  for (const f of ['owner.json', 'client.json']) {
    try {
      const c = JSON.parse(fs.readFileSync(path.join(home, f), 'utf8')) as ClientConfig;
      if (c.url && c.token) return { ...c, url: c.url.replace(/\/$/, ''), source: path.join(home, f) };
    } catch { /* no such pairing */ }
  }
  return undefined;
}

/** The inbox this machine runs, with its owner token, or undefined when it runs none. */
export function runningHere(home = homeDir()): { url: string; token: string } | undefined {
  try {
    const { url } = JSON.parse(fs.readFileSync(path.join(home, 'server.json'), 'utf8')) as { url?: unknown };
    const token = fs.readFileSync(path.join(home, 'owner-token'), 'utf8').trim();
    return typeof url === 'string' && url && token ? { url, token } : undefined;
  } catch {
    return undefined;
  }
}

/** The inbox to act on as the person: the one this machine runs, or else the one it paired with as owner. */
export function ownerConfig(home = homeDir()): ClientConfig | undefined {
  return runningHere(home) ?? ownerPairing(home);
}

/** What to do on a machine whose only pairing with `url` is an agent's. */
export function notOwnerAdvice(url: string): string {
  return `This machine is paired with ${url} as an agent, so it can't act as you. Pair it as owner with \`your-attention pair ${url} --role owner\`, which keeps the agent pairing. Or open the inbox on your phone from the phone button of a page that is signed in.`;
}

export type Transport = 'auto' | 'sse' | 'ws' | 'poll';

export class Client {
  /** The link in use. */
  url: string;
  /** Every link to the same inbox, tried in order. */
  urls: string[];
  private token: string;
  private inboxId: string | undefined;
  /** The id the config this client was built from named, if any. `inboxId` may be learned later from a link, so this
   * one alone says which inbox the client began with, and `follow` compares against it. */
  private readonly pairedId: string | undefined;
  /** Counts the times `follow` moved this client. A call or a stream attempt that began before a move does not write
   * its old link back into `url` when it ends. */
  private urlEpoch = 0;
  /** Answers already handed to the agent, so one that arrives over two links counts once. */
  private readonly seen = new Set<string>();
  /** This process, the same across reconnects, so the inbox sends a restarted agent the answers its earlier process never read. */
  readonly instance = crypto.randomUUID();
  /** The newest guidance version each agent of this process has seen, from a hello or a guidance event. */
  private readonly guidanceSeen = new Map<string, number>();
  /** The newest version a hello named, which decides whether a later hello needs a fetch. A queued update changes it
   * without reaching `guidanceSeen`, because the message that carries it has not arrived yet. */
  private readonly helloSeen = new Map<string, number>();
  /** What the inbox checks itself, from GET /v1/info. An inbox from before the field checks everything. */
  private inboxChecks: Promise<{ diagrams: boolean; body: boolean }> | undefined;

  /** The deadline every request without its own signal takes. */
  private readonly deadlineMs: number | undefined;
  /** Every request goes through it, so a sealed inbox that locked opens with the key and the request goes again. */
  private opener: InboxOpener;
  /** The series this session belongs to, which its posts and its streams name. */
  readonly series: string | undefined;

  /**
   * Move this client to the inbox a config names, for a session that outlives an address change: the inbox rewrites
   * `server.json` with the address it serves now, and a running stream or tool call reads this client's links at each
   * attempt. A config that names the same address and token changes nothing, and answers false, and so does one that
   * names another inbox: a pairing's id and `server.json`'s absence of one must agree with what this client began with,
   * so an address change never carries a session to a second inbox.
   */
  follow(config: ClientConfig): boolean {
    if (config.id !== this.pairedId) return false;
    const urls = [config.url, ...(config.urls ?? [])].map((u) => u.replace(/\/$/, ''));
    // A key that appears after the session began, as a pairing writes it, is a move too: the opener held no key.
    if (config.token === this.token && urls.join(',') === this.urls.join(',') && (config.key === undefined || this.opener.hasKey)) return false;
    // The opener signs in with this client's token and key, so a move that changes either rebuilds it: otherwise the
    // next lock would open the inbox with the token or no key it had before.
    if (config.token !== this.token || config.key !== undefined) this.opener = this.opener.withToken(config.token, config.key ?? undefined);
    this.token = config.token;
    this.urls = urls;
    this.url = urls[0] ?? '';
    this.urlEpoch++;
    return true;
  }

  constructor(config: ClientConfig) {
    this.urls = [config.url, ...(config.urls ?? [])].map((u) => u.replace(/\/$/, ''));
    this.url = this.urls[0] ?? '';
    this.token = config.token;
    this.inboxId = config.id;
    this.pairedId = config.id;
    this.deadlineMs = config.deadlineMs;
    this.opener = new InboxOpener(config.token, config.key);
    this.series = config.series ?? seriesFromEnv();
  }

  /** Check that a link leads to the same inbox as the first link. A link to another inbox is skipped,
   * and so is every other link while the client does not know which inbox the first one leads to. */
  private async sameInbox(url: string, signal?: AbortSignal): Promise<boolean> {
    const idOf = async (u: string): Promise<string | undefined> =>
      ((await (await fetch(`${u}/v1/info`, { signal: signal ?? AbortSignal.timeout(5000) })).json()) as { id?: string }).id;
    if (!this.inboxId) {
      try { this.inboxId = await idOf(this.urls[0] ?? url); } catch { /* the first link is down */ }
    }
    if (url === this.urls[0]) return true;
    if (!this.inboxId) return false;
    return (await idOf(url)) === this.inboxId;
  }

  /** One call to the inbox. `signal` is the deadline a caller that cannot wait sets, such as the two seconds a report
   * allows a row: without one, the call waits as long as the inbox takes. */
  private async call<T>(method: string, route: string, body?: unknown, opts: { signal?: AbortSignal } = {}): Promise<T> {
    // A caller that sets no deadline still gets the client's, so a link that accepts and never answers cannot hold it.
    const signal = opts.signal ?? (this.deadlineMs === undefined ? undefined : AbortSignal.timeout(this.deadlineMs));
    // The same message id on every try, so the inbox applies the message once whichever link brings it.
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' };
    if (method !== 'GET') headers['x-message-id'] = crypto.randomUUID();
    let lastError: unknown;
    const epoch = this.urlEpoch;
    for (const url of [this.url, ...this.urls.filter((u) => u !== this.url)]) {
      let res: Response;
      try {
        if (url !== this.url && !(await this.sameInbox(url, signal))) continue;
        res = await this.opener.fetch(url, route, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), ...(signal ? { signal } : {}) });
      } catch (e) {
        // A lock the key cannot open is the same on every link to this inbox, so the caller hears it now.
        if (isKeyError(e)) throw e;
        lastError = e;
        continue;
      }
      if (epoch === this.urlEpoch) this.url = url;
      const data = (await res.json().catch(() => ({}))) as T & { error?: string };
      if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${data.error ?? ''}`.trim());
      return data;
    }
    // A caller that set a deadline hears the failure itself, so it can say what stopped the call. A caller without one
    // hears about the links, since a retry on another link is the question it asked.
    if (signal?.aborted) throw lastError;
    throw new Error(`${method} ${route}: no link answered (${(lastError as Error)?.message ?? 'none tried'})`);
  }

  /** True the first time a notice reaches this process, false for a copy from another link or a replay. The inbox sends
   * a notice of a change of hands, and a card the person sent, to each connection until the session acknowledges it, so
   * a reconnect may bring it twice. A triage pushback is one judgement of one record, so its notice is keyed to that
   * record: a re-notification that arrives after the card reached a newer version is the same judgement, not a new one. */
  private fresh(ev: AgentEvent): boolean {
    const key = ev.type === 'answer'
      ? `${ev.card.id}:${ev.answer.savedAt}:${ev.answer.forcedAt ?? 0}`
      : ev.type === 'card' ? sentKey(ev)
        : ev.type === 'reassigned' ? noticeKey(ev)
          : ev.type === 'handed-over' || ev.type === 'forwarded' ? departureKey(ev)
            : ev.type === 'returned' || ev.type === 'advice' ? pushbackNoticeKey(ev)
            : undefined;
    if (key === undefined) return true;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  /** The bytes of a file on a card this client posted, such as an image the person pasted into an answer. */
  async attachment(id: string): Promise<Uint8Array<ArrayBuffer>> {
    let lastError: unknown;
    const epoch = this.urlEpoch;
    for (const url of [this.url, ...this.urls.filter((u) => u !== this.url)]) {
      try {
        if (url !== this.url && !(await this.sameInbox(url))) continue;
        const res = await this.opener.fetch(url, `/v1/attachments/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${this.token}` } });
        if (!res.ok) throw new Error(`GET /v1/attachments/${id}: ${res.status}`);
        this.url = url;
        return new Uint8Array(await res.arrayBuffer());
      } catch (e) {
        if (isKeyError(e)) throw e;
        lastError = e;
      }
    }
    throw new Error(`no link answered (${(lastError as Error)?.message ?? 'none tried'})`);
  }

  /** The posted card. A revision the person won't see carries `warning`, `inheritedTags` names the keys the card
   * took from the agent's default tags, and `openCards` lists the agent's other open cards. */
  /** Post a card. The reply carries `fields`, the IDs of its forms, fields and options at the version saved. */
  async post(card: NewCard): Promise<Card & { warning?: string; inheritedTags?: string[]; openCards?: OpenCards; fields: FieldId[] }> {
    // A data: payload is left out of the preview, which only needs the names, and an entry that is no object spreads to
    // nothing here so the inbox refuses it in its own words rather than this line throwing.
    const attachments = Array.isArray(card.attachments) ? card.attachments.map((a) => ({ ...a, src: typeof a?.src === 'string' ? a.src.replace(/^(data:[^,]*,).*$/s, '$1') : a?.src })) : card.attachments;
    await this.checkFirst('POST /v1/cards', { card: { ...card, attachments } });
    // A card of a recurring job's run names its series, so the next run takes it once this run has gone.
    const body = this.series && card.series === undefined ? { ...card, series: this.series } : card;
    const posted = await this.call<Card & { warning?: string; inheritedTags?: string[]; openCards?: OpenCards }>('POST', '/v1/cards', body);
    return { ...posted, fields: cardFields(posted) };
  }

  /** The candidates the inbox's secret sources offer for a query: metadata, never a value. */
  secretLookup(query: SecretQuery): Promise<{ candidates: Candidate[]; sources: SourceInfo[] }> {
    return this.call('POST', '/v1/secrets/lookup', query);
  }

  /** The secrets an agent holds, as metadata and never a value. The owner sees every agent's; an agent token names its
   * agent. An ended record stays a week, with the reason and when. */
  secrets(agent?: string): Promise<{ secrets: SecretInfo[] }> {
    return this.call('GET', `/v1/secrets${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`);
  }

  /** One secret. `sealed` comes only to the session that received it; `session` says whether this token is that one. */
  secret(id: string, agent?: string): Promise<{ secret: SecretInfo; sealed?: Sealed; session: boolean }> {
    return this.call('GET', `/v1/secrets/${encodeURIComponent(id)}${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`);
  }

  /** Ask the source of a live, source-backed secret to seal it again to `publicKey`. The value never passes through the
   * inbox in the clear, and a revoke that lands while the source works stops the answer. */
  openSecret(id: string, agent: string, publicKey: JsonWebKey): Promise<{ secret: SecretInfo; sealed: Sealed }> {
    return this.call('POST', `/v1/secrets/${encodeURIComponent(id)}/open`, { agent, publicKey });
  }

  /** Change when a secret ends. An agent may only shorten one of its own. */
  expireSecret(id: string, expiresAt: number, agent?: string): Promise<{ secret: SecretInfo }> {
    return this.call('PATCH', `/v1/secrets/${encodeURIComponent(id)}`, { expiresAt, agent });
  }

  /** Forget a secret now: the person from the list, or the agent itself. */
  forgetSecret(id: string, agent?: string): Promise<{ secret: SecretInfo }> {
    return this.call('DELETE', `/v1/secrets/${encodeURIComponent(id)}${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`);
  }

  /** Redeem the ticket of an approved otp card for a code sealed to the card's public key. Only the session that
   * posted the card redeems it, once. */
  otpRedeem(ticket: string, agent: string): Promise<{ card: string; field: string; key: string; purpose: string; sealed: Sealed; issuedAt: number; expiresAt: number }> {
    return this.call('POST', '/v1/otp/redeem', { ticket, agent });
  }

  /** What the inbox says about itself, from GET /v1/info, which needs no token. */
  info(): Promise<InboxInfo> {
    return this.call('GET', '/v1/info');
  }

  /** Which inbox answers at the first link, from GET /v1/info. */
  async inboxKind(): Promise<InboxKind> {
    return inboxKindOf(await this.info());
  }

  /** The one-time code keys of the inbox, which inbox holds them, and how. The owner only. */
  otpKeys(): Promise<{ mode: 'file' | 'sealed'; holder: string; keys: OtpKeyInfo[] }> {
    return this.call('GET', '/v1/otp/keys');
  }

  /** Enroll a key with the current code of the person's authenticator. Either inbox checks the code; a hosted one
   * receives the key under the opening secret the client sends as `kek`, and keeps only ciphertext. The owner only. */
  otpEnroll(label: string, input: { key?: string; code?: string; allow?: string[]; kek?: string }): Promise<OtpKeyInfo> {
    return this.call('PUT', `/v1/otp/keys/${encodeURIComponent(label)}`, input);
  }

  /** Add or remove session ids from a key's allowlist. The owner only. */
  otpAllow(label: string, change: { add?: string[]; remove?: string[] }): Promise<OtpKeyInfo> {
    return this.call('PATCH', `/v1/otp/keys/${encodeURIComponent(label)}`, change);
  }

  otpRemove(label: string): Promise<{ ok: true }> {
    return this.call('DELETE', `/v1/otp/keys/${encodeURIComponent(label)}`);
  }

  /** The default tags this token keeps for one agent id: every card that agent posts inherits them. */
  defaultTags(agent: string): Promise<DefaultTags> {
    return this.call('GET', `/v1/tags?agent=${encodeURIComponent(agent)}`);
  }

  /** Set, merge, remove or clear the default tags this token keeps for one agent id. */
  setDefaultTags(agent: string, write: Omit<DefaultTagsWrite, 'agent'>): Promise<DefaultTags> {
    return this.call('PUT', '/v1/tags', { agent, ...write });
  }

  /** An inbox that does not check diagrams or bodies itself, such as the hosted one, takes them unchecked. So the client
   * reads what the inbox would store, after templates and widgets, and checks it as your own inbox would, before it sends the card.
   * It fails with the words of your own inbox. */
  private async checkFirst(route: string, req: { card?: NewCard; id?: string; edits?: { old: string; new: string }[]; field?: string | undefined; pullRequests?: PullRequest | PullRequest[] | null }): Promise<void> {
    this.inboxChecks ??= this.call<{ checks?: { diagrams: boolean; body: boolean } }>('GET', '/v1/info')
      .then((i) => i.checks ?? { diagrams: true, body: true }, (e: unknown) => { this.inboxChecks = undefined; throw e; });
    const checks = await this.inboxChecks;
    if (checks.diagrams && checks.body) return;
    const fields = await this.call<{ text?: string; recommendation?: string; body?: string; attachments?: ({ name: string; type: string } | string)[] }>('POST', '/v1/preview', req);
    try {
      // Mermaid loads on the first diagram, and the OpenUI parser on the first body.
      const diagrams = findDiagrams(fields);
      if (!checks.diagrams && diagrams.length) await checkDiagrams(diagrams, (await import('./adapters/mermaid.ts')).checkMermaid);
      // A reply the inbox did not shape as a list is read as no list, so the Image name check waits for one that it did.
      // An entry that names nothing is dropped, as the other lists this file reads drop what they cannot use.
      const attached = Array.isArray(fields.attachments)
        ? fields.attachments.flatMap((a) => (typeof a === 'string' ? [{ name: a, type: 'image/*' }] : a && typeof a.name === 'string' && typeof a.type === 'string' ? [{ name: a.name, type: a.type }] : []))
        : undefined;
      const problems = !checks.body && fields.body !== undefined ? (await import('./adapters/openui-body.ts')).bodyErrors(fields.body, attached) : [];
      if (problems.length) throw new InboxError(400, bodyProblemsMessage(problems));
    } catch (e) {
      if (e instanceof InboxError) throw new Error(`${route}: ${e.status} ${e.message}`);
      throw e;
    }
  }

  list(opts: SearchFilters = {}): Promise<{ results: { card: Card; state: CardState }[]; nextCursor?: string }> {
    return this.call('GET', `/v1/cards${filterParams(opts)}`);
  }
  get(id: string): Promise<{ card: Card; state: string; answer?: Answer; secrets?: SecretInfo[]; replaces?: CardReplace[]; start?: StartView }> { return this.call('GET', `/v1/cards/${encodeURIComponent(id)}`); }
  close(id: string, kind: CloseKind, outcome: string, ifUnanswered = false, agent?: string): Promise<Card> {
    // A caller that names its session lets the inbox refuse to close a card that changed hands away from it.
    return this.call('POST', `/v1/cards/${encodeURIComponent(id)}/close`, { kind, outcome, ifUnanswered, ...(agent === undefined ? {} : { agent }) });
  }
  /** Patch a card. The reply carries `fields`, the IDs of the new version, which differ from every earlier one's. `agent`
   * names the session that patches it, so the inbox refuses the id of another session's card, as it does on a close. */
  async patch(id: string, edits: { old: string; new: string }[], field?: string, pullRequests?: PullRequest | PullRequest[] | null, agent?: string): Promise<Card & { warning?: string; fields: FieldId[] }> {
    const route = `/v1/cards/${encodeURIComponent(id)}/patch`;
    await this.checkFirst(`POST ${route}`, { id, edits, field, pullRequests });
    const patched = await this.call<Card & { warning?: string }>('POST', route, { edits, field, pullRequests, ...(agent === undefined ? {} : { agent }) });
    return { ...patched, fields: cardFields(patched) };
  }
  status(id: string, status: string): Promise<Card> { return this.call('POST', `/v1/cards/${encodeURIComponent(id)}/status`, { status }); }
  /** Merge tags into a card already posted, and drop a key whose value is empty. */
  tag(id: string, tags: Record<string, string>): Promise<Card> { return this.call('POST', `/v1/cards/${encodeURIComponent(id)}/tags`, { tags }); }
  saveTemplate(name: string, source: string, feedback?: string, extra: { agent?: string } = {}): Promise<Template> { return this.call('POST', '/v1/templates', { name, source, feedback, ...extra }); }
  saveWidget(name: string, source: string, feedback?: string, extra: { when?: string; response?: string; agent?: string } = {}): Promise<Template> { return this.call('POST', '/v1/widgets', { name, source, feedback, ...extra }); }
  /** The card guidance: the editable text, the catalog of widgets an agent can place, and the tags in use. */
  /** Fetch the newest guidance and hand it to the agent as a `guidance` event, unless a newer one arrived meanwhile. */
  private async fetchGuidance(agent: string, onEvent: (ev: AgentEvent) => void | Promise<void>, after: number): Promise<void> {
    try {
      const g = await this.guidance();
      // A guidance event may have arrived while the fetch ran: hand over the fetched text only when it is newer still.
      if (g.version <= Math.max(after, this.guidanceSeen.get(agent) ?? 0)) return;
      this.guidanceSeen.set(agent, g.version);
      this.helloSeen.set(agent, Math.max(this.helloSeen.get(agent) ?? 0, g.version));
      await onEvent({ type: 'guidance', id: `hello-${g.version}`, guidance: { text: g.text, version: g.version, at: g.at } });
    } catch { /* the next hello tries again, and the agent can read the guidance with card_guidance */ }
  }

  guidance(agent?: string): Promise<CardGuidance> { return this.call('GET', `/v1/guidance${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`); }
  /** Propose new guidance as `agent`, which receives the person's answer and comment on the card. A list of edits
   * changes the passages it names; a string replaces every rule, sent under both names so an inbox from before
   * replace_all_with still reads it. `origin` is where the agent runs, which the card shows. */
  proposeGuidance(proposal: string | GuidanceEdit[], opts: { message: string; agent?: string; origin?: Origin }): Promise<Card> {
    return this.call('POST', '/v1/guidance', { ...(typeof proposal === 'string' ? { replace_all_with: proposal, text: proposal } : { edits: proposal }), ...opts });
  }
  /** The require-a-card rule resolved for one session, and the rule itself. */
  requireCard(agent: string): Promise<{ on: boolean; delays?: number[]; reminders: number; rule: { mode: string; agents?: string[]; delays?: number[]; reminders: number } }> {
    return this.call('GET', `/v1/settings/require-card?agent=${encodeURIComponent(agent)}`);
  }
  /** Turn the rule on or off for this session alone. Its own conduct, so no card asks the person. */
  setRequireCardForSelf(agent: string, on: boolean): Promise<{ mode: string; agents?: string[]; delays?: number[]; reminders: number }> {
    return this.call('POST', '/v1/settings/require-card', { scope: 'self', on, agent });
  }
  /** Propose the rule for every agent, as a card the person approves or rejects. */
  proposeRequireCard(input: { on: boolean; delays?: number[]; reminders?: number; agent: string; origin?: Origin }): Promise<Card> {
    return this.call('POST', '/v1/settings/require-card', { scope: 'all', ...input });
  }
  /** Tell the inbox whether triage was right to push back on this client's card. */
  triageFeedback(id: string, feedback: { verdict: FeedbackVerdict; comment?: string; findings?: FeedbackFinding[] }): Promise<Card> {
    return this.call('POST', `/v1/cards/${encodeURIComponent(id)}/triage-feedback`, feedback);
  }
  /** For the owner: every card triage pushed back on, with the agent's feedback and how the card ended. */
  async triageFeedbackRecords(filter?: SearchFilters['triageFeedback']): Promise<TriageFeedbackRecord[]> {
    const reply = await this.call<{ records?: TriageFeedbackRecord[] }>('GET', `/v1/triage-feedback${filter ? `?triage_feedback=${encodeURIComponent(filter)}` : ''}`);
    return Array.isArray(reply?.records) ? reply.records : [];
  }
  ack(id: string): Promise<Answer> { return this.call('POST', `/v1/cards/${encodeURIComponent(id)}/ack`, {}); }
  /** Tell the inbox the session showed a notice of a change of hands, so the inbox stops sending it. Call it only once
   * the notice reached the model: until then the inbox sends it again on each connection. `notice` is the name the
   * notice arrived under, since an inbox of an earlier release knows only its own names. */
  private ackHandoverNotice(ev: { card: { id: string }; at: number }, notice: string, release: () => void): Promise<Card> {
    // The move's time names which change of hands the session showed, so a late acknowledgment of an earlier move
    // never marks a later one read. An acknowledgment that fails leaves the notice unread in the inbox, which sends it
    // again on the next connection, so this process lets that copy through.
    return this.ackOrRelease<Card>(`/v1/cards/${encodeURIComponent(ev.card.id)}/ack`, { notice, at: ev.at }, release);
  }
  /** The card arrived to this session because its agent retired, or the person handed it over. */
  ackNotice(ev: Extract<AgentEvent, { type: 'reassigned' }>): Promise<Card> {
    return this.ackHandoverNotice(ev, 'reassigned', () => this.releaseNotice(ev));
  }
  /** Forget a notice this process handed on but could not get acknowledged, so the copy the inbox sends on the next
   * connection reaches the handler instead of being dropped as one already seen. */
  releaseNotice(ev: Extract<AgentEvent, { type: 'reassigned' }>): void { this.seen.delete(noticeKey(ev)); }
  /** Tell the inbox the session showed the model the notice of a triage return, so the inbox stops sending it. Call it
   * only once the notice reached the model: until then every connection of the agent carries it again. `at` is the return
   * the notice told of, which the event carries as its own `at`: the card's newest close is a later return when the card
   * was handed over and returned again, and naming that one clears another session's notice. A caller that holds the whole
   * event passes it, so a failed acknowledgment releases the copy this process dropped. */
  ackReturn(ev: { card: { id: string }; at: number }, notice?: ReturnNotice): Promise<Card> {
    return this.ackOrRelease<Card>(`/v1/cards/${encodeURIComponent(ev.card.id)}/ack`, { notice: 'returned', at: ev.at }, () => {
      const key = notice ?? ev;
      if ('reason' in key) this.seen.delete(pushbackNoticeKey(key));
    });
  }
  /** Forget the return this process handed on but could not get acknowledged, so the copy the inbox sends on the next
   * connection reaches the handler instead of being dropped as one already seen. */
  releaseReturn(ev: ReturnNotice): void {
    if ('reason' in ev) this.seen.delete(pushbackNoticeKey(ev));
  }
  /** The person handed this session's card over to another agent, so the answer goes elsewhere from now on. */
  ackDeparture(ev: Departure): Promise<Card> {
    return this.ackHandoverNotice(ev, ev.type, () => this.releaseDeparture(ev));
  }
  releaseDeparture(ev: Departure): void { this.seen.delete(departureKey(ev)); }
  /** The person hands a card to another agent, which takes the card and its answer. */
  handOver(id: string, agent: string, note?: string): Promise<Card> {
    return this.handTo('hand-over', id, agent, note);
  }
  /** The person forwards a copy of a card to another agent, with the note they write. The card stays where it is, so
   * this session keeps its answer: the copy is a card of the person's, and it arrives as one. */
  forward(id: string, agent: string, note?: string): Promise<SentCard> {
    return this.handTo('forward', id, agent, note);
  }
  /** The two actions a person has on someone else's card, which post one body to a route of their own. A hand-over
   * answers the card it moved, and a forward the record of the copy it sent. */
  private handTo<T>(action: 'forward' | 'hand-over', id: string, agent: string, note?: string): Promise<T> {
    return this.call('POST', `/v1/cards/${encodeURIComponent(id)}/${action}`, { to: agent, ...(note ? { note } : {}) });
  }
  /** Tell the inbox the session has the card the person sent it, so the inbox stops sending it. Call it only once the
   * card reached the model: until then the inbox sends it again on each connection. */
  ackSent(ev: Extract<AgentEvent, { type: 'card' }>): Promise<SentCard> {
    // An acknowledgment that fails leaves the card unread in the inbox, which sends it again on the next connection, so
    // this process lets that copy through.
    return this.ackOrRelease<SentCard>(`/v1/send/${encodeURIComponent(ev.id)}/ack`, { agent: ev.card.agent }, () => this.releaseSent(ev));
  }
  /** Send an acknowledgment, and on a failure let the inbox's next copy of the event through before passing the error on. */
  private ackOrRelease<T>(route: string, body: unknown, release: () => void): Promise<T> {
    return this.call<T>('POST', route, body).catch((e: unknown) => {
      release();
      throw e;
    });
  }
  /** Forget a sent card this process handed on but could not get acknowledged, so the inbox's next copy reaches the handler. */
  releaseSent(ev: Extract<AgentEvent, { type: 'card' }>): void { this.seen.delete(sentKey(ev)); }
  claim(id: string, agent: string): Promise<Card> { return this.call('POST', `/v1/cards/${encodeURIComponent(id)}/claim`, { agent }); }
  /** Cards that match the words and the filters. An empty query, or `*`, lists by the filters alone, and a
   * `nextCursor` reads the page after this one. */
  search(q: string, opts: SearchFilters = {}): Promise<SearchPage> {
    return this.call('GET', `/v1/search${filterParams({ q, ...opts })}`);
  }
  deadLetters(): Promise<{ card: Card; answer: Answer }[]> { return this.call('GET', '/v1/dead-letters'); }
  /** The answers this client has not acknowledged, with their card ids. Every field is checked: an address that answers
   * with JSON of its own can leave `cards` out, and a caller that trusts it reads `.length` of nothing. `opts.signal` is
   * the deadline a caller that cannot wait sets, such as the two seconds a report allows its row. */
  async unread(agent?: string, opts: { signal?: AbortSignal } = {}): Promise<{ unread: number; cards: string[] }> {
    const reply = await this.call<{ unread?: unknown; cards?: unknown }>('GET', `/v1/unread${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`, undefined, opts);
    const cards = Array.isArray(reply?.cards) ? reply.cards.filter((c): c is string => typeof c === 'string') : [];
    const unread = typeof reply?.unread === 'number' && Number.isFinite(reply.unread) ? reply.unread : cards.length;
    return { unread, cards };
  }
  /** Ask the inbox to send the answers to this agent's cards to a webhook. The owner approves it on a system card, and the
   * secret that signs each call comes back here once. */
  subscribe(agent: string, webhook: { url: string; headers?: Record<string, string> }, origin?: Origin): Promise<{ subscription: PublicSubscription; card: Card; secret: string }> {
    return this.call('POST', '/v1/cards', { agent, kind: 'system', title: `Send the answers for ${agent} to a webhook`, ...(origin ? { origin } : {}), system: { type: 'subscribe', webhook, events: ['answer'] } });
  }
  unsubscribe(agent: string): Promise<{ removed: number }> {
    return this.call('POST', '/v1/cards', { agent, kind: 'system', title: `Stop sending the answers for ${agent} to a webhook`, system: { type: 'unsubscribe' } });
  }
  subscriptions(): Promise<PublicSubscription[]> { return this.call('GET', '/v1/subscriptions'); }

  /** Receive answers for one agent until `signal` aborts. Reconnects after a drop, over the next link when one fails.
   * `auto`, the default, uses a WebSocket and falls back to server-sent events on a link that cannot carry one.
   * `poll` long-polls, for clients that cannot keep a connection. `deliverOff` opens a consultation, which never takes
   * an answer, and it is on when the process runs with YOUR_ATTENTION_DELIVER=off. `channelOff` tells the inbox that this session
   * discards channel notifications, so the person sees why an answer does not arrive. `origin` says where the session
   * runs, so the inbox labels it on a card before it posts one. An origin given as a function is read again every
   * `originEveryMs`, 20 seconds unless set, and a change, such as a renamed session, reaches the inbox without a
   * reconnect: an origin frame over the socket, the address of the next long-poll, or a new event stream. */
  async stream(agent: string, onEvent: (ev: AgentEvent) => void | Promise<void>, signal: AbortSignal, transport: Transport = 'auto', opts: { channelOff?: boolean; deliverOff?: boolean; origin?: Origin | (() => Origin | undefined); originEveryMs?: number } = {}): Promise<void> {
    const deliverOff = opts.deliverOff ?? deliverOffFromEnv();
    const originNow = (): Origin | undefined => {
      if (typeof opts.origin !== 'function') return opts.origin;
      try { return opts.origin(); } catch { return reported; }
    };
    /** The origin the inbox has, or gets with the next connection. */
    let reported: Origin | undefined;
    reported = originNow();
    // The origin rides in the address, the one place every transport carries at connect: a browser socket sends no
    // headers, and the event stream and the long-poll have no frame for it.
    const params = (): string => `${opts.channelOff ? '&channel=off' : ''}${deliverOff ? '&deliver=off' : ''}${this.series ? `&series=${encodeURIComponent(this.series)}` : ''}${reported ? `&origin=${encodeURIComponent(JSON.stringify(reported))}` : ''}`;
    /** What the open transport does with a changed origin. With none open, the next connection carries it. */
    let onOrigin: ((o: Origin) => void) | undefined;
    const watch = typeof opts.origin === 'function'
      ? setInterval(() => {
        const o = originNow();
        // Only a change goes out, so an unchanged name costs the inbox nothing.
        if (!o || JSON.stringify(o) === JSON.stringify(reported)) return;
        reported = o;
        onOrigin?.(o);
      }, opts.originEveryMs ?? 20_000)
      : undefined;
    // The watch must not keep a process alive that has nothing else to do.
    watch?.unref?.();
    let link = 0;
    const noSocket = new Set<string>();
    // A link that answered 410 for its event stream serves events over its socket only. Asking it again every
    // second is what woke a hosted inbox's Durable Object ~35 times a second, so it is never asked again.
    const noStream = new Set<string>();
    const deliver = async (ev: AgentEvent): Promise<void> => {
      if (!this.fresh(ev)) return;
      // Record a guidance version before the handler runs, so a fetch that a hello started never hands over older text.
      if (ev.type === 'guidance') {
        this.guidanceSeen.set(agent, Math.max(this.guidanceSeen.get(agent) ?? 0, ev.guidance.version));
        this.helloSeen.set(agent, Math.max(this.helloSeen.get(agent) ?? 0, ev.guidance.version));
      }
      // Guidance that rode with a message is shown once per version: a message sent again before it was acknowledged
      // carries the same version, and the session has it already.
      if (ev.type !== 'hello' && ev.type !== 'guidance' && 'guidance' in ev && ev.guidance) {
        const g = ev.guidance;
        if (g.version <= (this.guidanceSeen.get(agent) ?? 0)) ev = { ...ev, guidance: undefined } as AgentEvent;
        else { this.guidanceSeen.set(agent, g.version); this.helloSeen.set(agent, Math.max(this.helloSeen.get(agent) ?? 0, g.version)); }
      }
      await onEvent(ev);
      // The inbox sends guidance events only to agents online at the approval, and only for an update the person asked
      // to wake sessions for. A hello on a reconnect carries, in `guidance`, the version of the newest approval that asked
      // to wake this agent, so a session that was away for it fetches it here. Any other update waits for the next message.
      if (ev.type !== 'hello') return;
      const version = ev.guidance;
      // An inbox of 0.2.13 or 0.2.14 puts the newest version in `guidance` and says here whether it wakes. An earlier one
      // names no `guidanceWake`, and its update always wakes.
      const wake = ev.guidanceWake ?? true;
      const known = this.helloSeen.get(agent);
      // The first hello of this process sets the version it starts from.
      if (known === undefined) { this.helloSeen.set(agent, Math.max(version, ev.guidanceNewest ?? 0)); return; }
      if (version <= known) return;
      // The next message carries it.
      if (!wake) { this.helloSeen.set(agent, version); return; }
      await this.fetchGuidance(agent, onEvent, known);
    };
    // A retry after a failure waits longer each time, so an inbox that is down, or that refuses a transport,
    // is not woken once a second forever. A transport that ran to its end resets the count.
    let failures = 0;
    // A refusal that no attempt clears, such as a route this build will never serve, must not retry for ever: after
    // this many in a row the stream gives up, says so, and the inbox marks the session's channel lost.
    let refusals = 0;
    // A test can lower this, as it lowers the channel's retry window, so the bounded case does not spend a minute of
    // backoff proving a count.
    const REFUSALS_BEFORE_LOST = Math.max(1, Number(process.env['YOUR_ATTENTION_STREAM_REFUSALS']) || 8);
    const backoff = (): number => {
      const base = Math.min(30_000, 1000 * 2 ** Math.min(Math.max(failures, 1) - 1, 5));
      return Math.round(base * (0.8 + Math.random() * 0.4));
    };
    try {
      while (!signal.aborted) {
        const epoch = this.urlEpoch;
        const url = this.urls[link % this.urls.length] ?? this.url;
        let wait = 1000;
        try {
          if (this.urls.length > 1 && !(await this.sameInbox(url))) throw new Error('another inbox');
          if (epoch === this.urlEpoch) this.url = url;
          // The event stream is a fallback for a link whose socket does not open, and only until it refuses.
          const overStream = transport === 'sse' || (transport === 'auto' && noSocket.has(url) && !noStream.has(url));
          let ran = true;
          if (transport === 'poll') await this.overPoll(url, agent, deliver, signal, params);
          else if (overStream) {
            // An event stream has no frame for the client to send, so a new origin opens a new stream that carries it.
            const restart = new AbortController();
            const both = AbortSignal.any([signal, restart.signal]);
            onOrigin = () => restart.abort();
            try {
              await this.overSse(url, agent, deliver, both, params());
            } catch (e) {
              if (!restart.signal.aborted || signal.aborted) throw e;
            } finally {
              onOrigin = undefined;
            }
            if (restart.signal.aborted && !signal.aborted) wait = 0;
          } else {
            // A rename between building the address and the socket opening moved `reported` past what the address
          // carries, so the socket sends it as soon as it opens.
          const carried = reported;
          const opened = await this.overSocket(url, agent, deliver, signal, params(), (send) => {
            onOrigin = send;
            if (send && reported && JSON.stringify(reported) !== JSON.stringify(carried)) send(reported);
          });
            onOrigin = undefined;
            // A socket that never opened on a link that answers means the link cannot carry one. A link that does not answer is down: retry it.
            if (!opened && transport === 'auto') {
              if (!(await this.answers(url))) throw new Error('the link is down');
              noSocket.add(url);
              ran = false;
              // Try the stream once when the link has not refused it; otherwise wait before the next socket.
              wait = noStream.has(url) ? (failures++, backoff()) : 0;
            }
          }
          if (ran) { failures = 0; refusals = 0; }
        } catch (e) {
          if (signal.aborted) return;
          const status = (e as { status?: number }).status;
          if (e instanceof KeyRefused) {
            // A key the inbox refuses stays refused, as a token does.
            throw e;
          } else if (e instanceof KeyMissing || e instanceof StillLocked) {
            // A lock is no refusal of this session: the stream waits, and connects once the inbox is open.
            failures++;
            wait = backoff();
          } else if (status === 410) {
            // The inbox serves events over its socket only, as a hosted inbox does. An explicit transport asked for
            // a stream that this link will never serve, so it reports instead of retrying.
            if (transport !== 'auto') throw e;
            noStream.add(url);
            failures++;
            wait = backoff();
          } else if (status === 401 || status === 403) {
            // A token the inbox refuses stays refused whatever this process does, so the stream ends here and the
            // session hears why. Everything else this loop meets is one a later attempt can clear.
            throw new TokenRefused(agent, status);
          } else {
            // A 404 or a 503 is an inbox being upgraded, or a route the build on the other end lacks. The first clears
            // on a later attempt and the second does not, so the stream keeps trying and says when it has tried enough.
            // Only an answer the inbox gave is a refusal. A link that never answered, or a network that is down, is a
            // different failure: a run of those must not add up to a lost channel that the person then reads.
            if (status !== undefined) {
              refusals++;
              if (refusals >= REFUSALS_BEFORE_LOST) {
                const why = `the inbox refused this session's stream ${refusals} times (HTTP ${status})`;
                await this.reportLost(agent, why).catch(() => {});
                throw new StreamLost(agent, why);
              }
            }
            link++;
            failures++;
            wait = backoff();
          }
        }
        if (wait === 0) continue;
        if (!signal.aborted) await new Promise((r) => setTimeout(r, wait));
      }
    } finally {
      // A stream that ends by a refusal returns without an abort, and the watch must end with it.
      clearInterval(watch);
    }
  }

  /** Tell the inbox that this session's channel stopped, so the person reads a lost channel and not an agent that is
   * away. Best effort: the inbox may be the thing that cannot answer. */
  private async reportLost(agent: string, why: string): Promise<void> {
    await this.opener.fetch(this.url, `/v1/agents/${encodeURIComponent(agent)}/lost`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ why }),
      signal: AbortSignal.timeout(5000),
    });
  }

  private async answers(url: string): Promise<boolean> {
    try { return (await fetch(`${url}/v1/info`, { signal: AbortSignal.timeout(5000) })).ok; } catch { return false; }
  }

  private async overSse(url: string, agent: string, deliver: (ev: AgentEvent) => Promise<void>, signal: AbortSignal, params: string): Promise<void> {
    const res = await this.opener.fetch(url, `/v1/stream?agent=${encodeURIComponent(agent)}&instance=${this.instance}${params}`, {
      headers: { authorization: `Bearer ${this.token}`, accept: 'text/event-stream' },
      signal,
    });
    if (!res.ok || !res.body) throw new TransportRefused('stream', res.status);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let end: number;
      while ((end = buf.indexOf('\n\n')) >= 0) {
        const data = buf.slice(0, end).split('\n').find((l) => l.startsWith('data: '));
        buf = buf.slice(end + 2);
        if (!data) continue;
        const ev = JSON.parse(data.slice(6)) as AgentEvent | { type: 'beat' };
        if (ev.type !== 'beat') await deliver(ev);
      }
    }
  }

  /** Resolves when the socket closes: true if it opened first, false if it never did. It rejects with `KeyRefused` when a
   * locked frame meets a key the inbox refuses. `setOrigin` receives the function that sends a new origin over the open
   * socket. */
  private async overSocket(url: string, agent: string, deliver: (ev: AgentEvent) => Promise<void>, signal: AbortSignal, params: string, setOrigin: (send: ((o: Origin) => void) | undefined) => void = () => {}): Promise<boolean> {
    // The upgrade to a locked inbox gets 428 and never opens, so a locked inbox opens first. Without the key the stream
    // waits, since the page may open the inbox meanwhile. The event stream and the long-poll go through the opener,
    // which opens the inbox on their 428.
    if ((await this.opener.openIfLocked(url, signal)) === 'needs-key') throw new KeyMissing();
    // An abort during that read has fired already, so its listener below would never run: stop before the socket.
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      let opened = false;
      let refused: KeyRefused | undefined;
      // A sealed inbox that locked keeps the socket and answers a message with a locked frame, so the client keeps the
      // last message it sent, opens the inbox on the frame, and sends that message again. A frame of the server's that
      // follows shows the message went through. Origins only replace each other, so sending the latest one twice is
      // harmless.
      let last: string | undefined;
      const sendKept = (text: string): void => { last = text; ws.send(text); };
      const ws = new WebSocket(`${url.replace(/^http/, 'ws')}/v1/ws?agent=${encodeURIComponent(agent)}&instance=${this.instance}${params}`);
      // An abort ends the stream now: a socket close waits for the far end's answer, and an idle inbox may not send
      // one for as long as the process lives, which would leave a stopped client unable to exit.
      const stop = (): void => { ws.close(); done(); };
      signal.addEventListener('abort', stop, { once: true });
      // The global WebSocket cannot send headers, so the token goes in the first frame.
      // The client pings every 20 seconds. A Durable Object answers without waking, and closes a socket that stops.
      let beat: ReturnType<typeof setInterval> | undefined;
      ws.addEventListener('open', () => {
        opened = true;
        sendKept(JSON.stringify({ type: 'auth', token: this.token }));
        beat = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}'); }, 20_000);
        setOrigin((origin) => { if (ws.readyState === WebSocket.OPEN) sendKept(JSON.stringify({ type: 'origin', origin })); });
      });
      ws.addEventListener('message', (m) => {
        let ev: { type?: string } | null;
        try { ev = JSON.parse(String(m.data)) as { type?: string } | null; } catch { return ws.close(); }
        if (ev?.type === 'locked') {
          // The inbox locked and could not take the last message, or holds content it cannot read: open it, then send
          // that message again. Without the key the socket waits, since the page may open the inbox meanwhile.
          const again = last;
          this.opener.open(url, signal).then(() => {
            if (again !== undefined && ws.readyState === WebSocket.OPEN) ws.send(again);
          }, (e: unknown) => {
            if (e instanceof KeyRefused) { refused = e; ws.close(); }
          });
          return;
        }
        // The last message stays until a newer one replaces it, rather than ending with any frame. Auth and origin do
        // the same thing when they arrive twice, so a message sent again after a later lock is harmless, while a frame
        // between the message and the locked frame would otherwise lose it.
        // A beat only says the stream is alive, as it does over the event stream and the long-poll, so it never reaches
        // the caller as an agent event.
        if (ev && typeof ev === 'object' && ev.type !== 'pong' && ev.type !== 'error' && ev.type !== 'beat') deliver(ev as AgentEvent).catch(() => ws.close());
      });
      let ended = false;
      const done = (): void => {
        if (ended) return;
        ended = true;
        if (beat !== undefined) clearInterval(beat);
        setOrigin(undefined);
        signal.removeEventListener('abort', stop);
        ws.close();
        if (refused) reject(refused);
        else resolve(opened);
      };
      ws.addEventListener('close', done);
      // A socket that fails to connect fires error and may never fire close.
      ws.addEventListener('error', done);
    });
  }

  /** Each request reads `params` again, so a changed origin rides on the next one. */
  private async overPoll(url: string, agent: string, deliver: (ev: AgentEvent) => Promise<void>, signal: AbortSignal, params: () => string): Promise<void> {
    while (!signal.aborted) {
      const res = await this.opener.fetch(url, `/v1/poll?agent=${encodeURIComponent(agent)}&instance=${this.instance}${params()}&wait=25`, { headers: { authorization: `Bearer ${this.token}` }, signal });
      if (!res.ok) throw new TransportRefused('poll', res.status);
      for (const ev of ((await res.json()) as { events: AgentEvent[] }).events) await deliver(ev);
    }
  }
}

/** The key of a card the person sent: its id, which the inbox gives each sent card once. */
function sentKey(ev: Extract<AgentEvent, { type: 'card' }>): string {
  return `sent:${ev.id}`;
}

/** The key that tells one change of hands from another: the card and the time of its last move. */
function noticeKey(ev: Extract<AgentEvent, { type: 'reassigned' }>): string {
  return `reassigned:${ev.card.id}:${ev.at}`;
}

/** The notice that says this session's card changed hands: the name this release gives it, and the one an inbox of an
 * earlier release still sends. */
export type Departure = Extract<AgentEvent, { type: 'handed-over' | 'forwarded' }>;
/** A triage return as a caller names it: the card and the moment of the return, or the whole event, which carries that
 * moment as its own `at`. */
export type ReturnNotice = { card: { id: string }; at: number } | Extract<AgentEvent, { type: 'returned' }>;

/** The key that tells one hand-over away from this session from another: the card and the time the person moved it. The
 * name the notice arrived under is no part of it, so a copy replayed under the other name is still one notice. */
function departureKey(ev: Departure): string {
  return `handed-over:${ev.card.id}:${ev.at}`;
}

/** The key that tells one triage pushback from another: the card and the record the inbox wrote, never the card's
 * version, since a card that moved on still carries the same judgement and one version can hold several of them. A
 * return the page or an extension on card.changed made appends no record, and every copy of that one send carries the
 * same event id. */
function pushbackNoticeKey(ev: { card: { id: string }; pushback?: string; id?: string }): string {
  return `pushback:${ev.card.id}:${ev.pushback ?? ev.id}`;
}

/** The address parameters of a search or a cards listing, by the filter each one carries. `format=page` tells the
 * inbox this client reads `{results, nextCursor?}`; without it the inbox answers the plain array older clients map over. */
function filterParams(opts: SearchFilters & { q?: string }): string {
  const p = new URLSearchParams();
  p.set('format', 'page');
  if (opts.q !== undefined) p.set('q', opts.q);
  if (opts.answered) p.set('answered', '1');
  if (opts.waiting) p.set('waiting', '1');
  if (opts.state) p.set('state', opts.state);
  for (const tag of opts.tags ?? []) p.append('tags', tag);
  if (opts.agent) p.set('agent', opts.agent);
  if (opts.since !== undefined) p.set('since', String(opts.since));
  if (opts.before !== undefined) p.set('before', String(opts.before));
  if (opts.links) p.set('links', opts.links);
  if (opts.triageFeedback) p.set('triage_feedback', opts.triageFeedback);
  if (opts.limit !== undefined) p.set('limit', String(opts.limit));
  if (opts.cursor) p.set('cursor', opts.cursor);
  const query = p.toString();
  return query ? `?${query}` : '';
}

/** A channel whose stream the inbox kept refusing, until the client gave up. No retry clears it, so the session stops
 * listening and hears why; the inbox marks its presence row as a lost channel for the person. */
class StreamLost extends Error {
  constructor(agent: string, why: string) {
    super(`${why}, so ${agent} stops listening until its session starts again`);
  }
}

/** A lock the key could not open: no key, a key of another inbox, or an inbox that locked again at once. */
function isKeyError(e: unknown): boolean {
  return e instanceof KeyMissing || e instanceof KeyRefused || e instanceof StillLocked;
}

/** A credential the inbox refused, which no retry clears: the session stops listening, and the message says why. */
class TokenRefused extends Error {
  readonly status: number;
  constructor(agent: string, status: number) {
    super(`the inbox refused this token for ${agent} (HTTP ${status}), so this session stops listening; pair again with a token this inbox minted`);
    this.status = status;
  }
}

/** A transport the inbox answered with an HTTP status instead of a stream, so the loop can tell permanent from transient. */
class TransportRefused extends Error {
  readonly status: number;
  constructor(name: string, status: number) {
    super(`${name}: ${status}`);
    this.status = status;
  }
}

/** Plain text for an answer, as an agent reads it. */
/** What an integration tells the agent about a card that triage or the inbox page sent back. */
export function describeReturned(ev: Extract<AgentEvent, { type: 'returned' }>): string {
  return `${describeReturnedAlone(ev)}${describeBundledGuidance(ev.guidance)}`;
}

function describeReturnedAlone(ev: Extract<AgentEvent, { type: 'returned' }>): string {
  const notice = `${ev.by ?? 'Triage'} sent back card ${ev.card.id} ("${ev.card.title}"): ${ev.reason} Revise it with card_patch or post a better card.`;
  // Only a triage extension's return takes feedback, so only its notice asks for it.
  return ev.extension ? `${notice} If this pushback was wrong, or right only in part, say so with card_triage_feedback, so the person can tune the gate. Answer triage there and never in the card: the person did not see this notice, so the card must stand on its own and say nothing of it.` : notice;
}

/** The guidance that rode with a message, as a paragraph to add to that message: the person approved it without asking
 * to wake anyone, so it arrives here, in the same message as what the agent needed to hear. */
export function describeBundledGuidance(g: Guidance | undefined): string {
  return g ? `\n\nThe person approved new card guidance, version ${g.version}. It comes with this message. Follow it from now on:\n${g.text}` : '';
}

/** What an integration tells the agent about advice that triage gave on a card it let through to the person. */
export function describeAdvice(ev: Extract<AgentEvent, { type: 'advice' }>): string {
  return `${describeAdviceAlone(ev)}${describeBundledGuidance(ev.guidance)}`;
}

function describeAdviceAlone(ev: Extract<AgentEvent, { type: 'advice' }>): string {
  // Advice comes only from a triage extension's pass, and the inbox records it as a pushback entry, so every advice
  // notice can take feedback. A return can come from the inbox page as well, which is why describeReturned checks.
  return `${ev.by ?? 'Triage'} let card ${ev.card.id} ("${ev.card.title}") through to the person, with advice for this card and the next ones: ${ev.advice} The card is with the person now, so revise it with card_patch only if the advice changes what the person needs to decide. If this advice was wrong, or right only in part, say so with card_triage_feedback, so the person can tune the gate. Answer triage there and never in the card: the person did not see this notice, so the card must stand on its own and say nothing of it.`;
}

/** What an integration tells the agent about a card the person sent it from the inbox page. It asks for no answer:
 * the agent replies with a card of its own, and the person finds it in the queue. An image the card carries is listed
 * with the address that answers while its ticket lasts, resolved against the inbox `base`. */
export function describeSentCard(ev: Extract<AgentEvent, { type: 'card' }>, base?: string): string {
  return `${describeSentCardAlone(ev, base)}${describeBundledGuidance(ev.guidance)}`;
}

function describeSentCardAlone(ev: Extract<AgentEvent, { type: 'card' }>, base?: string): string {
  const text = ev.card.text ? `:\n${ev.card.text}` : '.';
  const images = (ev.card.images ?? []).map((image) => {
    // A hosted inbox lives under its own path, so the card's root-relative path is resolved against the inbox's own
    // trailing slash: `new URL('/v1/...', base)` would drop `/i/<inbox>/` and address the worker's root instead.
    const url = image.url ? (base ? new URL(image.url.replace(/^\//, ''), `${base.replace(/\/$/, '')}/`).toString() : image.url) : '';
    const until = image.expiresAt ? new Date(image.expiresAt).toISOString() : '';
    return `- ${image.name ?? 'an image'}${url ? `: ${url}` : ''}${until ? ` (expires ${until})` : ''}`;
  });
  const appendix = images.length ? `\n\nThe address of each image answers until it expires:\n${images.join('\n')}` : '';
  // A copy the person forwarded names the card it carries and the address that opens it, so the session reads whose
  // question this is, without asking the person which card they meant. The card's own text already says what it is and
  // who keeps it, so this line adds the address and nothing it repeats.
  const original = ev.forwardOf
    ? `\n\nIt is a copy of card ${ev.forwardOf.id}.${base ? ` That card opens at ${new URL(`#card=${encodeURIComponent(ev.forwardOf.id)}`, `${base.replace(/\/$/, '')}/`).toString()}` : ''}`
    : '';
  // The answer the person sent with the copy reads as the agent that wrote the card reads it.
  const given = ev.answered
    ? `\n\nThe person answered it, and ${ev.answered.card.agent} received that answer:\n${describeAnswer(ev.answered.card, ev.answered.answer)}`
    : '';
  return `The person ${ev.forwardOf ? 'forwarded this session' : 'sent this session'} a card, ${ev.card.id}: "${ev.card.title}"${text}${appendix}${original}${given}\n\nReply with a card of your own if there is something to say, and carry on with what you were doing.`;
}

/** The one line a session hears when the inbox gives it a card whose agent retired, or one the person handed over. */
export function describeReassigned(ev: Extract<AgentEvent, { type: 'reassigned' }>): string {
  return `${describeReassignedAlone(ev)}${describeBundledGuidance(ev.guidance)}`;
}

function describeReassignedAlone(ev: Extract<AgentEvent, { type: 'reassigned' }>): string {
  if (ev.by === 'person') {
    // The note the person wrote with the hand-over rides on the move it belongs to, and this line carries it so the
    // agent reads what they wanted to say without asking for anything.
    const note = ev.card.reassignedFrom?.find((r) => r.at === ev.at)?.note;
    const said = note ? ` They left this note with it:\n${note}\n` : '';
    return `The person handed card ${ev.card.id} ("${ev.card.title}") from ${ev.from} over to this session, so its answer comes here now.${said} Read the card as theirs, answer it if it asks you something, and act on the answer as you would on the answer to your own card.`;
  }
  return `Card ${ev.card.id} ("${ev.card.title}") was reassigned to you because ${ev.why}: it was ${ev.from}'s, and you are its nearest living ancestor. The answer comes to this session now.`;
}

/** The one line a session hears when the person hands its card over to another agent, so it stops waiting for an answer
 * that goes elsewhere. A forward tells it nothing: the card it holds never moves, so a copy of it belongs to the person
 * and the session keeps its answer. */
export function describeHandedOver(ev: Departure): string {
  return `${describeHandedOverAlone(ev)}${describeBundledGuidance(ev.guidance)}`;
}

function describeHandedOverAlone(ev: Departure): string {
  return `The person handed card ${ev.card.id} ("${ev.card.title}") from this session over to ${ev.to}, so the answer goes there now. Stop waiting for it: do not patch or close the card, and post a new card, with follows: "${ev.card.id}", if its question needs you again.`;
}

/** How each close kind reads in a late answer's first line, said to the agent that closed the card. */
const LATE_CLOSE: Record<CloseKind, string> = {
  retracted: 'retracted it',
  'self-answered': 'answered it yourself',
  'answered-in-terminal': 'had it answered in the terminal',
  resolved: 'marked it no longer needed',
  expired: 'let it expire',
  returned: 'had it sent back by triage',
  dismissed: 'saw it dismissed',
  cleared: 'saw it cleared, because no session read the answer',
  forwarded: 'saw the person forward it to another agent, because no session read the answer',
};

/** How a line names the state of a card its agent still waits on. An answer the agent has not read comes first in its
 * line, because it is what the agent most needs to act on. */
const WAITING: Partial<Record<CardState, string>> = {
  answered: 'ANSWERED, unread',
  delivered: 'ANSWERED, unread',
  'in-triage': 'in triage',
  held: 'held by triage',
  orphaned: 'open',
  open: 'open',
};

/** The agent's other open cards, one line each, oldest first, after a blank line: what a card_post reply and an answer
 * event end with. An inbox from before the list sends none, and then this says nothing. */
export function describeOpenCards(open: OpenCards | undefined): string {
  if (!open) return '';
  if (open.total === 0) return '\n\nYou have no other open cards.';
  const lines = open.cards.map((c) => `- ${c.id} "${c.title}": ${WAITING[c.state] ?? c.state}, priority ${c.priority}, posted ${cardAge(open.at - c.createdAt)}`);
  const more = open.total - open.cards.length;
  const head = `You have ${open.total} other open card${open.total === 1 ? '' : 's'}, oldest first:`;
  return `\n\n${[head, ...lines, ...(more > 0 ? [`… and ${more} more`] : [])].join('\n')}`;
}


/** What a card_post or card_patch reply says about a card's IDs: one line per form, for the version just saved. */
export function describeCardFields(card: Card): string {
  const fields = cardFields(card);
  if (!fields.length) return '';
  return `\n\nIDs of version ${card.version}, which the answer repeats beside each value and the comment:\n${describeFields(fields)}`;
}

export function describeAnswer(card: Card, answer: Answer, imagePaths?: string[], capabilities: readonly Capability[] = CAPABILITIES): string {
  const lines: string[] = [];
  // Each value and the comment start with the ID of their field at the version the person answered. An answer to an
  // earlier version says so first, so the agent reads it against what that version asked.
  const ids = answerFields(card, answer);
  const byName = new Map(cardFields(cardAt(card, ids.version)).filter((f) => f.kind !== 'form' && f.kind !== 'option').map((f) => [f.name, f.id]));
  for (const f of ids.fields) byName.set(f.name, f.id);
  const tag = (name: string): string => { const id = byName.get(name); return id ? `[${id}] ` : ''; };
  if (ids.stale) {
    lines.push(`This answer is to version ${ids.stale.answered} of the card, and the card is now version ${ids.stale.current}, so its IDs are not the ones your last card_post or card_patch returned. Read it against what version ${ids.stale.answered} asked.`, '');
  }
  // A late answer says so first, with the agent's own close quoted, so the agent weighs it against what it did since.
  const late = answer.late;
  if (late) lines.push(`Late answer: you had already closed this card when the person sent this. You ${LATE_CLOSE[late.kind] ?? 'closed it'}, with the outcome "${late.outcome}". Act on it if it still matters, or post a new card that follows this one.`, '');
  if (card.questions?.length) lines.push(...questionLines(card, answer.values, Object.fromEntries(byName)));
  // What each capability says of its fields. A field it speaks for is not read again as a plain value below.
  const covered = new Set<string>();
  for (const capability of capabilities) {
    for (const field of capability.fields(card)) {
      const line = capability.describe(card, field, answer);
      if (line === undefined) continue;
      covered.add(field);
      if (line) lines.push(`${tag(field)}${line}`);
    }
  }
  // A secret_access field says whether the person granted it, never its value. One the answer leaves out was declined.
  const access = new Set(card.body === undefined ? [] : (() => { try { return secretAccesses(String(card.body)).map((f) => f.name); } catch { return []; } })());
  for (const name of access) {
    const v = answer.values[name] as Partial<AccessGrant> | undefined;
    if (v && typeof v.grant === 'string') {
      // The inbox stores `until` in epoch milliseconds. Any other shape loses only the deadline, never the answer text.
      const until = typeof v.until === 'number' && Number.isFinite(v.until) ? `until ${new Date(v.until).toISOString()}` : 'no deadline given';
      lines.push(`${tag(name)}${name}: ${v.revokedAt === undefined ? 'granted' : 'revoked'} (case ${v.case}, ${until})`);
    }
    else if (!isSealed(v)) lines.push(`${tag(name)}${name}: declined`);
  }
  // A privileged action says what ran, where, and what it printed, which the inbox masked. It never holds a password.
  for (const name of card.privileged ?? []) {
    const v = answer.values[name] as Partial<PrivilegedRun> | undefined;
    if (!v || typeof v.command !== 'string') { lines.push(`${tag(name)}${name}: not run, because the person sent no password or approval`); continue; }
    // A run with no exit code ended early or never started, and `ended` says which, such as a refused connection.
    const head = v.exitCode === null || v.exitCode === undefined ? `${tag(name)}${name}: on ${v.machine}, ${v.ended ?? 'the run ended with no exit code'}` : `${tag(name)}${name}: ran on ${v.machine}, exit code ${v.exitCode}`;
    lines.push(`${head} (audit ${v.audit}). The command printed:`, '```', String(v.output ?? '').trimEnd(), '```');
  }
  // A one-time code field gives the ticket and what to do with it, or says there is none. It never holds a code.
  for (const name of card.otp ?? []) {
    const v = answer.values[name];
    if (isOtpApproval(v)) {
      const used = v.issuedAt === undefined ? '' : ` The inbox already issued its code at ${utc(v.issuedAt)}, so the ticket is used.`;
      lines.push(`${name}: the person approved a code from the key ${v.key} for "${v.purpose}". Call card_otp with ticket ${v.ticket} right before the command that needs it, and that command gets a fresh code as $${name}. The ticket gives one code and ends at ${utc(v.expiresAt)}, ${TICKET_MS / 60_000} minutes after the approval.${used}`);
    } else if (isOtpDecline(v)) lines.push(`${name}: the person declined, so there is no ticket and no code. Do not run the command that needs it.`);
    else if (late) lines.push(`${name}: not approved, because the card was closed when the person answered, so there is no ticket. Post a new otp card if you still need a code.`);
    else lines.push(`${name}: the person did not approve a code, so there is no ticket. Do not run the command that needs it.`);
  }
  for (const [k, v] of Object.entries(answer.values)) {
    if (card.privileged?.includes(k) || card.otp?.includes(k)) continue;
    if (access.has(k) && !isSealed(v)) continue;
    if (card.questions?.length && /^q\d+(_comment)?$/.test(k)) continue;
    if (covered.has(k)) continue;
    // A sealed secret is never written out: the session opens it into a grant in memory.
    if (isSealed(v)) { lines.push(`${tag(k)}${k}: (sealed)`); continue; }
    // A check box or switch group answers with each item on or off, by the item names the agent gave.
    const on = v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v).filter((x) => (v as Record<string, unknown>)[x]) : undefined;
    const label = on ? on.join(', ') || '(none turned on)'
      : k === 'choice' && card.options
        ? [v].flat().map((x) => card.options?.find((o) => (o.id ?? o.label) === x)?.label ?? String(x)).join(', ')
        : [v].flat().join(', ');
    lines.push(`${tag(k)}${k}: ${label}`);
  }
  if (answer.comment) lines.push(`${tag('comment')}Comment: ${answer.comment}`);
  // Each remark says which words of the card it is about, and the quote goes first so the remark reads against them.
  for (const c of answer.comments ?? []) lines.push(remarkLine(c));
  // Pasted images are files: name each path, or say how many came when the integration has not saved them.
  const images = answer.images ?? [];
  if (imagePaths?.length) images.forEach((f, i) => lines.push(`Image${f.field ? ` pasted in ${f.field}` : ''}: ${imagePaths[i] ?? f.name}`));
  else if (images.length) lines.push(`${images.length} pasted image${images.length === 1 ? '' : 's'}`);
  // Each widget on the card can add text for the agent, filled from this answer, such as what to do next.
  for (const r of answer.responses ?? []) lines.push('', r);
  return lines.join('\n') || 'An empty answer: the person sent nothing more.';
}
