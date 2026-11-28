---- MODULE Token ----
\* Who a token is, what it reaches, and what a subscriber may be handed.
\*
\* Three roles exist (SPEC.md, "Clients and tokens"): an `owner` reads and answers every card, an
\* `agent` posts cards and reads the answers to them, and an `extension` reads every card and the
\* person's presence. The code places the test in two layers. The HTTP handler tests the role for
\* the routes whose rule is the page's, `owner()` over `GET /v1/state`, `/v1/tokens`,
\* `/v1/sign-in-codes`, `/v1/cards/<id>/answer`, `/v1/cards/<id>/revoke`, `/v1/cards/<id>/force`,
\* `/v1/cards/<id>/dismiss`, `/v1/cards/<id>/reopen`, the `/v1/otp/keys` routes and
\* `/v1/privileged/{key,audit}` (src/core/http.ts:455-800). The `Inbox` method tests it for the
\* rest, so a second caller of the method, such as the socket's `ack` frame, cannot slip past a
\* guard that only the handler had (src/core/inbox.ts:2259 `owned`, :3627 `archive`,
\* :2727 `privilegedKey`).
\*
\* A subscriber is a second credential on the same card: the answer webhook an agent registers
\* for its own cards, and the `answer.saved` hook an extension receives. Both are handed
\* `withoutSealed(card, answer)` (src/core/inbox.ts:1230-1232), so neither carries a field sealed
\* to the posting session's key. `Strips = FALSE` is a daemon that forwards the answer as stored,
\* which is the mistake the strip exists to prevent.
\*
\* A route with no token at all is outside this table and Pair.tla's subject: `GET /v1/info`,
\* `POST /v1/pair`, `GET /v1/pair/<id>` and `POST /v1/login` answer before `caller(req)`
\* (src/core/http.ts:303-322).
EXTENDS Naturals

CONSTANTS Guarded,   \* the routes whose handler tests the role, as the code does
          Strips     \* TRUE: a webhook and a hook get the answer without its sealed fields

Actors == {"agent-webhook", "extension-hook"}
Role == [a \in Actors |-> IF a = "agent-webhook" THEN "agent" ELSE "extension"]

Routes == {"state", "tokens", "signin", "answer", "revoke", "otpEnroll", "otpKey",
           "privilegedKey", "privilegedAudit", "postCard", "cardDetail", "ack",
           "events", "person", "webhooks", "secretsLookup", "guidance",
           "dismiss", "force", "claim", "reopen", "archive", "reset"}

OwnerOnly == {"state", "tokens", "signin", "answer", "revoke", "otpEnroll", "otpKey",
              "privilegedKey", "privilegedAudit", "events", "webhooks", "dismiss",
              "force", "reopen", "archive", "reset"}
AgentOrOwner == {"postCard", "cardDetail", "ack", "claim", "secretsLookup"}
OwnerOrExtension == {"person"}

Requires == [r \in Routes |->
  IF r \in OwnerOnly THEN {"owner"}
  ELSE IF r \in AgentOrOwner THEN {"owner", "agent"}
  ELSE IF r \in OwnerOrExtension THEN {"owner", "extension"}
  ELSE {"owner", "agent", "extension"}]

VARIABLES
  acted,   \* per actor, the routes it was served on
  subs,    \* per actor, the tokens whose cards it hears about
  saw      \* per actor, the fields of an answer it was handed

vars == <<acted, subs, saw>>

Init == /\ acted = [a \in Actors |-> {}]
        /\ subs = [a \in Actors |-> {}]
        /\ saw = [a \in Actors |-> {}]

\* A request. Served when the route's handler tests the role and the role passes, or when the
\* handler does not test it at all.
Request(a, r) ==
  /\ Role[a] \in Requires[r] \/ ~(r \in Guarded)
  /\ acted' = [acted EXCEPT ![a] = acted[a] \cup {r}]
  /\ UNCHANGED <<subs, saw>>

\* An agent registers a webhook for its own cards; an extension registers an `answer.saved`
\* hook. Each hears only the cards of the token that registered it (src/core/inbox.ts:1466).
Subscribe(a) ==
  /\ subs' = [subs EXCEPT ![a] = subs[a] \cup {a}]
  /\ UNCHANGED <<acted, saw>>

\* The inbox hands an answer to a subscriber whose token wrote the card.
Deliver(a, writer) ==
  /\ writer \in subs[a]
  /\ Role[writer] \in Requires["postCard"]
  /\ saw' = [saw EXCEPT ![a] = saw[a] \cup (IF Strips THEN {"text"} ELSE {"text", "sealed"})]
  /\ UNCHANGED <<acted, subs>>

Next == \/ \E a \in Actors, r \in Routes : Request(a, r)
        \/ \E a \in Actors : Subscribe(a)
        \/ \E a \in Actors, w \in Actors : Deliver(a, w)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 1. No token grants more than its role: every route an actor was served on names its role.
NoRoleEscalation ==
  \A a \in Actors : \A r \in acted[a] : Role[a] \in Requires[r]

\* 1. An agent token reaches nothing the person keeps for themselves.
AgentNeverActsAsOwner ==
  \A a \in Actors : Role[a] = "agent" => acted[a] \cap OwnerOnly = {}

\* 7. A subscriber is handed only what its own credential may see. A sealed field is the
\* posting session's alone, so no webhook and no hook payload carries one.
SealedNeverForwarded ==
  \A a \in Actors : "sealed" \notin saw[a]

\* 7. A subscriber hears the answers to its own cards, and no other client's.
OnlyOwnCards ==
  \A a \in Actors : subs[a] \subseteq {a}
====
