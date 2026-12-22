---- MODULE GuidanceHello ----
\* An inbox restart reconnects every agent at once, and each `hello` names a guidance version in `guidance`. A client
\* fetches when that number is newer than the one it knew, and the fetch starts a turn. `Inbox.applyBroadcast` stores
\* the version of an approval that asked to wake sessions with the agents it named, and `Inbox.guidanceHello` reads it.
\*
\* One agent and its client process. `current` is the newest version, `woken` the newest waking approval's version when
\* it named this agent and 0 otherwise, `known` the version the client compares with, `owed` whether a waking approval
\* named this agent while it was away, and `unasked` whether a reconnect ever started a turn nobody asked for.
EXTENDS Naturals

CONSTANTS HelloSays  \* "woken": the code, the hello names the version of the waking approval that named the agent
                     \* "newest": the hello names the newest version, as every release through 0.2.12 did

Versions == 1..3

VARIABLES current, woken, known, owed, unasked, online

vars == <<current, woken, known, owed, unasked, online>>

Init == /\ current = 0
        /\ woken = 0
        /\ known = 0
        /\ owed = FALSE
        /\ unasked = FALSE
        /\ online = TRUE

\* The person approves the next version without the wake box: it waits for the agent's next message.
Approve == /\ current + 1 \in Versions
           /\ current' = current + 1
           /\ UNCHANGED <<woken, known, owed, unasked, online>>

\* The person approves the next version with the wake box, and the answer names this agent or leaves it out. An agent
\* that is online and named hears the guidance event, which sets the version its client knows.
Wake(named) == /\ current + 1 \in Versions
               /\ current' = current + 1
               /\ woken' = IF named THEN current + 1 ELSE 0
               /\ known' = IF named /\ online THEN current + 1 ELSE known
               /\ owed' = (named /\ ~online)
               /\ UNCHANGED <<unasked, online>>

Drop == online /\ online' = FALSE /\ UNCHANGED <<current, woken, known, owed, unasked>>

\* The agent reconnects and reads its hello. A newer number makes the client fetch, which hands it the newest text.
Hello == LET says == IF HelloSays = "woken" THEN woken ELSE current
         IN /\ ~online
            /\ online' = TRUE
            /\ unasked' = (unasked \/ (says > known /\ ~owed))
            /\ known' = IF says > known THEN current ELSE known
            /\ owed' = FALSE
            /\ UNCHANGED <<current, woken>>

Next == Approve \/ (\E named \in BOOLEAN : Wake(named)) \/ Drop \/ Hello
Spec == Init /\ [][Next]_vars

\* A reconnect starts a turn only for a waking approval that named this agent while it was away.
NoUnaskedTurn == ~unasked
====
