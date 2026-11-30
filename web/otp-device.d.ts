// The page's side of a hosted inbox's one-time code keys: its copy of the opening secret, the enrolment that seals a key
// under it, and the answer that supplies it for one mint.
export declare const KEK_TEXT: RegExp;
export declare function kekRecord(): Promise<{ kek: string; at: number } | undefined>;
export declare function kek(): Promise<string | undefined>;
export declare function saveKek(text: string): Promise<string>;
export declare function forgetKek(): Promise<void>;
export declare function enroll(BASE: string, label: string, text: string, code: string, allow?: string[]): Promise<{ label: string; allow: string[]; enrolledAt: number }>;
export declare function answerOpen(event: { id: string; key: string }, BASE: string): Promise<void>;
export declare function base32Decode(text: string): Uint8Array;
export declare function base32Encode(bytes: Uint8Array): string;
export declare function readKey(input: string): Uint8Array;
export declare function stepOf(at: number): number;
export declare function totp(key: Uint8Array, at: number): Promise<string>;
export declare function verifyTotp(key: Uint8Array, code: string, at: number): Promise<boolean>;
export declare function keyChecksum(key: Uint8Array): Promise<string>;
export declare function openSealed(privateKey: CryptoKey, sealed: { alg: string; key: string; iv: string; data: string }): Promise<string>;
