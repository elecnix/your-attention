---- MODULE Claim ----
\* One approval sentence on its way to a pane, the carrier's journal of it, and the record of what
\* became of it.
\*
\* The person's answer stores a claim and then asks the carrier to type the sentence, which takes a
\* while. The agent may rewrite the sentence meanwhile, and the person may answer the new one,
\* which stores a second claim at the same approval while the first send still runs. Each send
\* records its outcome when it ends (`approvals.decide`, src/core/capabilities/approvals.ts). The
\* carrier writes `started` in its journal before it types and `sent` after (`carrier`,
\* src/core/typing.ts). The process may stop at any point. At its next start the inbox settles the
\* claim from the journal and types nothing (`approvals.recover`).
\*
\* `ChecksClaim` prices the first guard: a send writes only onto the claim that carries its own id.
\* Without it a send writes onto whichever claim it finds. `ReadsJournal` prices the second: the
\* restart asks the journal. Without it the restart takes every unfinished claim as never typed.
EXTENDS Naturals

CONSTANTS ChecksClaim,  \* TRUE: a send writes only onto the claim it made
          ReadsJournal  \* TRUE: a restart settles a claim from the carrier's journal

Sentences == 1..2
Ids == 1..3

VARIABLES
  sentence,  \* the sentence the card asks now
  kind,      \* the record: "none", "sending", "sent", "failed", "uncertain" or "untyped"
  of,        \* the sentence the record describes
  id,        \* the send the record's claim belongs to
  flights,   \* the sends still running, each [id, of]
  journal,   \* the carrier's entry for each send: "none", "started" or "sent"
  typed,     \* the sends whose text reached the pane, each [id, of]
  up         \* the process runs

vars == <<sentence, kind, of, id, flights, journal, typed, up>>

Init == /\ sentence = 1
        /\ kind = "none"
        /\ of = 0
        /\ id = 0
        /\ flights = {}
        /\ journal = [i \in Ids |-> "none"]
        /\ typed = {}
        /\ up = TRUE

Revise == /\ up
          /\ sentence + 1 \in Sentences
          /\ sentence' = sentence + 1
          /\ UNCHANGED <<kind, of, id, flights, journal, typed, up>>

\* The person approves the sentence the card asks. The record stays when it says this sentence is
\* typed or on its way, and otherwise a new claim starts a send. Each send has the next id, and one
\* send per answer that finds no such record is enough for the claims below.
Answer == /\ up
          /\ ~(of = sentence /\ kind \in {"sending", "sent"})
          /\ id + 1 \in Ids
          /\ kind' = "sending"
          /\ of' = sentence
          /\ id' = id + 1
          /\ flights' = flights \cup {[id |-> id + 1, of |-> sentence]}
          /\ UNCHANGED <<sentence, journal, typed, up>>

Record(f, outcome) == kind' = (IF kind = "sending" /\ (ChecksClaim => id = f.id) THEN outcome ELSE kind)

\* The carrier writes `started`, then types.
Start(f) == /\ up
            /\ f \in flights
            /\ journal[f.id] = "none"
            /\ journal' = [journal EXCEPT ![f.id] = "started"]
            /\ UNCHANGED <<sentence, kind, of, id, flights, typed, up>>

Type(f) == /\ up
           /\ f \in flights
           /\ journal[f.id] = "started"
           /\ f \notin typed
           /\ typed' = typed \cup {f}
           /\ UNCHANGED <<sentence, kind, of, id, flights, journal, up>>

\* A send that typed writes `sent` and records it.
Sent(f) == /\ up
           /\ f \in flights
           /\ f \in typed
           /\ journal' = [journal EXCEPT ![f.id] = "sent"]
           /\ flights' = flights \ {f}
           /\ Record(f, "sent")
           /\ UNCHANGED <<sentence, of, id, typed, up>>

\* A check refuses before `started`, so nothing was typed.
Refused(f) == /\ up
              /\ f \in flights
              /\ journal[f.id] = "none"
              /\ flights' = flights \ {f}
              /\ Record(f, "failed")
              /\ UNCHANGED <<sentence, of, id, journal, typed, up>>

Stop == /\ up
        /\ up' = FALSE
        /\ flights' = {}
        /\ UNCHANGED <<sentence, kind, of, id, journal, typed>>

Restart == /\ ~up
           /\ up' = TRUE
           /\ kind' = (IF kind # "sending" THEN kind
                       ELSE IF ReadsJournal /\ journal[id] = "sent" THEN "sent"
                       ELSE IF ReadsJournal /\ journal[id] = "started" THEN "uncertain"
                       ELSE "untyped")
           /\ UNCHANGED <<sentence, of, id, flights, journal, typed>>

Next == \/ Revise \/ Answer \/ Stop \/ Restart
        \/ \E f \in flights : Start(f) \/ Type(f) \/ Sent(f) \/ Refused(f)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* A record that says sent names a sentence that reached the pane.
SentWasTyped == kind = "sent" => \E f \in typed : f.of = of

\* No sentence is on its way twice, so no answer types it a second time.
OneSendPerSentence == \A f, g \in flights : f.of = g.of => f = g

\* A record that tells the person nothing was typed is right about its own send.
UntypedWasNot == kind = "untyped" => ~\E f \in typed : f.id = id

\* A running inbox leaves no claim that no send can end.
NoStuckClaim == (up /\ kind = "sending") => \E f \in flights : f.id = id
====
