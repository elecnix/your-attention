---- MODULE Outbox ----
\* A message the person sent to an agent waits in the owner's outbox until a session acknowledges it (issue #625).
\* Any connection of its agent id receives it. When its agent has gone, the next run of the agent's series takes it,
\* but only under the credential that the gone run's presence row records (`Inbox.takeSeries`). The owner may instead
\* end it: `POST /v1/outbox/<id>/handle` closes it as cleared, and `POST /v1/outbox/<id>/forward` sends a copy to a live
\* agent and closes it as forwarded. A closed message goes to no connection again (`waitingSent`).
\*
\* Sessions: `r1` and `r2` are two runs of one series under credential "A", and `x` names the same series under
\* credential "B". `r1` is the message's first target. The forward target is outside the series and not modelled
\* beyond the copies it receives.
\*
\* Each constant names a guard the code has, and FALSE removes it:
\*   CredGuarded: a run takes the message only when its credential is the one on the gone run's presence row.
\*   ClosedStops: a closed message is no longer waiting, so no connection receives it.
\*   AtomicForward: a forward reads the entry, writes the copy and closes the entry in one change. FALSE splits it
\*     around an await, as a forward that stored the copy's images first would, so two forwards both pass the lookup.
EXTENDS Naturals

CONSTANTS CredGuarded, ClosedStops, AtomicForward

Sessions == {"r1", "r2", "x"}
Cred == [s \in Sessions |-> IF s = "x" THEN "B" ELSE "A"]

VARIABLES
  holder,     \* the agent the message is addressed to now
  rowCred,    \* the credential each session's presence row records from its last connection
  live,       \* the sessions with an open stream
  gone,       \* the sessions with no stream for an hour or more
  acked,      \* a session acknowledged the message
  closed,     \* "none", "cleared" or "forwarded"
  inflight,   \* forwards that passed the lookup and have not written their copy
  copies,     \* the copies forwards wrote
  lateSend    \* a connection received the message after the owner closed it

vars == <<holder, rowCred, live, gone, acked, closed, inflight, copies, lateSend>>

Init == /\ holder = "r1"
        /\ rowCred = [s \in Sessions |-> IF s = "r1" THEN "A" ELSE "none"]
        /\ live = {"r1"}
        /\ gone = {}
        /\ acked = FALSE
        /\ closed = "none"
        /\ inflight = 0
        /\ copies = 0
        /\ lateSend = FALSE

\* The message still goes to each new connection of its agent.
Waiting == ~acked /\ (~ClosedStops \/ closed = "none")
\* The entry the owner's calls find: unacknowledged and not closed.
InOutbox == ~acked /\ closed = "none"

Leave(s) == /\ s \in live
            /\ live' = live \ {s}
            /\ UNCHANGED <<holder, rowCred, gone, acked, closed, inflight, copies, lateSend>>

Expire(s) == /\ s \notin live
             /\ s \notin gone
             /\ gone' = gone \cup {s}
             /\ UNCHANGED <<holder, rowCred, live, acked, closed, inflight, copies, lateSend>>

\* A session connects, records its credential on its row, and takes the message when its target has gone.
Connect(s) ==
  /\ s \notin live
  /\ live' = live \cup {s}
  /\ gone' = gone \ {s}
  /\ rowCred' = [rowCred EXCEPT ![s] = Cred[s]]
  /\ holder' = IF /\ s /= holder
                  /\ InOutbox
                  /\ holder \notin live /\ holder \in gone
                  /\ (~CredGuarded \/ rowCred[holder] = Cred[s])
               THEN s ELSE holder
  /\ UNCHANGED <<acked, closed, inflight, copies, lateSend>>

\* A stream of the holder receives the message, and its session may acknowledge it.
Deliver == /\ holder \in live
           /\ Waiting
           /\ lateSend' = (lateSend \/ closed /= "none")
           /\ UNCHANGED <<holder, rowCred, live, gone, acked, closed, inflight, copies>>

Ack == /\ holder \in live
       /\ InOutbox
       /\ acked' = TRUE
       /\ UNCHANGED <<holder, rowCred, live, gone, closed, inflight, copies, lateSend>>

Handle == /\ InOutbox
          /\ closed' = "cleared"
          /\ UNCHANGED <<holder, rowCred, live, gone, acked, inflight, copies, lateSend>>

\* The shipped forward: one change.
Forward == /\ AtomicForward
           /\ InOutbox
           /\ copies' = copies + 1
           /\ closed' = "forwarded"
           /\ UNCHANGED <<holder, rowCred, live, gone, acked, inflight, lateSend>>

\* The split forward: the lookup, then the copy and the close after an await.
ForwardStart == /\ ~AtomicForward
                /\ InOutbox
                /\ inflight < 2
                /\ inflight' = inflight + 1
                /\ UNCHANGED <<holder, rowCred, live, gone, acked, closed, copies, lateSend>>

ForwardFinish == /\ inflight > 0
                 /\ inflight' = inflight - 1
                 /\ copies' = copies + 1
                 /\ closed' = "forwarded"
                 /\ UNCHANGED <<holder, rowCred, live, gone, acked, lateSend>>

Next == \/ Deliver \/ Ack \/ Handle \/ Forward \/ ForwardStart \/ ForwardFinish
        \/ \E s \in Sessions : Leave(s) \/ Expire(s) \/ Connect(s)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* The message stays with sessions of the credential that its first target connected with.
NoStrangerTakes == Cred[holder] = "A"

\* No connection receives a message the owner closed.
ClosedNeverDelivered == ~lateSend

\* A forward sends one copy, however many calls race for the entry.
OneCopy == copies <= 1

OutboxKeepsItsWord == NoStrangerTakes /\ ClosedNeverDelivered /\ OneCopy
====
