---- MODULE Otp ----
\* One-time codes: the inbox computes a code from an enrolled TOTP key when the session that posted
\* an approved `otp` card redeems the ticket the approval minted.
\*
\* The approval is `decideOtp` (src/core/inbox.ts:2536-2575): only an owner's answer may approve
\* (`readOtp`, :2557), it mints a ticket for the card's token and agent, and the ticket lives
\* `TICKET_MS` (ten minutes) from the approval. `otpRedeem` (:2652-2705) refuses a ticket already
\* used (`issuedAt`), a ticket past its clock, a key no longer enrolled, a key whose bytes no
\* longer match the checksum, and an agent the allowlist no longer names. It computes the code
\* inside the call and seals it to the card's public key, and the record keeps `lastIssuedAt`,
\* never a code.
\*
\* Nothing withdraws an approval. `decideOtp` refuses a second, different decision with 409 ("the
\* person already approved this code, and that answer is final"), and `dismiss` closes the card
\* with "Nothing was sent to the agent" while the ticket it already minted keeps redeeming
\* (src/core/inbox.ts:2291-2300). Removing the key is the only way to stop one, and it stops every
\* ticket for that key. `CancelEnds` is that missing step.
\*
\* The key is the one secret the inbox keeps whole, in `otp-keys.json` at mode 0600 or under
\* `OTP_KEY_SECRET`, with only its label, allowlist and checksum in SQLite (SPEC.md, "Key
\* storage"). `LeaksKey = TRUE` is a record that keeps the bytes, which `keyChecksum` exists to
\* avoid.
EXTENDS Naturals

CONSTANTS CancelEnds,  \* TRUE: closing or dismissing the card ends its ticket
          OnceOnly,    \* TRUE: a ticket gives one code, as `issuedAt` enforces
          LeaksKey     \* TRUE: the record keeps the key's bytes

TTL == 2
CAP == 4

VARIABLES
  now,
  card,        \* "open" or "closed"
  ticket,      \* "none", "live" or "issued"
  approvedAt,
  keyAlive,    \* the key is still enrolled
  allowed,     \* the posting agent is still on the allowlist
  codes,       \* codes handed out
  keyAt        \* where the key's bytes are: the key store, the record, or nowhere

vars == <<now, card, ticket, approvedAt, keyAlive, allowed, codes, keyAt>>

Init == /\ now = 0
        /\ card = "open"
        /\ ticket = "none"
        /\ approvedAt = 0
        /\ keyAlive = TRUE
        /\ allowed = TRUE
        /\ codes = 0
        /\ keyAt = "store"

Tick == now < TTL + 1 /\ now' = now + 1
        /\ UNCHANGED <<card, ticket, approvedAt, keyAlive, allowed, codes, keyAt>>

\* The person turns the widget on and sends the answer. Only an owner's answer reaches here.
Approve == /\ card = "open"
           /\ ticket = "none"
           /\ ticket' = "live"
           /\ approvedAt' = now
           /\ UNCHANGED <<now, card, keyAlive, allowed, codes, keyAt>>

Dismiss == /\ card = "open"
           /\ card' = "closed"
           /\ ticket' = IF CancelEnds THEN "none" ELSE ticket
           /\ UNCHANGED <<now, approvedAt, keyAlive, allowed, codes, keyAt>>

RemoveKey == /\ keyAlive
            /\ keyAlive' = FALSE
            /\ keyAt' = "nowhere"
            /\ UNCHANGED <<now, card, ticket, approvedAt, allowed, codes>>

\* The session that posted the card redeems its ticket. A second redemption is refused when the
\* ticket is asked for once, and hands out a second code when it is not.
Redeem == /\ ticket = "live"
          /\ now - approvedAt < TTL
          /\ keyAlive
          /\ allowed
          /\ codes' = codes + 1
          /\ ticket' = IF OnceOnly THEN "issued" ELSE "live"
          /\ keyAt' = IF LeaksKey THEN "record" ELSE keyAt
          /\ UNCHANGED <<now, card, approvedAt, keyAlive, allowed>>

Next == Tick \/ Approve \/ Dismiss \/ RemoveKey \/ Redeem
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 8. A code is computed only for a grant that is live: a ticket whose card the person has closed
\* or dismissed no longer yields one.
TicketEndsWithTheCard ==
  card = "closed" => ticket /= "live"

\* 8. A ticket gives one code.
TicketOnce ==
  codes <= 1

\* 8. An enrolled key never leaks its secret: its bytes live in the key store, and nowhere the
\* inbox records, logs or answers.
KeyStaysInTheStore ==
  keyAt /= "record"
====
