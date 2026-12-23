// Approvals: sentences on a card that the inbox types into herdr panes when the person turns them on. The answer holds
// approval_<i> for each: true, false, or the sentence as the person edited it. approvalResults says what became of each
// one, and keeps the agent's sentence beside an edited one. Both are data: no line an agent reads says either.
import { isDigest } from '../approval-payload.ts';
import { approvalText } from '../approval-text.ts';
import { randomId } from '../crypto.ts';
import { InboxError } from '../errors.ts';
import { isSealed } from '../sealed.ts';
import { claimOf, EXPIRED_AT_INBOX, requestId, UNCERTAIN, type SignedDelivery, type TypeFailure, type TypeOutcome, type TypeResult } from '../typing.ts';
import type { Answer, Approval, ApprovalEdit, ApprovalPlace, ApprovalResult, Card, NewCard, Origin } from '../types.ts';
import type { Capability, Machine } from './capability.ts';

export const PANE_ID = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/;
export const MAX_APPROVALS = 5;
const MAX_APPROVAL_LABEL_CHARS = 120;

const NO_SENDER = 'this inbox does not send approvals: only an inbox on the computer that runs herdr types into a pane';

const asks = (input: unknown): boolean => input !== undefined && input !== null;

/** The refusal of an answer to a version whose sentences the person did not read. The inbox writes it itself. */
const CHANGED = 'the card changed after you answered it: answer it again to send this';

/** Why a send failed, as the agent's line says it: one fixed clause for each reason, with nothing quoted. A carrier's
 * message may quote the sentence, respaced or cut, so no rewrite of it is safe. The raw message goes to the log and the
 * result. */
const CLAUSES: Record<TypeFailure, string> = {
  'no-pane': 'no pane',
  'wrong-harness': 'the input box of that pane could not be read',
  busy: 'the input box held text',
  error: 'it could not be typed',
  uncertain: 'it may or may not have been typed, so check the pane',
  refused: 'the machine that types it refused the approval',
  expired: 'it was not typed, because it never reached the machine',
};

const EXPIRED_AT_CARRIER = 'it was not typed, because its time ran out at the machine';

function failure(result: { error: string; reason?: TypeFailure }): string {
  if (result.error === CHANGED) return CHANGED;
  // The inbox's own expiry never reached a machine. An `expired` that a carrier reports means the payload's time ran out there.
  if (result.reason === 'expired' && result.error !== EXPIRED_AT_INBOX) return EXPIRED_AT_CARRIER;
  return CLAUSES[result.reason ?? 'error'];
}

/** The host a card names for its panes, as a sentence says it. */
const hostOf = (origin: Origin | undefined): string => (typeof origin?.host === 'string' && origin.host ? origin.host.slice(0, 63) : 'another machine');

function unserved(input: NewCard, machine: Machine): string | undefined {
  const origin = input.origin && typeof input.origin === 'object' ? input.origin as Origin : undefined;
  if (!machine.type || machine.type.serves(origin)) return undefined;
  const pane = clean(input.approvals, input.kind ?? 'ask')?.[0]?.pane;
  return pane && `this inbox does not type into pane ${pane} on ${hostOf(origin)}: no client on that machine types approvals. Put the sentence in inline code in the card's text, so the person can copy it and type it into that pane`;
}

/** The signed approval an answer carries for approval `i`: the spawner that holds its carrier's key, what the page
 * sealed, and the digest of the signed bytes with what the inbox checks it by. Anything else is none. */
function deliveryOf(sealed: unknown, i: number): SignedDelivery | undefined {
  const one = sealed && typeof sealed === 'object' ? (sealed as Record<string, unknown>)[String(i)] : undefined;
  const { spawner, sealed: value, digest, nonce, expiresAt } = (one && typeof one === 'object' ? one : {}) as Partial<Record<keyof SignedDelivery, unknown>>;
  if (typeof spawner !== 'string' || !isSealed(value) || !isDigest(digest) || typeof nonce !== 'string' || !/^[\w-]{1,64}$/.test(nonce) || !Number.isSafeInteger(expiresAt)) return undefined;
  return { spawner, sealed: { alg: value.alg, key: value.key, iv: value.iv, data: value.data }, digest, nonce, expiresAt: expiresAt as number };
}

/** The approvals the person read at `version`: the card's own, or those its history keeps for an earlier one. */
const approvalsAt = (card: Card, version: number): Approval[] | undefined =>
  (version === card.version ? card : card.history?.find((h) => h.version === version))?.approvals;

/** A value that turns its approval on: true for the agent's sentence, or the text the person made of it. */
const turnsOn = (value: unknown): value is true | string => value === true || (typeof value === 'string' && value.trim() !== '');

/** What the answer stores for each approval. A text equal to the agent's is stored as true, and a blank one approves
 * nothing. */
function stated(asked: Approval[] | undefined, values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(values).map(([field, value]) => {
    if (typeof value !== 'string') return [field, value];
    return [field, turnsOn(value) && (value === asked?.[indexOf(field)]?.text || value)];
  }));
}

const indexOf = (field: string): number => Number(field.slice('approval_'.length));

/** What the result of an approval keeps of an edit, both sentences as data. */
const editOf = (value: unknown, asked: Approval | undefined): ApprovalEdit =>
  (typeof value === 'string' ? { edited: true, text: value, ...(asked ? { asked: asked.text } : {}) } : {});

/** What an outcome leaves on the result of its approval. */
function settled(held: NonNullable<ApprovalResult>, outcome: TypeResult, version: number): ApprovalResult {
  const approved = { ...(held.approvedAt === undefined ? {} : { approvedAt: held.approvedAt }), ...(held.edited ? { edited: held.edited, text: held.text, asked: held.asked } : {}), ...(held.digest ? { digest: held.digest } : {}) };
  return outcome.type === 'type-sent' ? { ...approved, sentAt: outcome.at, version, ...(outcome.digest ? { typedDigest: outcome.digest } : {}) } : { ...approved, error: outcome.detail, reason: outcome.reason, version };
}

/** Whether the carrier reports other signed bytes than the ones this answer records, so the pane got something else. */
const typedOther = (r: NonNullable<ApprovalResult>): boolean => !!r.digest && !!r.typedDigest && r.digest !== r.typedDigest;

/** What herdr said about a pane, as short strings, or undefined when it said nothing. */
function cleanPlace(place: unknown): ApprovalPlace | undefined {
  if (!place || typeof place !== 'object') return undefined;
  const out: ApprovalPlace = {};
  for (const k of ['agent', 'title', 'tab', 'workspace'] as const) {
    const v = (place as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 120);
  }
  return Object.keys(out).length ? out : undefined;
}

/** A card's approvals, checked. A place comes only from `places`, which herdr answered, so an agent cannot set one. */
function clean(input: unknown, kind: string, places?: (ApprovalPlace | undefined)[]): Approval[] | undefined {
  if (!asks(input)) return undefined;
  if (kind !== 'ask') throw new InboxError(400, 'only an ask card takes approvals');
  if (!Array.isArray(input)) throw new InboxError(400, 'approvals must be a list of {pane, text, label}');
  if (input.length > MAX_APPROVALS) throw new InboxError(400, `a card takes at most ${MAX_APPROVALS} approvals`);
  if (!input.length) return undefined;
  return input.map((a: unknown, i): Approval => {
    const at = `approval ${i + 1}`;
    if (!a || typeof a !== 'object') throw new InboxError(400, `${at}: must be an object with pane and text`);
    const { pane, text, label } = a as Record<string, unknown>;
    if (typeof pane !== 'string' || !PANE_ID.test(pane)) throw new InboxError(400, `${at}: pane must be a herdr pane id, such as w6P:p2`);
    const sentence = approvalText(text, at);
    if (label !== undefined && (typeof label !== 'string' || label.length > MAX_APPROVAL_LABEL_CHARS)) throw new InboxError(400, `${at}: label must be at most ${MAX_APPROVAL_LABEL_CHARS} characters`);
    const kept = cleanPlace(places?.[i]);
    return { pane, text: sentence, ...(label ? { label } : {}), ...(kept ? { place: kept } : {}) };
  });
}

/** What the inbox did with each approval, carried from the answer before this one. A result describes the sentence of
 * one card version, which it records, and it stays while that is the card's current version, so no answer types that
 * sentence again. The answers in between do not matter: a stale tab's answer states an old version, and carries the
 * result on unchanged. A claim on its way to a pane stays too while the card asks the same sentence of the same pane,
 * even at a new version, and counts under that version: the send it names is still running, and an answer that dropped
 * it would type the sentence a second time and record nothing. */
function carried(card: Card, before: Answer | undefined): ApprovalResult[] {
  if (!before) return [];
  const keepsClaim = (i: number, version: number): boolean => {
    const was = approvalsAt(card, version)?.[i];
    const now = card.approvals?.[i];
    return !!was && !!now && was.pane === now.pane && was.text === now.text;
  };
  return (before.approvalResults ?? []).map((r, i) => {
    if (!r || 'error' in r) return null;
    const version = r.version ?? before.version;
    if (version === card.version) return { ...r, version };
    return 'sendingAt' in r && keepsClaim(i, version) ? { ...r, version: card.version } : null;
  });
}

export const approvals: Capability = {
  // A version the person may still answer counts too, so an approval a revision took off the card is still covered.
  fields(card, post) {
    if (post) {
      // A revision keeps what herdr answered about a pane it does not change, since only herdr sets a place.
      const places = post.prepared as (ApprovalPlace | undefined)[] | undefined;
      card.approvals = clean(card.approvals, card.kind, places)?.map((a, i) => {
        const kept = a.place ?? (post.before?.approvals?.[i]?.pane === a.pane ? post.before.approvals[i].place : undefined);
        return kept ? { ...a, place: kept } : a;
      });
    }
    const count = Math.max(card.approvals?.length ?? 0, ...(card.history ?? []).map((h) => h.approvals?.length ?? 0));
    return Array.from({ length: count }, (_, i) => `approval_${i}`);
  },

  needs: (input: NewCard, machine: Machine) => (asks(input.approvals) ? { machine: 'type', refusal: NO_SENDER, unserved: unserved(input, machine) } : 'none'),

  // What herdr says about each approval's pane, one entry per approval, empty when herdr does not know the pane. The
  // check runs first, so a card that would be refused is refused before its files are stored.
  async prepare(input: NewCard, machine: Machine) {
    const list = clean(input.approvals, input.kind ?? 'ask');
    const describe = machine.type?.describe?.bind(machine.type);
    if (!list || !describe) return undefined;
    const origin = input.origin && typeof input.origin === 'object' ? input.origin as Origin : undefined;
    return Promise.all(list.map((a) => describe(a.pane, origin).catch(() => undefined)));
  },

  // The answer is refused before anything runs when it turns on an approval that a carrier on another machine types and
  // carries no signed value for it, or a value no carrier of that machine can take. The page asks for the passkey again.
  check(card, values, context) {
    // The person's edit obeys the rules of the agent's sentence. A blank one approves nothing, and a late answer drops it.
    if (!context.answer.late) {
      (approvalsAt(card, context.answer.version) ?? []).forEach((_, i) => {
        const value = values[`approval_${i}`];
        if (typeof value === 'string' && turnsOn(value)) approvalText(value, `approval ${i + 1}`);
      });
    }
    const sender = context.machine.type;
    const list = card.approvals;
    if (!sender || context.by?.role !== 'owner' || card.kind === 'system' || !list?.length) return;
    const given = context.sealed;
    if (given !== undefined && given !== null && (typeof given !== 'object' || Array.isArray(given))) throw new InboxError(400, 'sealed must be an object with one entry for each approval: {"0": {"spawner": "...", "sealed": {...}}}');
    if (context.answer.late || context.answer.version !== card.version || !sender.needsSealed?.(card.origin) || !sender.serves(card.origin)) return;
    for (const key of Object.keys(given ?? {})) if (!/^\d+$/.test(key) || Number(key) >= list.length) throw new InboxError(400, `sealed.${key.slice(0, 20)} names no approval of this card`);
    const kept = carried(card, context.before);
    const deliveries: [number, SignedDelivery, string][] = [];
    list.forEach((a, i) => {
      const r = kept[i];
      const value = values[`approval_${i}`];
      if (!turnsOn(value)) return;
      const delivery = deliveryOf(given, i);
      // A send on its way needs no new signature. One that came is checked all the same, since that send may fail meanwhile.
      if (!delivery && r && !('error' in r)) return;
      if (!delivery) throw new InboxError(400, `sealed.${i} is missing or is not the signed approval for approval ${i + 1}: the machine that types it takes only what the person's passkey signed. Ask for the passkey again`);
      deliveries.push([i, delivery, value === true ? a.text : value]);
    });
    if (!deliveries.length) return;
    return (async () => {
      for (const [i, delivery, text] of deliveries) {
        const why = await sender.refuse?.(card.origin, delivery, { card: card.id, version: card.version, index: i, pane: list[i]!.pane, text });
        if (why) throw new InboxError(400, `sealed.${i} ${why}`);
      }
    })();
  },

  decide(card, given, context) {
    const { version, late } = context.answer;
    // Approvals on a closed card are never sent, so a late answer does not keep any as approved.
    if (late) return { values: {} };
    const kept = carried(card, context.before);
    const read = approvalsAt(card, version);
    const values = stated(read, given);
    // A sentence that was typed, or is on its way, stays the one the answer states: no later answer types another.
    kept.forEach((r, i) => {
      if (!r || 'error' in r) return;
      if (r.edited) values[`approval_${i}`] = r.text;
      else if (typeof values[`approval_${i}`] === 'string') values[`approval_${i}`] = true;
    });
    const record: Partial<Answer> = kept.some(Boolean) ? { approvalResults: kept } : {};
    const sender = context.machine.type;
    const list = card.approvals;
    // Only the person's answer types. An agent's call keeps the values and sends nothing.
    if (!sender || context.by?.role !== 'owner' || card.kind === 'system' || !list?.length) return { values, record };
    const results: ApprovalResult[] = list.map((_, i) => kept[i] ?? null);
    const claimed: { index: number; claim: string; text: string }[] = [];
    list.forEach((_, i) => {
      const r = results[i];
      const value = values[`approval_${i}`];
      if (!turnsOn(value) || (r && !('error' in r))) return;
      const edit = editOf(value, read?.[i]);
      // The person read other sentences on the version they answered, so the inbox sends none of the new ones.
      if (version !== card.version) { results[i] = { ...edit, error: CHANGED, version: card.version }; return; }
      const at = context.now();
      // A card stored before its machine lost its client, or before this rule, is never typed on another machine.
      if (!sender.serves(card.origin)) { results[i] = { approvedAt: at, ...edit, error: `no client on ${hostOf(card.origin)} types approvals`, reason: 'no-pane', version }; return; }
      const claim = randomId();
      const digest = sender.needsSealed?.(card.origin) ? deliveryOf(context.sealed, i)?.digest : undefined;
      results[i] = { approvedAt: at, ...edit, sendingAt: at, claim, version: card.version, ...(digest ? { digest } : {}) };
      claimed.push({ index: i, claim, text: edit.text ?? list[i]!.text });
    });
    if (!results.some(Boolean)) return { values, record };
    record.approvalResults = results;
    return {
      values,
      record,
      // The claims are stored with the answer, so an answer saved meanwhile carries them and never sends again. Each
      // send writes its outcome only onto the claim it made, wherever an answer has carried that claim: a revision that
      // rewrites the sentence lets the next answer claim the same approval while this send still runs.
      act: async (answer) => {
        for (const { index: i, claim, text } of claimed) {
          const a = list[i]!;
          const id = requestId(card.id, card.version, i, claim);
          let outcome: TypeOutcome;
          try {
            const delivery = deliveryOf(context.sealed, i);
            outcome = await sender.type({ id, card: card.id, version: card.version, index: i, pane: a.pane, text, ...(card.origin ? { origin: card.origin } : {}), ...(delivery ? { delivery } : {}) });
          } catch (e) {
            // A carrier reports its failures, so one that throws leaves no way to know what it typed.
            outcome = { type: 'type-failed', id, reason: 'uncertain', detail: e instanceof Error ? e.message : String(e) };
          }
          // A carrier on another machine holds it: its report settles the claim, and the claim stays until then.
          if (outcome.type === 'type-queued') continue;
          if (outcome.type === 'type-failed') context.log(`approval ${i + 1} of card ${card.id} not typed into pane ${a.pane}: ${outcome.reason}: ${outcome.detail}`);
          const current = answer.read();
          const held = current?.approvalResults?.[i];
          if (!current || !held || !('sendingAt' in held) || held.claim !== claim) {
            context.log(`approval ${i + 1} of card ${card.id}: the claim moved on, so the outcome of this send is not recorded`);
            continue;
          }
          const next = [...(current.approvalResults ?? [])];
          // The claim says which version's sentence this send is, as an answer saved meanwhile may have moved it on.
          next[i] = settled(held, outcome, held.version ?? card.version);
          answer.write({ ...current, approvalResults: next });
        }
      },
    };
  },

  // A claim still on the answer at start belongs to a send that ended when the inbox stopped. The carrier's journal says how
  // far it got, and a claim it never started is one the person may approve again.
  recover(card, answer, context) {
    const carried = context.machine.type;
    if (!carried || !answer.approvalResults?.some((r) => r && 'sendingAt' in r)) return undefined;
    const next = answer.approvalResults.map((r, i) => {
      if (!r || !('sendingAt' in r)) return r;
      // A claim that waits for a carrier on another machine stays: its record outlives the restart, and its report comes.
      if (r.claim && carried.waiting?.(r.claim)) return r;
      const id = requestId(card.id, r.version ?? answer.version, i, r.claim ?? '');
      // A claim with no time of approval was stored before carriers kept a journal, so the journal's silence says nothing.
      const unheard: TypeResult = r.approvedAt === undefined
        ? { type: 'type-failed', id, reason: 'uncertain', detail: UNCERTAIN }
        : { type: 'type-failed', id, reason: 'error', detail: 'the inbox stopped before it typed this: approve it again' };
      const outcome: TypeResult = (r.claim && carried.recall(r.claim)) || unheard;
      context.log(`approval ${i + 1} of card ${card.id}: settled after a restart as ${outcome.type === 'type-sent' ? 'sent' : outcome.reason}`);
      return settled(r, outcome, r.version ?? answer.version);
    });
    return { ...answer, approvalResults: next };
  },

  // What a carrier on another machine reported for a claim that waited for it.
  settle(_card, answer, outcome) {
    if (outcome.type === 'type-queued') return undefined;
    const claim = claimOf(outcome.id);
    let hit = false;
    const next = (answer.approvalResults ?? []).map((r) => {
      if (!r || !('sendingAt' in r) || r.claim !== claim) return r;
      hit = true;
      return settled(r, outcome, r.version ?? answer.version);
    });
    return hit ? { ...answer, approvalResults: next } : undefined;
  },

  // The claims this answer still holds as waiting after a recovery, so the carrier keeps their lines. A claim `recover`
  // settled leaves this list, and its line may go at the next sweep. The claim alone names the line: a revision
  // re-stamps a live claim with the card's new version, so the id it was written under no longer says the version.
  pending(answer) {
    return (answer.approvalResults ?? []).flatMap((r) => (r && 'sendingAt' in r && r.claim ? [r.claim] : []));
  },

  // An approval is a yes, a no or the person's own sentence, and what became of it: observers may see all of it.
  redact: (_field, value) => value,

  describe(card, field, answer) {
    const edited = typeof answer.values[field] === 'string';
    // A revision may take the approvals off the card. An edit still gets its line then, since its plain value is the sentence.
    const removed = !card.approvals?.length;
    if (removed && !edited) return undefined;
    const i = indexOf(field);
    const a = card.approvals?.[i];
    if (!a && !removed) return '';
    const r = answer.approvalResults?.[i];
    // The line holds neither the sentence nor the label, both the agent's words: the channel may type it into the pane,
    // and a model could read them there as the person speaking. No string comparison would keep a label safe.
    // Only a recorded send reads as sent: an answer with no result entry says nothing about the pane.
    // An edit adds one fixed clause and quotes neither text: what the person took out would read as theirs in the pane, and
    // what they typed already reached it once.
    const yes = edited ? 'approved with your sentence edited' : 'approved';
    const done = answer.late ? 'not sent, because the card was closed when the person answered'
      : !answer.values[field] ? 'not approved'
      : r && 'sentAt' in r && typedOther(r) ? `${yes}, but the machine that types it reported other text than the person signed, so check the pane`
      : r && 'sentAt' in r ? `${yes}, and ${edited ? 'the edited' : 'your'} sentence was typed into the pane at ${new Date(r.sentAt).toISOString().slice(11, 16)} UTC`
      : r && 'error' in r ? (r.reason === 'uncertain' ? `${yes}, and ${CLAUSES.uncertain}` : `${yes}, but not sent: ${failure(r)}`)
      : r && 'sendingAt' in r ? `${yes}, and it is being typed into the pane now`
      : removed ? `${yes}, but not sent: ${CHANGED}`
      : `${yes}, but the inbox recorded no send`;
    return `Approval ${i + 1}${a ? ` for pane ${a.pane}` : ''}: ${done}.`;
  },

  // The agent writes the template of a widget response, so an edit fills it as a plain yes.
  inTemplate: (_field, value) => (typeof value === 'string' ? true : value),

  // A sentence typed into a pane cannot be taken back, and one not typed yet is already on its way.
  revoke: () => {},
};
