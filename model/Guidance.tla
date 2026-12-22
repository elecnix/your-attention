---- MODULE Guidance ----
\* your-attention queues an approved guidance update for each agent it did not wake and carries it in the same event as the
\* next message that agent gets: an answer, a card the person sent, a return, advice or a notice of a change of hands.
\* The update wakes no session. `Inbox.applyBroadcast` writes the record, `Inbox.bundle` attaches the newest guidance and
\* notes which message carried it, and each acknowledgment (`ack`, `ackSent`, `ackReturn`, `ackNotice`, `ackDeparture`)
\* calls `guidanceCarried`, which ends the queue only when the message it names is one that carried the version.
\*
\* One such agent, two versions the person may approve, two messages the agent may get. `queued` is the version
\* the record waits to deliver (0: none), `by` the messages that carried it since the last approval, `carried[m]` the
\* version message m held when it went out, and `held` the newest version the agent's session has read, which only an
\* acknowledged carrier proves.
EXTENDS Naturals

CONSTANTS ClearOn  \* "carrier": the code, an acknowledgment ends the queue only for a message that carried it
                   \* "any": an acknowledgment of any message ends it, which a stale acknowledgment could use to drop an update

Versions == 1..2
Msgs == 1..2

VARIABLES current, picked, queued, by, carried, held

vars == <<current, picked, queued, by, carried, held>>

Init == /\ current = 0
        /\ picked = FALSE
        /\ queued = 0
        /\ by = {}
        /\ carried = [m \in Msgs |-> 0]
        /\ held = 0

\* The person approves the next version without the wake box, or with it and this agent left unticked. Each approval starts the record over: no earlier
\* message counts as a carrier of it.
Approve(v) == /\ v = current + 1
              /\ current' = v
              /\ picked' = TRUE
              /\ queued' = v
              /\ by' = {}
              /\ UNCHANGED <<carried, held>>

\* A message goes out while a version waits, and carries the newest guidance. It stays queued until acknowledged.
Carry(m) == /\ queued /= 0
            /\ carried' = [carried EXCEPT ![m] = current]
            /\ by' = by \cup {m}
            /\ UNCHANGED <<current, picked, queued, held>>

\* The session reads a message and acknowledges it. What the message carried is then in its context, and the inbox ends
\* the queue by the rule `ClearOn` names.
Ack(m) == /\ carried[m] /= 0 \/ ClearOn = "any"
          /\ held' = IF carried[m] > held THEN carried[m] ELSE held
          /\ queued' = IF ClearOn = "any" \/ m \in by THEN 0 ELSE queued
          /\ by' = IF queued' = 0 THEN {} ELSE by
          /\ UNCHANGED <<current, picked, carried>>

Next == \/ \E v \in Versions : Approve(v)
        \/ \E m \in Msgs : Carry(m) \/ Ack(m)
Spec == Init /\ [][Next]_vars

\* A picked agent's queue ends only once its session holds the newest version: an acknowledgment never moves the
\* record past what the agent was sent.
AckedNeverPastSent == picked /\ queued = 0 => held = current
====
