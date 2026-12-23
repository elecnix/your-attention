// A carrier's side of a delivery: the inbox sends a `type` frame, and the carrier answers with one outcome. The journal
// answers first, so a frame the inbox sends again reports what happened and types nothing. Only a payload that passes
// every check of the sealed approval reaches the pane. SPEC.md, "Delivering to a carrier".
import { isDigest, openApproval, PayloadRefusal, type CarrierPins, type Nonces } from './approval-payload.ts';
import { isSealed } from './sealed.ts';
import { carrier, type Journal, type PaneTyper, type TypeFailure, type TypeOutcome } from './typing.ts';
import type { Sealed } from './types.ts';

/** What the inbox sends a carrier to type. It names the approval, and holds the sealed payload: never the sentence. */
export interface TypeFrame {
  type: 'type';
  id: string;
  card: string;
  version: number;
  index: number;
  pane: string;
  sealed: Sealed;
  /** The SHA-256 of the signed bytes, which the inbox checked against the answer. An inbox from before it sends none. */
  digest?: string | undefined;
}

const text = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= 500;
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** A `type` frame of the right shape, reduced to its own fields, or undefined. */
export function parseTypeFrame(raw: unknown): TypeFrame | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const f = raw as Record<string, unknown>;
  if (f['type'] !== 'type' || !text(f['id']) || !text(f['card']) || !text(f['pane']) || !count(f['version']) || !count(f['index']) || !isSealed(f['sealed']) || (f['digest'] !== undefined && !isDigest(f['digest']))) return undefined;
  const { alg, key, iv, data } = f['sealed'];
  return { type: 'type', id: f['id'], card: f['card'], version: f['version'], index: f['index'], pane: f['pane'], sealed: { alg, key, iv, data }, ...(isDigest(f['digest']) ? { digest: f['digest'] } : {}) };
}

export interface Deliverer {
  handle(frame: TypeFrame): Promise<TypeOutcome>;
}

export interface DelivererOptions {
  /** The key pair and the one passkey this carrier believes, or none until the person pins one. */
  pins: CarrierPins | undefined | (() => CarrierPins | undefined | Promise<CarrierPins | undefined>);
  nonces: Nonces;
  typer: PaneTyper;
  journal: Journal;
  now?: () => number;
  /** One line for the carrier's log, which may name why a payload was refused. The inbox is told only the reason. */
  log?: (line: string) => void;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The carrier's whole rule for a frame. A request the journal knows is reported from the journal alone, before any
 * check of the payload, because an id the carrier typed must read as typed however old its payload is now. */
export function deliverer(opts: DelivererOptions): Deliverer {
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const typing = carrier(opts.typer, opts.journal, now);
  return {
    async handle(frame) {
      const { id, card, version, index, pane } = frame;
      const failed = (reason: TypeFailure, detail: string): TypeOutcome => ({ type: 'type-failed', id, reason, detail });
      if (opts.journal.read(id)) return typing.type({ id, card, version, index, pane, text: '' });
      const pins = typeof opts.pins === 'function' ? await opts.pins() : opts.pins;
      if (!pins) return failed('refused', 'this carrier has no passkey pinned: pin one with trust here first');
      let payload;
      try {
        payload = await openApproval(frame.sealed, pins, { expected: { card, version, index, pane, digest: frame.digest }, nonces: opts.nonces, now, id });
      } catch (e) {
        if (e instanceof PayloadRefusal) {
          log(`refused ${id}: ${e.message}`);
          return failed(e.expired ? 'expired' : 'refused', e.message);
        }
        return failed('error', message(e));
      }
      return typing.type({ id, card, version, index, pane, text: payload.text, digest: payload.digest });
    },
  };
}
