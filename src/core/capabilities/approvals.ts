// Approvals: sentences on a card that the inbox types into herdr panes when the person turns them on. The answer holds
// approval_<i> for each, and approvalResults says what became of each one.
import { randomId } from '../crypto.ts';
import { InboxError } from '../errors.ts';
import type { Answer, Approval, ApprovalPlace, ApprovalResult, Card, NewCard } from '../types.ts';
import type { Capability, Machine } from './capability.ts';

export const PANE_ID = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/;
export const MAX_APPROVALS = 5;
export const MAX_APPROVAL_CHARS = 1000;
const MAX_APPROVAL_LABEL_CHARS = 120;

const NO_SENDER = 'this inbox does not send approvals: only an inbox on the computer that runs herdr types into a pane';

const asks = (input: unknown): boolean => input !== undefined && input !== null;

/** The refusal of an answer to a version whose sentences the person did not read. The inbox writes it itself. */
const CHANGED = 'the card changed after you answered it: answer it again to send this';

/** Why a send failed, as the agent's line says it: one of the fixed clauses, with nothing quoted. A sender's message may
 * quote the sentence, respaced or cut, so no rewrite of it is safe. The raw message goes to the log and the result. */
function failure(error: string): string {
  if (error === CHANGED) return CHANGED;
  if (/^herdr has no pane /.test(error)) return 'no pane';
  if (/^the input box in pane \S+ (holds a draft|still shows)/.test(error)) return 'the input box held text';
  return 'the inbox could not type it';
}

/** Text as a label is compared with a sentence: in one Unicode form, without the characters that draw nothing, without
 * case, and with each run of space as one. A letter of another script that looks the same still differs. */
const folded = (text: string): string => text.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').replace(/\s+/g, ' ').trim().toLowerCase();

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
    if (typeof text !== 'string' || !text.trim()) throw new InboxError(400, `${at}: text must be the message to send`);
    if (text.length > MAX_APPROVAL_CHARS) throw new InboxError(400, `${at}: text must be at most 1,000 characters`);
    // herdr reads an argument that starts with a dash as an option, and takes no -- before the text.
    if (text.startsWith('-')) throw new InboxError(400, `${at}: text must not start with a dash`);
    if (label !== undefined && (typeof label !== 'string' || label.length > MAX_APPROVAL_LABEL_CHARS)) throw new InboxError(400, `${at}: label must be at most ${MAX_APPROVAL_LABEL_CHARS} characters`);
    const kept = cleanPlace(places?.[i]);
    return { pane, text, ...(label ? { label } : {}), ...(kept ? { place: kept } : {}) };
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
    const was = (version === card.version ? card : card.history?.find((h) => h.version === version))?.approvals?.[i];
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

  needs: (input: NewCard) => (asks(input.approvals) ? { machine: 'type', refusal: NO_SENDER } : 'none'),

  // What herdr says about each approval's pane, one entry per approval, empty when herdr does not know the pane. The
  // check runs first, so a card that would be refused is refused before its files are stored.
  async prepare(input: NewCard, machine: Machine) {
    const list = clean(input.approvals, input.kind ?? 'ask');
    const describe = machine.type?.describe?.bind(machine.type);
    if (!list || !describe) return undefined;
    return Promise.all(list.map((a) => describe(a.pane).catch(() => undefined)));
  },

  decide(card, values, context) {
    const { version, late } = context.answer;
    // Approvals on a closed card are never sent, so a late answer does not keep any as approved.
    if (late) return { values: {} };
    const kept = carried(card, context.before);
    const record: Partial<Answer> = kept.some(Boolean) ? { approvalResults: kept } : {};
    const sender = context.machine.type;
    const list = card.approvals;
    // Only the person's answer types. An agent's call keeps the values and sends nothing.
    if (!sender || context.by?.role !== 'owner' || card.kind === 'system' || !list?.length) return { values, record };
    const results: ApprovalResult[] = list.map((_, i) => kept[i] ?? null);
    const claimed: { index: number; claim: string }[] = [];
    list.forEach((_, i) => {
      const r = results[i];
      if (values[`approval_${i}`] !== true || (r && !('error' in r))) return;
      // The person read other sentences on the version they answered, so the inbox sends none of the new ones.
      if (version !== card.version) { results[i] = { error: CHANGED, version: card.version }; return; }
      const claim = randomId();
      results[i] = { sendingAt: context.now(), claim, version: card.version };
      claimed.push({ index: i, claim });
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
        for (const { index: i, claim } of claimed) {
          const a = list[i]!;
          let result: { sentAt: number } | { error: string };
          try {
            await sender.send(a.pane, a.text);
            result = { sentAt: context.now() };
          } catch (e) {
            result = { error: e instanceof Error ? e.message : String(e) };
            context.log(`approval ${i + 1} of card ${card.id} not typed into pane ${a.pane}: ${result.error}`);
          }
          const current = answer.read();
          const held = current?.approvalResults?.[i];
          if (!current || !held || !('sendingAt' in held) || held.claim !== claim) {
            context.log(`approval ${i + 1} of card ${card.id}: the claim moved on, so the outcome of this send is not recorded`);
            continue;
          }
          const next = [...(current.approvalResults ?? [])];
          // The claim says which version's sentence this send is, as an answer saved meanwhile may have moved it on.
          next[i] = { ...result, version: held.version ?? card.version };
          answer.write({ ...current, approvalResults: next });
        }
      },
    };
  },

  // An approval is a yes or a no, and what became of it: observers may see both.
  redact: (_field, value) => value,

  // The line names the approval by the agent's own label, never by the sentence. The line can reach the session as plain
  // text, and a model could read its own sentence there as the person speaking.
  describe(card, field, answer) {
    if (!card.approvals?.length) return undefined;
    const i = Number(field.slice('approval_'.length));
    const a = card.approvals[i];
    if (!a) return '';
    const r = answer.approvalResults?.[i];
    // The label is the agent's words too, so it is quoted and attributed. One that holds a sentence, or is part of one,
    // is left out, since a part of the sentence reads as the person's speech as well as the whole does.
    const label = a.label ? folded(a.label) : '';
    const spoken = [card, ...(card.history ?? [])].flatMap((c) => c.approvals ?? []).some((x) => {
      const sentence = folded(x.text);
      return label.includes(sentence) || sentence.includes(label);
    });
    const named = label && !spoken ? ` (your label: ${JSON.stringify(a.label)})` : '';
    // Only a recorded send reads as sent: an answer with no result entry says nothing about the pane.
    const done = answer.late ? 'not sent, because the card was closed when the person answered'
      : !answer.values[field] ? 'not approved'
      : r && 'sentAt' in r ? `approved, and the inbox typed your sentence into the pane at ${new Date(r.sentAt).toISOString().slice(11, 16)} UTC`
      : r && 'error' in r ? `approved, but not sent: ${failure(r.error)}`
      : r && 'sendingAt' in r ? 'approved, and the inbox is typing it into the pane now'
      : 'approved, but the inbox recorded no send';
    return `Approval ${i + 1} for pane ${a.pane}${named}: ${done}.`;
  },

  // A sentence typed into a pane cannot be taken back, and one not typed yet is already on its way.
  revoke: () => {},
};
