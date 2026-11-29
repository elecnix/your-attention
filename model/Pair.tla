---- MODULE Pair ----
\* A client asks to pair, the person approves, and the client collects one token.
\*
\* The code (src/core/inbox.ts:727-790): `requestPairing` keeps at most five pending requests
\* (`MAX_PENDING_PAIRINGS`), posts a system card that shows a six-digit code, and stores the
\* request as `pending`. `resolvePairing` marks it `approved` before the `await` that mints the
\* token, then stores the secret once, so a second answer to the card mints nothing.
\* `collectPairing` reads the request, returns the secret only when it is `approved` and still
\* holds one, and writes the request back without it in the same synchronous step, so two polls
\* cannot both take it. `sweep` denies a request still pending after `PAIRING_TTL_MS` (ten
\* minutes) and drops a secret nobody collected, and `nextDeadline` arms the alarm for that
\* moment, never sooner than a second after the last run and never later than a minute past it.
\*
\* `collectPairing` itself reads no clock. The expiry is the sweep's, which is why `Swept` is a
\* constant: your own inbox sweeps every second (`serve`), and the Durable Object arms an alarm.
\* With the sweep off, an approved request whose secret nobody collected keeps it forever.
\*
\* The six-digit code is never checked by the inbox. The person compares the code on the card
\* with the one their client prints (SPEC.md, "Pairing", step 3), so `PollCode` is the
\* protocol's own reading of who may collect, not the code's.
\*
\* `SharedStore = TRUE` is a design this repository does not have: one token table for every
\* inbox. `OwnInboxOnly` prices that design against the two stores the code keeps, each with
\* the SHA-256 of the tokens minted in it (src/core/inbox.ts:588-630).
EXTENDS Naturals

CONSTANTS Swept,        \* TRUE: the sweep runs, which expires a pending request and drops an uncollected secret
          Strips,       \* TRUE: a collect removes the secret, as the code does
          PollCode,     \* TRUE: a poll must present the code before it collects
          MintsOnAsk,   \* FALSE: only an approval mints a token; TRUE is the calibration that mints on the ask
          SharedStore   \* TRUE: one token table for every inbox

Inboxes == 1..2
TTL == 2

\* now: the clock, in steps, since the sweep runs once per step. status: per inbox, "none",
\* "pending", "approved" or "denied". asked: when the request was made. minted: a token waits
\* for the client to collect it. taken: someone collected it. takenAt: when. twice: a second
\* collect also returned a secret. presented: the poller showed the code. accepted: per inbox,
\* the inboxes that accepted the token it minted.
VARIABLES now, status, approved, asked, minted, taken, takenAt, twice, presented, accepted

vars == <<now, status, approved, asked, minted, taken, takenAt, twice, presented, accepted>>

Init == /\ now = 0
        /\ status = [i \in Inboxes |-> "none"]
        /\ approved = [i \in Inboxes |-> FALSE]
        /\ asked = [i \in Inboxes |-> 0]
        /\ minted = [i \in Inboxes |-> FALSE]
        /\ taken = [i \in Inboxes |-> FALSE]
        /\ takenAt = [i \in Inboxes |-> 0]
        /\ twice = [i \in Inboxes |-> FALSE]
        /\ presented = [i \in Inboxes |-> FALSE]
        /\ accepted = [i \in Inboxes |-> {}]

Ask(i) == /\ status[i] = "none"
          /\ status' = [status EXCEPT ![i] = "pending"]
          /\ asked' = [asked EXCEPT ![i] = now]
          /\ minted' = IF MintsOnAsk THEN [minted EXCEPT ![i] = TRUE] ELSE minted
          /\ UNCHANGED <<now, approved, taken, takenAt, twice, presented, accepted>>

\* A step of the clock. The sweep runs once per step, so the same step that brings a request to
\* its tenth minute expires it, and drops a secret nobody collected. With `Swept` off, the step
\* only moves the clock.
Tick == /\ now < TTL + 1
        /\ now' = now + 1
        /\ status' = [i \in Inboxes |->
              IF Swept /\ status[i] = "pending" /\ now' - asked[i] >= TTL THEN "denied" ELSE status[i]]
        /\ minted' = [i \in Inboxes |->
              IF Swept /\ minted[i] /\ now' - asked[i] >= TTL THEN FALSE ELSE minted[i]]
        /\ UNCHANGED <<approved, asked, taken, takenAt, twice, presented, accepted>>

Approve(i) == /\ status[i] = "pending"
              /\ status' = [status EXCEPT ![i] = "approved"]
              /\ approved' = [approved EXCEPT ![i] = TRUE]
              /\ minted' = [minted EXCEPT ![i] = TRUE]
              /\ UNCHANGED <<now, asked, taken, takenAt, twice, presented, accepted>>

Deny(i) == /\ status[i] = "pending"
           /\ status' = [status EXCEPT ![i] = "denied"]
           /\ UNCHANGED <<now, approved, asked, minted, taken, takenAt, twice, presented, accepted>>

Present(i) == /\ ~presented[i]
              /\ presented' = [presented EXCEPT ![i] = TRUE]
              /\ UNCHANGED <<now, status, approved, asked, minted, taken, takenAt, twice, accepted>>

\* The client polls. The code reads no clock and asks for no code, so neither guard is here;
\* both are constants, so a configuration can put each one back and price it.
Collect(i) == /\ minted[i]
              /\ (PollCode => presented[i])
              /\ taken' = [taken EXCEPT ![i] = TRUE]
              /\ takenAt' = [takenAt EXCEPT ![i] = now]
              /\ twice' = [twice EXCEPT ![i] = taken[i] \/ twice[i]]
              /\ minted' = IF Strips THEN [minted EXCEPT ![i] = FALSE] ELSE minted
              /\ UNCHANGED <<now, status, approved, asked, presented, accepted>>

\* The token a request minted is presented to an inbox. Each inbox holds its own table, so a
\* token minted in one is unknown to the other.
Use(i, j) == /\ taken[i]
             /\ (SharedStore \/ i = j)
             /\ accepted' = [accepted EXCEPT ![j] = accepted[j] \cup {i}]
             /\ UNCHANGED <<now, status, approved, asked, minted, taken, takenAt, twice, presented>>

Next == \/ \E i \in Inboxes : Ask(i) \/ Approve(i) \/ Deny(i) \/ Present(i) \/ Collect(i)
        \/ Tick
        \/ \E i, j \in Inboxes : Use(i, j)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 2. An unapproved request reads nothing: no token is collected before the person approves.
UnapprovedReadsNothing ==
  \A i \in Inboxes : (minted[i] \/ taken[i]) => approved[i]

\* 2. A pairing code is single use: the second collect returns no secret.
ApprovedReadsOnce ==
  \A i \in Inboxes : ~twice[i]

\* 2. Short-lived: no request past its tenth minute mints, or yields, a token.
ExpiryEndsTheRequest ==
  \A i \in Inboxes : taken[i] => takenAt[i] - asked[i] < TTL

\* 2. An approved pairing reads only its own inbox: no inbox accepts a token another minted.
OwnInboxOnly ==
  \A i, j \in Inboxes : i \in accepted[j] => i = j

\* 2. The six-digit code proves the client: only a poller that showed it collects.
CodeProvesClient ==
  \A i \in Inboxes : taken[i] => presented[i]
====
