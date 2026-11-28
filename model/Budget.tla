---- MODULE Budget ----
\* Two budgets and one rule: a budget cannot be passed by requests that arrive together, and a
\* request the inbox refuses leaves nothing behind.
\*
\* The file budget is reserved before the first await. `postCardWithFiles` counts the bytes and
\* writes `meta:uploaded-bytes` with no `await` between the read and the write, and its comment
\* says why: "so two posts at once cannot both fit under the limit"
\* (src/core/inbox.ts:1533-1540). A put that fails refunds the reservation, so a refused write
\* leaves nothing behind.
\*
\* The storage budget is checked at the door and never again. `storageFull` reads the store's
\* bytes (src/core/inbox.ts:1580) and the handler answers 507 before routing (src/core/http.ts:337),
\* and then a card with an attachment awaits `describePanes`, `checkCard` and `blobs.put` before
\* `postCard` commits the row (src/core/inbox.ts:1533-1580). `Reserve = FALSE` is that arrangement:
\* two requests both read a store under its limit, both await, and both commit.
\*
\* The download budget is charged before the blob is read, and a blob the cloud inbox has already
\* deleted answers 410 afterwards (src/core/inbox.ts:1599-1608). The charge stays. `Refunds = TRUE`
\* is the arrangement where a refused download costs nothing, which is what the comment beside it
\* claims: "A refused download reads no blob."
EXTENDS Naturals

CONSTANTS Reserve,   \* TRUE: a write reserves its bytes before the first await, as the file budget does
          Refunds    \* TRUE: a download the inbox refuses gives its charge back

LIMIT == 2           \* the budget, in units
SIZE == 1            \* what one write or one download costs
CAP == LIMIT + 2     \* so the model stays finite

VARIABLES
  used,       \* the storage budget's bytes
  charged,    \* what the download counter says was spent today
  delivered,  \* what the inbox actually handed over
  writeRefused,  \* a write was refused for room
  readRefused    \* a download was refused

vars == <<used, charged, delivered, writeRefused, readRefused>>

Init == /\ used = 0
        /\ charged = 0
        /\ delivered = 0
        /\ writeRefused = FALSE
        /\ readRefused = FALSE

\* `n` writes arrive together. Reserve: each counts its bytes against the budget before its first
\* await. Otherwise each reads the store at the door, awaits, and commits after.
Admitted(n) == IF Reserve THEN used + n * SIZE <= LIMIT ELSE used < LIMIT

Post(n) == /\ n \in 1..2
          /\ used + n * SIZE <= CAP
          /\ \/ /\ Admitted(n)
                /\ used' = used + n * SIZE
                /\ UNCHANGED <<writeRefused, readRefused>>
             \/ /\ ~Admitted(n)
                /\ used' = used
                /\ writeRefused' = TRUE
                /\ UNCHANGED <<readRefused>>
          /\ UNCHANGED <<charged, delivered>>

\* A client downloads a file, and the cloud inbox no longer holds the blob, so the read ends in
\* 410. The counter was charged first.
Served(gone) == charged < LIMIT /\ ~gone

Download(gone) == /\ gone \in BOOLEAN
                  /\ charged < CAP
                  /\ \/ /\ Served(gone)
                        /\ charged' = charged + SIZE
                        /\ delivered' = delivered + SIZE
                        /\ UNCHANGED <<readRefused>>
                     \/ /\ ~Served(gone)
                        /\ readRefused' = TRUE
                        /\ (IF Refunds THEN charged' = charged ELSE charged' = charged + SIZE)
                        /\ UNCHANGED <<delivered>>
                  /\ UNCHANGED <<used, writeRefused>>

Next == \/ \E n \in 1..2 : Post(n)
        \/ \E g \in BOOLEAN : Download(g)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 5. The write budget cannot be exceeded by concurrent requests.
WriteBudgetNotExceeded ==
  used <= LIMIT

\* 5. A refused write leaves nothing behind: the store only holds what was admitted.
RefusedWriteLeavesNothing ==
  writeRefused => used <= LIMIT

\* 5. A refused download leaves nothing behind either: the day's counter charges only what the
\* inbox handed over. A step is atomic, so no download sits in flight between two states.
RefusedReadSpendsNothing ==
  charged <= delivered
====
