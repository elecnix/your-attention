// Your own inbox's one-time code keys: one file, otp-keys.json, in the inbox's home folder beside owner-token, of mode
// 0600 in a folder of mode 0700. A TOTP key can't be stored as a hash, since the inbox computes each code with the key
// itself, so the file's mode is what protects it: only the user that runs the inbox reads it. The inbox reads a key only
// inside a redemption. SPEC.md#key-storage says why this is the exception to the rule that tokens are hashed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { base32Decode, base32Encode, KEK_TEXT, newKek, type FileOtpKeys } from '../core/otp.ts';
import { writePrivate } from './home.ts';

export const OTP_KEYS_FILE = 'otp-keys.json';
/** The opening secret a hosted inbox seals its keys under. A paired client holds this file, mode 0600, and sends the
 * value for one mint; the inbox never stores the value or the key it opens. */
export const OTP_KEK_FILE = 'otp-kek';

/** The opening secret this client holds, or undefined when it holds none. It throws when the file is not a secret,
 * so a mistyped paste is refused here rather than at a mint. */
export function readKek(home: string): string | undefined {
  let text: string;
  try { text = fs.readFileSync(path.join(home, OTP_KEK_FILE), 'utf8').trim(); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  if (!KEK_TEXT.test(text)) throw new Error(`${OTP_KEK_FILE} is not an opening secret: it is 32 bytes as 64 lowercase hex digits, such as the one \`your-attention otp kek\` prints`);
  return text;
}

/** The opening secret this client holds, made and written at mode 0600 when it holds none. */
export function ensureKek(home: string): { kek: string; made: boolean } {
  const before = readKek(home);
  if (before) return { kek: before, made: false };
  const kek = newKek();
  writePrivate(path.join(home, OTP_KEK_FILE), `${kek}\n`);
  return { kek, made: true };
}

/** Store the opening secret a person pasted, so this client can supply it at a mint. */
export function saveKek(home: string, text: string): string {
  const kek = String(text ?? '').trim().toLowerCase();
  if (!KEK_TEXT.test(kek)) throw new Error('an opening secret is 32 bytes as 64 lowercase hex digits, such as the one `your-attention otp kek` prints');
  writePrivate(path.join(home, OTP_KEK_FILE), `${kek}\n`);
  return kek;
}

export function fileOtpKeys(home: string, machine: string): FileOtpKeys {
  const file = path.join(home, OTP_KEYS_FILE);
  const shown = home === path.join(os.homedir(), '.your-attention') ? `~/.your-attention/${OTP_KEYS_FILE}` : file;
  const read = (): Record<string, string> => {
    let text: string;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw e;
    }
    // JSON.parse quotes the text near a fault in its message, and this text is keys, so the error names the file alone.
    let keys: unknown;
    try { keys = JSON.parse(text); } catch { keys = undefined; }
    if (!keys || typeof keys !== 'object' || Array.isArray(keys)) throw new Error(`${shown} is not a JSON object of labels and keys`);
    return keys as Record<string, string>;
  };
  /** The keys to write over, for a change. A file that does not parse moves aside, with mode 0600, so enrolling again
   * replaces it and the person can still recover the other keys it held. */
  const forWrite = (): Record<string, string> => {
    try { return read(); } catch (e) {
      if (!fs.existsSync(file)) throw e;
      const aside = `${file}.broken-${Date.now()}`;
      fs.renameSync(file, aside);
      // It may still hold keys, so only this user reads it, whatever mode the broken file had.
      fs.chmodSync(aside, 0o600);
      return {};
    }
  };
  return {
    mode: 'file',
    holder: `your own inbox on ${machine}, in ${shown}, which only its user reads`,
    save: async (label, key) => { writePrivate(file, `${JSON.stringify({ ...forWrite(), [label]: base32Encode(key) }, null, 2)}\n`); },
    load: async (label) => {
      const keys = read();
      return Object.hasOwn(keys, label) ? base32Decode(String(keys[label])) : undefined;
    },
    remove: async (label) => {
      const keys = forWrite();
      if (!Object.hasOwn(keys, label)) return;
      delete keys[label];
      writePrivate(file, `${JSON.stringify(keys, null, 2)}\n`);
    },
  };
}
