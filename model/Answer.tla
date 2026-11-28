---- MODULE Answer ----
\* your-attention hands a card's answer to the agent that posted it (issue #183).
\*
\* The inbox keys a live connection by its token and its agent id, `key(token, agent)`
\* (inbox.ts:3331), and `flush` looks up only the token the card was written with,
\* `this.agents.get(this.key(card.token, agent))` (inbox.ts:3432). A session whose tools
\* connect under one token and whose stream connects under another therefore never
\* receives the answer, and nothing says so: the answer stays at `deliveredAt: null`,
\* the page shows `answered`, and the agent hears nothing (issue #183).
\*
\* The isolation the token key buys is real, and `test/unit/inbox.test.ts` holds it: a
\* second client of the same agent name must not receive the answer to a card the first
\* one wrote. So a wider lookup is not the whole fix, and this spec states both the
\* reach and the isolation, so a configuration can show the trade.
\*
\* A card the person sent is the exception the code already makes: `deliverSent` routes
\* by agent id and ignores the token, "since any connection that reports the agent id
\* receives it" (inbox.ts:3314). The `owner-agent` route below is that rule applied to an
\* owner-written card's answer.
\*
\* Issue #228 merged that rule and the why line at 21f2b76: `tokenCarries` lets an owner
\* token carry any stream of the agent and an agent's token carry only its own card, and
\* `streamsFor` and `undeliveredBecause` put the reason on an answer no connection can
\* take. So `Route = "owner-agent"` with `WhyLine = TRUE` describes the shipped code, and
\* the `token` route with `WhyLine = FALSE` replays 8d1ee57, which this spec was written
\* against and where `Answer-NeverStranded` and `AnswerSilence-NoSilentDrop` break.
EXTENDS Naturals

CONSTANTS Route,      \* "token": key(card.token, agent), what flush does today (inbox.ts:3432)
                      \* "agent": every connection of the agent id, what deliverSent does (inbox.ts:3314)
                      \* "owner-agent": the agent id for a card the owner wrote, the token for an agent's
          WhyLine,    \* TRUE: a flush that finds no connection records why (issue #183, first ask)
          Clients     \* the connections this machine can hold, by name: "owner-a", "t1-a", "t2-a"

Cards == 1..2
\* Card 1 is one the person's own command wrote with the owner token, as the reporter of
\* issue #183 did by curl. Card 2 is one an agent wrote with its paired token t1.
CardToken == [c \in Cards |-> IF c = 1 THEN "owner" ELSE "t1"]
OwnerWritten == {c \in Cards : CardToken[c] = "owner"}
Addressee == [c \in Cards |-> "a"]

Conn == Clients
ConnToken == [k \in Conn |-> IF k = "owner-a" THEN "owner" ELSE IF k = "t1-a" THEN "t1" ELSE "t2"]
ConnAgent == [k \in Conn |-> "a"]

VARIABLES
  conns,     \* the connections open now
  answered,  \* cards the person answered
  got,       \* per card, the connections its answer reached
  tried,     \* per card, a flush ran and found no connection for the key it looked under
  why        \* per card, the flush recorded why it delivered nothing

vars == <<conns, answered, got, tried, why>>

Init == /\ conns = {}
        /\ answered = {}
        /\ got = [c \in Cards |-> {}]
        /\ tried = [c \in Cards |-> FALSE]
        /\ why = [c \in Cards |-> FALSE]

\* The connections a flush reaches under this configuration's route.
Subs(c) ==
  CASE Route = "token" ->
         {k \in conns : ConnToken[k] = CardToken[c] /\ ConnAgent[k] = Addressee[c]}
    [] Route = "agent" ->
         {k \in conns : ConnAgent[k] = Addressee[c]}
    [] OTHER ->
         {k \in conns : ConnAgent[k] = Addressee[c] /\ (c \in OwnerWritten \/ ConnToken[k] = CardToken[c])}

\* The connections of the agent a card names.
Addressed(c) == {k \in conns : ConnAgent[k] = Addressee[c]}

\* A session connects. A card posted with a token no session uses needs a session that
\* connects with that token, which is how the reporter of issue #183 got his answers.
Connect(k) == ~(k \in conns) /\ conns' = conns \cup {k}
             /\ UNCHANGED <<answered, got, tried, why>>
Disconnect(k) == k \in conns /\ conns' = conns \ {k}
                 /\ UNCHANGED <<answered, got, tried, why>>

\* The person answers a card. The answer is stored whether or not a stream waits for it.
Answer(c) == ~(c \in answered) /\ answered' = answered \cup {c}
             /\ UNCHANGED <<conns, got, tried, why>>

\* flush (inbox.ts:3427), run for the card on an answer, on a connect, and on a resume.
\* It hands the answer to each connection the route reaches, and records the first send;
\* the `else` branch is the first ask of issue #183, and the code has no such branch.
Flush(c) ==
  LET s == Subs(c) IN
  /\ c \in answered
  /\ IF s /= {}
     THEN /\ got' = [got EXCEPT ![c] = got[c] \cup s]
          /\ UNCHANGED <<tried, why>>
     ELSE /\ tried' = [tried EXCEPT ![c] = TRUE]
          /\ why' = [why EXCEPT ![c] = WhyLine]
          /\ UNCHANGED <<got>>
  /\ UNCHANGED <<conns, answered>>

Next == \/ \E k \in Conn : Connect(k) \/ Disconnect(k)
        \/ \E c \in Cards : Answer(c) \/ Flush(c)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 3 (the reach). A card the owner wrote is never stranded while the agent it names has a
\* connection: either the route reaches a stream, or one already has the answer. An
\* agent-written card keeps the token route, because the isolation below needs it, so its
\* reach rests on the session using one credential for its tools and its stream.
NeverStranded ==
  \A c \in answered \cap OwnerWritten :
    Addressed(c) = {} \/ Subs(c) /= {} \/ \E k \in got[c] : ConnAgent[k] = Addressee[c]

\* 3 (the silence). When a flush finds no connection under the key it looks under, and the
\* agent has a connection, the answer says why, so a person who sees "answered" is not left
\* to guess. Today nothing does, which is the first ask of issue #183.
NoSilentDrop ==
  \A c \in Cards : tried[c] =>
    Addressed(c) = {} \/ Subs(c) /= {} \/ why[c] \/ \E k \in got[c] : ConnAgent[k] = Addressee[c]

\* The isolation test/unit/inbox.test.ts keeps: an answer to a card one client wrote reaches
\* no connection of another client of the same agent. A card the owner wrote names no client,
\* so any connection of the agent may take it, as deliverSent already allows (inbox.ts:3314).
NoStrangerGetsIt ==
  \A c \in answered : \A k \in got[c] : ConnAgent[k] = Addressee[c] /\ (c \in OwnerWritten \/ ConnToken[k] = CardToken[c])
====
