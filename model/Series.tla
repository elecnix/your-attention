---- MODULE Series ----
\* A recurring job runs as a new session each time, and every run names the same series (issue
\* #625). A run posts a card and stops. When a session opens a stream with that series, the inbox
\* moves to it each card of the series whose agent has gone (`Inbox.takeSeries`, through
\* `writeMove`): no stream, and away for an hour or more. Only a card the same credential posted
\* moves. The owner may instead clear an answer no session will read (`Inbox.archive` with
\* `held`), which closes the card as `cleared`, and a cleared card goes to no session.
\*
\* Three sessions: `r1` and `r2` are two runs of the series under credential "A", and `x` names
\* the same series under credential "B". `r1` posts the card. Time is abstract: a session that has
\* no stream may pass the hour (`Expire`), and a stream that opens ends that absence.
\*
\* The constants name what the code does, and each mutation names what it would do without a
\* guard:
\*   CredGuarded TRUE: a session takes a card of its series only when the card's credential is its
\*     own. FALSE lets `x`, another token, take the series by naming it.
\*   GoneGuarded TRUE: a card moves only when its agent has no stream and has been gone an hour.
\*     FALSE moves a card away from a run that still listens, or that has only just left.
\*   ClearCloses TRUE: clearing a held answer closes the card. FALSE only hides it, so the next
\*     run of the series still takes it and reads an answer the person cleared.
EXTENDS Naturals

CONSTANTS CredGuarded, GoneGuarded, ClearCloses

Sessions == {"r1", "r2", "x"}
Cred == [s \in Sessions |-> IF s = "x" THEN "B" ELSE "A"]

VARIABLES
  holder,     \* the session the card names now
  cardCred,   \* the credential the card carries, which a move gives the new holder's
  live,       \* the sessions with an open stream
  gone,       \* the sessions with no stream for an hour or more
  answered,   \* the person answered the card
  got,        \* the sessions the answer reached
  cleared,    \* the owner cleared the held answer, and the card closed
  takenLive,  \* a move took the card from a session that still had a stream, or had not been gone an hour
  afterClear  \* a session took the card, or its answer, after the owner cleared it

vars == <<holder, cardCred, live, gone, answered, got, cleared, takenLive, afterClear>>

Init == /\ holder = "r1"
        /\ cardCred = "A"
        /\ live = {"r1"}
        /\ gone = {}
        /\ answered = FALSE
        /\ got = {}
        /\ cleared = FALSE
        /\ takenLive = FALSE
        /\ afterClear = FALSE

\* A session's stream closes.
Leave(s) == /\ s \in live
            /\ live' = live \ {s}
            /\ UNCHANGED <<holder, cardCred, gone, answered, got, cleared, takenLive, afterClear>>

\* An hour passes for a session with no stream.
Expire(s) == /\ s \notin live
             /\ s \notin gone
             /\ gone' = gone \cup {s}
             /\ UNCHANGED <<holder, cardCred, live, answered, got, cleared, takenLive, afterClear>>

\* The card waits for a session: open, or answered with the answer not taken. A cleared card waits
\* for nobody when the clear closed it.
Waiting == ~(cleared /\ ClearCloses) /\ ~(answered /\ holder \in got)

\* A session of the series opens a stream. It takes the card when the card's agent has gone and the
\* credential is its own, and the answer then reaches it with the move.
Connect(s) ==
  /\ s \notin live
  /\ live' = live \cup {s}
  /\ gone' = gone \ {s}
  /\ LET take == /\ s /= holder
                 /\ Waiting
                 /\ (~CredGuarded \/ Cred[s] = cardCred)
                 /\ (~GoneGuarded \/ (holder \notin live /\ holder \in gone))
     IN IF take
          THEN /\ holder' = s
               /\ cardCred' = Cred[s]
               /\ takenLive' = (takenLive \/ holder \in live \/ holder \notin gone)
               /\ afterClear' = (afterClear \/ cleared)
               /\ got' = IF answered THEN got \cup {s} ELSE got
          ELSE /\ UNCHANGED <<holder, cardCred, takenLive, afterClear>>
               \* The card's own session takes its answer when it comes back.
               /\ got' = IF answered /\ s = holder /\ Waiting THEN got \cup {s} ELSE got
  /\ UNCHANGED <<answered, cleared>>

\* The person answers, and a session of the card that listens takes it at once.
Answer == /\ ~answered
          /\ ~cleared
          /\ answered' = TRUE
          /\ got' = IF holder \in live THEN got \cup {holder} ELSE got
          /\ UNCHANGED <<holder, cardCred, live, gone, cleared, takenLive, afterClear>>

\* The owner clears an answer no session will read: the card's agent has no stream and has been gone
\* an hour, and no session took the answer.
Clear == /\ answered
         /\ ~cleared
         /\ holder \notin got
         /\ holder \notin live
         /\ holder \in gone
         /\ cleared' = TRUE
         /\ UNCHANGED <<holder, cardCred, live, gone, answered, got, takenLive, afterClear>>

Next == \/ Answer \/ Clear
        \/ \E s \in Sessions : Leave(s) \/ Expire(s) \/ Connect(s)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* The card stays with sessions of the credential that posted it.
NoStrangerTakes == Cred[holder] = "A"

\* A card moves away only from a session that has no stream and has been gone an hour.
NeverFromLive == ~takenLive

\* Once the owner clears the answer, no session takes the card or the answer.
ClearedIsFinal == ~afterClear

\* The answer reaches only sessions of the series under the card's own credential.
AnswerStaysInTheSeries == \A s \in got : Cred[s] = "A"

\* The whole claim, on the shipped guards.
SeriesKeepsItsOwn == NoStrangerTakes /\ NeverFromLive /\ ClearedIsFinal /\ AnswerStaysInTheSeries
====
