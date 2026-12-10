// The seal of each stored row of a sealed hosted inbox, synchronous, so a `Storage` call opens or seals its row inside
// the call. It runs on node:crypto, which workerd provides with nodejs_compat, on by default from the compatibility
// date this Worker declares. src/core/store-seal.ts seals the same way with Web Crypto: HKDF-SHA-256 from K with the
// label `store` for the AES-256-GCM key and `row` for the HMAC that names a row, the 12-byte IV before the ciphertext
// and its tag, and the check as an HMAC-SHA-256 of a fixed label under K. So a row one of them seals, the other opens.
// Nothing here logs, and no error message carries the key or a value.
import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { CHECK_LABEL } from '../core/store-seal.ts';

const enc = new TextEncoder();

/** `length` is 32 bytes for the AES key, and 64 for the HMAC key, the block of SHA-256, which is the length Web
 * Crypto derives an HMAC key at when none is named. */
function derive(key: Uint8Array, label: string, length: number): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', key, new Uint8Array(0), label, length));
}

/** The keys an open inbox seals and opens its rows with. They live in memory only, until the object locks. */
export class RowKeys {
  private readonly store: Uint8Array;
  private readonly row: Uint8Array;
  /** How many rows this key opened, which a test reads to show what an open costs. */
  opened = 0;

  private constructor(store: Uint8Array, row: Uint8Array) {
    this.store = store;
    this.row = row;
  }

  static derive(key: Uint8Array): RowKeys {
    return new RowKeys(derive(key, 'store', 32), derive(key, 'row', 64));
  }

  /** Seal a stored value: the IV, then the ciphertext and its tag. */
  seal(ad: string, plain: Uint8Array): Uint8Array {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.store, iv);
    cipher.setAAD(enc.encode(ad));
    const body = cipher.update(plain);
    const last = cipher.final();
    const tag = cipher.getAuthTag();
    const out = new Uint8Array(12 + body.length + last.length + tag.length);
    out.set(iv);
    out.set(body, 12);
    out.set(last, 12 + body.length);
    out.set(tag, 12 + body.length + last.length);
    return out;
  }

  /** Open a stored value. A wrong key, other associated data or a changed byte throws. */
  open(ad: string, sealed: Uint8Array): Uint8Array {
    if (sealed.length < 12 + 16) throw new Error('a sealed value is too short');
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.store, sealed.subarray(0, 12));
      decipher.setAAD(enc.encode(ad));
      decipher.setAuthTag(sealed.subarray(sealed.length - 16));
      const body = decipher.update(sealed.subarray(12, sealed.length - 16));
      const last = decipher.final();
      this.opened++;
      const out = new Uint8Array(body.length + last.length);
      out.set(body);
      out.set(last, body.length);
      return out;
    } catch {
      throw new Error('a sealed value did not open: the key, its place or its bytes differ');
    }
  }

  /** The id a sealed row is stored under: an HMAC of its collection and its own id, in hex. */
  rowId(collection: string, id: string): string {
    return createHmac('sha256', this.row).update(`${collection}\n${id}`).digest('hex').slice(0, 40);
  }
}

/** Base64, both ways, in native code: a row's sealed bytes are stored as base64 text. */
export const base64 = {
  encode: (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64'),
  decode: (text: string): Uint8Array => Buffer.from(text, 'base64'),
};

/** The check value the inbox stores to refuse a wrong key, in hex. */
export function rowKeyCheck(key: Uint8Array): string {
  return createHmac('sha256', key).update(CHECK_LABEL).digest('hex');
}
