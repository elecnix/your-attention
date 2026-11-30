# A one-time code key at rest in a hosted inbox

The card and the page's answer stay the same. They differ over what sits at rest and who computes a code.

| | A, under a Worker secret | B, sealed to an owner-held capability |
| --- | --- | --- |
| At rest | Key bytes as AES-256-GCM ciphertext in an `otpsealed` row under a dedicated Worker secret, with a nonce and the checksum | Key bytes sealed with `src/core/sealed.ts` to a capability the owner alone reproduces, so the inbox stores a wrap it cannot open |
| When the inbox issues a code | The Worker alone: `issueCode` reads the row | A tab on an owner device reproduces the capability, then the inbox opens the row |
| Owner away from every device | A code comes back | `otpRedeem` answers 503, unless a second wrap under a Worker secret sits there too, which is A |
| Operator with the Cloudflare account | The key itself, so every past and future code | Ciphertext, until the next redemption, then only what a page the Worker serves captures, as `hosted-inbox-encryption.md` admits |
| A storage dump | The key, with the secret in the environment | Nothing: a checksum is a hash |

`src/core/passkey.ts` authenticates and does nothing more. It keeps the credential id, an ES256 or RS256 public key, and the origin, then checks a signature over one challenge, with user verification and without the PRF extension. A signature doesn't open a ciphertext. Presence becomes a key only through the WebAuthn PRF extension (unused here, unevenly supported), a PIN that `src/core/pin.ts` turns into a PBKDF2 key kept as a SHA-256, or the Secure Enclave identity merged in #332, where a Mac opens its key behind a fingerprint. A PIN works from any device with a tab the PIN opened. The Mac route keeps an approval on that machine and costs a fingerprint.

Either reading edits `src/cloudflare/otp-keys.ts`, `StoredOtpKey` and the holder sentence in `src/core/otp.ts`, `otpEnroll`, `otpRedeem`, `src/cli.ts`, `web/components.js`, SPEC#key-storage, the AGENTS.md trust diagram, and `hosted-inbox-encryption.md`. A adds a Worker secret. B adds a step by the owner to every redemption.

Under A a publish at three in the morning succeeds alone. Under B each redemption needs a device there to unwrap. The price of A is the key in the operator's reach.
