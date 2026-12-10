// The secret widgets for the harness integrations. card_post fills each placement's public key, and the private key
// stays in this process, so only the session that asked can open the answer. Each value opens in memory into the
// session's grant store, and the harness adds it to the environment of each command it starts while the grant lives.
// Nothing here writes a value to a file, and the model gets the variable's name, never the value or a path.
import { GRANT_MAX_MS, type AccessGrant, type Candidate, type SecretQuery } from '../core/secret-sources.ts';
import { isOtpApproval } from '../core/otp.ts';
import { isSealed, newSealKeys, openSealed, sealedFields } from '../core/sealed.ts';
import { SealKeyStore } from './seal-keys.ts';
import { TYPED_RETENTION_MS } from '../core/secret-records.ts';
import type { Answer, Card, SecretInfo } from '../core/types.ts';
import { addToPlacements, placementValues } from '../core/widgets.ts';
import { Grants, postedAfter, type CardRef } from '../secrets/grant.ts';
import { MIN_MASKED, Redactor, type StreamMask } from '../secrets/redact.ts';

/** A name the shells read as a variable. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** How this session's commands get a granted value, as the harness that carries it knows at the moment it renders the
 * answer. `environment` means a command reads the grant store from now on; `none` means the session has no carrier for
 * a granted value at all; `unknown` means the carrier is installed and nothing confirmed that a command reads the store.
 * The Claude Code channel states what its plugin's hooks file and its own session's hooks show, pi states the answer
 * `installSecretBash` gave, and opencode, whose own build carries every grant, passes nothing. */
export type GrantDelivery = 'environment' | 'none' | 'unknown';

/** The sentence that says how a granted `name` arrives, in words a model can quote to the person rather than a flag it
 * has to interpret. Only the carrier of the session knows which one is true, so each harness states the one its own
 * carrier reports rather than the promise. */
export function arrival(name: string, delivery: GrantDelivery = 'environment'): string {
  if (delivery === 'none') return `No command in this session gets it: this session has no carrier for a granted value, so $${name} is readable only in this conversation, and restarting the session, which loads its extension again, is the one action that changes that. A restart drops the grant, so answer the card again after it.`;
  if (delivery === 'unknown') return `A command may run without it: this session has the carrier for a granted value, but nothing confirmed that a command reads the grant store, so $${name} is readable only in this conversation until that is fixed. Check with \`echo \${${name}:+set}\` before relying on it, and tell the person.`;
  return `Every command you run from now gets it as $${name} in its environment: write "$${name}" in the command, and never print the value or write it to a file.`;
}

/** The command as the shell reads it when it runs no other shell: the text of each single-quoted span outside double
 * quotes becomes nothing, because the shell leaves it alone, and a dollar behind a backslash becomes nothing for the
 * same reason. Inside double quotes a single quote is an ordinary character, and a backslash escapes only `$`, a
 * backtick, a quote and itself, so the two kinds of quote take two different readings. */
function unquoted(command: string): string {
  let out = '';
  let quote: '' | "'" | '"' = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === '\\' && quote !== "'") {
      // A dollar behind a backslash is text the shell never expands, and two backslashes read as one literal backslash,
      // so `\\$NAME` expands the name while `\$NAME` stays text.
      const next = command[i + 1] ?? '';
      if (next === '$') { i++; continue; }
      if (next === '\\') { i++; out += '\\'; continue; }
      out += c;
      continue;
    }
    if (c === "'" && quote !== '"') { quote = quote === "'" ? '' : "'"; continue; }
    if (c === '"' && quote !== "'") { quote = quote === '"' ? '' : '"'; continue; }
    if (quote === "'") continue;
    out += c;
  }
  return out;
}

const isDecline = (v: unknown): boolean => Boolean(v && typeof v === 'object' && (v as { decline?: unknown }).decline === true);
const isAccessGrant = (v: unknown): v is AccessGrant => {
  if (!v || typeof v !== 'object') return false;
  const g = v as Record<string, unknown>;
  return typeof g['grant'] === 'string' && typeof g['until'] === 'number' && typeof g['case'] === 'string' && isSealed(g['sealed']);
};

/** How long a value the person typed stays with the session, by default. A grant has no idle window, so a session that
 * pauses for a review between two commands keeps it. Eight hours covers a working day of steps with review pauses
 * between them, so the person types a key once per day of work rather than once per step, and the key still ends the
 * same day it was given. */
export const SECRET_MAX_AGE_MS = 8 * 60 * 60_000;

/** The max age a session gives its typed values: `YOUR_ATTENTION_SECRET_MAX_AGE`, as minutes (`90m`) or hours (`2h`, or
 * a bare number), capped at the inbox's 24-hour ceiling. A value it cannot read leaves the default. */
export function secretMaxAge(env: NodeJS.ProcessEnv = process.env): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(m|h)?\s*$/i.exec(env['YOUR_ATTENTION_SECRET_MAX_AGE'] ?? '');
  if (!m) return SECRET_MAX_AGE_MS;
  // Rounded, since a fraction such as 2.3 hours is not a whole number of milliseconds in floating point, and the inbox takes only one.
  const ms = Math.round(Number(m[1]) * (m[2]?.toLowerCase() === 'm' ? 60_000 : 60 * 60_000));
  return ms > 0 ? Math.min(ms, GRANT_MAX_MS) : SECRET_MAX_AGE_MS;
}

/** How long a card's seal key waits on disk for the card's answer, so a channel of the session that starts after a
 * restart still opens it. */
export const SEAL_KEY_TTL_MS = 7 * 24 * 60 * 60_000;

export class SecretRequests {
  // card id -> the private keys of its posts, newest first. A revision makes a new key, and an answer sealed for an
  // earlier version still opens.
  private readonly keys = new Map<string, CryptoKey[]>();
  /** The same keys on disk, for a channel of the session that starts after this one ended. None without a key folder. */
  private readonly store: SealKeyStore | undefined;
  /** ticket -> the card whose answer gave it and that card's agent, so card_otp knows before redeeming whether this
   * session can open the code. */
  private readonly tickets = new Map<string, { card: string; agent: string }>();
  private readonly grants: Grants;
  private readonly redactor = new Redactor();
  private readonly now: () => number;
  /** name -> the cards that asked for it, newest first, with the purpose each gave, the moment each was posted and the
   * order this session posted it in, for every sealed field this session posted. A name can wait on more than one card,
   * and each card the person decides comes out of the list alone. */
  private readonly asked = new Map<string, { card: string; purpose?: string; at: number; order: number }[]>();
  /** name -> the card whose answer gave the value this session holds, so a command that outlived the grant hears it
   * ended, while a later card waiting on the same name still hears that it waits. */
  private readonly granted = new Map<string, CardRef>();
  /** How many cards that ask for a sealed value this session has posted. It parts two cards posted in one millisecond,
   * so a value's identity is one that only ever moves forward. */
  private posted = 0;
  /** name -> the newest card whose answer decided the name. A decision ends a value and frees the name, so this mark is
   * what keeps an older answer from arming it again: a stream that hands the same answer twice must not put an earlier
   * value back after the person declined, revoked or let the newer one end. */
  private readonly decided = new Map<string, CardRef>();

  /** `keyDir` keeps each card's private key on disk as well as in memory, so an answer that reaches a later channel of
   * the same session, after a reboot, a resume or a plugin restart, still opens. */
  /** How long a value the person typed stays with this session, which `card_post` states on each secret card so the
   * inbox's record ends with the grant. */
  readonly maxAgeMs: number;

  /** `keyDir` keeps each card's private key on disk as well as in memory. `maxAgeMs` is how long a value the person typed
   * stays, at most the inbox's 24-hour ceiling. */
  constructor(now: () => number = Date.now, opts: { keyDir?: string; maxAgeMs?: number } = {}) {
    this.now = now;
    this.grants = new Grants(now);
    this.maxAgeMs = Math.min(Math.round(opts.maxAgeMs ?? SECRET_MAX_AGE_MS), GRANT_MAX_MS);
    this.store = opts.keyDir ? new SealKeyStore(opts.keyDir, now, SEAL_KEY_TTL_MS) : undefined;
  }

  /** Fill the public key into each secret and secret_access widget the body places, with one key pair for the card.
   * A secret_access placement without `candidates` gets the candidates `lookup` finds for its `query`, or for its name
   * when it gives no query. `keep` holds the private key under the posted card's id, with the moment the card was
   * posted, which is the identity of any value its answer brings. */
  async prepare(body: string | undefined, lookup?: (query: SecretQuery) => Promise<{ candidates: Candidate[] }>): Promise<{ body: string | undefined; count: number; keep: (id: string, at?: number, agent?: string) => Promise<void> }> {
    if (body === undefined || !/\bwidget\s+(secret(_access)?|otp)\b/.test(body)) return { body, count: 0, keep: async () => {} };
    const asks = placementValues(body, 'secret_access');
    const found: (string | undefined)[] = [];
    for (const vars of asks) {
      if (vars['candidates'] !== undefined) { found.push(typeof vars['candidates'] === 'string' ? undefined : JSON.stringify(vars['candidates'])); continue; }
      const query = vars['query'] && typeof vars['query'] === 'object' ? vars['query'] as SecretQuery : { name: String(vars['name'] ?? '') };
      if (!lookup) throw new Error(`secret ${String(vars['name'])}: this session cannot look up candidates, so give them in candidates`);
      let result;
      try { result = await lookup(query); } catch (e) { throw new Error(`could not look up the candidates for ${String(vars['name'])}: ${(e as Error).message}`); }
      found.push(JSON.stringify(result.candidates));
    }
    const { publicKey, privateKey } = await newSealKeys();
    const key = JSON.stringify(publicKey);
    // What each sealed field asks for, so a command that reads the name before the person answers can fail with the
    // card rather than run with an empty variable.
    const asked: { name: string; purpose?: string }[] = [];
    const sealedOnly = addToPlacements(body, 'secret', (vars) => {
      const name = vars['name'];
      if (typeof name === 'string' && ENV_NAME.test(name)) {
        const purpose = typeof vars['purpose'] === 'string' ? vars['purpose'].trim() : '';
        asked.push({ name, ...(purpose ? { purpose } : {}) });
      }
      return { publicKey: key };
    });
    const access = addToPlacements(sealedOnly.body, 'secret_access', (vars, i) => {
      const name = vars['name'];
      if (typeof name === 'string' && ENV_NAME.test(name)) {
        const purpose = typeof vars['purpose'] === 'string' ? vars['purpose'].trim() : '';
        asked.push({ name, ...(purpose ? { purpose } : {}) });
      }
      return { publicKey: key, ...(found[i] === undefined ? {} : { candidates: found[i] }) };
    });
    // A one-time code is sealed to the same key, when the session redeems the ticket the person's approval gave it.
    // Its name is asked for from the post on, so a command that reads it before the approval stops with the card named
    // rather than run with the variable empty.
    const codes = addToPlacements(access.body, 'otp', (vars) => {
      const name = vars['name'];
      if (typeof name === 'string' && ENV_NAME.test(name)) {
        const purpose = typeof vars['purpose'] === 'string' ? vars['purpose'].trim() : '';
        asked.push({ name, ...(purpose ? { purpose } : {}) });
      }
      return { publicKey: key };
    });
    const count = sealedOnly.count + access.count + codes.count;
    if (!count) return { body, count: 0, keep: async () => {} };
    return {
      body: codes.body,
      count,
      keep: async (id, at = this.now(), agent) => {
        this.remember(id, privateKey);
        for (const a of asked) {
          const list = this.asked.get(a.name) ?? [];
          const entry = { card: id, at, order: ++this.posted, ...(a.purpose ? { purpose: a.purpose } : {}) };
          this.asked.set(a.name, [entry, ...list.filter((e) => e.card !== id)].sort((x, y) => y.order - x.order));
        }
        // The key goes to disk once the card is posted, so an answer that reaches a later channel of the session opens.
        // A disk that fails leaves the key in this channel's memory, and the card is posted either way, so the agent still
        // learns its id.
        if (agent) await this.store?.save(agent, id, privateKey).catch(() => false);
      },
    };
  }

  /** Whether this process posted the card, so an answer to it can become a grant here. Two channels of one session follow
   * the same stream, and only the one that posted the card can open it: the other must not take the socket its commands
   * read, since it holds none of the values in the answer. */
  canOpenCard(id: string, agent?: string): boolean {
    return (this.keys.get(id)?.length ?? 0) > 0 || (agent !== undefined && (this.store?.has(agent, id) ?? false));
  }

  /** Keep the private key of a card's post, newest first, so an answer sealed for an earlier version still opens. */
  remember(id: string, privateKey: CryptoKey): void {
    this.keys.set(id, [privateKey, ...(this.keys.get(id) ?? [])].slice(0, 10));
  }

  /** The lines for the model about each secret field of the card. They never contain a value or a path. Empty for a
   * card with none. Each value the person granted or typed goes into the session's grant store, and from there into
   * the environment of the commands the harness starts. It never throws, since it runs inside the answer stream, and
   * a failure there would stop the stream. */
  async receive(card: Card, answer: Answer): Promise<string> {
    return (await this.receiveDetail(card, answer)).text;
  }

  /** As `receive`, with the names this answer granted, so a harness can add a line about its commands only then. The
   * harness that carries the value says which of the ways it arrives in, which the line about each granted value
   * states; a harness that passes nothing carries every grant. */
  async receiveDetail(card: Card, answer: Answer, delivery?: GrantDelivery): Promise<{ text: string; granted: string[] }> {
    const lines: string[] = [];
    const granted: string[] = [];
    for (const field of card.otp ?? []) {
      const v = answer.values[field];
      if (isOtpApproval(v)) {
        this.tickets.set(v.ticket, { card: card.id, agent: card.agent });
        // The ack that follows this answer deletes the key on disk, and card_otp redeems only after it, so a channel
        // that started after the post takes the key into memory now.
        await this.recall(card.id, card.agent);
        continue;
      }
      // A decline, or a card that came back with no decision on this field, ends the ask: a later command that reads
      // the name reports nothing waiting on the card, as a sealed field's does.
      this.forget(field, card.id);
    }
    for (const field of sealedFields(card)) {
      // A secret card that an older inbox stored names its value in `secret` and seals it in `sealed`.
      const name = card.kind === 'secret' && card.secret ? card.secret.name : field;
      const value = answer.values[field];
      // The card's own identity: a name alone cannot say which answer a value belongs to, and two cards that ask for
      // one name give two different values.
      const ref = this.ref(name, card);
      // A decline or a revoke is the newest decision about this name, so it ends a grant an earlier card gave. It leaves
      // the value a card posted after this one gave, since this card's decision is not about that card's answer.
      const overruled = this.overruled(name, ref);
      if (isDecline(value)) {
        // The card is decided, so a later command that reads the name reports nothing waiting on it. Another card's
        // request for the same name stays, since the person has not decided that one.
        this.forget(name, card.id);
        if (overruled) {
          lines.push(`The person declined access to ${name} on card ${card.id}, and this session already has a newer decision about that name from card ${overruled.card}, which this one does not change.`);
          continue;
        }
        const held = this.grants.grant(card.agent, name);
        const ended = this.grants.endUnlessNewer(card.agent, name, ref);
        this.keepDecided(name, ref);
        const stays = !ended && held ? ` A card posted after this one gave a value under the same name, and that value stays.` : '';
        lines.push(`The person declined access to ${name} on card ${card.id}, so this session has no ${name}.${stays}`);
        continue;
      }
      const access = isAccessGrant(value) ? value : undefined;
      const sealed = access ? access.sealed : value;
      if (!isSealed(sealed)) {
        // The card came back without a value for this field, so it asks for nothing more. A value another card gave
        // stays live, and the line names it, so a command that reads it later is never a surprise.
        this.forget(name, card.id);
        const other = this.grants.grant(card.agent, name);
        const kept = other && other.card !== card.id
          ? ` This session still holds the value card ${other.card || 'an earlier card'} gave for ${name}, so a command that reads $${name} gets that value, not an empty one.`
          : '';
        lines.push(`The person did not send ${name} on card ${card.id}.${kept}`);
        continue;
      }
      // The case id is exact. A typed value's grant carries a case of its own, which the record's revoke cannot name,
      // so a revoke also ends the name this card owns, and never a value a card posted after this one gave.
      if (access?.revokedAt !== undefined) {
        const held = this.grants.grant(card.agent, name);
        const ended = this.grants.revoke(access.case) || this.grants.endUnlessNewer(card.agent, name, ref);
        const stays = !ended && held ? ' A card posted after this one gave a value under the same name, and that value stays.' : '';
        lines.push(`The person revoked ${name} on card ${card.id} (case ${access.case}), so this session has no ${name}.${stays} Post a new card if you still need it.`);
        continue;
      }
      if (!ENV_NAME.test(name)) { lines.push(`The person sent ${name} on card ${card.id}, but a shell variable can't take that name. Ask again with a name of letters, digits and underscores.`); continue; }
      const plain = await this.open(card.id, sealed, card.agent);
      if (plain === undefined && overruled) {
        lines.push(`The person sent ${name} on card ${card.id}, but this session no longer has the key to open it, and card ${overruled.card} already decided that name after this one. This answer changes nothing. Ask again on a card posted now if you still need ${name}.`);
        continue;
      }
      if (plain === undefined) {
        // The value cannot be read, so this session has nothing for the name. Leaving the value another card gave in its
        // place would hand a command an answer this card never brought.
        const ended = this.grants.endUnlessNewer(card.agent, name, ref);
        this.keepDecided(name, ref);
        lines.push(`The person sent ${name} on card ${card.id}, but this session no longer has the key to open it${ended ? `, so the value it held under the same name ended` : ''}. Ask again: post a new card that asks for it.`);
        continue;
      }
      const now = this.now();
      // A value typed on the card lasts an hour from the person's answer, as a grant with the default ceiling does. A
      // clock that runs behind the inbox's never makes the hour start later than now.
      // A typed value lasts the max age the card was posted with, the same clock the inbox gives its record. A card posted
      // before cards stated one keeps the record's old hour.
      const until = access ? access.until : Math.min(answer.savedAt ?? now, now) + Math.min(card.secretMaxAge ?? TYPED_RETENTION_MS, GRANT_MAX_MS);
      // An answer can reach the session after its ceiling, such as one queued while the session was away. An expired
      // answer is no decision against the name, so a live grant another card gave for it stays.
      if (until <= now) {
        this.redactor.add(name, plain);
        const which = access ? ` (case ${access.case})` : '';
        const other = this.grants.grant(card.agent, name);
        const kept = other && other.card !== card.id
          ? ` This session still holds the value card ${other.card || 'an earlier card'} gave for ${name}, so a command that reads $${name} gets that value.`
          : '';
        lines.push(`The grant of ${name} on card ${card.id}${which} ended at ${new Date(until).toISOString().slice(0, 16).replace('T', ' ')} UTC, before it reached this session, so this session has no ${name} of its own.${kept} Ask again if you still need it.`);
        continue;
      }
      if (overruled) {
        const held = this.grants.grant(card.agent, name);
        const value = held ? `Commands that read $${name} get the value card ${overruled.card} gave.` : `This session has none for ${name}, and card ${overruled.card} is where it would come from.`;
        lines.push(`The person sent ${name} on card ${card.id}, but this session follows card ${overruled.card} on that name, because that card was posted after this one. ${value} This answer's value is not held. Post a card that asks for ${name} again if that value is not the one you need.`);
        continue;
      }
      const hold = this.grants.hold({
        name,
        agent: card.agent,
        value: plain,
        until,
        // No idle window: a pause between two commands, such as a review, never ends the grant.
        idleMs: Number.POSITIVE_INFINITY,
        now,
        card: ref.card,
        askedAt: ref.askedAt,
        order: ref.order,
        ...(access ? { caseId: access.case } : {}),
      });
      this.redactor.add(name, plain);
      // A newer card already gave the value this name holds, so an answer to a card posted before it does not take the
      // name back: a duplicate of an earlier answer would otherwise put an older value in place of a newer one.
      if (hold.kept) {
        lines.push(`The person sent ${name} on card ${card.id}, but this session keeps the value card ${hold.kept.card || 'a later card'} gave under the same name, because that card was posted after this one. This answer's value is not held. Post a card that asks for ${name} again if that value is not the one you need.`);
        continue;
      }
      granted.push(name);
      this.keepDecided(name, ref);
      const mask = plain.length < MIN_MASKED
        ? `${name} is shorter than ${MIN_MASKED} characters, so output that shows it is not masked.`
        : `Output that shows the value reads [secret ${name}].`;
      this.granted.set(name, ref);
      const purpose = this.asked.get(name)?.find((e) => e.card === card.id)?.purpose;
      const forWhat = purpose ? ` The card asked for it for ${purpose}, so give it to the one command that does that.` : '';
      // A value that takes the name from another card's answer says so: a swap nobody mentions reads as the earlier grant.
      const replaced = hold.replaced && hold.replaced.value !== plain
        ? ` It replaces the value card ${hold.replaced.card || 'an earlier card'} gave (case ${hold.replaced.caseId}) under the same name.`
        : '';
      lines.push(`${this.grants.describe(hold.grant)}${replaced}${forWhat} ${arrival(name, delivery)} ${mask}`);
    }
    return { text: lines.join('\n'), granted };
  }

  /** Where `card` falls among the cards that asked for `name`: the moment it was posted, and the order this session
   * posted it in when it did. A card this session did not post sorts by its own moment alone. */
  private ref(name: string, card: Pick<Card, 'id' | 'createdAt'>): CardRef {
    const asked = this.asked.get(name)?.find((e) => e.card === card.id);
    return { card: card.id, askedAt: asked?.at ?? card.createdAt ?? this.now(), order: asked?.order ?? 0 };
  }

  /** The card whose answer decided this name, when a card posted after `ref` decided it: an answer from an older card
   * cannot arm the name again, even after that value ended, since a revoke or a deadline must not let a stale answer
   * the stream hands twice back in. */
  private overruled(name: string, ref: CardRef): CardRef | undefined {
    const decided = this.decided.get(name);
    return decided && decided.card !== ref.card && postedAfter(decided, ref) ? decided : undefined;
  }

  /** Remember that `ref`'s card decided the name, unless a card posted after it did. */
  private keepDecided(name: string, ref: CardRef): void {
    const decided = this.decided.get(name);
    if (!decided || decided.card === ref.card || postedAfter(ref, decided)) this.decided.set(name, ref);
  }

  /** The sentence for a command that reads a name this session asked for while no live grant holds it, or undefined when
   * every name it reads is held. A shell that expands a name with no value sends, say, an Authorization header with
   * nothing in it, and the failure that follows reads as an expired login, so the command fails here instead.
   * The match is best effort and reads the command text alone: a spelling that hands the name to an interpreter this
   * text does not name, such as `perl -e`, `python -c`, `node -e` or a script file, runs the command with the variable
   * empty. That is the failure it would have had without this check, and no value leaks, because this session holds no
   * value until its grant arrives and each command gets only the grants that live when it starts. The absence of the
   * value is what protects it, so this match reports an absent value early and never keeps a value in. */
  missingIn(command: string, agent: string): string | undefined {
    // A name behind an escaped dollar is text the shell leaves alone. A single-quoted span outside double quotes is text
    // to the shell that runs the command, but any other shell, an `eval` or a `source` expands it again, so the span
    // comes out only when the command names none of those.
    // A shell word at the start of a command, after a separator, or behind a path: `bash`, `/bin/sh`, `| sh`, `$(zsh`.
    // A filename such as `deploy.sh` names no shell, and a shell that is not one of these words is not a shell here.
    const shellWords = 'sh|ash|bash|dash|ksh|mksh|pdksh|oksh|lksh|zsh|fish|csh|tcsh|yash|posh|hush|elvish|xonsh';
    const nested = new RegExp(`(?:^|[\\s;&|(\`])(?:[^\\s]*/)?(?:${shellWords})\\b|(?:^|[\\s;&|(\`])(?:eval|source)\\b`, 'i').test(command);
    // A nested command may hand the child a real reference where this shell saw an escaped dollar, and may expand a
    // quoted span again, so its text stays as it is.
    const expands = nested ? command : unquoted(command);
    const held = new Set(this.names(agent));
    const asks: string[] = [];
    for (const [name, waiters] of this.asked) {
      const { card, purpose } = waiters[0]!;
      if (held.has(name) || !new RegExp(`\\$\\{?${name}(?![A-Za-z0-9_])`).test(expands)) continue;
      asks.push(this.granted.get(name)?.card === card
        ? `${name}, whose grant on card ${card} ended`
        : `${name}, waiting on card ${card}${purpose ? ` for ${purpose}` : ''}`);
    }
    if (!asks.length) return undefined;
    return `This command reads ${asks.join(' and ')}, so it would run without the value. It did not run.`;
  }

  /** Drops the requests of `card` for names its latest version no longer asks for, which a revision can remove. */
  keepOnly(card: string, names: string[]): void {
    for (const name of [...this.asked.keys()]) {
      if (names.includes(name)) continue;
      if ((this.asked.get(name) ?? []).some((e) => e.card === card)) this.forget(name, card);
    }
  }

  /** Drops every request `card` made, for a card the agent closed or answered for good, and its key on disk. */
  forgetCard(card: string): void {
    for (const name of [...this.asked.keys()]) this.forget(name, card);
    this.store?.delete(card);
  }

  /** End this session's grant of `name` now, for an agent that is done with it. Answers the card whose answer gave the
   * value, or undefined when no live grant held the name. A command that reads the name afterwards hears it ended. */
  revokeName(agent: string, name: string): { card: string } | undefined {
    const held = this.grants.grant(agent, name);
    if (!held || !this.grants.end(agent, name)) return undefined;
    return { card: held.card };
  }

  /** The session read the answer to `card`, so no later channel needs its key. This channel keeps it in memory, which an
   * answer the person sends again still opens. */
  consumed(card: string): void {
    this.store?.delete(card);
  }

  /** Drops the request `card` made for `name`, and no other card's. */
  private forget(name: string, card: string): void {
    const rest = (this.asked.get(name) ?? []).filter((e) => e.card !== card);
    if (rest.length) this.asked.set(name, rest);
    else this.asked.delete(name);
  }

  /** Whether this session received the answer that gave `ticket` and still holds its card's key, so a redemption would
   * open. A session that restarted lost both, and redeeming would spend the ticket on a code it cannot read. */
  canOpenTicket(ticket: string): boolean {
    const held = this.tickets.get(ticket);
    return held !== undefined && this.canOpenCard(held.card, held.agent);
  }

  /** Open a one-time code the inbox sealed to a card's key, and hold it as a grant of `name` until the end of the
   * code's step, so the next command gets it as $NAME. The line for the model names the variable and the deadline,
   * never the code or a path. Undefined when this session no longer has the card's key. */
  async holdCode(card: string, agent: string, name: string, sealed: Parameters<typeof openSealed>[1], until: number): Promise<string | undefined> {
    const plain = await this.open(card, sealed, agent);
    if (plain === undefined) return undefined;
    const now = this.now();
    const ref = this.ref(name, { id: card, createdAt: now });
    this.grants.hold({ name, agent, value: plain, until, idleMs: Number.POSITIVE_INFINITY, now, card, askedAt: ref.askedAt, order: ref.order });
    // The name was asked for on this card, so a command that reads it after the step says the grant ended, not that the
    // session still waits.
    this.granted.set(name, ref);
    this.keepDecided(name, ref);
    this.redactor.add(name, plain);
    const left = Math.max(0, Math.round((until - now) / 1000));
    return `$${name} holds a fresh one-time code until ${new Date(until).toISOString().slice(11, 19)} UTC, ${left} seconds from now. Run the command that needs it at once: it reads the code from its environment. npm reads a variable named npm_config_otp with no --otp flag. Never put the code in a command's arguments, where ps shows it to every user of the machine, and never print it or write it to a file. Output that shows it reads [secret ${name}].`;
  }

  /** The live grants of `agent` as `{NAME: value}`, for the environment of one command it is about to start. Each
   * counts as a use, so its idle window restarts. A name whose newest card is still waiting is left out: the value it
   * holds is an earlier card's answer, and a command that reads it must stop with the card instead. */
  env(agent: string): Record<string, string> {
    const now = this.now();
    return this.grants.env(agent, now, (name) => this.waitingAhead(name, agent, now) === undefined);
  }

  /** The names `agent` holds a live grant for now, without using one. */
  names(agent: string): string[] {
    const now = this.now();
    return this.grants.names(agent, now).filter((name) => this.waitingAhead(name, agent, now) === undefined);
  }

  /** The newest card that asks for `name` and that the person has not decided, when a card posted after the one whose
   * value the session holds asked for the same name. The value in the store is then an earlier card's answer, and a
   * command that reads the name must stop with the card that waits rather than run on that value. */
  private waitingAhead(name: string, agent: string, now: number): { card: string; purpose?: string } | undefined {
    const newest = this.asked.get(name)?.[0];
    if (!newest) return undefined;
    const holding = this.grants.grant(agent, name, now);
    if (!holding || holding.card === newest.card) return undefined;
    return postedAfter({ card: newest.card, askedAt: newest.at, order: newest.order }, holding) ? newest : undefined;
  }

  /** Whether `agent` holds a live grant that a command may read now, without using one. */
  holds(agent: string): boolean {
    return this.names(agent).length > 0;
  }

  /** Ends the grant with this case id, so the next command no longer gets it. Says whether one was live. */
  revoke(caseId: string): boolean {
    return this.grants.revoke(caseId);
  }

  /** A secret the inbox says ended: the person took it back, a session forgot it, or its deadline passed. Ends the
   * grant by name, since a record carries the name the environment uses, and answers the sentence for the model, or
   * undefined when this session never held it. */
  ended(secret: SecretInfo, reason: 'revoked' | 'forgotten' | 'expired'): string | undefined {
    // The case id is exact. A typed value's grant has a case of its own, so fall back to the name, and only for a grant
    // approved by the time the record ended: a newer approval of the same name outlives an older record's late event.
    const ended = this.grants.revoke(secret.case) || this.grants.endBefore(secret.agent, secret.name, secret.endedAt ?? this.now());
    if (!ended) return undefined;
    const why = reason === 'expired' ? 'its deadline passed' : reason === 'forgotten' ? 'the agent forgot it' : 'the person took it back';
    return `The secret ${secret.name} (case ${secret.case}) ended: ${why}. Commands from now on no longer get $${secret.name}. This does not rotate the key: a value a command already read, printed or wrote can still exist.`;
  }

  /** `text` with every value this session received masked as `[secret NAME]`. */
  mask(text: string): string {
    return this.redactor.mask(text);
  }

  /** Every string inside `value`, masked, for a tool result shaped as an object. */
  maskDeep<T>(value: T): T {
    return this.redactor.maskDeep(value);
  }

  /** A masker for a command's output as it streams, so a value is masked before anything stores or shows it. */
  stream(): StreamMask {
    return this.redactor.stream();
  }

  /** Whether this session posted a card that asks for a sealed value, so its commands can name that card. */
  get askedFor(): boolean {
    return this.asked.size > 0;
  }

  /** Whether this session ever received a value, so a caller can skip masking. */
  get received(): boolean {
    return !this.redactor.empty;
  }

  private async open(id: string, sealed: Parameters<typeof openSealed>[1], agent?: string): Promise<string | undefined> {
    for (const key of this.keys.get(id) ?? []) {
      try { return await openSealed(key, sealed); } catch { /* sealed for another version's key */ }
    }
    for (const key of agent ? await this.recall(id, agent) : []) {
      try { return await openSealed(key, sealed); } catch { /* sealed for another version's key */ }
    }
    return undefined;
  }

  /** The keys of `id` that a channel which started after the one that posted the card reads from disk, kept in memory
   * from then on, so they outlast the file the ack deletes. */
  private async recall(id: string, agent: string): Promise<CryptoKey[]> {
    const kept = await this.store?.load(agent, id) ?? [];
    if (kept.length) this.keys.set(id, [...(this.keys.get(id) ?? []), ...kept].slice(0, 10));
    return kept;
  }
}
