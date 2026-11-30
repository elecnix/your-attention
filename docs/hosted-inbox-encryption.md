# A hosted inbox its operator cannot read

Yes. A person with the Cloudflare account can read every inbox the hosted service stores. `DurableSqlStorage.put` in `src/cloudflare/storage.ts` writes each card into a Durable Object's SQLite database as plaintext JSON, and `src/core/inbox.ts` stores the whole card at line 924. This document describes the work that would make that answer no. For each feature that stops working when the server loses the ability to read a card, it gives a replacement and then the order of the work. It doesn't change anything yet, and reading it migrates no inbox.

## Stored content

One table stores every card, answer, summary, token, pairing and presence row. `DurableSqlStorage` writes the JSON of each value under a collection and an id. Together, a database dump, a `wrangler` session, a Cloudflare support request and the account's own credentials open every card of every inbox. The FTS5 search table copies the title, text, body, tags and answer comments a second time. A summary row copies the title and the first 300 characters of the text (`src/core/summary.ts`). File bytes go to R2 without encryption, under the inbox's id.

Hashes protect the secrets around that content, and a hash stops nobody who also reads the data. `Inbox.createToken` stores a token secret's SHA-256 (`src/core/inbox.ts` lines 591, 623 and 633). PBKDF2 derives the PIN on the client, and the inbox keeps a hash of that derived key plus a hash of each tab token that opens the page (`src/core/pin.ts`). `INBOX_ID_SECRET` lives in the Worker rather than in the inbox's database. It signs an inbox address, 20 random hex digits and 12 hex digits of an HMAC (`src/cloudflare/address.ts`), so a guessed address never opens a Durable Object. The operator sets that secret and can sign an address for any inbox. A one-time code key used to be encrypted under `OTP_KEY_SECRET`, which belongs to the Worker, so a database dump plus that secret computed a code. A key enrolled from now on arrives only as ciphertext under the inbox's opening secret, which lives on the person's clients and enters the Worker for one request (`src/cloudflare/otp-keys.ts`). A redemption takes that secret from a page of the owner and computes one code inside the request. The secret and the key stop existing when the request returns. A code needs a page with the secret open at that moment. A row the old scheme wrote stays in storage as that AES-GCM ciphertext, and `OTP_KEY_SECRET` still opens it until the person enrolls the key again. The inbox refuses such a key and says so. A dump remains enough for the operator to open only the keys nobody has enrolled again yet.

`src/core/sealed.ts` and `web/sealed.js` seal one value on a card with RSA-OAEP-256 and AES-256-GCM, to a key pair whose private half never leaves the posting session. The same seal delivers a grant. Card titles, text, bodies, answers, history, attachments and the search index never pass through it. The push payload includes the card's title (`src/core/inbox.ts` line 1325). The answer webhook's URL and header values sit in `meta` as the agent gave them (`src/core/inbox.ts` lines 1212 and 1380), and so does the VAPID private key that signs a push.

One gap is wider than the operator. `GET /v1/search` calls `inbox.search` with no role check (`src/core/http.ts` around line 493), and `search` filters by nothing (`src/core/inbox.ts` line 3099). Any paired agent can search every card in the inbox, including another agent's cards and the owner's own.

## The threat model

A content-blind inbox hides the words, the code, the plans and the files from everyone who runs or rents the server. The traffic keeps its pattern. Routing, ordering, expiry, purge, rate limits and billing all run without a card's text, so the server still needs the inbox id and its signed address, the token ids and their hashes, each card's agent, state, priority, tag count, times, expiry and size, and the pairing and presence records. It also learns how many cards arrive, when, from which agent, and how large each one is. A service that works while the person is offline charges that price.

One more limit bounds the promise. The hosted Worker also serves the page's JavaScript, so an operator who wants to read an inbox can deploy a page that sends the key it derives to the server. Encryption protects a person from a passive operator, from storage access and from a legal request for content. Against an active operator it protects only clients whose code comes from somewhere that operator can't change. A command-line client from a pinned release, a terminal client the person builds, or a browser extension whose build hash they check all provide the guarantee. A page the same Worker serves provides it only after a first load nobody can verify. So the design treats the browser page as a convenience that stores a device key, and the pinned command-line client as the one that provides the strong version.

## Key material

Each inbox has one symmetric content key, `K_inbox`. Its first device creates it. It never reaches the server unwrapped. Each device has a P-256 key pair. Its private half never leaves the device, ideally non-extractable in IndexedDB, or in the operating system's keychain for the command-line client. A keyring stores one row per device: that device's public key, and `K_inbox` wrapped to it. This repository already has the primitives. P-256 ECDH, HKDF-SHA-256 and AES-256-GCM appear in `src/core/webpush.ts`, and RSA-OAEP key wrapping appears in `src/core/sealed.ts`. A card's envelope contains a fresh AES-256-GCM content key with one wrapped copy per reader. The associated data binds the card id, the card version, the sender and the recipient. This envelope serves a card, an answer, a file and a message.

An agent session creates its own P-256 key pair when it pairs. It sends the public half to the inbox. The private half stays in the session, in `client.json` beside the token with mode 0600, or in memory for a session that accepts losing its pending answers. A card's content key gets a wrap for `K_inbox` and a wrap for the posting agent's public key. An answer's content key gets a wrap for the posting agent and a wrap for `K_inbox`, so the owner's devices can read what they sent and can wrap a pending answer again when its agent re-pairs.

Revoking a device creates a new `K_inbox` and wraps it to the devices that remain. A card written under the old key still opens with the old key, which the revoked device copied before it left. Revocation protects what comes next, and the page that revokes a device says so.

## Server records

| Record | Why the server needs it |
| --- | --- |
| Inbox id and signed address | Routing, and rejecting a guessed address |
| Token id, SHA-256 of the secret, role, name | Authentication and the role check |
| Card id, agent id, token id, state, priority, tag count, times, expiry | Queue order, state machine, expiry, purge |
| Answer timestamps for saved, delivered and read | The outbox and the delivery receipt |
| Pairing id, status, the agent's public key | The approval flow |
| Presence with the agent id and a connected bit | The agent list |
| Ciphertext of cards, answers, summaries, files, templates, guidance and messages | Storage and relay |
| Push endpoint, its public keys, the VAPID key pair | Delivering a push |
| Answer webhook URL, headers and signing secret | Calling the webhook |
| Invite id and the day's counts | Usage counts |

Consider two entries. A tag records a repository or a topic today, and it drives `GET /v1/search?tags=` and grouping. Under this design the card's envelope contains the tag, so filtering by tag moves to the client and the server counts tags without reading them. The working directory in `origin.cwd` identifies work in the same way, so the envelope contains it too, and a keyed client reads it after opening a card. Presence stores the agent id and the connected bit. The name, harness and pane sit inside a sealed presence blob that a keyed page opens. An unkeyed page shows less about an agent, and that's the person's choice.

## Content and control

Card text, bodies, answers, comments, file bytes and the names inside them are content. The server never reads them. A card's id, state, priority, tag count, times, expiry and agent are control, and the server reads them. A control message that applies a decision, such as "approve pairing 4f2a", "release this held card" or "clear the answered cards", stays plaintext, because the server acts on it. The pairing code and the one-time ticket are control too. Hooks, webhooks and telemetry each belong on one side of that line, and the sections below place them.

## Pairing

`POST /v1/pair` takes a name and a role today. The inbox makes a six-digit code. A system card shows it, and the agent shows the same code from its own response. Both codes come from the server, so a server that substitutes its own key keeps them equal. Under this design the agent sends its public key with the pairing request. A short fingerprint over the pairing id and that key takes its place. The agent computes the fingerprint from what it sent, and the owner's page computes it from what it received. Both screens show it, and the person compares them. A substituted key changes the fingerprint, and the approval fails. This ceremony has to come before any sealed card arrives, because a content-blind design is only as strong as its pairing.

That exchange adds a device. Opening the bookmarked address signs a browser in with the owner token, and the browser then shows a device-add screen with its public key, because this device doesn't appear in the keyring. An existing device approves by wrapping `K_inbox` to it. A QR code that the page and `your-attention login-url --qr` already draw becomes that flow, with the new device's public key in the code, so a phone receives the key from the laptop rather than a bare token.

## Cards, answers and files

A posting client seals the card's title, text, body, tags and attachment names, and wraps the content key to `K_inbox` and to its own agent key. It posts the envelope with the control fields. The inbox checks the control fields. It stores the envelope without indexing it, then emits the event. Opening the envelope takes `K_inbox` on the owner's page, or the posting agent's own key. Another agent can't open it, which is the intended change from today's shared search.

The owner's client seals an answer to the posting agent and to `K_inbox`. Storage and streaming follow, and the inbox calls a webhook with the same envelope. A webhook subscription records the agent's public key, and the payload includes the answer's wrap for that agent, so a bot without a stream can still open an answer. Delivery and read receipts behave as they do today, since they record an event and not a word.

Before a file goes to R2, it gets a random `K_file`, and `K_file` joins the card's envelope. The attachment route returns ciphertext and the page decrypts it into a Blob URL. Even a hostile server can't relabel an HTML file as text, because the content type comes from the sealed card rather than from R2's metadata. Upload and download budgets, together with the 30-day R2 lifecycle, work on bytes and time and behave as they do today.

## Device loss

A device stores its own private key, its wrapped copy of `K_inbox`, a cache of the envelopes it has opened, and a local index of their summaries. A command-line client also stores the agent key of each session it runs, which lets it read the answers to their cards. Only a private key on a device opens an envelope.

| Lost | What continues to work | What the person loses |
| --- | --- | --- |
| One device, with another device left | The remaining device revokes the lost one and wraps a new `K_inbox` to itself | The lost device cannot read future cards. Cards it copied remain readable to whoever has it |
| Every device | The service runs for that inbox | Every card and answer, for the person and for the operator |
| An agent's key | The agent pairs again, and an owner's device wraps the pending answers to the new key | Answers it already read, and any card it did not copy |
| A browser profile | The person signs in on another device and adds this browser as a new device | The local cache and index, which the inbox serves again as ciphertext |

An inbox with no device left has no repair. One alternative is an optional recovery secret, created on the first device, printed once, and never stored on the server in the clear. The server stores a copy of `K_inbox` wrapped under a key that a slow KDF derives from that secret. With that secret off the machine, the copy is safe. Recovery is opt-in. The page says that whoever has the printed secret can read the inbox.

## Affected features

| Feature | Why it stops | Replacement | What the person loses |
| --- | --- | --- | --- |
| `GET /v1/search` and the FTS5 index | The index is a plaintext copy of every card | The page and the terminal client keep a local index of decrypted summaries in IndexedDB, and the server answers metadata filters | Search from a device that has never opened the inbox, and the server's prefix ranking |
| `card_search` for agents | An agent's token can no longer read another agent's cards | The route returns the cards that the calling token posted, which that agent's key opens. The owner's client searches the whole inbox | Cross-agent search without the owner's device, which DP13 promises today |
| The triage pass (`src/extensions/triage.ts`) | Its judge reads the whole card from the `card.created` hook (`src/core/hooks.ts`) | Triage runs in the posting client before sealing, where the body and diagram checks already run on the hosted build (`clientChecks` in `src/cloudflare/inbox-object.ts`), or on an owner's device that has `K_inbox` | Triage that the operator applies to every inbox without the agent's help, and a `return` message that the server could read |
| The prose check on a body | The check needs a body, and the server can't read one | The posting client already runs it on the hosted build, and `GET /v1/info` already reports `"checks":{"body":false}`. A self-hosted inbox runs it in its own process, which has the key | The hosted build does the same work, and a self-hosted build does it in its own process |
| The model in a review loop | It reads a pull request rather than an inbox | It reads the same pull request | It does the same work. The triage row covers the one affected case, a model that the inbox itself runs on card text |
| `dupdelta` | It reads a repository's diff rather than an inbox | It reads the same diff | It does the same work, and the design does not move it |
| Server-side telemetry that references a card | No such field exists today, and the server can't read a title to add one | The counts stay as `src/core/telemetry.ts` defines them: cards, answers, pairings, pages, agents, instances and tokens, with the invite id | Telemetry still reports counts alone, and the design gives it no field for a card, a title or an agent |
| The title in a push | The inbox composes the title (`src/core/inbox.ts` line 1325) | The push becomes a generic wake-up. The service worker fetches the envelope and opens it with the device key. It then shows the title. The page and the terminal client notify locally | A titled notification on a device without a key, or on a browser whose key sits behind the PIN |
| The PIN as a server check | The inbox compares the derived key and answers 423 (`src/core/pin.ts`) | The PIN wraps the device's private key or `K_inbox` in the browser, and the terminal client asks for it locally. The owner token still protects the API | The server-side lockout after five tries, and any meaning to "locked" that the server can enforce. A four-digit PIN has 10,000 tries, so the local KDF cost and the device's own lock do the work |
| Invite codes | A code creates an inbox and opens none | `POST /new` also takes the first device's public key and its wrapped `K_inbox` | Invite codes behave as they do today |
| Pairing | The code came from the server and bound nothing | The code becomes a fingerprint over the agent's public key and the pairing id, which the person compares on both screens | The old code that a server alone could reproduce |
| The answer path | The answer was plaintext to the server | The owner's client seals it to the agent and to `K_inbox`, and the stream, the webhook and the stored answer send the envelope | The server's view of an answer in a log, and the plaintext an operator could produce on request |
| One-time codes | **Done without `K_inbox`.** The enrolling device seals each key, the storage keeps wraps it cannot open, and a device computes the code when an agent redeems it (`src/cloudflare/otp-keys.ts`) | The wrap moves inside `K_inbox` with the rest of the content | Unattended redemption while the person's devices are offline |
| Privileged actions and the hosted broker | The hosted service has no broker (`src/core/privileged.ts`) | The broker creates its key in the memory of a self-hosted `serve` and seals the password to itself | The hosted service behaves as it does today |
| Cards, templates, widgets, guidance and messages | The server stored and served them as content | Each has a copy for `K_inbox` and a copy for every agent that the owner shares it with. Guidance and templates use a key wrapped to each approved agent and rotated on a revocation | A new agent reading guidance before the owner's device wraps the key to it, unless that device comes online at pairing |
| Presence, agent names, working directories | They identify work | Presence stores the agent id and the connected bit. The name, harness, pane and working directory sit inside the sealed presence blob | A server-side view of an agent by name, and search by directory, until a keyed client opens the blob |
| Expiry, purge, storage budgets and rate limits | They read times and sizes, and the card state. The server reads all of it without a key | They behave as they do today | The budgets lose nothing |
| Moderation, abuse response and legal requests for content | The operator cannot read what it stores | The operator still deletes a card and throttles a token. It reports metadata | Content for a subpoena, and content scanning, which the operator cannot do at all |

## Migration order

1. Amend the principles. DP29 says the unguessable URL is the key to a hosted inbox, and under this design the URL signs a browser in while the device key opens a card. Add a principle that states the content-blind goal, the metadata that the server keeps and the served-page limit, and update the trust diagram in `AGENTS.md` and the threat model in `SPEC.md` in the same change.
2. Add the envelope layer in `src/core/`, with unit tests for wrapping, opening, associated data and a wrong key. The product looks the same after this step, so it goes first.
3. Add the device key pair, the keyring and the pairing exchange with the fingerprint code. Cards remain plaintext, so this step can run without a flag day, and it enables step 4.
4. Seal card content in the posting client and open it in the owner's page, the terminal client and the posting agent's client. Keep the control fields. The first card that the server cannot read arrives in this release.
5. Seal answers, the answer stream and the webhook payload. Delivery and read receipts stay metadata.
6. Replace the FTS5 index with the local index, and narrow `card_search` to the calling token. Remove the server's `index` calls only after every client reads the new route.
7. Move triage into the posting client, and give a hook a declared need for content, so an extension without a key receives metadata and returns a verdict that it can still give.
8. Move the push title to the device, with a generic wake-up and a service worker that opens the envelope. The page and the terminal client notify locally.
9. Seal file bytes, take the content type from the card, and keep the byte and time budgets.
10. Move the one-time code to the device and retire `OTP_KEY_SECRET`. **Done, ahead of the rest:** each key is sealed to the person's devices, and a code needs a device online. The Worker secret still opens a row the old scheme wrote, until that key is enrolled again. The wrap moves inside `K_inbox` when step 2 is merged. Losing the last device that stores a key's wrap means enrolling the key again by hand, from the key and a current code. There is no recovery code.
11. Turn the PIN into a local lock, and remove the server's 423 gate for new inboxes. An inbox that has not moved still enforces the old gate, and `GET /v1/pin` says which of the two it has.
12. Offer the printed recovery secret, and add device revoke with key rotation. Write the device-loss page before the first card can arrive sealed, because that page is where the person sees the cost.
13. Migrate one inbox at a time, when its owner opens it on a device that can still read it. The device seals what it can open and marks the inbox sealed. An inbox with no reachable device keeps its plaintext, and the page says so. The server never runs a bulk migration, because it cannot read what it would move.
14. Publish the client build hash and the pinned releases, and state on the page what the browser can and cannot guarantee. Until this step the promise covers storage and a passive operator only.

Steps 1 to 3 leave every card as it is, so they can land while the hosted service still stores plaintext. Step 4 is the first release that leaves a card unreadable to the server. It needs the device-loss page and the recovery decision in place already, or the first person whose laptop dies loses an inbox.

## Unchanged behaviour

Invite codes, addresses, sign-in, tokens, roles, rate limits, the state machine, expiry, purge, the answer outbox and the delivery receipt, presence as a connected bit, the single-writer inbox, the hook protocol and the webhook contract behave as they do today. The inbox still runs as one Durable Object that hibernates when idle. The command-line client and the terminal client serve the same routes, with envelopes in place of plaintext.

## Decision

One choice belongs to you. Everything else follows from the code and the principles. It concerns the day a person has no device left. One answer gives the person a printed recovery secret, created once, kept off the server in the clear and offered as a choice. The other answer accepts that losing the last device ends the inbox for everyone, the operator included. Today the bookmarked address is the recovery, and under this design it cannot be, because the address would then be the key. Your answer decides what the service tells a person who has lost their only laptop.
