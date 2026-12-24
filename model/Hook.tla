---- MODULE Hook ----
\* An answer webhook call that is still running while the card changes hands (issue #731).
\* `deliverAnswers` checks that the webhook's agent holds the card and takes a lease on the outbox
\* entry before the call. `called` records the result later, and the card may have moved by then.
\* A hand-over, a retirement and a claim queue the answer for the new holder's webhook
\* (`Inbox.queueMovedAnswer`).
\*
\* Two agents, each with its own webhook and so its own outbox entry. The card starts with "a",
\* answered. A move is modelled as the person's hand-over, which makes the answer unread again. A
\* retirement moves only an unread answer, so it reaches the same states. A call that a crash cut
\* off, whose lease ends, is not modelled. Neither are the end of retries after 24 hours, which
\* credential carries a card, a changed answer, a claim, or the next run of a series, which queues
\* nothing and reads the answer on its stream.
\*
\* The constants name what the code does, and each mutation names what it would do without it:
\*   ReceiptChecksHolder TRUE: `called` marks the answer read only while the webhook's agent holds
\*     the card, and drops a failed call for any other. FALSE trusts the check made before the call.
\*   CallStaysSingle TRUE: `queueAnswer` keeps an entry whose call still runs. FALSE writes a fresh
\*     one over it, so a card that comes back calls the webhook a second time beside the first.
\*   MoveQueuesHook TRUE: a move queues the answer for the new holder's webhook.
EXTENDS Naturals

CONSTANTS ReceiptChecksHolder, CallStaysSingle, MoveQueuesHook, MaxMoves

Agents == {"a", "b"}

VARIABLES
  holder,  \* the agent the card names now
  read,    \* the answer is marked read
  entry,   \* each agent's outbox entry: "none", "due" or "leased"
  out,     \* how many calls to each agent's webhook are running
  moves,
  stray    \* a webhook's receipt marked the answer read while another agent held the card

vars == <<holder, read, entry, out, moves, stray>>

Init == /\ holder = "a"
        /\ read = FALSE
        /\ entry = [x \in Agents |-> IF x = "a" THEN "due" ELSE "none"]
        /\ out = [x \in Agents |-> 0]
        /\ moves = 0
        /\ stray = FALSE

\* `deliverAnswers`: a due entry is dropped when its agent lost the card or the answer is read.
Call(x) ==
  /\ entry[x] = "due"
  /\ IF x # holder \/ read
        THEN /\ entry' = [entry EXCEPT ![x] = "none"]
             /\ UNCHANGED out
        ELSE /\ entry' = [entry EXCEPT ![x] = "leased"]
             /\ out' = [out EXCEPT ![x] = @ + 1]
  /\ UNCHANGED <<holder, read, moves, stray>>

Move(to) ==
  /\ moves < MaxMoves
  /\ to # holder
  /\ moves' = moves + 1
  /\ holder' = to
  /\ read' = FALSE
  /\ entry' = IF ~MoveQueuesHook \/ (CallStaysSingle /\ entry[to] = "leased")
                 THEN entry
                 ELSE [entry EXCEPT ![to] = "due"]
  /\ UNCHANGED <<out, stray>>

\* A 2xx. A call whose entry is gone records nothing.
Accepted(x) ==
  /\ out[x] > 0
  /\ out' = [out EXCEPT ![x] = @ - 1]
  /\ entry' = [entry EXCEPT ![x] = "none"]
  /\ IF entry[x] = "none" \/ (ReceiptChecksHolder /\ holder # x)
        THEN UNCHANGED <<read, stray>>
        ELSE /\ read' = TRUE
             /\ stray' = (stray \/ holder # x)
  /\ UNCHANGED <<holder, moves>>

Failed(x) ==
  /\ out[x] > 0
  /\ out' = [out EXCEPT ![x] = @ - 1]
  /\ entry' = [entry EXCEPT ![x] =
                 IF @ = "none" \/ (ReceiptChecksHolder /\ holder # x) THEN "none" ELSE "due"]
  /\ UNCHANGED <<holder, read, moves, stray>>

\* The holder reads the answer on its stream.
StreamRead ==
  /\ ~read
  /\ read' = TRUE
  /\ UNCHANGED <<holder, entry, out, moves, stray>>

Next == \/ StreamRead
        \/ \E x \in Agents : Call(x) \/ Move(x) \/ Accepted(x) \/ Failed(x)
Spec == Init /\ [][Next]_vars

\* A webhook's receipt is the holder's webhook's.
ReadOnlyByItsHolder == ~stray

\* One webhook never has two calls for one answer at once.
OneCallPerWebhook == \A x \in Agents : out[x] <= 1

\* A move leaves a call waiting or running for the agent that holds an unread answer.
HolderHasItsCall == ~read => entry[holder] # "none"
====
