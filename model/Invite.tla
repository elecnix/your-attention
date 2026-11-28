---- MODULE Invite ----
\* An invite code: the operator's secret, which lets one more person create a hosted inbox.
\*
\* The operator writes `invite:<code>` into the `INVITES` KV namespace with the number of uses it
\* allows (AGENTS.md, "Invite codes on the hosted service"). `POST /new` redeems it at the
\* registry Durable Object, which reads `used:<code>`, refuses when `used >= allowed`, and writes
\* `used + 1` (src/cloudflare/inbox-object.ts:69-90). The two storage calls queue behind each
\* other, so a code with one use left creates one inbox however many requests race.
\*
\* Nothing expires the code. `wrangler kv key put` writes it with no `expirationTtl`, the registry
\* reads no clock, and the Worker answers `POST /new` for any code at least 20 characters long
\* (src/cloudflare/worker.ts:43,145-150). `Expires` is the rule SPEC.md states and the build does
\* not keep: a code is spent once, and never stops being spendable.
\*
\* The address a redemption hands out is the inbox's id and 12 hex digits of an HMAC over that id
\* (SPEC.md, "The Cloudflare build"). `AddressBindsInbox = FALSE` is an address a stranger can
\* retarget, which the HMAC exists to prevent.
EXTENDS Naturals

CONSTANTS Expires,            \* TRUE: a code past its tenth minute is refused, as SPEC.md says
          AddressBindsInbox  \* TRUE: an address opens the inbox it was signed for, and no other

TTL == 2        \* the code's life, in steps
Uses == 2       \* the uses the operator allowed
CAP == 4
Inboxes == 1..2

VARIABLES
  now,        \* the clock
  used,       \* uses taken
  made,       \* the inboxes a redemption created
  madeAt,     \* when each was created
  opened      \* per inbox, the inboxes whose store an address opened

vars == <<now, used, made, madeAt, opened>>

Init == /\ now = 0
        /\ used = 0
        /\ made = {}
        /\ madeAt = [i \in Inboxes |-> 0]
        /\ opened = [i \in Inboxes |-> {}]

Tick == now < TTL + 1 /\ now' = now + 1
        /\ UNCHANGED <<used, made, madeAt, opened>>

Alive == used < Uses /\ (Expires => now < TTL)

\* A redemption takes one use and creates one inbox.
Redeem(i) == /\ i \in Inboxes
             /\ i \notin made
             /\ Alive
             /\ used' = used + 1
             /\ made' = made \cup {i}
             /\ madeAt' = [madeAt EXCEPT ![i] = now]
             /\ UNCHANGED <<now, opened>>

\* An address opens a store. The HMAC over the id is what keeps it to one.
Open(i, j) == /\ i \in made
              /\ (AddressBindsInbox => i = j)
              /\ opened' = [opened EXCEPT ![j] = opened[j] \cup {i}]
              /\ UNCHANGED <<now, used, made, madeAt>>

Next == \/ Tick
        \/ \E i \in Inboxes : Redeem(i)
        \/ \E i, j \in Inboxes : Open(i, j)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 4. Single use, counted: the code never makes more inboxes than the operator allowed.
SpendsOnce ==
  used <= Uses

\* 4. Expiring: no redemption creates an inbox past the code's life.
ExpiresAtAll ==
  \A i \in made : madeAt[i] < TTL

\* 4. A redeemed invite grants its own inbox: no address opens a store it was not signed for.
OnlyItsOwnInbox ==
  \A i, j \in Inboxes : i \in opened[j] => i = j
====
