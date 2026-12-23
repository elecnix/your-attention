// The sealed approvals that wait for a carrier: a carrier is a paired client that types an approved sentence on its own
// computer, and the person's page sealed each one to its key and signed it with their passkey. The inbox keeps the
// ciphertext in a record of its own, puts it on the carrier's socket, and writes what the carrier reports. It cannot read
// a record and it never holds the sentence. docs/spawners.md and SPEC.md, "Delivering to a carrier".
import { approvalDigest, isDigest, keyId } from './approval-payload.ts';
import { EXPIRED_AT_INBOX, TYPE_FAILURES, claimOf, type ApprovalSaid, type SignedDelivery, type TypeFailure, type TypeOutcome, type TypingClient } from './typing.ts';
import type { Storage } from './storage.ts';
import type { SpawnerLink, Spawners } from './spawners.ts';
import type { DeliveryRecord, Origin } from './types.ts';

/** How long after the answer a sealed approval may wait. A page signs it with 5 minutes to live, so a carrier that comes
 * back later refuses it as expired, and the inbox ends the wait at the same moment: the agent never waits longer. */
export const DELIVERY_WINDOW_MS = 5 * 60_000;

const DETAIL_CHARS = 300;
const UNCERTAIN_DETAIL = 'it may have been typed: check the pane, then approve again';
const EXPIRED_DETAIL = EXPIRED_AT_INBOX;

/** What a carrier's report settles. A claim the answer no longer holds as waiting takes nothing from it. */
export type Settle = (record: DeliveryRecord, outcome: TypeOutcome) => void;

export class Deliveries {
  private readonly store: Storage;
  private readonly now: () => number;
  private readonly spawners: Spawners;
  private readonly settle: Settle;
  private readonly closed: (card: string) => boolean;

  constructor(store: Storage, now: () => number, spawners: Spawners, settle: Settle, closed: (card: string) => boolean = () => false) {
    this.store = store;
    this.now = now;
    this.spawners = spawners;
    this.settle = settle;
    this.closed = closed;
    spawners.deliveries = this;
  }

  /** The remote half of the inbox's typing client. It types nothing itself: it stores the sealed approval and says the
   * claim now waits for the carrier. */
  client(): TypingClient {
    return {
      serves: (origin) => this.spawners.carriers(origin).length > 0,
      needsSealed: () => true,
      refuse: (origin, delivery, said) => this.refuse(origin, delivery, said),
      waiting: (claim) => this.store.list<DeliveryRecord>('deliveries').some((r) => r.claim === claim),
      recall: () => undefined,
      type: async (request) => {
        const { id, card, version, index, pane, delivery } = request;
        if (!delivery) return { type: 'type-failed', id, reason: 'error', detail: 'the answer carried no signed approval for this machine' };
        if (!this.store.get<DeliveryRecord>('deliveries', id)) {
          // An earlier claim of this approval that no socket took is superseded by this one, and is not typed.
          for (const old of this.store.list<DeliveryRecord>('deliveries')) if (old.card === card && old.index === index && old.state === 'stored') this.store.delete('deliveries', old.id);
          const record: DeliveryRecord = { id, card, version, index, pane, claim: claimOf(id), spawner: delivery.spawner, sealed: delivery.sealed, digest: delivery.digest, ...(request.origin ? { origin: { ...(typeof request.origin.host === 'string' ? { host: request.origin.host } : {}), ...(typeof request.origin.machine === 'string' ? { machine: request.origin.machine } : {}) } } : {}), state: 'stored', createdAt: this.now() };
          this.store.put('deliveries', id, record);
          this.send(record);
        }
        return { type: 'type-queued', id };
      },
    };
  }

  /** Why the signed approval of an answer cannot go to a carrier for a card from `origin`, or undefined. The inbox cannot
   * open the sealed value, so it computes the digest from what the answer records. A page that signed other text, or
   * another version, states a digest that differs, or one the carrier refuses for the bytes it opens. */
  private async refuse(origin: Origin | undefined, delivery: SignedDelivery, said: ApprovalSaid): Promise<string | undefined> {
    const { spawner, digest, nonce, expiresAt } = delivery;
    if (!this.spawners.carriers(origin).some((c) => c.row.id === spawner)) return `names ${spawner.slice(0, 64)}, which is no carrier paired for this card's machine that says it types`;
    const key = this.spawners.carrierKey(spawner);
    if (!key || digest !== await approvalDigest({ ...said, carrier: await keyId(key), nonce, expiresAt })) return 'signs something else than this answer records: the sentence, the card version, the pane and the carrier must be the signed ones. Ask for the passkey again';
    return undefined;
  }

  /** Put a record on its carrier's socket when one is open. */
  private send(record: DeliveryRecord): void {
    const { id, card, version, index, pane, sealed, digest } = record;
    // A carrier whose last hello left out the card's machine waits, as a start request does.
    if (!this.spawners.carriers(record.origin).some((c) => c.row.id === record.spawner && c.connected)) return;
    if (!this.spawners.sendTo(record.spawner, { type: 'type', id, card, version, index, pane, sealed, digest })) return;
    if (record.state === 'stored') this.store.put<DeliveryRecord>('deliveries', id, { ...record, state: 'sent' });
  }

  /** A carrier said hello: every record that waits for it goes, and one it already got goes again. A record that never
   * reached a socket and whose card the person dismissed or the agent closed since is withdrawn, so a sentence nobody
   * wants any more is not typed when the carrier comes back. */
  hello(spawner: string): void {
    for (const r of this.store.list<DeliveryRecord>('deliveries')) {
      if (r.spawner !== spawner) continue;
      if (r.state === 'stored' && this.closed(r.card)) this.end(r, { type: 'type-failed', id: r.id, reason: 'expired', detail: EXPIRED_DETAIL });
      else this.send(r);
    }
  }

  /** A carrier reported. Only the carrier that holds a record settles it. */
  report(spawner: string, link: SpawnerLink, msg: Record<string, unknown>): void {
    const id = String(msg['id'] ?? '');
    const record = this.store.get<DeliveryRecord>('deliveries', id);
    // A claim that settled already, by a report, by the sweep or by a removal, has no record. A late report changes nothing
    // and is acknowledged, so the carrier's journal stops offering it. The agent hears nothing from it.
    if (!record) return link.send({ type: 'ack', id });
    // A record the carrier holds may be reported while it still reads `stored`: only that carrier got the frame and
    // knows its id, so a write that did not follow the send changes nothing for the report.
    if (record.spawner !== spawner) return link.send({ type: 'error', id, error: 'no delivery of this carrier has this id' });
    let outcome: TypeOutcome;
    if (msg['type'] === 'type-sent') {
      // A carrier from before the digest reports none, and the owner then reads that the text is not confirmed.
      const digest = msg['digest'];
      if (digest !== undefined && !isDigest(digest)) return link.send({ type: 'error', id, error: 'digest must be the SHA-256 of the signed bytes, in base64url' });
      outcome = { type: 'type-sent', id, at: typeof msg['at'] === 'number' && Number.isSafeInteger(msg['at']) ? msg['at'] : this.now(), ...(digest === undefined ? {} : { digest }) };
    } else {
      const reason = msg['reason'];
      if (typeof reason !== 'string' || !(TYPE_FAILURES as readonly string[]).includes(reason)) return link.send({ type: 'error', id, error: `reason must be one of ${TYPE_FAILURES.join(', ')}` });
      const detail = typeof msg['detail'] === 'string' ? msg['detail'].slice(0, DETAIL_CHARS) : '';
      outcome = { type: 'type-failed', id, reason: reason as TypeFailure, detail };
    }
    this.end(record, outcome);
    link.send({ type: 'ack', id });
  }

  /** The record is settled first, and then it goes, so a crash between the two leaves a record whose report stands. */
  private end(record: DeliveryRecord, outcome: TypeOutcome): void {
    this.settle(record, outcome);
    this.store.delete('deliveries', record.id);
  }

  /** A carrier was removed. What it held may have been typed, and no report can come. */
  dropped(spawner: string): void {
    for (const r of this.store.list<DeliveryRecord>('deliveries')) {
      if (r.spawner !== spawner) continue;
      this.end(r, r.state === 'sent' ? { type: 'type-failed', id: r.id, reason: 'uncertain', detail: UNCERTAIN_DETAIL } : { type: 'type-failed', id: r.id, reason: 'expired', detail: EXPIRED_DETAIL });
    }
  }

  /** The platform alarm: a record past its window ends. One that never reached a socket expired. One that did may have
   * been typed, so it is uncertain, and no second send is offered for it. A record whose card is gone is dropped. */
  sweep(cardGone: (card: string) => boolean): void {
    const now = this.now();
    for (const r of this.store.list<DeliveryRecord>('deliveries')) {
      if (cardGone(r.card)) { this.store.delete('deliveries', r.id); continue; }
      if (r.state === 'stored' && this.closed(r.card)) { this.end(r, { type: 'type-failed', id: r.id, reason: 'expired', detail: EXPIRED_DETAIL }); continue; }
      if (now < r.createdAt + DELIVERY_WINDOW_MS) continue;
      this.end(r, r.state === 'sent' ? { type: 'type-failed', id: r.id, reason: 'uncertain', detail: UNCERTAIN_DETAIL } : { type: 'type-failed', id: r.id, reason: 'expired', detail: EXPIRED_DETAIL });
    }
  }

  /** When the alarm must next look at a record. */
  deadlines(): number[] {
    return this.store.list<DeliveryRecord>('deliveries').map((r) => r.createdAt + DELIVERY_WINDOW_MS);
  }
}
