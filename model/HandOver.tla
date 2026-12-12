---- MODULE HandOver ----
\* A card changes hands two ways (issue #338). Bellwether reports that the agent holding it
\* retired, and the watcher moves it to the nearest living ancestor of that agent
\* (`Inbox.reassign`). Or the person hands a card over to an agent they pick, in any state
\* (`Inbox.handOver`). Both writes go through `Inbox.moveCard`, which sets the card's agent,
\* appends the move to `reassignedFrom`, and hands the new holder a notice that it repeats on
\* each connection until the holder acknowledges that move. A hand-over also hands the agent that
\* lost the card a notice of its own, since that agent may still run and still wait for an
\* answer. A hand-over of an answer already sent clears the answer's delivery, its read receipt
\* and any hold, so the new holder takes the answer as its own.
\*
\* Four agents: `a` posts the card, `b` is another child, and `pa` and `pb` are their parents,
\* which never retire. A hand-over goes to any agent that has not retired.
\*
\* The constants name what the code does, and each mutation names what it would do without a
\* guard:
\*   HandOverResets TRUE: a hand-over makes the answer wait for the new holder. FALSE leaves the
\*     delivery the earlier holder earned, so the new holder never hears the answer.
\*   PlanGuarded TRUE: `reassign` moves a card only if it still holds the agent the plan named,
\*     which the `from` field carries. FALSE is the plan landing on a card the person just
\*     handed over, and it takes the card to an ancestor of the agent that no longer holds it.
\*   RepostKeepsHolder TRUE: `postCard` refuses a repost from an agent that no longer holds a
\*     card that changed hands. FALSE lets the repost write its own agent back, which is what a
\*     repost did before #338.
\*   AckChecksMove TRUE: `ackNotice` marks the notice read only for the move it names, the last
\*     one. FALSE lets a late acknowledgment of an earlier move mark the newer one read.
\*   DepartEvery TRUE: each hand-over keeps its own departure notice until that agent
\*     acknowledges it. FALSE keeps only the newest one.
\*   HandOverWritesOnce TRUE: a hand-over that takes the answer the person filled in
\*     (`Inbox.handOverWithAnswer`, issue #594) moves the card and stores the answer in one step.
\*     FALSE stores the answer first and moves the card in a later step, as an answer followed by
\*     a hand-over would, so the agent that is losing the card can be handed the answer between.
\*
\* A card's close needs no transition of its own: the write that hands a card over clears `closed`
\* in the same record, so a closed card becomes the state its answer implies with no second
\* write to interleave, and one inbox has one writer.
EXTENDS Naturals

CONSTANTS HandOverResets, PlanGuarded, RepostKeepsHolder, AckChecksMove, DepartEvery, HandOverWritesOnce, MaxMoves

Agents == {"a", "b", "pa", "pb"}
Children == {"a", "b"}
Poster == "a"
Parent == [x \in Agents \cup {"none"} |-> CASE x = "a" -> "pa" [] x = "b" -> "pb" [] OTHER -> "none"]
\* The ancestors of an agent, which the model keeps to one level, as the four agents need.
Ancestors(x) == IF Parent[x] = "none" THEN {} ELSE {Parent[x]}

VARIABLES
  holder,      \* the agent the card names now
  lastTo,      \* the agent the newest move names as the new holder, or the poster before any move
  answered,    \* the person answered the card
  waiting,     \* the answer has not reached the agent that holds the card now
  heirs,       \* the agents that may take the answer: each holder since the person answered, and each
               \* ancestor a retirement moved the card to
  got,         \* the agents the answer reached
  deliveredAt, \* the clock when the answer last reached an agent
  personAt,    \* the clock of the newest hand-over, or 0 before any
  clock,       \* the number of moves so far, which is also the time of the newest one
  arrivalRead, \* the inbox marked the newest move's notice read
  heard,       \* <<agent, at>>: the notice of the move at `at` reached that agent's session
  acks,        \* <<agent, at>>: that session acknowledged the notice of the move at `at`
  lostBy,      \* <<agent, at>>: the agent lost the card by a hand-over at `at`
  departs,     \* <<agent, at>>: a departure notice the inbox keeps sending
  departRead,  \* <<agent, at>>: a departure notice the agent acknowledged
  retired,     \* the agents Bellwether reported retired
  planFrom,    \* the agent a retirement plan read the card from
  chainBad     \* a retirement move went to an agent that is no ancestor of the card's holder

vars == <<holder, lastTo, answered, waiting, heirs, got, deliveredAt, personAt, clock, arrivalRead, heard, acks, lostBy, departs, departRead, retired, planFrom, chainBad>>

Init == /\ holder = Poster
        /\ lastTo = Poster
        /\ answered = FALSE
        /\ waiting = FALSE
        /\ heirs = {}
        /\ got = {}
        /\ deliveredAt = 0
        /\ personAt = 0
        /\ clock = 0
        /\ arrivalRead = TRUE
        /\ heard = {}
        /\ acks = {}
        /\ lostBy = {}
        /\ departs = {}
        /\ departRead = {}
        /\ retired = {}
        /\ planFrom = "none"
        /\ chainBad = FALSE

\* The person answers the card, which goes to the agent that holds it now.
Answer == /\ ~answered
          /\ answered' = TRUE
          /\ waiting' = TRUE
          /\ heirs' = {holder}
          /\ UNCHANGED <<holder, lastTo, got, deliveredAt, personAt, clock, arrivalRead, heard, acks, lostBy, departs, departRead, retired, planFrom, chainBad>>

\* `flush`: the answer goes to the agent that holds the card now, while its session runs.
Deliver == /\ answered
           /\ waiting
           /\ holder \notin retired
           /\ waiting' = FALSE
           /\ got' = got \cup {holder}
           /\ deliveredAt' = clock
           /\ UNCHANGED <<holder, lastTo, answered, heirs, personAt, clock, arrivalRead, heard, acks, lostBy, departs, departRead, retired, planFrom, chainBad>>

\* The person hands the card over to `to`, whatever its state. The agent that loses it gets a departure
\* notice, and an answer already sent waits for the agent that took the card.
HandOver(to) ==
  /\ clock < MaxMoves
  /\ to /= holder
  /\ to \notin retired
  /\ holder' = to
  /\ lastTo' = to
  /\ clock' = clock + 1
  /\ personAt' = clock + 1
  /\ arrivalRead' = FALSE
  /\ waiting' = IF answered /\ HandOverResets THEN TRUE ELSE waiting
  /\ heirs' = IF answered THEN heirs \cup {to} ELSE heirs
  /\ lostBy' = lostBy \cup {<<holder, clock + 1>>}
  /\ departs' = IF DepartEvery THEN departs \cup {<<holder, clock + 1>>} ELSE {<<holder, clock + 1>>}
  /\ UNCHANGED <<answered, got, deliveredAt, heard, acks, departRead, retired, planFrom, chainBad>>

\* The person hands the card over to `to` with their answer, which only `to` may take. The model keeps
\* to one answer a card, so this is the card's first. Written once, it reaches the states a hand-over
\* followed by an answer reaches, with nothing able to come between the two.
HandOverWithAnswer(to) ==
  /\ ~answered
  /\ to /= holder
  /\ to \notin retired
  /\ answered' = TRUE
  /\ waiting' = TRUE
  /\ heirs' = {to}
  /\ IF HandOverWritesOnce
        THEN /\ clock < MaxMoves
             /\ holder' = to
             /\ lastTo' = to
             /\ clock' = clock + 1
             /\ personAt' = clock + 1
             /\ arrivalRead' = FALSE
             /\ lostBy' = lostBy \cup {<<holder, clock + 1>>}
             /\ departs' = IF DepartEvery THEN departs \cup {<<holder, clock + 1>>} ELSE {<<holder, clock + 1>>}
        ELSE UNCHANGED <<holder, lastTo, clock, personAt, arrivalRead, lostBy, departs>>
  /\ UNCHANGED <<got, deliveredAt, heard, acks, departRead, retired, planFrom, chainBad>>

\* Bellwether reports a child retired.
Retire(x) == /\ x \notin retired
             /\ retired' = retired \cup {x}
             /\ UNCHANGED <<holder, lastTo, answered, waiting, heirs, got, deliveredAt, personAt, clock, arrivalRead, heard, acks, lostBy, departs, departRead, planFrom, chainBad>>

\* The watcher's pass reads the card's agent and plans a move for that agent.
Plan == /\ holder \notin retired
        /\ planFrom' = holder
        /\ UNCHANGED <<holder, lastTo, answered, waiting, heirs, got, deliveredAt, personAt, clock, arrivalRead, heard, acks, lostBy, departs, departRead, retired, chainBad>>

\* The watcher's move: the card goes to the nearest living ancestor of the agent the plan read, and an
\* answer the card still owes goes there too. A card that changed hands after the plan holds another
\* agent now, and the plan says nothing about it.
Reassign ==
  LET to == Parent[planFrom] IN
  /\ clock < MaxMoves
  /\ holder \in retired
  /\ to /= "none"
  /\ to \notin retired
  /\ to /= holder
  /\ (~PlanGuarded \/ holder = planFrom)
  /\ holder' = to
  /\ lastTo' = to
  /\ clock' = clock + 1
  /\ arrivalRead' = FALSE
  /\ heirs' = IF answered THEN heirs \cup {to} ELSE heirs
  /\ chainBad' = (chainBad \/ to \notin Ancestors(holder))
  /\ UNCHANGED <<answered, waiting, got, deliveredAt, personAt, heard, acks, lostBy, departs, departRead, retired, planFrom>>

\* An agent that held the card before reposts it under its own id, as a session that never heard
\* of the move would. The code refuses it; without the guard, the repost writes that agent back.
Repost(x) ==
  /\ x \in {Poster} \cup {l[1] : l \in lostBy}
  /\ x /= holder
  /\ x \notin retired
  /\ ~RepostKeepsHolder
  /\ holder' = x
  /\ UNCHANGED <<lastTo, answered, waiting, heirs, got, deliveredAt, personAt, clock, arrivalRead, heard, acks, lostBy, departs, departRead, retired, planFrom, chainBad>>

\* The newest move's notice reaches the session of the agent it names.
Hear == /\ clock > 0
         /\ ~arrivalRead
         /\ lastTo \notin retired
         /\ <<lastTo, clock>> \notin heard
         /\ heard' = heard \cup {<<lastTo, clock>>}
         /\ UNCHANGED <<holder, lastTo, answered, waiting, heirs, got, deliveredAt, personAt, clock, arrivalRead, acks, lostBy, departs, departRead, retired, planFrom, chainBad>>

\* A session acknowledges a notice it heard, maybe after the card moved again.
AckArrival(x, t) ==
  /\ <<x, t>> \in heard
  /\ <<x, t>> \notin acks
  /\ acks' = acks \cup {<<x, t>>}
  /\ arrivalRead' = IF AckChecksMove THEN (arrivalRead \/ t = clock) ELSE TRUE
  /\ UNCHANGED <<holder, lastTo, answered, waiting, heirs, got, deliveredAt, personAt, clock, heard, lostBy, departs, departRead, retired, planFrom, chainBad>>

\* The agent that lost the card acknowledges its departure notice.
AckDepart(x, t) ==
  /\ <<x, t>> \in departs
  /\ departs' = departs \ {<<x, t>>}
  /\ departRead' = departRead \cup {<<x, t>>}
  /\ UNCHANGED <<holder, lastTo, answered, waiting, heirs, got, deliveredAt, personAt, clock, arrivalRead, heard, acks, lostBy, retired, planFrom, chainBad>>

Next == \/ Answer \/ Deliver \/ Plan \/ Reassign \/ Hear
        \/ \E x \in Agents : HandOver(x) \/ HandOverWithAnswer(x) \/ Repost(x)
        \/ \E x \in Children : Retire(x)
        \/ \E x \in Agents, t \in 1..MaxMoves : AckArrival(x, t) \/ AckDepart(x, t)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* The answer goes to the agent the person answered, to an agent they handed the card over to after
\* that, or to an ancestor that took the card when its holder retired.
AnswerGoesWhereItWasSent == got \subseteq heirs

\* The card's agent is the one its newest move names: nothing but a move changes it.
HolderIsWhatTheMovesSay == holder = lastTo

\* The newest move's notice reads as read only once the agent it names acknowledged that move.
MoveReadOnlyByItsHolder == (clock > 0 /\ arrivalRead) => <<lastTo, clock>> \in acks

\* Each agent that lost the card by a hand-over, and does not hold it again, has a departure notice
\* for its newest loss, waiting or acknowledged.
LastLoss(x) == CHOOSE t \in {l[2] : l \in {m \in lostBy : m[1] = x}} : \A u \in {l[2] : l \in {m \in lostBy : m[1] = x}} : u <= t
NoSilentLoss ==
  \A x \in {l[1] : l \in lostBy} : x = holder \/ <<x, LastLoss(x)>> \in departs \cup departRead

\* A retirement moves the card to an ancestor of the agent that holds it, handed over or not.
ChainFromHolder == ~chainBad

\* A hand-over hands an answer already sent to the agent that took the card, rather than leaving it
\* with the receipt of the agent that lost it.
NoAnswerLeftBehind ==
  answered /\ ~waiting /\ personAt > deliveredAt => holder \in got

\* The whole claim, on the shipped guards.
HandOverKeepsOneHolder == AnswerGoesWhereItWasSent /\ HolderIsWhatTheMovesSay /\ MoveReadOnlyByItsHolder /\ NoSilentLoss /\ ChainFromHolder /\ NoAnswerLeftBehind
====
