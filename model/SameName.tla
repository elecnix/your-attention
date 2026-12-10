---- MODULE SameName ----
\* One variable name, two cards that asked for it, and the single slot a command's environment gives
\* that name. The session's grant store is `src/secrets/grant.ts`, and the lines about an answer are
\* `SecretRequests.receiveDetail` in `src/integrations/secrets.ts`.
\*
\* A value belongs to the card whose answer brought it: `hold` writes the card, the moment it was
\* posted and the order this session posted it in, so a name that two cards asked for still says
\* which answer a command reads. Three guards decide what a command gets:
\*
\*   - `hold` refuses an answer from a card posted before the one whose value the store holds, so a
\*     duplicate of an older answer never puts an older value in place of a newer one (OrderGuard).
\*   - `names` and `env` leave out a name whose newest card has not given a value yet, so a command
\*     that reads it stops with the card rather than run on an earlier card's answer (WaitGuard).
\*   - `endUnlessNewer` ends a name only when no later card gave the value it holds, so a decline or
\*     a revoke on an older card leaves a newer card's value alone (NewerEnd), and an answer the
\*     session cannot open ends the older value it would otherwise read (UnreadableEnds).
\*   - `overruled` refuses an answer from a card posted before the one whose answer decided the name,
\*     so a decision that ends a value does not let a stale answer arm the name again (ReArmGuard).
\*     The mark only moves forward, as `keepDecided` does, so the value a decision ended stays gone.
\*
\* Each of those constants is a calibration switch: FALSE is the build with that guard removed, and
\* a configuration that turns one off prices it.
\*
\* What the model leaves out. `SecretGrant.tla` covers the record the inbox keeps, the hand-on to
\* another session and the ciphertext, so neither appears here: a value is a tag, and the question is
\* which card's value a command reads. A grant's life is one deadline, `Life` steps after the answer,
\* which is the ceiling `take` never moves, since a grant has no idle window, and what matters here is only
\* that a value ends. The store keeps its entry after a revoke and after a deadline: `end` deletes it,
\* `take` and `sweep` delete a dead one when they meet it, and `hold` asks `alive` either way, so the
\* model reads both as `HeldLive`.
EXTENDS Naturals

CONSTANTS A, B,           \* the two cards that ask for the name
          MaxClock,       \* bound on the trace length, so the state space is finite
          Life,           \* steps a value lives after the person's answer
          OrderGuard,     \* `hold` keeps a newer card's value against an older card's answer
          WaitGuard,      \* `names` and `env` leave out a name whose newest card still waits
          NewerEnd,       \* `endUnlessNewer` leaves a value a later card gave
          UnreadableEnds, \* an answer the session cannot open ends the value it would read instead
          ReArmGuard      \* `overruled` refuses an answer from a card older than the latest decision

Cards == {A, B}
Kinds == {"value", "declined", "unreadable"}
States == {"none", "open", "pending", "done"}

\* The value each card's answer brings, as a tag: `va` is the passphrase card a brought, `vb` the one
\* card b brought. The store never holds the value itself, so a tag is all an invariant needs.
Val == [c \in Cards |-> IF c = A THEN "va" ELSE "vb"]

\* Where each card falls among the ones this session posted in one turn. Posting alone puts the later
\* post at a later moment, so this only parts two cards that share a millisecond, as `order` does in
\* `SecretRequests.remember`.
Ord == [c \in Cards |-> IF c = A THEN 1 ELSE 2]

VARIABLES
  now,        \* the logical clock, one step per action
  at,         \* [Cards -> 0..MaxClock]: when each card was posted, 0 for one never posted
  ans,        \* [Cards -> States]: where each card's answer stands
  kind,       \* [Cards -> Kinds \cup {"none"}]: what the person's answer on that card carries
  ask,        \* [Cards -> BOOLEAN]: the card is still in the session's ask list for the name
  held,       \* the store's one entry for this agent and this name, or NoHeld
  settled,    \* the newest card whose answer decided the name, or "none"
  olderWon,   \* ghost: an older card's answer took the name from a live newer value
  wrongEnd,   \* ghost: a decision on an older card ended a value a newer card gave
  leftOlder   \* ghost: an unreadable answer left a live value an older card gave

NoHeld == [card |-> "none", askedAt |-> 0, order |-> 0, until |-> 0]

vars == <<now, at, ans, kind, ask, held, settled, olderWon, wrongEnd, leftOlder>>

Init ==
  /\ now = 0
  /\ at = [c \in Cards |-> 0]
  /\ ans = [c \in Cards |-> "none"]
  /\ kind = [c \in Cards |-> "none"]
  /\ ask = [c \in Cards |-> FALSE]
  /\ held = NoHeld
  /\ settled = "none"
  /\ olderWon = FALSE
  /\ wrongEnd = FALSE
  /\ leftOlder = FALSE

\* The session posts one card. Its ask entry exists from the post on, so a command that reads the name
\* before the person answers stops with the card, and its posted moment is the identity of whatever
\* answer the card brings.
Post(c) ==
  /\ at[c] = 0
  /\ now < MaxClock
  /\ at' = [at EXCEPT ![c] = now + 1]
  /\ ans' = [ans EXCEPT ![c] = "open"]
  /\ ask' = [ask EXCEPT ![c] = TRUE]
  /\ now' = now + 1
  /\ UNCHANGED <<kind, held, settled, olderWon, wrongEnd, leftOlder>>

\* The session posts both cards in one turn, so they share a millisecond and `Ord` parts them.
PostPair ==
  /\ at[A] = 0 /\ at[B] = 0
  /\ now < MaxClock
  /\ at' = [c \in Cards |-> now + 1]
  /\ ans' = [c \in Cards |-> "open"]
  /\ ask' = [c \in Cards |-> TRUE]
  /\ now' = now + 1
  /\ UNCHANGED <<kind, held, settled, olderWon, wrongEnd, leftOlder>>

\* The person answers: with a value, with a decline, or with a value the session can no longer open.
\* This step runs before the inbox hands the answer over, and the finish runs after the session opens
\* it, so another answer can land in between, which is the interleaving `hold`'s guard is about.
Answer(c) ==
  /\ at[c] /= 0
  /\ ans[c] = "open"
  /\ now < MaxClock
  /\ \E k \in Kinds :
       /\ kind' = [kind EXCEPT ![c] = k]
       /\ ans' = [ans EXCEPT ![c] = "pending"]
       /\ now' = now + 1
  /\ UNCHANGED <<at, ask, held, settled, olderWon, wrongEnd, leftOlder>>

\* The session hands the same answer a second time, as a stream that reconnects does.
Again(c) ==
  /\ ans[c] = "done"
  /\ now < MaxClock
  /\ ans' = [ans EXCEPT ![c] = "pending"]
  /\ now' = now + 1
  /\ UNCHANGED <<at, kind, ask, held, settled, olderWon, wrongEnd, leftOlder>>

\* The value reaches the store. A card posted before the one whose value is held does not take the name
\* back while that value lives, and a card posted before the last decision on the name does not take it
\* back at all, so a duplicate of an older answer holds nothing and the newer value stays.
TakeValue(c) ==
  /\ ans[c] = "pending" /\ kind[c] = "value"
  /\ now < MaxClock
  /\ ans' = [ans EXCEPT ![c] = "done"]
  /\ now' = now + 1
  /\ \/ /\ Overruled(c) \/ KeepsNewer(c)
        /\ UNCHANGED <<held, settled, olderWon>>
     \/ /\ ~Overruled(c) /\ ~KeepsNewer(c)
        /\ held' = [card |-> c, askedAt |-> at[c], order |-> Ord[c], until |-> now + Life]
        /\ settled' = SettledBy(c)
        /\ olderWon' = (olderWon \/ (HeldLive /\ Newer(held.card, c)))
  /\ UNCHANGED <<at, kind, ask, wrongEnd, leftOlder>>

\* The person declines, or revokes the record this card gave. Either is a decision about this card
\* alone, so it ends the name only when no later card gave the value the store holds.
Decline(c) ==
  /\ ans[c] = "pending" /\ kind[c] = "declined"
  /\ now < MaxClock
  /\ ans' = [ans EXCEPT ![c] = "done"]
  /\ ask' = [ask EXCEPT ![c] = FALSE]
  /\ now' = now + 1
  /\ \/ /\ Overruled(c)
        /\ UNCHANGED <<held, settled, wrongEnd>>
     \/ /\ ~Overruled(c)
        /\ wrongEnd' = (wrongEnd \/ (EndsFor(c) /\ NewerHolds(c)))
        /\ settled' = SettledBy(c)
        /\ \/ /\ EndsFor(c)
              /\ held' = NoHeld
           \/ /\ ~EndsFor(c)
              /\ UNCHANGED held
  /\ UNCHANGED <<at, kind, olderWon, leftOlder>>

\* The person sent a value the session can no longer open. It ends the older value a command would
\* otherwise read, unless `UnreadableEnds` is FALSE, which leaves that value in place.
Unreadable(c) ==
  /\ ans[c] = "pending" /\ kind[c] = "unreadable"
  /\ now < MaxClock
  /\ ans' = [ans EXCEPT ![c] = "done"]
  /\ ask' = [ask EXCEPT ![c] = FALSE]
  /\ now' = now + 1
  /\ \/ /\ Overruled(c)
        /\ UNCHANGED <<held, settled, leftOlder>>
     \/ /\ ~Overruled(c)
        /\ leftOlder' = (leftOlder \/ (HeldLive /\ Newer(c, held.card) /\ ~(UnreadableEnds /\ EndsFor(c))))
        /\ settled' = SettledBy(c)
        /\ \/ /\ UnreadableEnds /\ EndsFor(c)
              /\ held' = NoHeld
           \/ /\ ~(UnreadableEnds /\ EndsFor(c))
              /\ UNCHANGED held
  /\ UNCHANGED <<at, kind, olderWon, wrongEnd>>

\* Time passes, which is how a value reaches its deadline while nothing else happens. The entry stays
\* in the store, and `HeldLive` reads it as gone, as `alive` and `take` do.
Tick ==
  /\ now < MaxClock
  /\ now' = now + 1
  /\ UNCHANGED <<at, ans, kind, ask, held, settled, olderWon, wrongEnd, leftOlder>>

\* The posted order of two cards: the moment decides, and `Ord` parts two cards posted in one
\* millisecond, as `postedAfter` does. Both must be posted, so a card against NoHeld is not newer.
Newer(c, d) ==
  /\ c \in Cards
  /\ d \in Cards
  /\ at[c] > at[d] \/ (at[c] = at[d] /\ Ord[c] > Ord[d])

\* The store holds a value that has not reached its deadline.
HeldLive == held.card /= "none" /\ now < held.until

\* The value the store holds came from a card posted after `c`.
NewerHolds(c) == HeldLive /\ Newer(held.card, c)

\* `hold`'s guard: the value it holds came from a later card, so that value stays and this answer holds
\* nothing.
KeepsNewer(c) == OrderGuard /\ HeldLive /\ held.card /= c /\ Newer(held.card, c)

\* `overruled`'s guard: the name's last decision came from a later card, so this answer decides nothing,
\* whether or not a value lives.
Overruled(c) == ReArmGuard /\ settled /= "none" /\ settled /= c /\ Newer(settled, c)

\* `keepDecided`: the mark only moves forward, so a decision never hands the name back to an older card.
SettledBy(c) == IF settled /= "none" /\ Newer(settled, c) THEN settled ELSE c

\* `endUnlessNewer`: a decision ends the name unless a later card gave the value the store holds.
EndsFor(c) == HeldLive /\ ~(NewerEnd /\ Newer(held.card, c))

\* A card still in the session's ask list, posted after the one that gave the held value, is what
\* `names` and `env` filter the name out for.
WaitingAhead == \E c \in Cards : ask[c] /\ HeldLive /\ Newer(c, held.card)

\* What a command's environment gets for the name.
Served == IF HeldLive /\ ~(WaitGuard /\ WaitingAhead) THEN Val[held.card] ELSE "none"

Next ==
  \/ \E c \in Cards : Post(c)
  \/ PostPair
  \/ \E c \in Cards : Answer(c)
  \/ \E c \in Cards : Again(c)
  \/ \E c \in Cards : TakeValue(c)
  \/ \E c \in Cards : Decline(c)
  \/ \E c \in Cards : Unreadable(c)
  \/ Tick

Spec == Init /\ [][Next]_vars

\* A name whose newest card has not given a value is not in a command's environment: the value the
\* store holds came from an earlier card, and the command stops with the card that waits.
WaitingCardHidesTheName ==
  \A c \in Cards : ask[c] /\ HeldLive /\ Newer(c, held.card) => Served = "none"

\* An answer to an earlier card never takes the name from a value a later card gave while that value
\* lives, so a duplicate of the earlier answer leaves the newer value in place.
OlderAnswerTakesNoNameBack == olderWon = FALSE

\* A decision on an earlier card never ends the value a later card gave.
OlderDecisionLeavesNewer == wrongEnd = FALSE

\* An answer the session could not open never leaves a value an earlier card gave readable.
UnreadableLeavesNoOlder == leftOlder = FALSE

\* A decision that ends a value does not let an answer from an older card arm the name again: a live
\* value never came from a card posted before the one that decided the name. A dead entry is no value,
\* as `HeldLive` and `alive` read it.
OlderAnswerCannotReArm ==
  ~HeldLive \/ settled = "none" \/ ~Newer(settled, held.card)

====
