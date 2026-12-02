---- MODULE Start ----
\* A start request: the person's act stores one request per key, the inbox sends it on the spawner's socket, and the
\* spawner reports a step, which the inbox writes on the request before it answers ack (src/core/spawners.ts, `frame`).
\* A request leaves the outbox, the states `stored` and `sent`, only once a step is stored. A socket that drops loses
\* what was on the wire both ways, and the inbox sends again every request still in the outbox at the next hello
\* (`join`). The spawner keeps the keys it has seen and returns its first outcome for a key it sees again
\* (examples/spawner/, SPEC.md, "Spawners").
\*
\* `SpawnerDedupes = FALSE` is a spawner without that record. `DropOnSend = TRUE` is an inbox that takes a request out
\* of the outbox when it sends it, rather than when the spawner's step is stored.
EXTENDS Naturals

CONSTANTS SpawnerDedupes,  \* TRUE: a key seen again returns the first outcome, and starts nothing
          DropOnSend       \* TRUE: the request leaves the outbox on the send, before any step is stored

Keys == {"k1"}
MaxDrops == 2

VARIABLES
  state,      \* per key: none, stored, sent, done (a step is stored)
  framed,     \* per key: a step of the spawner is stored on the request
  connected,  \* the spawner's socket is open
  wire,       \* start frames on their way to the spawner
  replies,    \* steps on their way to the inbox
  seen,       \* the keys the spawner recorded, which survive its restarts
  started,    \* per key: sessions the spawner started
  drops       \* sockets dropped so far, to bound the run

vars == <<state, framed, connected, wire, replies, seen, started, drops>>

Init == /\ state = [k \in Keys |-> "none"]
        /\ framed = [k \in Keys |-> FALSE]
        /\ connected = FALSE
        /\ wire = {}
        /\ replies = {}
        /\ seen = {}
        /\ started = [k \in Keys |-> 0]
        /\ drops = 0

\* The person answers, forwards, or presses the command. The inbox keeps one request per key, so a second act on the
\* same key finds the stored one.
Ask(k) == /\ state[k] = "none"
          /\ state' = [state EXCEPT ![k] = "stored"]
          /\ UNCHANGED <<framed, connected, wire, replies, seen, started, drops>>

\* The spawner says hello. The inbox sends each request of the outbox in its first frames.
Connect == /\ ~connected
           /\ connected' = TRUE
           /\ UNCHANGED <<state, framed, wire, replies, seen, started, drops>>

\* The inbox sends a stored request on the open socket.
Send(k) == /\ connected
           /\ state[k] = "stored"
           /\ state' = [state EXCEPT ![k] = IF DropOnSend THEN "done" ELSE "sent"]
           /\ wire' = wire \cup {k}
           /\ UNCHANGED <<framed, connected, replies, seen, started, drops>>

\* The socket drops. Frames on the wire are lost, and a request that was sent and has no step goes back to stored.
Drop == /\ connected
        /\ drops < MaxDrops
        /\ connected' = FALSE
        /\ wire' = {}
        /\ replies' = {}
        /\ state' = [k \in Keys |-> IF state[k] = "sent" THEN "stored" ELSE state[k]]
        /\ drops' = drops + 1
        /\ UNCHANGED <<framed, seen, started>>

\* The spawner takes a start. With its record, a key seen again starts nothing and reports again.
Take(k) == /\ connected
           /\ k \in wire
           /\ wire' = wire \ {k}
           /\ IF SpawnerDedupes /\ k \in seen
                THEN UNCHANGED started
                ELSE started' = [started EXCEPT ![k] = started[k] + 1]
           /\ seen' = seen \cup {k}
           /\ replies' = replies \cup {k}
           /\ UNCHANGED <<state, framed, connected, drops>>

\* The inbox writes the step on the request, then answers ack. The request leaves the outbox.
Step(k) == /\ connected
           /\ k \in replies
           /\ replies' = replies \ {k}
           /\ framed' = [framed EXCEPT ![k] = TRUE]
           /\ state' = [state EXCEPT ![k] = "done"]
           /\ UNCHANGED <<connected, wire, seen, started, drops>>

Next == \/ \E k \in Keys : Ask(k) \/ Send(k) \/ Take(k) \/ Step(k)
        \/ Connect
        \/ Drop
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* One key starts at most one session, however often the socket drops and the inbox sends again.
OneKeyOneSession ==
  \A k \in Keys : started[k] <= 1

\* A request leaves the outbox only after a step of the spawner is stored on it.
LeavesOutboxOnlyAfterFrame ==
  \A k \in Keys : state[k] = "done" => framed[k]
====
