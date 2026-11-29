// The hosted inbox's one-time code keys. Each key reaches this inbox only as a wrap the person's device made: RSA-OAEP
// wraps the AES key that seals the key's bytes, and the device keeps the private half, so the Durable Object's storage
// holds ciphertext its own code cannot open. A code is computed on a device that stores a wrap, when a redemption asks
// it, so a dump of the storage plus the Worker's environment yields no key. Rows an earlier scheme encrypted under the
// Worker secret OTP_KEY_SECRET read as legacy: the inbox refuses them and says to enroll the key again.
import type { DeviceOtpKeys, StoredOtpKey } from '../core/otp.ts';
import type { Sealed } from '../core/types.ts';
import type { Storage } from '../core/storage.ts';

/** What the store keeps for a key: one wrap per device, or the fields of the AES-GCM blob the Worker secret opened. */
interface StoredRow {
  wraps?: Record<string, Sealed>;
  iv?: string;
  data?: string;
}

export function deviceOtpKeys(store: Storage): DeviceOtpKeys {
  const row = (label: string) => store.get<StoredRow>('otpsealed', label);
  const legacy = (r: StoredRow | undefined): boolean => !!r && (!!r.iv || !r.wraps || Array.isArray(r.wraps));
  return {
    mode: 'device',
    holder: 'the hosted inbox, sealed to your devices, which it cannot open: a code needs one of them online',
    save: async (label, device, wrapped) => {
      const before = row(label);
      // A row an earlier scheme wrote opens nothing, so it goes: a wrap keeps the other wraps the devices made.
      const wraps = before && !legacy(before) && before.wraps ? { ...before.wraps, [device]: wrapped } : { [device]: wrapped };
      store.put('otpsealed', label, { wraps });
    },
    load: async (label): Promise<StoredOtpKey | undefined> => {
      const r = row(label);
      if (!r) return undefined;
      if (legacy(r)) return { kind: 'legacy' };
      return { kind: 'device', wraps: r.wraps ?? {} };
    },
    drop: async (label, device) => {
      const r = row(label);
      if (!r?.wraps || legacy(r)) return;
      const wraps = { ...r.wraps };
      delete wraps[device];
      if (Object.keys(wraps).length) store.put('otpsealed', label, { wraps });
      else store.delete('otpsealed', label);
    },
    remove: async (label) => { store.delete('otpsealed', label); },
  };
}
