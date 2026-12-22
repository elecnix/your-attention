# A hosted inbox whose storage nobody can read

Today, a person with the Cloudflare account can read every inbox the hosted service stores. `DurableSqlStorage.put` in `src/cloudflare/storage.ts` writes each card into a Durable Object's SQLite database as plaintext JSON. Its search table copies the words a second time, and file bytes go to R2 as they arrived. Below is the design that ends that. [#510](https://github.com/elecnix/your-attention/issues/510) tracks the work.

An earlier version of this document gave every device and every agent a key pair, and had each client seal a card before the inbox saw it. The inbox could then check nothing about a card, so answer checks, capabilities, templates, triage and search all had to move into every client. This version keeps the same promise about stored data and leaves that work where it is. The last section says what the earlier design still offers.

## The design

Each hosted inbox has one key, `K`, made of 32 random bytes. Its first client makes it, and storage doesn't receive it in any form.

A copy stays with every client of the inbox, which means each browser, each machine's `client.json` and each paired session. One-time code keys on a hosted inbox already work this way: their opening secret stays with the person's clients, and the inbox reads it for one request.

To open the inbox, a client sends `K`. The inbox object keeps `K` in memory for as long as it stays awake, and uses it to open and seal every stored value. Storage only ever receives ciphertext. While a client has the inbox open, answer checks, capabilities, templates and search work as they do today, in memory.

When the inbox sleeps, it forgets `K` and locks. A locked inbox can expire and purge cards by their times, and it refuses any request that needs content until a client opens it again. Clients do that without the person noticing.

Keeping the key takes what keeping the address takes today. An inbox's address ends with the key, after the `#`, as `https://<host>/i/<id>#k=<key>`. A browser never sends that part to a server. The bookmark, the QR code and `your-attention login-url` all include it, so a person's saved address remains their way back in.

Your own inbox isn't sealed. It runs on the person's machine. The hosted build's storage adapter does the sealing, and `src/core/` reads and writes plain values.

## Sealed and readable values

| Sealed | Readable, because a locked inbox needs it |
| --- | --- |
| A card's title, text, body, tags, origin folder and attachment names | The inbox id and its signed address |
| An answer's values, comment and remarks | Each token's id, the hash of its secret, its role |
| Summaries, templates, widgets, guidance and messages | Each card's id, agent id, state, priority, times, expiry and size |
| File bytes in R2 | Pairing records and the connected bit of each agent |
| An agent's name, harness and pane | Counts for usage and rate limits |
| A webhook's address, headers and signing secret, and the push signing key | A check value that refuses a wrong key |

A sealed inbox has no full-text table. Search reads the opened cards in memory.

## The promise and its limits

A database dump, a backup, the file bucket, a `wrangler` session on the storage, a support request and a legal request for stored content all yield ciphertext.

The running inbox reads plaintext while a client has it open. An operator who deploys changed code can read an open inbox, and can serve a page that sends the key away. The server also keeps seeing who posts, when, how much, and each card's state and times. Every paired client has `K`, so one agent can read another agent's cards, as DP13 lets it search them today.

Revoking a token stops that client from fetching anything. It keeps the key it had, and `K` doesn't rotate in this design.

## Losing the key

The saved address is the recovery. A new browser or machine needs the full address once, from a bookmark, a QR code or `login-url` on a device that has it. A person who loses every copy of the address loses the inbox, and the operator cannot help. The page says so where it shows the address.

## The wire

| Item | Shape |
| --- | --- |
| Key | 32 random bytes, written as 43 characters of base64url |
| Create a sealed inbox | `POST /new` with `{"invite", "key"}`. The inbox is sealed before the answer, and a request without a whole key gets 400 |
| Seal an existing inbox | `POST /v1/key` with `{"key"}`, from an owner, on an inbox that isn't sealed. The inbox seals every stored value in that request |
| Open | `POST /v1/key/open` with `{"key"}`, from any role. A key that isn't this inbox's gets 403 |
| Locked | A route that needs content answers 428 with `{"need":"key"}`. The client opens the inbox and repeats the request once |
| Info | `GET /v1/info` reports `sealed` and `locked` |
| Stored value | AES-256-GCM under a key that HKDF-SHA-256 derives from `K`. The associated data binds the inbox, the collection and the row |
| Pairing | The session sends its public key with the request. On approval the owner's page seals `K` to it, and the session reads it with its token |

## Order of work

1. Sealed storage in the hosted adapter, the two routes and the locked state ([#511](https://github.com/elecnix/your-attention/issues/511)).
2. The page makes the key, keeps it and shows the address with the key in it ([#512](https://github.com/elecnix/your-attention/issues/512)).
3. The command line, the integrations and pairing carry the key ([#513](https://github.com/elecnix/your-attention/issues/513)).
4. An existing inbox moves when its owner seals it. PRINCIPLES.md then states the promise, and a storage dump on the lab proves it ([#514](https://github.com/elecnix/your-attention/issues/514)).

Steps 1 to 3 build in parallel, because the table above fixes what they exchange. Whoever changes that table tells all three.

## Sealing in the client, later

A client that seals a card before sending it hides the card from the running inbox too. That protects a person from an operator who changes the server's code, for a client that operator cannot change, such as a command-line client from a pinned release. It costs the inbox every check it makes on a card's content. The work can start once [#484](https://github.com/elecnix/your-attention/issues/484) to [#486](https://github.com/elecnix/your-attention/issues/486) have taken a card's content out of one class. It would reuse this key and the way clients get it. A fingerprint at pairing, which guards against an inbox that swaps a key, belongs to that work.
