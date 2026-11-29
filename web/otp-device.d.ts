// The page's one-time code helpers: this browser's device key, the six-digit codes, and the answer to a request.
export declare function base32Decode(text: string): Uint8Array;
export declare function base32Encode(bytes: Uint8Array): string;
export declare function readKey(input: string): Uint8Array;
export declare const stepOf: (at: number) => number;
export declare const totp: (key: Uint8Array, at: number) => Promise<string>;
export declare function verifyTotp(key: Uint8Array, code: string, at: number): Promise<boolean>;
export declare function keyChecksum(key: Uint8Array): Promise<string>;
export declare function openSealed(privateKey: CryptoKey, sealed: { alg: string; key: string; iv: string; data: string }): Promise<string>;
export declare function deviceRecord(): Promise<{ id: string; name: string; publicKey: JsonWebKey; keyPair: CryptoKeyPair } | undefined>;
export declare function deviceId(): Promise<string | undefined>;
export declare function ensureDevice(BASE: string): Promise<{ id: string; name: string; publicKey: JsonWebKey; keyPair: CryptoKeyPair }>;
export declare function enroll(BASE: string, label: string, text: string, code: string, allow: string[]): Promise<unknown>;
export declare function answerMint(event: { id: string; device: string; key: string; wrapped: { alg: string; key: string; iv: string; data: string }; checksum: string; publicKey: string }, BASE: string): Promise<void>;
