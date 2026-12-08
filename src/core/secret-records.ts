// The inbox's record of one secret an agent holds. The record is what makes a grant something the person can see and
// take back: it carries the metadata, the ciphertext sealed to the session that received it, and the moment the grant
// ended. The inbox never holds a plain value, and a record holds no ciphertext once it ends. SPEC.md#secrets-the-person-holds
// describes the routes and the rules.
import { randomId } from './crypto.ts';
import { GRANT_DEFAULT_MS, GRANT_MAX_MS, type AccessGrant } from './secret-sources.ts';
import type { Sealed, SecretInfo, SecretRecord } from './types.ts';

/** A typed value's record lasts as long as the session's grant for it, one clock for both: the max age the card states,
 * or this hour for a card that a session from before card-stated max ages posted. */
export const TYPED_RETENTION_MS = GRANT_DEFAULT_MS;

/** The longest a person may extend a record, from the day it was received. An agent may only shorten one. */
export const MAX_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** How long an ended record stays listed, so the person can see what an agent held and when it stopped. */
export const TOMBSTONE_MS = 7 * 24 * 60 * 60_000;

/** The most sessions whose openings a record remembers, so a long-lived grant cannot grow without bound. */
export const MAX_OPENED_BY = 8;

export function newSecretId(): string {
  return randomId(6);
}

/** A record as every client reads it: metadata only, and never the token that posted its card. */
export function secretInfo(record: SecretRecord): SecretInfo {
  const { token: _token, sealed: _sealed, openedBy: _openedBy, told: _told, ...info } = record;
  return info;
}

/** Whether a record can still be opened: it is live and its deadline has not passed. The state and the clock are
 * checked together, so a record whose deadline passed but which no alarm has swept is already dead. */
export function secretLive(record: SecretRecord | undefined, now: number): boolean {
  return record !== undefined && record.state === 'live' && record.expiresAt > now;
}

/** End a record: the ciphertext goes, the metadata stays as a tombstone until the sweep drops it. */
export function endSecret(record: SecretRecord, state: 'revoked' | 'expired' | 'forgotten', endedBy: 'person' | 'agent' | 'clock', at: number): SecretRecord {
  const { sealed: _sealed, ...rest } = record;
  return { ...rest, state, endedAt: at, endedBy };
}

/** The reason a stream hears for an end, which is the state the record took. */
export function endReason(state: SecretRecord['state']): 'revoked' | 'forgotten' | 'expired' {
  return state === 'forgotten' ? 'forgotten' : state === 'expired' ? 'expired' : 'revoked';
}

/** Remember that a token opened this record, keeping the newest few, so an end reaches each session that holds it. */
export function noteOpened(record: SecretRecord, token: string): string[] {
  const opened = [token, ...(record.openedBy ?? []).filter((t) => t !== token)].slice(0, MAX_OPENED_BY);
  return opened;
}

/** The ceiling a record starts with. A value the person typed lasts the session's grant; one a source released lasts
 * the ceiling the person chose on the card, which is at most `GRANT_MAX_MS` past the answer. */
export function initialCeiling(kind: 'typed' | 'source', receivedAt: number, until?: number, maxAge?: number): number {
  if (kind === 'typed') {
    // A card that states no max age, or one that is not a number of milliseconds above 0, gets the default.
    const age = typeof maxAge === 'number' && Number.isFinite(maxAge) && maxAge > 0 ? maxAge : TYPED_RETENTION_MS;
    return receivedAt + Math.min(age, GRANT_MAX_MS);
  }
  const asked = typeof until === 'number' && Number.isFinite(until) ? until : receivedAt + GRANT_DEFAULT_MS;
  return Math.min(asked, receivedAt + GRANT_MAX_MS);
}

/** Whether an answer value is the grant of one candidate, as the page sends it. */
export function isGrantValue(v: unknown): v is AccessGrant {
  if (!v || typeof v !== 'object') return false;
  const g = v as Partial<AccessGrant>;
  return typeof g.case === 'string' && typeof g.grant === 'string' && typeof g.source === 'string'
    && typeof g.instance === 'string' && typeof g.until === 'number' && !!g.sealed && typeof g.sealed === 'object'
    && typeof g.sealed.alg === 'string' && typeof g.sealed.data === 'string';
}

/** Whether two sealed values carry the same bytes, so a re-sent answer keeps the record it already had. */
export function sameSealed(a: Sealed, b: Sealed): boolean {
  return a.alg === b.alg && a.key === b.key && a.iv === b.iv && a.data === b.data;
}
