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
\*
\* A passkey opens the same tab beside the PIN (src/core/passkey.ts). A locked tab asks
\* `POST /v1/unlock/passkey/options` for a one-time challenge, and `passkeys.unlock` removes that
\* challenge from storage before any await and then checks the origin, the RP ID, the
\* user-verification flag and the signature. A challenge that is used is gone, whatever came of
\* it, so one captured assertion opens one tab: `ChallengeOnce = FALSE` is the inbox that keeps the
\* challenge, and a captured assertion then opens a second tab. The assertion must also be made for
\* the inbox's own origin: `clientData.origin` is inside the signed bytes, so a page that copies
\* the inbox collects nothing. `OriginChecked = FALSE` is an inbox that skips that check, and
\* `WrongOrigin = TRUE` is an assertion made for another origin. `EnrolNeedsUnlock = FALSE` is an
\* inbox that lets a locked tab enrol a credential, so a stolen cookie becomes a way in that
\* outlives the cookie. A passkey attempt leaves `tries`, `since` and `inLockout` untouched: it
\* guesses nothing, so it neither counts nor waits out a lockout.
EXTENDS Naturals

CONSTANTS PinSet,          \* TRUE: the inbox has a PIN
          Bounded,         \* TRUE: each try counts before the hash, as the code does
          AttachmentOpen,  \* TRUE: a locked tab may fetch a file by its id, as the code allows
          ExemptSkips,     \* TRUE: a pinExempt owner token skips the gate, as the code does
          GateOnPage,      \* TRUE: the handler refuses a locked tab, as the code does
          ChallengeOnce,   \* TRUE: a challenge is spent when it is used, as the code does
          OriginChecked,   \* TRUE: the assertion's origin is checked, as the code does
          WrongOrigin,     \* TRUE: the assertion was made for another origin
          EnrolNeedsUnlock \* TRUE: only an unlocked tab enrols a passkey, as the code does

MAXTRIES == 5
MAXASKS == 2
Tabs == 1..2

VARIABLES unlocked, exempt, tries, lockouts, inLockout, since, didRead, didAnswer, filed,
          asked, spent, passUnlocks, held, everUnlocked

vars == <<unlocked, exempt, tries, lockouts, inLockout, since, didRead, didAnswer, filed,
          asked, spent, passUnlocks, held, everUnlocked>>

Init == /\ unlocked = FALSE
        /\ exempt = FALSE
        /\ tries = 0
        /\ lockouts = 0
        /\ inLockout = FALSE
        /\ since = 0
        /\ didRead = FALSE
        /\ didAnswer = FALSE
        /\ filed = FALSE
        /\ asked = 0
        /\ spent = FALSE
        /\ passUnlocks = 0
        /\ held = FALSE
        /\ everUnlocked = FALSE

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
           /\ UNCHANGED <<unlocked, exempt, didRead, didAnswer, filed,
                          asked, spent, passUnlocks, held, everUnlocked>>

Unlock == /\ ~inLockout
          /\ unlocked' = TRUE
          /\ tries' = 0
          /\ since' = 0
          /\ everUnlocked' = TRUE
          /\ UNCHANGED <<exempt, lockouts, inLockout, didRead, didAnswer, filed,
                         asked, spent, passUnlocks, held>>

\* The lockout ends, and the person may type again.
Expire == inLockout /\ inLockout' = FALSE
          /\ UNCHANGED <<unlocked, exempt, tries, lockouts, since, didRead, didAnswer, filed,
                         asked, spent, passUnlocks, held, everUnlocked>>

\* The token the tab signed in with, such as the `owner-token` file of this machine.
AdoptExempt == /\ ExemptSkips /\ ~exempt
              /\ exempt' = TRUE
              /\ UNCHANGED <<unlocked, tries, lockouts, inLockout, since, didRead, didAnswer, filed,
                             asked, spent, passUnlocks, held, everUnlocked>>

\* The tab needs a live unlock token: the inbox has a PIN, its token is not one that skips the
\* gate, and the page is the one asking.
Gated == PinSet /\ ~(ExemptSkips /\ exempt)

\* A tab asks for a card. `GateOnPage = FALSE` is a build that answers anyway.
Read == /\ GateOnPage => (Gated => unlocked)
       /\ didRead' = TRUE
       /\ UNCHANGED <<unlocked, exempt, tries, lockouts, inLockout, since, didAnswer, filed,
                      asked, spent, passUnlocks, held, everUnlocked>>

\* A tab answers a card.
Answer == /\ GateOnPage => (Gated => unlocked)
          /\ didAnswer' = TRUE
          /\ UNCHANGED <<unlocked, exempt, tries, lockouts, inLockout, since, didRead, filed,
                         asked, spent, passUnlocks, held, everUnlocked>>

\* A tab fetches a file by its id. The attachment route is the one page route the gate lets
\* through while the tab is locked, and that is the exception this configuration prices.
ReadFile == /\ GateOnPage => (~Gated \/ unlocked \/ AttachmentOpen)
           /\ filed' = TRUE
           /\ UNCHANGED <<unlocked, exempt, tries, lockouts, inLockout, since, didRead, didAnswer,
                          asked, spent, passUnlocks, held, everUnlocked>>

\* A locked tab asks for a one-time challenge. Asking spends no PIN try, and a new challenge is fresh.
Ask == /\ asked < MAXASKS
       /\ asked' = asked + 1
       /\ spent' = FALSE
       /\ UNCHANGED <<unlocked, exempt, tries, lockouts, inLockout, since, didRead, didAnswer, filed,
                      passUnlocks, held, everUnlocked>>

\* The authenticator answers the outstanding challenge, and the inbox spends it whatever comes of the
\* answer. It opens the tab only when the challenge was unused, the origin is the inbox's own, and the
\* tab's authenticator holds a credential of this inbox.
Passkey == /\ asked > 0
           /\ held
           /\ passUnlocks < MAXASKS + 2
           /\ (IF ChallengeOnce THEN ~spent ELSE TRUE)
           /\ spent' = TRUE
           /\ LET opens == (IF OriginChecked THEN ~WrongOrigin ELSE TRUE)
              IN /\ passUnlocks' = (IF opens THEN passUnlocks + 1 ELSE passUnlocks)
                 /\ \/ opens /\ unlocked' = TRUE /\ everUnlocked' = TRUE
                    \/ ~opens /\ UNCHANGED <<unlocked, everUnlocked>>
           /\ UNCHANGED <<exempt, tries, lockouts, inLockout, since, didRead, didAnswer, filed, asked, held>>

\* A tab enrols a passkey. The shipped inbox asks it to be unlocked and to prove the PIN.
Enrol == /\ (IF EnrolNeedsUnlock THEN unlocked ELSE TRUE)
         /\ held' = TRUE
         /\ UNCHANGED <<unlocked, exempt, tries, lockouts, inLockout, since, didRead, didAnswer, filed,
                        asked, spent, passUnlocks, everUnlocked>>

Next == \/ \E n \in Tabs : Guess(n)
        \/ Unlock \/ Expire \/ AdoptExempt \/ Read \/ Answer \/ ReadFile
        \/ Ask \/ Passkey \/ Enrol
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 3. A request without the PIN cannot read through the page's routes.
LockedPageReadsNoCard ==
  Gated /\ ~unlocked => ~didRead

\* 3. A request without the PIN cannot answer through the page's routes.
LockedPageAnswersNothing ==
  Gated /\ ~unlocked => ~didAnswer

\* 3. The one page route a locked tab may take hands it a file, not a card.
LockedPageReadsNoFile ==
  Gated /\ ~unlocked => ~filed

\* 3. A guess count never lets a guesser run unbounded: the wrong keys tried between one
\* lockout and the next, counted over every try that was actually spent, never pass MAXTRIES.
GuessesBounded ==
  since <= MAXTRIES

\* 3. One challenge opens one tab: the passkey unlocks never outnumber the challenges asked.
NoSecondUnlockWithOneChallenge ==
  passUnlocks <= asked

\* 3. An assertion made for another origin opens nothing, whichever page forwards it.
WrongOriginOpensNothing ==
  WrongOrigin => passUnlocks = 0

\* 3. A credential exists only because an unlocked tab enrolled it, so a stolen cookie cannot plant
\* one and a locked tab cannot become a way in that outlives the cookie it came with.
LockedTabEnrolsNothing ==
  held => everUnlocked
====
