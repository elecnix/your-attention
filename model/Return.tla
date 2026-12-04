---- MODULE Return ----
\* A triage return waits for the session that posted the card (issue #433). `Inbox.sendBack` closes the card and
\* appends the return to its `returnNotices` in the same record, and `sendReturns` hands each unread notice to every
\* connection of the agent that held the card at that return, until that session acknowledges it through
\* `POST /v1/cards/<id>/ack {notice: "returned", at}`. Before this, the inbox walked the connections open at that
\* instant and stored nothing, so a card posted before its stream connected lost the verdict.
\*
\* One agent `p` posts the card. `returns` is every moment a return happened, `kept` the notices the card stores,
\* `unread` the verdicts the session has not acknowledged, `acked` the ones it has, and `heard` the ones whose notice
\* reached the session. A card the person hands over and returns again keeps one notice per return, because each
\* verdict belongs to the session that held the card at that return.
\*
\* The constants name what the code does, and each mutation names what it would do without a guard:
\*   NoticeKept TRUE: the inbox writes the notice with the close, and a connection that opens later carries it.
\*     FALSE is the old `tellAgent`, which sends to the connections of one instant and stores nothing, so a
\*     session that was away loses the verdict.
\*   AckChecksReturn TRUE: `ackReturn` marks read the one notice that `at` names. FALSE clears every unread notice,
\*     so a late acknowledgment of an earlier return clears a newer verdict that session never heard.
\*   NoticesAccumulate TRUE: `keptReturns` appends a later return, so a card handed over and returned again tells
\*     the first session its verdict beside the second one's. FALSE replaces them, which is a card that told only
\*     the newest session and dropped the verdict of the one before it.
\*
\* The close and the notice are one write: one inbox has one writer, so no connection can open between them, and a
\* connection hears what it missed the moment it opens.
EXTENDS Naturals

CONSTANTS NoticeKept, AckChecksReturn, NoticesAccumulate, MaxReturns

VARIABLES
  clock,      \* the number of returns so far, which is also the time of the newest one
  returns,    \* every moment a return happened
  kept,       \* the notices the card stores: each return's time, or nothing when the inbox stores none
  unread,     \* the verdicts the session has not acknowledged
  acked,      \* the verdicts the session acknowledged
  heard,      \* the returns whose notice reached the session
  streamOpen  \* a connection of a poster is open at this moment

vars == <<clock, returns, kept, unread, acked, heard, streamOpen>>

Init == /\ clock = 0
        /\ returns = {}
        /\ kept = {}
        /\ unread = {}
        /\ acked = {}
        /\ heard = {}
        /\ streamOpen = FALSE

\* The session opens a connection, and the inbox hands it every unread notice before the connection is usable, which is
\* what `connectStream` does with `sendReturns`.
Open == /\ ~streamOpen
        /\ streamOpen' = TRUE
        /\ heard' = IF NoticeKept THEN heard \cup unread ELSE heard
        /\ UNCHANGED <<clock, returns, kept, unread, acked>>

\* The session closes its connection.
Close == /\ streamOpen
         /\ streamOpen' = FALSE
         /\ UNCHANGED <<clock, returns, kept, unread, acked, heard>>

\* Triage returns the card. The close and the notice are one write, so the verdict exists whatever the connection is
\* doing, and the connections already open hear it at once, as `sendReturns` does.
Return ==
  /\ clock < MaxReturns
  /\ clock' = clock + 1
  /\ returns' = returns \cup {clock + 1}
  /\ kept' = IF NoticeKept THEN (IF NoticesAccumulate THEN kept \cup {clock + 1} ELSE {clock + 1}) ELSE {}
  /\ unread' = IF NoticesAccumulate THEN unread \cup {clock + 1} ELSE {clock + 1}
  /\ heard' = IF NoticeKept /\ streamOpen THEN heard \cup {clock + 1} ELSE heard
  /\ UNCHANGED <<acked, streamOpen>>

\* The session shows a notice to its model and acknowledges the return it names.
Ack(t) == /\ t \in heard
          /\ unread' = IF AckChecksReturn THEN unread \ {t} ELSE {}
          /\ acked' = acked \cup (IF AckChecksReturn THEN {t} ELSE unread)
          /\ UNCHANGED <<clock, returns, kept, heard, streamOpen>>

Next == \/ Open \/ Close \/ Return
        \/ \E t \in 1..MaxReturns : Ack(t)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* A connection that is open while a verdict waits has heard it, so a session that was away when triage answered
\* reads the return on its next connection.
ReturnReachesTheAgent == streamOpen /\ unread /= {} => unread \subseteq heard

\* A notice reads as read only once the session acknowledged that return, and it heard it first.
ReadOnlyItsReturn == acked \subseteq heard

\* A verdict that exists is either waiting for its session or acknowledged by it, never dropped. A later return must
\* not take away a verdict that its session never read.
EveryReturnAccounted == \A t \in returns : t \in unread \/ t \in acked

ReturnKeepsTheVerdict == ReturnReachesTheAgent /\ ReadOnlyItsReturn /\ EveryReturnAccounted
====
