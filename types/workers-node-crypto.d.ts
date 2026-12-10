// The parts of node:crypto and node:buffer that the Worker uses, which workerd provides with nodejs_compat, on by default from the
// Worker's compatibility date. @cloudflare/workers-types does not declare it, and @types/node would bring the rest of
// Node into the Worker's types, so the Worker's typecheck reads this file alone. src/cloudflare/row-seal.ts uses it.
declare module 'node:crypto' {
  interface Cipher {
    setAAD(ad: Uint8Array): this;
    update(data: Uint8Array): Uint8Array;
    final(): Uint8Array;
    getAuthTag(): Uint8Array;
  }
  interface Decipher {
    setAAD(ad: Uint8Array): this;
    setAuthTag(tag: Uint8Array): this;
    update(data: Uint8Array): Uint8Array;
    final(): Uint8Array;
  }
  interface Hmac {
    update(data: string | Uint8Array): Hmac;
    digest(encoding: 'hex'): string;
  }
  export function createCipheriv(algorithm: 'aes-256-gcm', key: Uint8Array, iv: Uint8Array): Cipher;
  export function createDecipheriv(algorithm: 'aes-256-gcm', key: Uint8Array, iv: Uint8Array): Decipher;
  export function createHmac(algorithm: 'sha256', key: Uint8Array): Hmac;
  export function hkdfSync(digest: 'sha256', key: Uint8Array, salt: Uint8Array, info: string, length: number): ArrayBuffer;
  export function randomBytes(size: number): Uint8Array;
}

declare module 'node:buffer' {
  export class Buffer extends Uint8Array {
    static from(data: ArrayBufferLike, byteOffset?: number, length?: number): Buffer;
    static from(data: string, encoding: 'base64'): Buffer;
    toString(encoding?: 'base64'): string;
  }
}
