---- MODULE Resume ----
\* Step 3 of the answer route, and the bounds on a start request (docs/spawners.md, src/core/inbox.ts `askSpawner` and
\* `requestStart`, src/core/spawners.ts `request`, `sweep` and `connected`). The person answers a card whose session has
\* no connection, or presses Start this session. The inbox stores one open request per card, under the `resume`
\* setting, and a spawner starts the session. The session connects and takes the waiting answer. The platform alarm
\* expires a request whose bound passed, and the person's next act asks again under the next number. Start.tla models
\* the wire under one request; this spec models the requests a card makes over time, and who makes them.
\*
\* `Setting` is the person's `resume` setting. `AgentMayAsk = TRUE` is an inbox that lets an agent token press the
\* command. `IgnoreSetting = TRUE` asks at every answer whatever the setting says. `SpawnerChecksLive = FALSE` is a
\* spawner that starts a session without checking that a copy already runs. Two guards keep the alarm from saying that a
\* session did not connect when it has: `ConnectEndsRequests`, the inbox ending every open request when a session
\* connects (`Spawners.connected`), and `SweepReadsConnection`, the alarm reading the connection before it writes
\* `unconnected` (`Spawners.sweep`). Either one alone keeps the invariant.
EXTENDS Naturals, Sequences

CONSTANTS Setting,                 \* "answer", "command" or "off"
          AgentMayAsk,
          IgnoreSetting,
          SpawnerChecksLive,
          ConnectEndsRequests,
          SweepReadsConnection

MaxAnswers == 2
MaxRequests == 3
Acts == {"answer", "command", "agent"}

VARIABLES
  answers,     \* revisions of the answer the person saved
  waiting,     \* the latest revision waits for the session
  got,         \* per revision: how many times a session received it
  reqs,        \* the card's requests, oldest first: [by, state, missConnected]
  running,     \* copies of the session that run
  connected    \* a copy of the session has a connection

vars == <<answers, waiting, got, reqs, running, connected>>

Init == /\ answers = 0
        /\ waiting = FALSE
        /\ got = [v \in 1..MaxAnswers |-> 0]
        /\ reqs = <<>>
        /\ running = 0
        /\ connected = FALSE

Ids == 1..Len(reqs)
Open(i) == reqs[i].state \in {"stored", "started"}
NoOpen == \A i \in Ids : ~Open(i)

\* Store a request for an act of `by`, unless the card has an open one, which answers the act unchanged.
Ask(by) == IF NoOpen /\ Len(reqs) < MaxRequests
             THEN reqs' = Append(reqs, [by |-> by, state |-> "stored", missConnected |-> FALSE])
             ELSE UNCHANGED reqs

\* The person saves an answer. A connected session takes it at once. Otherwise, under `answer`, the inbox asks.
Answer == /\ answers < MaxAnswers
          /\ answers' = answers + 1
          /\ IF connected
               THEN /\ got' = [got EXCEPT ![answers + 1] = @ + 1]
                    /\ waiting' = FALSE
                    /\ UNCHANGED reqs
               ELSE /\ waiting' = TRUE
                    /\ UNCHANGED got
                    /\ IF Setting = "answer" \/ IgnoreSetting THEN Ask("answer") ELSE UNCHANGED reqs
          /\ UNCHANGED <<running, connected>>

\* The person presses Start this session, which the setting `off` refuses. The route does not read the connection, so a
\* press beside a running copy reaches the spawner, which refuses it.
Command == /\ Setting # "off" \/ IgnoreSetting
           /\ Ask("command")
           /\ UNCHANGED <<answers, waiting, got, running, connected>>

\* An agent token presses the command. The route answers 403 unless the guard is gone.
AgentCommand == /\ AgentMayAsk
                /\ Ask("agent")
                /\ UNCHANGED <<answers, waiting, got, running, connected>>

\* The spawner takes a stored request. It refuses when a copy runs, and starts one otherwise.
SpawnerStart(i) == /\ reqs[i].state = "stored"
                   /\ IF SpawnerChecksLive /\ running > 0
                        THEN /\ reqs' = [reqs EXCEPT ![i].state = "refused"]
                             /\ UNCHANGED running
                        ELSE /\ reqs' = [reqs EXCEPT ![i].state = "started"]
                             /\ running' = running + 1
                   /\ UNCHANGED <<answers, waiting, got, connected>>

\* A copy connects. Every open request ends, and the waiting answer goes to it once.
Connect == /\ running > 0
           /\ ~connected
           /\ connected' = TRUE
           /\ IF ConnectEndsRequests
                THEN reqs' = [i \in Ids |-> IF Open(i) THEN [reqs[i] EXCEPT !.state = "connected"] ELSE reqs[i]]
                ELSE UNCHANGED reqs
           /\ IF waiting
                THEN /\ got' = [got EXCEPT ![answers] = @ + 1]
                     /\ waiting' = FALSE
                ELSE UNCHANGED <<got, waiting>>
           /\ UNCHANGED <<answers, running>>

\* The session's work ends, and its copy stops.
Leave == /\ connected
         /\ connected' = FALSE
         /\ running' = running - 1
         /\ UNCHANGED <<answers, waiting, got, reqs>>

\* The alarm finds a bound passed on an open request. A started request whose session connected ends as connected,
\* unless the alarm ignores the connection.
Expire(i) == /\ Open(i)
             /\ IF reqs[i].state = "started" /\ connected /\ SweepReadsConnection
                  THEN reqs' = [reqs EXCEPT ![i].state = "connected"]
                  ELSE reqs' = [reqs EXCEPT ![i].state = "expired", ![i].missConnected = (connected /\ reqs[i].state = "started")]
             /\ UNCHANGED <<answers, waiting, got, running, connected>>

Next == \/ Answer \/ Command \/ AgentCommand \/ Connect \/ Leave
        \/ \E i \in Ids : SpawnerStart(i) \/ Expire(i)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* Only an act of the person asks for a start, and only as the setting allows: an answer under `answer`, the command
\* under `answer` or `command`, nothing under `off`.
OnlyThePersonStarts ==
  \A i \in Ids : /\ reqs[i].by # "agent"
                 /\ reqs[i].by = "answer" => Setting = "answer"
                 /\ reqs[i].by = "command" => Setting # "off"

\* A card has at most one open request, so two answers ask for one start.
OneOpenRequest ==
  \A i, j \in Ids : Open(i) /\ Open(j) => i = j

\* At most one copy of the session runs, even after a bound expired a start that was still under way and the person
\* asked again.
OneCopy == running <= 1

\* A session receives each revision of the answer at most once.
AnswerOnce == \A v \in 1..MaxAnswers : got[v] <= 1

\* The alarm never says that a session did not connect when it has: the `unconnected` miss of a started request. A
\* request that waited for its spawner may expire beside a connection, and its sentence speaks of the spawner.
NoMissWhileConnected == \A i \in Ids : ~reqs[i].missConnected
====
