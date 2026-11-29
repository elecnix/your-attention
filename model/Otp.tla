---- MODULE Otp ----
\* One-time codes, from enrollment to the code an agent holds, in both deployments.
\*
\* Actors: the person, who enrolls a key, reads a card and approves or declines it from a device
\* that holds an owner credential; the inbox, which stores the key and the tickets and computes a
\* code; and two agent sessions on one machine, `Agent`, which the enrollment allows, and `Stray`,
\* which it does not. Both sessions hold the machine's one agent token (`server.json` or
\* `client.json`), so the token never tells them apart. Each session holds the private half of
\* the key pair it put on its own card, in memory.
\*
\* The code, at 6c875f4:
\* - `otpEnroll` (src/core/inbox.ts:2961) is owner-only, checks a current code, and saves the key
\*   in the key store: `otp-keys.json` at mode 0600 for your own inbox (src/node/otp-keys.ts), or
\*   AES-GCM under a key HKDF derives from the Worker secret `OTP_KEY_SECRET` for the hosted one
\*   (src/cloudflare/otp-keys.ts). Enrolling a label again replaces its bytes and keeps its
\*   allowlist.
\* - `checkOtp` (:2888) runs on every post and patch: the key is enrolled and its allowlist names
\*   the agent id the card carries. `postCard` takes that id from the request (:899), so a
\*   session names any id it likes (SPEC.md, "The allowlist").
\* - `readOtp` (:2901) refuses an approval from any role but owner. `decideOtp` (:2917) makes
\*   the first decision final, refuses an approval for a version the reader did not see, and
\*   mints a ticket bound to the card's token, its agent id and the key's label. The page and the
\*   terminal client send the version they showed.
\* - `dismiss` (:2584) ends the card's unredeemed tickets (`endCardTickets`, :2601, #252).
\* - `otpRemove` (:2993) deletes the record, then the key. `otpAllow` (:2981) edits the list.
\* - `otpRedeem` (:3004) checks the ticket, the token and id, `issuedAt`, `endedAt`, the clock,
\*   the record and the allowlist, claims the ticket in memory (`claimedTickets`), then awaits
\*   `store.load`, `issueCode` and `sealValue` (:3025-3028). Its comment says "From here on
\*   nothing awaits" (:3033), which is true of the writes it does next and false of the three
\*   awaits it just did: it re-checks none of those conditions afterwards. A restart loses
\*   `claimedTickets` and any call in flight.
\*
\* RedeemStart is everything before the first await and RedeemFinish everything after, so a
\* dismissal, a removal or an allowlist change can land between them. `Recheck` makes the finish ask
\* again, which `redeemLive` does after each await; without it the finish answers on the strength of
\* the first check, which is the build before #302.
\*
\* `AgentReadsOwnerToken` says the agent's user can read an owner credential: `owner-token` in
\* your own inbox's home, or `owner.json` on a machine paired as owner, which `otp enroll` from
\* the command line needs. Both are PIN-exempt. `AgentReadsKeyStore` says the agent's user can
\* read `otp-keys.json`, which holds each key as base32 text. An agent that runs as the inbox's
\* own user reads both.
EXTENDS Naturals, FiniteSets

CONSTANTS Agent, Stray,          \* the allowed session and another session on the same machine
          Mode,                  \* "local" or "hosted"
          AgentReadsOwnerToken,  \* the agent's user reads an owner credential file
          AgentReadsKeyStore,    \* the agent's user reads otp-keys.json (local only)
          WrapAt,                \* hosted: "worker" keeps the wrapping key in the Worker; "device" on the person's device
          OwnerOnly,             \* readOtp refuses an approval from an agent token
          SelfReported,          \* a session names the agent id on its card
          SendsVersion,          \* the approver sends the version it showed
          Claim,                 \* claimedTickets refuses a second call while one is in flight
          OnceOnly,              \* issuedAt refuses a ticket already used
          CancelEnds,            \* dismiss ends the card's tickets
          Recheck,               \* RedeemFinish checks the ticket, the key and the allowlist again, as `redeemLive` does
          ClockCheck,            \* RedeemStart refuses a ticket past its ten minutes
          AllowCheck,            \* RedeemStart refuses a session the key's allowlist dropped
          LeaksKey               \* the record keeps the key's bytes

Sessions == {Agent, Stray}
Keys == {"k1", "k2"}
TTL == 2
MaxTime == 3
MaxMat == 1

VARIABLES
  now,
  mat,       \* [Keys -> 0..MaxMat]: the enrolled bytes of each label, 0 for none
  made,      \* [Keys -> 0..MaxMat]: whether each label was ever enrolled
  allow,     \* [Keys -> SUBSET Sessions]: each key's allowlist
  card,      \* the one card: its state, poster, claimed id, key, version, what the person read
  decision,  \* "none", "approve" or "decline": the first decision, which is final
  ticket,    \* the ticket the approval minted
  approval,  \* ghost: who approved, the key the approver read, and the bytes it named then
  inflight,  \* redemptions past their checks and before their writes
  codes,     \* ghost: how many codes a session opened from this card's ticket
  bad,       \* ghost: which invariant the last code broke, as a set of names
  keyAt      \* where the key's bytes are: "store", or "record" when the record keeps them

vars == <<now, mat, made, allow, card, decision, ticket, approval, inflight, codes, bad, keyAt>>

NoCard == [st |-> "none", poster |-> Agent, claim |-> Agent, key |-> "k1", ver |-> 0, seen |-> 0, seenKey |-> "k1"]
NoTicket == [st |-> "none", at |-> 0, key |-> "k1", mat |-> 0]
NoApproval == [by |-> "none", key |-> "k1"]

Init == /\ now = 0
        /\ mat = [k \in Keys |-> 0]
        /\ made = [k \in Keys |-> 0]
        /\ allow = [k \in Keys |-> {}]
        /\ card = NoCard
        /\ decision = "none"
        /\ ticket = NoTicket
        /\ approval = NoApproval
        /\ inflight = {}
        /\ codes = 0
        /\ bad = {}
        /\ keyAt = "store"

Tick == /\ now < MaxTime
        /\ now' = now + 1
        /\ UNCHANGED <<mat, made, allow, card, decision, ticket, approval, inflight, codes, bad, keyAt>>

\* The person enrolls a label, or enrolls it again, which replaces its bytes and keeps its list.
Enroll(k) == /\ made[k] < MaxMat
             /\ made' = [made EXCEPT ![k] = @ + 1]
             /\ mat' = [mat EXCEPT ![k] = made[k] + 1]
             /\ allow' = [allow EXCEPT ![k] = IF mat[k] = 0 THEN {Agent} ELSE @]
             /\ UNCHANGED <<now, card, decision, ticket, approval, inflight, codes, bad, keyAt>>

RemoveKey(k) == /\ mat[k] /= 0
                /\ mat' = [mat EXCEPT ![k] = 0]
                /\ allow' = [allow EXCEPT ![k] = {}]
                /\ UNCHANGED <<now, made, card, decision, ticket, approval, inflight, codes, bad, keyAt>>

Disallow(k) == /\ Agent \in allow[k]
               /\ allow' = [allow EXCEPT ![k] = @ \ {Agent}]
               /\ UNCHANGED <<now, mat, made, card, decision, ticket, approval, inflight, codes, bad, keyAt>>

\* checkOtp: the key is enrolled and lists the id the card carries.
Allowed(id, k) == mat[k] /= 0 /\ id \in allow[k]

Post(p, id, k) == /\ card.st = "none"
                  /\ SelfReported \/ id = p
                  /\ Allowed(id, k)
                  /\ card' = [st |-> "open", poster |-> p, claim |-> id, key |-> k, ver |-> 1, seen |-> 0, seenKey |-> k]
                  /\ UNCHANGED <<now, mat, made, allow, decision, ticket, approval, inflight, codes, bad, keyAt>>

\* The poster edits the card to name another key, which checkOtp checks again.
Patch(k) == /\ card.st = "open" /\ decision = "none" /\ card.ver = 1
            /\ k /= card.key
            /\ Allowed(card.claim, k)
            /\ card' = [card EXCEPT !.key = k, !.ver = 2]
            /\ UNCHANGED <<now, mat, made, allow, decision, ticket, approval, inflight, codes, bad, keyAt>>

\* The person's device shows the card: its key, its version and the id it carries.
Read == /\ card.st = "open"
        /\ card' = [card EXCEPT !.seen = card.ver, !.seenKey = card.key]
        /\ UNCHANGED <<now, mat, made, allow, decision, ticket, approval, inflight, codes, bad, keyAt>>

\* An owner answer that approves. "person" is the person on a device that showed the card. "agent"
\* is the poster answering its own card with an owner credential it read from disk, which needs
\* AgentReadsOwnerToken, or with its agent token, which readOtp refuses unless OwnerOnly is off.
Approvers == {"person"} \cup (IF AgentReadsOwnerToken \/ ~OwnerOnly THEN {"agent"} ELSE {})

Approve(by) ==
  /\ card.st = "open" /\ decision = "none"
  /\ by = "person" => card.seen > 0 /\ (SendsVersion => card.seen = card.ver)
  /\ decision' = "approve"
  /\ ticket' = [st |-> "live", at |-> now, key |-> card.key, mat |-> mat[card.key]]
  /\ approval' = [by |-> by, key |-> IF by = "person" THEN card.seenKey ELSE card.key]
  /\ UNCHANGED <<now, mat, made, allow, card, inflight, codes, bad, keyAt>>

Decline == /\ card.st = "open" /\ decision = "none" /\ card.seen > 0
           /\ decision' = "decline"
           /\ UNCHANGED <<now, mat, made, allow, card, ticket, approval, inflight, codes, bad, keyAt>>

Dismiss == /\ card.st = "open"
           /\ card' = [card EXCEPT !.st = "closed"]
           /\ ticket' = IF CancelEnds /\ ticket.st = "live" THEN [ticket EXCEPT !.st = "ended"] ELSE ticket
           /\ UNCHANGED <<now, mat, made, allow, decision, approval, inflight, codes, bad, keyAt>>

\* otpRedeem up to its first await. A session names the id the card carries; the token is the
\* machine's, which both sessions hold. The key's bytes are read here.
RedeemStart(p, n) ==
  /\ ticket.st = "live" \/ (~OnceOnly /\ ticket.st = "issued")
  /\ ClockCheck => now < ticket.at + TTL
  /\ SelfReported \/ p = card.claim
  /\ AllowCheck => Allowed(card.claim, ticket.key)
  /\ Claim => inflight = {}
  /\ ~\E r \in inflight : r.n = n
  /\ inflight' = inflight \cup {[p |-> p, n |-> n, mat |-> mat[ticket.key]]}
  /\ UNCHANGED <<now, mat, made, allow, card, decision, ticket, approval, codes, bad, keyAt>>

\* What the code a session opens breaks. Each name is the invariant the condition violates.
Breaks(p, r) ==
     (IF approval.by /= "person" THEN {"NoCodeWithoutApproval"} ELSE {})
  \cup (IF p \notin allow[ticket.key] THEN {"NoCodeToUnauthorizedAgent"} ELSE {})
  \cup (IF ticket.st = "ended" \/ mat[ticket.key] = 0 THEN {"NoCodeAfterEnd"} ELSE {})
  \cup (IF approval.key /= ticket.key THEN {"ApprovalBindsTheKey"} ELSE {})

\* otpRedeem after its awaits: issuedAt, then the sealed code. Only the poster holds the private
\* half of the card's key, so only the poster opens the code; another session that redeems the
\* ticket spends it and opens nothing.
RedeemFinish(r) ==
  /\ r \in inflight
  /\ inflight' = inflight \ {r}
  /\ IF Recheck /\ ~(ticket.st \in {"live", "issued"} /\ Allowed(card.claim, ticket.key) /\ mat[ticket.key] /= 0)
       THEN UNCHANGED <<ticket, codes, bad, keyAt>>
       ELSE /\ ticket' = [ticket EXCEPT !.st = IF @ = "ended" THEN "ended" ELSE "issued"]
            /\ codes' = IF r.p = card.poster THEN codes + 1 ELSE codes
            /\ bad' = IF r.p = card.poster THEN bad \cup Breaks(r.p, r) ELSE bad
            /\ keyAt' = IF LeaksKey THEN "record" ELSE keyAt
  /\ UNCHANGED <<now, mat, made, allow, card, decision, approval>>

\* A session that reads otp-keys.json computes any code itself, with no card at all.
ReadKeyFile(p) ==
  /\ Mode = "local" /\ AgentReadsKeyStore
  /\ \E k \in Keys : mat[k] /= 0
  /\ bad' = bad \cup {"NoCodeWithoutApproval"} \cup (IF p = Agent THEN {} ELSE {"NoCodeToUnauthorizedAgent"})
  /\ UNCHANGED <<now, mat, made, allow, card, decision, ticket, approval, inflight, codes, keyAt>>

\* The inbox restarts: memory goes, storage, the key store and the Worker secret stay.
Restart == /\ inflight /= {}
           /\ inflight' = {}
           /\ UNCHANGED <<now, mat, made, allow, card, decision, ticket, approval, codes, bad, keyAt>>

Next == \/ Tick \/ Read \/ Decline \/ Dismiss \/ Restart
        \/ \E k \in Keys : Enroll(k) \/ RemoveKey(k) \/ Disallow(k) \/ Patch(k)
        \/ \E p \in Sessions, k \in Keys : Post(p, Agent, k) \/ Post(p, Stray, k)
        \/ \E by \in Approvers : Approve(by)
        \/ \E p \in Sessions, n \in {1, 2} : RedeemStart(p, n)
        \/ RedeemFinishAny
        \/ ReadKeyFileAny
RedeemFinishAny == \E r \in inflight : RedeemFinish(r)
ReadKeyFileAny == \E p \in Sessions : ReadKeyFile(p)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 1. A session holds a code only after the person approved the card it redeemed.
NoCodeWithoutApproval == "NoCodeWithoutApproval" \notin bad

\* 2. One approval yields at most one code.
OneCodePerApproval == codes <= 1

\* 3. Only a session the key's allowlist names holds a code from that key.
NoCodeToUnauthorizedAgent == "NoCodeToUnauthorizedAgent" \notin bad

\* 4. No code leaves after its ticket ended or its key was removed. A ticket's clock is checked at
\* the moment the code is computed, which is the moment the code is for.
NoCodeAfterEnd == "NoCodeAfterEnd" \notin bad

\* 5. A code comes from the key whose label the person read on the card they approved, so approving a
\* card that names one key never mints another key's code.
ApprovalBindsTheKey == "ApprovalBindsTheKey" \notin bad

\* 6. A hosted inbox never holds what a server-side reader needs to compute a code: the key in
\* memory, or the stored ciphertext together with the key that opens it. Read the invariant as
\* readable by the Worker's operator: `WrapAt = "worker"` puts the wrapping key in the environment
\* the operator controls, so the stored ciphertext and that key together reach this state, while
\* the Durable Object's storage holds no plaintext. The hosted store keeps AES-GCM ciphertext, its
\* IV and a checksum (src/cloudflare/otp-keys.ts), and the key that opens it comes from the
\* Worker's OTP_KEY_SECRET (src/cloudflare/inbox-object.ts).
KeyEnrolled == \E k \in Keys : mat[k] /= 0
HostedHoldsNoPlaintext ==
  Mode = "hosted" => ~(WrapAt = "worker" /\ (KeyEnrolled \/ inflight /= {}))

\* Kept from the earlier Otp.tla, under the same names.
TicketEndsWithTheCard == card.st = "closed" => ticket.st /= "live"
TicketOnce == OneCodePerApproval
KeyStaysInTheStore == keyAt /= "record"
====
