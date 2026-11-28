---- MODULE SecretGrant ----
\* A secret a person grants to an agent, as the inbox keeps it: the record, the session that may
\* read it, hand-on to another session of the same agent, the person's revoke, a forget by the
\* person or the agent, expiry, a session ending, and the sweep.
\*
\* The inbox holds only ciphertext. `holders` names the principals that can read the plaintext
\* VALUE, and `plain` says whether the inbox itself holds it. Neither variable ever receives the
\* value except through Read, HandOnAnswer, or the Leaks defect.
\*
\* One record, because the invariants are about one record's life. A configuration picks whether
\* that record is source-backed, which is what makes hand-on possible.
EXTENDS Naturals

CONSTANTS Poster,           \* the session that posted the card, and whose token reads the record
          SameAgent,        \* the record's agent's other sessions
          OtherAgent,       \* sessions of a different agent
          Deadline,         \* the record's expiresAt, in steps of the logical clock
          MaxClock,         \* bound on the trace length, so the state space is finite
          SourceBacked,     \* the value comes from a source on the person's computer
          CheckAgent,       \* hand-on requires the asking session's agent to be the record's
          RecheckLiveness,  \* hand-on asks again, after the source answers, whether the record lives
          ImmediateCtClear, \* ending the record clears its ciphertext in the same step
          AgentForgets,     \* the record's agent may give the record up
          PersonForgets,    \* the person may forget the record too
          Leaks             \* the inbox cached the opened value, which PlaintextNeverStored watches for

Sessions == {Poster} \cup SameAgent \cup OtherAgent
\* The sessions a hand-on may serve: the record's agent, never another agent.
Grantee == {Poster} \cup SameAgent
Principals == Sessions \cup {"inbox", "person"}

VARIABLES
  state,        \* "none", "live", "revoked", "expired", or "forgotten"
  ct,           \* the record holds the sealed ciphertext
  meta,         \* the record's metadata is still listed
  clock,        \* every step advances it by one, so it orders a trace and bounds its length
  live,         \* sessions whose key is alive, so their token authenticates
  holders,      \* principals that can read the plaintext VALUE
  pendingWho,   \* the session whose hand-on waits on the source, "none" when none does
  pendingStart, \* when it asked
  endedAt,      \* when a revoke or a forget ended the record, 0 for none
  lastKind,     \* "none", "read", or "handOn": the last request that returned a value
  lastWho,
  lastStart,
  lastFinish,
  plain         \* the inbox holds the plaintext itself

vars == <<state, ct, meta, clock, live, holders, pendingWho, pendingStart, endedAt,
          lastKind, lastWho, lastStart, lastFinish, plain>>

\* A record that has ended: revoked by the person, forgotten by the person or the agent, or past
\* its deadline.
Dead == state \in {"revoked", "expired", "forgotten"}

\* The record is live when the person may still use it: not revoked, not forgotten, and before
\* its deadline. Every route reads this, so a deadline that has passed serves nobody even in the
\* step before Expire writes the dead state down.
Live == state = "live" /\ clock < Deadline
FinishedLive == state = "live" /\ clock < Deadline

Init ==
  /\ state = "none" /\ ct = FALSE /\ meta = FALSE /\ clock = 0
  /\ live = Sessions /\ holders = {}
  /\ pendingWho = "none" /\ pendingStart = 0 /\ endedAt = 0
  /\ lastKind = "none" /\ lastWho = "none" /\ lastStart = 0 /\ lastFinish = 0
  /\ plain = FALSE

\* The person answers the card's secret_access field. The source seals the value to the posting
\* session's key, and the inbox writes the record: ciphertext, metadata, the deadline.
Grant ==
  /\ state = "none"
  /\ clock < MaxClock
  /\ state' = "live" /\ ct' = TRUE /\ meta' = TRUE
  /\ clock' = clock + 1
  /\ UNCHANGED <<live, holders, pendingWho, pendingStart, endedAt,
                lastKind, lastWho, lastStart, lastFinish, plain>>

\* The posting session's token asks for the stored ciphertext. It succeeds only while the record
\* is live and the token matches. One step: the inbox has no await between its check and its
\* answer, so no revoke or deadline can land inside it.
Read ==
  /\ Live /\ ct
  /\ Poster \in live
  /\ clock < MaxClock
  /\ holders' = holders \cup {Poster}
  /\ lastKind' = "read" /\ lastWho' = Poster
  /\ lastStart' = clock /\ lastFinish' = clock
  /\ clock' = clock + 1
  /\ UNCHANGED <<state, ct, meta, live, pendingWho, pendingStart, endedAt, plain>>

\* A live session of the record's agent asks the inbox to re-seal a source-backed record to a
\* public key it names. The inbox checks liveness, then the source takes real time to answer.
HandOnStart(s) ==
  /\ SourceBacked
  /\ Live
  /\ s \in live
  /\ CheckAgent => s \in Grantee
  /\ pendingWho = "none"
  /\ clock < MaxClock
  /\ pendingWho' = s /\ pendingStart' = clock
  /\ clock' = clock + 1
  /\ UNCHANGED <<state, ct, meta, live, holders, endedAt,
                lastKind, lastWho, lastStart, lastFinish, plain>>

\* The source answers. With the re-check, the inbox asks again whether the record lives and
\* answers only if it does. Without it, the answer goes out on the strength of the first check.
\* The response travels on the request's connection, so it leaves even when the session ended
\* while the source worked. That session then never opens the value, and the inbox stores nothing.
HandOnAnswer(s) ==
  /\ pendingWho = s
  /\ clock < MaxClock
  /\ ~RecheckLiveness \/ FinishedLive
  /\ pendingWho' = "none"
  /\ holders' = IF s \in live THEN holders \cup {s} ELSE holders
  /\ lastKind' = "handOn" /\ lastWho' = s
  /\ lastStart' = pendingStart /\ lastFinish' = clock
  /\ clock' = clock + 1
  /\ UNCHANGED <<state, ct, meta, live, endedAt, pendingStart, plain>>

\* The re-check failed: the record was revoked, forgotten or expired while the source worked. The
\* inbox answers nothing and the ciphertext it holds is dropped with the pending request.
HandOnRefuse(s) ==
  /\ RecheckLiveness
  /\ pendingWho = s
  /\ ~FinishedLive
  /\ clock < MaxClock
  /\ pendingWho' = "none"
  /\ clock' = clock + 1
  /\ UNCHANGED <<state, ct, meta, live, holders, endedAt, pendingStart,
                lastKind, lastWho, lastStart, lastFinish, plain>>

\* The person revokes the record. The sweep deletes its ciphertext, at once when
\* ImmediateCtClear holds, and the metadata later.
Revoke ==
  /\ state = "live"
  /\ clock < MaxClock
  /\ state' = "revoked" /\ endedAt' = clock
  /\ ct' = IF ImmediateCtClear THEN FALSE ELSE ct
  /\ clock' = clock + 1
  /\ UNCHANGED <<meta, live, holders, pendingWho, pendingStart,
                lastKind, lastWho, lastStart, lastFinish, plain>>

\* A live session of the record's agent gives the record up, and the record reads `forgotten`
\* rather than `revoked`. The routes tell a revoke from a forget, and an agent's stream ends the
\* grant the same way the person's page does.
Forget(s) ==
  /\ AgentForgets
  /\ state = "live"
  /\ s \in live /\ s \in Grantee
  /\ clock < MaxClock
  /\ state' = "forgotten" /\ endedAt' = clock
  /\ ct' = IF ImmediateCtClear THEN FALSE ELSE ct
  /\ clock' = clock + 1
  /\ UNCHANGED <<meta, live, holders, pendingWho, pendingStart,
                lastKind, lastWho, lastStart, lastFinish, plain>>

\* The person forgets the record without an agent session in the loop, through the same route the
\* agent's DELETE uses. It writes `forgotten` as the agent's forget does.
ForgetPerson ==
  /\ PersonForgets
  /\ state = "live"
  /\ clock < MaxClock
  /\ state' = "forgotten" /\ endedAt' = clock
  /\ ct' = IF ImmediateCtClear THEN FALSE ELSE ct
  /\ clock' = clock + 1
  /\ UNCHANGED <<meta, live, holders, pendingWho, pendingStart,
                lastKind, lastWho, lastStart, lastFinish, plain>>

\* The clock passes the record's deadline and the inbox writes the dead state down, clearing the
\* ciphertext in the same step when ImmediateCtClear holds.
Expire ==
  /\ state = "live"
  /\ clock >= Deadline
  /\ clock < MaxClock
  /\ state' = "expired"
  /\ ct' = IF ImmediateCtClear THEN FALSE ELSE ct
  /\ clock' = clock + 1
  /\ UNCHANGED <<meta, live, holders, pendingWho, pendingStart, endedAt,
                lastKind, lastWho, lastStart, lastFinish, plain>>

\* The sweep, when the ending step left the ciphertext behind.
SweepCt ==
  /\ Dead
  /\ ct
  /\ clock < MaxClock
  /\ ct' = FALSE
  /\ clock' = clock + 1
  /\ UNCHANGED <<state, meta, live, holders, pendingWho, pendingStart, endedAt,
                lastKind, lastWho, lastStart, lastFinish, plain>>

\* The sweep deletes the metadata of a dead record whose ciphertext is gone.
SweepMeta ==
  /\ Dead
  /\ ~ct /\ meta
  /\ clock < MaxClock
  /\ meta' = FALSE
  /\ clock' = clock + 1
  /\ UNCHANGED <<state, ct, live, holders, pendingWho, pendingStart, endedAt,
                lastKind, lastWho, lastStart, lastFinish, plain>>

\* A session ends. Its key dies, so a record whose ciphertext is sealed to it can never be opened
\* again, while the record stays listed. The session no longer holds the value. A hand-on it had
\* in flight keeps waiting: the inbox has already asked the source, the source answers to the
\* key the session named, and the response leaves on a connection nobody will read.
EndSession(s) ==
  /\ state /= "none"
  /\ s \in live
  /\ clock < MaxClock
  /\ live' = live \ {s}
  /\ holders' = holders \ {s}
  /\ clock' = clock + 1
  /\ UNCHANGED <<state, ct, meta, pendingWho, pendingStart, endedAt,
                lastKind, lastWho, lastStart, lastFinish, plain>>

\* The defect PlaintextNeverStored watches for: the inbox kept the opened value, as an answer path
\* that caches it for a command's environment would. It exists only where Leaks is TRUE.
LeakPlaintext ==
  /\ Leaks
  /\ state /= "none"
  /\ clock < MaxClock
  /\ plain' = TRUE
  /\ holders' = holders \cup {"inbox"}
  /\ clock' = clock + 1
  /\ UNCHANGED <<state, ct, meta, live, pendingWho, pendingStart, endedAt,
                lastKind, lastWho, lastStart, lastFinish>>

\* Time passes, which is how the deadline passes while the source works.
Tick ==
  /\ clock < MaxClock
  /\ clock' = clock + 1
  /\ UNCHANGED <<state, ct, meta, live, holders, pendingWho, pendingStart, endedAt,
                lastKind, lastWho, lastStart, lastFinish, plain>>

Next ==
  \/ Grant
  \/ Read
  \/ \E s \in Sessions : HandOnStart(s)
  \/ \E s \in Sessions : HandOnAnswer(s)
  \/ \E s \in Sessions : HandOnRefuse(s)
  \/ \E s \in Sessions : Forget(s)
  \/ ForgetPerson
  \/ \E s \in Sessions : EndSession(s)
  \/ Revoke
  \/ Expire
  \/ SweepCt
  \/ SweepMeta
  \/ LeakPlaintext
  \/ Tick

Spec == Init /\ [][Next]_vars

\* Only the posting session ever holds the plaintext. This is the requirement's wording, and it
\* excludes hand-on to another session of the same agent, which the design allows.
ValueOnlyGrantee == holders \subseteq {Poster}

\* Only the record's agent ever holds the plaintext: never the inbox, the person, or another
\* agent's session.
ValueOnlyAgent == holders \subseteq Grantee

\* No read or hand-on that started before a revoke or a forget commits returns a value.
RevokedStopsRead ==
  lastKind = "none" \/ endedAt = 0 \/ ~(lastStart < endedAt /\ lastFinish >= endedAt)

\* A hand-on that finishes at or after the deadline returns no value.
ExpiredNoHandOn == lastKind /= "handOn" \/ lastFinish < Deadline

\* A revoked or expired record holds no ciphertext.
DeadHasNoCiphertext == Dead => ~ct

\* A session of another agent never receives a value.
WrongAgentNoValue == lastKind = "none" \/ lastWho \in Grantee

\* The inbox state never contains the plaintext marker.
PlaintextNeverStored == ~plain /\ "inbox" \notin holders

====
