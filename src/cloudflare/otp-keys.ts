// The hosted inbox's one-time code keys. A key reaches this inbox only as ciphertext under the opening secret that the
// person's paired clients hold: AES-256-GCM with the key's label as associated data, written by a client, and opened by
// the inbox only inside one mint, for as long as that request runs. A dump of the storage, and the Worker's own
// environment, open nothing. Rows an earlier scheme encrypted under the Worker secret OTP_KEY_SECRET read as legacy: the
// inbox refuses them and says to enroll the key again. SPEC.md#key-storage says why this is the exception to the rule
// that tokens are hashed, and why the secret a key is sealed under never rests here.
import { isOtpSeal, type OtpSeal, type SealedOtpKeys, type StoredOtpKey } from '../core/otp.ts';
import type { Storage } from '../core/storage.ts';

/** What the store keeps for a key: the box a client sealed, or the fields of the AES-GCM blob the Worker secret opened. */
interface StoredRow {
  box?: OtpSeal;
  iv?: string;
  data?: string;
}

export function sealedOtpKeys(store: Storage): SealedOtpKeys {
  const row = (label: string) => store.get<StoredRow>('otpsealed', label);
  // A row an earlier scheme wrote carries the blob at its top level, and no box.
  const legacy = (r: StoredRow | undefined): boolean => !!r && !isOtpSeal(r.box);
  return {
    mode: 'sealed',
    holder: 'the hosted inbox, sealed under the opening secret your paired clients hold, which it reads for one code and never keeps',
    save: async (label, box) => {
      if (!isOtpSeal(box)) throw new Error('a sealed key is the box a client made: its iv and its ciphertext, as text');
      store.put('otpsealed', label, { box });
    },
    load: async (label): Promise<StoredOtpKey | undefined> => {
      const r = row(label);
      if (!r) return undefined;
      if (legacy(r)) return { kind: 'legacy' };
      return { kind: 'box', box: r.box! };
    },
    remove: async (label) => { store.delete('otpsealed', label); },
  };
}
