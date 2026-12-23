// What the example triage agent remembers between cards and across restarts: how many times it returned each card,
// the bypass codes it gave out, and the checks that fail on card after card. It keeps them in one JSON file that only this user can read, since a bypass code
// lets a card skip triage. Without a file, it keeps them in memory, which the eval and the tests use.
//
// A card's attempts form a chain, and the chain counts the returns:
//   - a revision keeps its card id, so it stays in the chain of that agent and id;
//   - a new card that `follows` a card in a chain joins that chain;
//   - a new card from the same agent with the same title as a chain seen in the last day joins that chain, since an
//     agent often posts its fix as a new card without `follows`.
// Anything else starts a chain of its own. Entries older than a week go when the file is next written.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DAY = 24 * 60 * 60 * 1000;
const KEEP = 7 * DAY;

/** The tag that carries a bypass code. */
export const BYPASS_TAG = 'triage-bypass';
/** How many cards in a row a check fails on, in the same way, before the person hears about it. */
export const OUTAGE_CARDS = 3;

interface Chain { agent: string; title: string; returns: number; at: number; steps?: string[] }
interface Bypass { agent: string; card: string; issuedAt: number; usedAt?: number; usedOn?: string }
/** A check that could not run: how it failed, the last cards in a row it failed on, and whether the person heard of it. */
interface Failing { key: string; cards: string[]; reported: boolean }
interface Stored { chains: Record<string, Chain>; cards: Record<string, { chain: string; at: number }>; bypass: Record<string, Bypass>; failing: Record<string, Failing> }

export type BypassCheck = { ok: true; issuedFor: string } | { ok: false; why: string };

/** What makes two failures the same one: the message without the numbers and the pull request in it, which change from
 * card to card. */
const failureKey = (reason: string): string => reason.replace(/[\w.-]{1,100}\/[\w.-]{1,100}#\d+/g, '#').replace(/\d+/g, '0').slice(0, 200);

const normal = (title: string): string => title.trim().toLowerCase().replace(/\s+/g, ' ');

export class TriageState {
  private data: Stored = { chains: {}, cards: {}, bypass: {}, failing: {} };
  /** Set when the file could not be read, so the agent can log that it started with an empty state. */
  readonly warning: string | undefined;
  private readonly file: string | undefined;
  private readonly now: () => number;
  private writeError: string | undefined;

  constructor(file: string | undefined, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    let warning: string | undefined;
    if (file && fs.existsSync(file)) {
      try {
        const read = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<Stored> | null;
        const table = (v: unknown): boolean => v === undefined || (typeof v === 'object' && v !== null && !Array.isArray(v));
        if (!read || typeof read !== 'object' || Array.isArray(read) || !table(read.chains) || !table(read.cards) || !table(read.bypass) || !table(read.failing)) throw new Error('it is not a state file');
        // An entry of the wrong type goes, so its card counts from zero instead of breaking every check of it.
        const keep = <T>(rec: Record<string, unknown> | undefined, ok: (v: Record<string, unknown>) => boolean): Record<string, T> =>
          Object.fromEntries(Object.entries(rec ?? {}).filter(([, v]) => typeof v === 'object' && v !== null && ok(v as Record<string, unknown>))) as Record<string, T>;
        this.data = {
          chains: keep<Chain>(read.chains as Record<string, unknown> | undefined, (c) => typeof c['agent'] === 'string' && typeof c['title'] === 'string' && typeof c['returns'] === 'number' && typeof c['at'] === 'number'),
          cards: keep(read.cards as Record<string, unknown> | undefined, (c) => typeof c['chain'] === 'string' && typeof c['at'] === 'number'),
          bypass: keep<Bypass>(read.bypass as Record<string, unknown> | undefined, (b) => typeof b['agent'] === 'string' && typeof b['card'] === 'string' && typeof b['issuedAt'] === 'number'),
          failing: keep<Failing>(read.failing as Record<string, unknown> | undefined, (f) => typeof f['key'] === 'string' && typeof f['reported'] === 'boolean' && Array.isArray(f['cards']) && f['cards'].every((c) => typeof c === 'string')),
        };
      } catch (e) {
        // A file cut short by a crash loses its counts and codes, and the agent starts again from none.
        warning = `could not read ${file} (${(e as Error).message}), so the return counts and bypass codes start empty`;
      }
    }
    this.warning = warning;
  }

  /** The chain a card belongs to, from its id, its `follows` or its title, or undefined when none has seen it. */
  private findChain(card: { id: string; agent: string; title: string; follows?: string }): string | undefined {
    const now = this.now();
    // A chain counts one agent's attempts, so the agent is part of every key: a card joins a chain only from the same
    // agent, even when another agent posts under the same card id. JSON keeps the two apart when either holds a space.
    const key = (id: string): string => JSON.stringify([card.agent, id]);
    const mine = (chain: string | undefined): string | undefined => chain && this.data.chains[chain]?.agent === card.agent ? chain : undefined;
    return mine(this.data.cards[key(card.id)]?.chain) ?? mine(card.follows ? this.data.cards[key(card.follows)]?.chain : undefined)
      // Of the same agent's chains with this title seen in the last day, the most recently seen one.
      ?? Object.entries(this.data.chains).filter(([, c]) => c.agent === card.agent && c.title === normal(card.title) && now - c.at < DAY).sort((a, b) => b[1].at - a[1].at)[0]?.[0];
  }

  /** The chain a card belongs to, recorded so its revisions and follow-ups find it. */
  chainOf(card: { id: string; agent: string; title: string; follows?: string }): string {
    const now = this.now();
    const chain = this.findChain(card) ?? JSON.stringify([card.agent, card.id]);
    this.data.chains[chain] ??= { agent: card.agent, title: normal(card.title), returns: 0, at: now };
    // Seeing a card keeps its chain as fresh as its card entry, so a save never prunes one and keeps the other.
    this.data.chains[chain].at = now;
    this.data.cards[JSON.stringify([card.agent, card.id])] = { chain, at: now };
    return chain;
  }

  /** The return count of the chain a card belongs to, without recording the card. */
  returnsOf(card: { id: string; agent: string; title: string; follows?: string }): number {
    const chain = this.findChain(card);
    return chain === undefined ? 0 : this.returns(chain);
  }

  returns(chain: string): number {
    return this.data.chains[chain]?.returns ?? 0;
  }

  /** The classifier steps that the last return of a chain cited, or undefined when no return recorded any. */
  lastSteps(chain: string): string[] | undefined {
    const steps = this.data.chains[chain]?.steps;
    return Array.isArray(steps) && steps.every((s) => typeof s === 'string') ? steps : undefined;
  }

  /** Count a return with the classifier steps it cited, and give the agent a new code that lets one of its cards
   * skip triage once. */
  recordReturn(chain: string, card: { id: string; agent: string }, steps: string[] = []): { returns: number; code: string } {
    const c = this.data.chains[chain];
    if (!c) throw new Error(`no chain ${chain}`);
    c.returns += 1;
    c.steps = steps;
    c.at = this.now();
    return { returns: c.returns, code: this.issueBypass(card) };
  }

  /** A new code that lets one card of this agent skip triage once. */
  issueBypass(card: { id: string; agent: string }): string {
    const code = `tb-${crypto.randomBytes(16).toString('base64url')}`;
    this.data.bypass[code] = { agent: card.agent, card: card.id, issuedAt: this.now() };
    this.save();
    return code;
  }

  /** Whether a check failed on enough cards in a row that one try per card is all it gets. */
  isFailing(check: string): boolean {
    return (this.data.failing[check]?.cards.length ?? 0) >= OUTAGE_CARDS;
  }

  /** Record that a check could not run on a card. Answers how many cards in a row it failed on in this way, when the
   * person should hear of it now. A caller whose report fails calls `outageUnreported`, so the next card reports it. */
  checkFailed(check: string, reason: string, card: string): number | undefined {
    const key = failureKey(reason);
    const before = this.data.failing[check];
    const f = before?.key === key ? before : { key, cards: [], reported: false };
    this.data.failing[check] = f;
    // A revision of a card is the same card, and the count past the limit says nothing more.
    if (!f.cards.includes(card)) f.cards = [...f.cards, card].slice(-OUTAGE_CARDS);
    const report = f.cards.length >= OUTAGE_CARDS && !f.reported;
    if (report) f.reported = true;
    this.save();
    return report ? f.cards.length : undefined;
  }

  outageUnreported(check: string): void {
    const f = this.data.failing[check];
    if (!f) return;
    f.reported = false;
    this.save();
  }

  /** Record that a check ran, which ends its row of failures. */
  checkWorked(check: string): void {
    if (!this.data.failing[check]) return;
    delete this.data.failing[check];
    this.save();
  }

  /** Use a bypass code: it works once, and only for the agent it went to. The agent refuses a code whose use it can't
   * write to disk, since the file would still list it unused and a restart would accept it a second time. */
  useBypass(code: string, agent: string, card: string): BypassCheck {
    const b = this.data.bypass[code];
    if (!b) return { ok: false, why: 'triage never gave it' };
    if (b.agent !== agent) return { ok: false, why: 'it belongs to another agent' };
    if (b.usedAt !== undefined) return { ok: false, why: 'it was used already' };
    b.usedAt = this.now();
    b.usedOn = card;
    if (!this.save()) {
      delete b.usedAt;
      delete b.usedOn;
      return { ok: false, why: 'the agent could not record its use, so the code stays unused until a write works' };
    }
    return { ok: true, issuedFor: b.card };
  }

  /** Save the cards seen since the last write, so a restart keeps every chain. Answers whether the file now has them. */
  save(): boolean {
    if (!this.file) return true;
    const cutoff = this.now() - KEEP;
    const drop = <T extends object>(rec: Record<string, T>, at: (v: T) => number): void => {
      for (const [k, v] of Object.entries(rec)) if (at(v) < cutoff) delete rec[k];
    };
    drop(this.data.chains, (c) => c.at);
    drop(this.data.cards, (c) => c.at);
    drop(this.data.bypass, (b) => b.usedAt ?? b.issuedAt);
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      return true;
    } catch (e) {
      // A folder it cannot write, or a full disk, must not change a verdict: the counts and codes stay in memory, and the
      // next save tries again.
      fs.rmSync(tmp, { force: true });
      this.writeError = `could not write ${this.file} (${(e as Error).message}), so the return counts and bypass codes stay in memory until a write works`;
      return false;
    }
  }

  /** Why the last save failed, once, so the agent logs it. */
  takeWriteError(): string | undefined {
    const why = this.writeError;
    this.writeError = undefined;
    return why;
  }
}
