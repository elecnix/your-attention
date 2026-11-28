---- MODULE Pin ----
\* The PIN gates a browser tab, not the API.
\*
\* `pinGate` (src/core/inbox.ts:660) gates an owner token when the request signs in with the
\* cookie, or when the token is one that can travel as a link (a sign-in code, `POST /new`, the
\* single-mode `OWNER_TOKEN`). A token with `pinExempt` skips the gate, and so does every agent
\* and extension token. A gated caller without a live unlock token is `inLockout`, and the handler
\* answers 423 for every route except the PIN routes and `GET /v1/attachments/<id>`
\* (src/core/http.ts:330-334), which the SPEC.md "The PIN" table names as the one exception
\* because an `<img>` tag cannot send a header.
\*
\* A wrong key counts before the hash runs and before the answer goes out, in storage:
\* `meta:pin-tries` takes `failures + 1`, and the fifth starts a lockout that doubles each time
\* (src/core/pin.ts:154-190). The comment says why the order matters: "tries sent at once all
\* count". `Bounded = FALSE` is the other order, where concurrent tries all didRead the same count
\* and one write lands, so a guesser gets more tries than the limit before each lockout.
\*
\* `AttachmentOpen = TRUE` is the shipped exception. It reads no card, so it leaks no answer, but
\* it does hand the bytes of a file the card names to a tab that never typed the PIN.
EXTENDS Naturals

CONSTANTS PinSet,          \* TRUE: the inbox has a PIN
          Bounded,         \* TRUE: each try counts before the hash, as the code does
          AttachmentOpen,  \* TRUE: a inLockout tab may fetch a file by its id, as the code allows
          ExemptSkips      \* TRUE: a pinExempt owner token skips the gate, as the code does

MAXTRIES == 5
Tabs == 1..2

VARIABLES unlocked, tries, lockouts, inLockout, since, didRead, didAnswer, filed

vars == <<unlocked, tries, lockouts, inLockout, since, didRead, didAnswer, filed>>

Init == /\ unlocked = FALSE
        /\ tries = 0
        /\ lockouts = 0
        /\ inLockout = FALSE
        /\ since = 0
        /\ didRead = FALSE
        /\ didAnswer = FALSE
        /\ filed = FALSE

\* `n` tabs send a wrong key at once. Bounded: each one counts, so the lockout lands on the
\* fifth. Unbounded: they all didRead the same count, and one write lands.
Count(n) == IF Bounded THEN tries + n ELSE tries + 1

Guess(n) == /\ n \in Tabs
           /\ ~inLockout
           /\ since <= MAXTRIES + 2
           /\ lockouts < 3
           /\ tries' = (IF Count(n) >= MAXTRIES THEN 0 ELSE Count(n))
           /\ lockouts' = (IF Count(n) >= MAXTRIES THEN lockouts + 1 ELSE lockouts)
           /\ inLockout' = (Count(n) >= MAXTRIES)
           /\ since' = (IF Count(n) >= MAXTRIES THEN 0 ELSE since + n)
           /\ UNCHANGED <<unlocked, didRead, didAnswer, filed>>

Unlock == /\ ~inLockout
          /\ unlocked' = TRUE
          /\ tries' = 0
          /\ since' = 0
          /\ UNCHANGED <<lockouts, inLockout, didRead, didAnswer, filed>>

\* The lockout ends, and the person may type again.
Expire == inLockout /\ inLockout' = FALSE
          /\ UNCHANGED <<unlocked, tries, lockouts, since, didRead, didAnswer, filed>>

\* A tab that has typed the PIN reads a card.
Read == /\ (PinSet => unlocked)
       /\ didRead' = TRUE
       /\ UNCHANGED <<unlocked, tries, lockouts, inLockout, since, didAnswer, filed>>

\* A tab that has typed the PIN answers a card.
Answer == /\ (PinSet => unlocked)
          /\ didAnswer' = TRUE
          /\ UNCHANGED <<unlocked, tries, lockouts, inLockout, since, didRead, filed>>

\* A gated tab fetches a file by its id while the inbox is inLockout.
ReadFile == /\ PinSet
           /\ ~unlocked
           /\ AttachmentOpen
           /\ filed' = TRUE
           /\ UNCHANGED <<unlocked, tries, lockouts, inLockout, since, didRead, didAnswer>>

Next == \/ \E n \in Tabs : Guess(n)
        \/ Unlock \/ Expire \/ Read \/ Answer \/ ReadFile
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 3. A request without the PIN cannot didRead through the page's routes.
LockedPageReadsNoCard ==
  PinSet /\ ~unlocked => ~didRead

\* 3. A request without the PIN cannot answer through the page's routes.
LockedPageAnswersNothing ==
  PinSet /\ ~unlocked => ~didAnswer

\* 3. The one page route a inLockout tab may take hands it a file, not a card.
LockedPageReadsNoFile ==
  PinSet /\ ~unlocked => ~filed

\* 3. A guess count never lets a guesser run unbounded: the wrong keys tried between one
\* lockout and the next, counted over every try that was actually spent, never pass MAXTRIES.
GuessesBounded ==
  since <= MAXTRIES
====
