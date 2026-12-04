---- MODULE Return ----
\* A triage return now waits for the session that posted the card (issue #433). `Inbox.sendBack` closes
\* the card and writes `returnNotice` on it in the same record, and `sendReturns` hands the notice to
\* every connection of the agent until that session acknowledges it through `POST
\* /v1/cards/<id>/ack {notice: "returned", at}`. Before this, the inbox walked the connections open at
\* that instant and stored nothing, so a card posted before its stream connected lost the verdict.
\*
\* One agent `p` posts the card. `unread` is the verdict that exists and that the session has not
\* acknowledged, and `kept` is the notice the card stores, whose name is the return's time `at`. The two
\* are separate on purpose: the fault is a verdict that exists and is stored nowhere.
\*
\* The constants name what the code does, and each mutation names what it would do without a guard:
\*   NoticeKept TRUE: the inbox writes the notice with the close, and a connection that opens later
\*     carries it. FALSE is the old `tellAgent`, which sends to the connections of one instant and
\*     stores nothing, so a session that was away loses the verdict.
\*   AckChecksReturn TRUE: `ackReturn` marks the notice read only when `at` names the live return.
\*     FALSE marks it read whatever return the session names, so a late acknowledgment of an earlier
\*     return clears a newer verdict that session never heard.
\*
\* The close and the notice are one write: one inbox has one writer, so no connection can open between
\* them, and a connection hears what it missed the moment it opens.
EXTENDS Naturals

CONSTANTS NoticeKept, AckChecksReturn, MaxReturns

VARIABLES
  clock,      \* the number of returns so far, which is also the time of the newest one
  kept,       \* the notice the card stores: the newest return's time, or 0 when nothing is stored
  unread,     \* the verdict the session has not acknowledged: a return's time, or 0
  readAt,     \* the return the session acknowledged, or 0
  heard,      \* the returns whose notice reached the session
  streamOpen  \* a connection of the poster is open at this moment

vars == <<clock, kept, unread, readAt, heard, streamOpen>>

Init == /\ clock = 0
        /\ kept = 0
        /\ unread = 0
        /\ readAt = 0
        /\ heard = {}
        /\ streamOpen = FALSE

\* The session opens a connection, and the inbox hands it the live notice before the connection is
\* usable, which is what `connectStream` does with `sendReturns`.
Open == /\ ~streamOpen
        /\ streamOpen' = TRUE
        /\ heard' = IF NoticeKept /\ unread > 0 /\ readAt /= unread THEN heard \cup {unread} ELSE heard
        /\ UNCHANGED <<clock, kept, unread, readAt>>

\* The session closes its connection.
Close == /\ streamOpen
         /\ streamOpen' = FALSE
         /\ UNCHANGED <<clock, kept, unread, readAt, heard>>

\* Triage returns the card. The close and the notice are one write, so the verdict exists whatever the
\* connection is doing, and the connections already open hear it at once, as `sendReturns` does.
Return ==
  /\ clock < MaxReturns
  /\ clock' = clock + 1
  /\ kept' = IF NoticeKept THEN clock + 1 ELSE 0
  /\ unread' = clock + 1
  /\ heard' = IF NoticeKept /\ streamOpen THEN heard \cup {clock + 1} ELSE heard
  /\ UNCHANGED <<readAt, streamOpen>>

\* The session shows the notice to its model and acknowledges the return it names.
Ack(t) == /\ t \in heard
          /\ readAt' = IF AckChecksReturn THEN (IF t = unread THEN t ELSE readAt) ELSE unread
          /\ unread' = IF AckChecksReturn THEN (IF t = unread THEN 0 ELSE unread) ELSE 0
          /\ UNCHANGED <<clock, kept, heard, streamOpen>>

Next == \/ Open \/ Close \/ Return
        \/ \E t \in 1..MaxReturns : Ack(t)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* A connection that is open while a verdict waits has heard it, so a session that was away when triage
\* answered reads the return on its next connection.
ReturnReachesTheAgent == streamOpen /\ unread > 0 /\ readAt /= unread => unread \in heard

\* The notice reads as read only once the session acknowledged that return, and it heard it first.
ReadOnlyItsReturn == readAt = 0 \/ (readAt <= clock /\ readAt \in heard)

\* A verdict that exists is either waiting for the session or acknowledged by it, never dropped.
NoticeIsTheNewestReturn == clock = 0 \/ unread = clock \/ (unread = 0 /\ readAt /= 0)

ReturnKeepsTheVerdict == ReturnReachesTheAgent /\ ReadOnlyItsReturn /\ NoticeIsTheNewestReturn
====
