---- MODULE Claim ----
\* One approval sentence on its way to a pane, and the record of what became of it.
\*
\* The person's answer stores a claim and then types the sentence, which takes a while. The agent
\* may rewrite the sentence meanwhile, and the person may answer the new one, which stores a second
\* claim at the same approval while the first send still runs. Each send records its outcome when it
\* ends (`approvals.decide`, src/core/capabilities/approvals.ts).
\*
\* `ChecksClaim` prices the guard: a send writes only onto the claim that carries its own id.
\* Without it a send writes onto whichever claim it finds.
EXTENDS Naturals

CONSTANTS ChecksClaim   \* TRUE: a send writes only onto the claim it made

Sentences == 1..2

VARIABLES
  sentence,  \* the sentence the card asks now
  kind,      \* the record: "none", "sending", "sent" or "failed"
  of,        \* the sentence the record describes
  id,        \* the send the record's claim belongs to
  flights,   \* the sends still running, each [id, of]
  typed      \* the sentences that reached the pane

vars == <<sentence, kind, of, id, flights, typed>>

Init == /\ sentence = 1
        /\ kind = "none"
        /\ of = 0
        /\ id = 0
        /\ flights = {}
        /\ typed = {}

Revise == /\ sentence + 1 \in Sentences
          /\ sentence' = sentence + 1
          /\ UNCHANGED <<kind, of, id, flights, typed>>

\* The person approves the sentence the card asks. The record stays when it says this sentence is
\* typed or on its way, and otherwise a new claim starts a send. Each send has the next id, and one
\* send per answer that finds no such record is enough for both claims below.
Answer == /\ ~(of = sentence /\ kind \in {"sending", "sent"})
          /\ id < 3
          /\ kind' = "sending"
          /\ of' = sentence
          /\ id' = id + 1
          /\ flights' = flights \cup {[id |-> id + 1, of |-> sentence]}
          /\ UNCHANGED <<sentence, typed>>

\* A send ends, typed or refused, and records that.
End(f, ok) == /\ f \in flights
              /\ flights' = flights \ {f}
              /\ typed' = (IF ok THEN typed \cup {f.of} ELSE typed)
              /\ kind' = (IF kind = "sending" /\ (ChecksClaim => id = f.id)
                          THEN (IF ok THEN "sent" ELSE "failed")
                          ELSE kind)
              /\ UNCHANGED <<sentence, of, id>>

Next == Revise \/ Answer \/ \E f \in flights, ok \in BOOLEAN : End(f, ok)
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* A record that says sent names a sentence that reached the pane.
SentWasTyped == kind = "sent" => of \in typed

\* No sentence is on its way twice, so no answer types it a second time.
OneSendPerSentence == \A f, g \in flights : f.of = g.of => f = g
====
