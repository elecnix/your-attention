---- MODULE Deliver ----
\* One signed approval on its way to a carrier on another machine, and the answer the agent waits for.
\*
\* The person's answer stores a delivery record and, while the carrier has a socket open, sends it a
\* type frame (`Deliveries.client`, src/core/deliveries.ts). The inbox sends the frame again at each
\* hello. The carrier looks in its journal first, so a frame it already typed types nothing a second
\* time (`deliverer`, src/core/delivery.ts). Its report writes the outcome onto the claim, and the
\* inbox holds the agent's answer, and the answer webhook's call, until the outcome is written
\* (`awaitsMachine`, src/core/inbox.ts). Five minutes after the answer the sweep settles what no
\* report settled: a record that never reached a socket is `expired`, and one that did is `uncertain`.
\*
\* `HoldsAnswer` prices the hold. Without it the agent reads the answer at once. `JournalFirst`
\* prices the carrier's journal. Without it every frame types. `UncertainOnSent` prices the sweep's
\* rule for a record that reached a socket. Without it that record settles `expired`, which promises
\* the person the sentence was never typed.
EXTENDS Naturals

CONSTANTS HoldsAnswer,    \* TRUE: the agent reads the answer once its outcome is written
          JournalFirst,   \* TRUE: the carrier types a frame only when its journal has no line for it
          UncertainOnSent \* TRUE: the sweep settles a sent record as uncertain, never as expired

VARIABLES
  rec,      \* the record: "none", "stored", "sent" or "done"
  outcome,  \* what the claim says: "none", "sent", "expired" or "uncertain"
  told,     \* the agent has read the answer
  heard,    \* the outcome the agent read
  socket,   \* the carrier has a socket open
  journal,  \* the carrier's line for the id: "none" or "sent"
  typed,    \* how many times the sentence reached the pane
  late      \* the five minutes ended

vars == <<rec, outcome, told, heard, socket, journal, typed, late>>

Init == /\ rec = "none" /\ outcome = "none" /\ told = FALSE /\ heard = "none"
        /\ socket = FALSE /\ journal = "none" /\ typed = 0 /\ late = FALSE

Answer == /\ rec = "none"
          /\ rec' = "stored"
          /\ UNCHANGED <<outcome, told, heard, socket, journal, typed, late>>

Connect == /\ ~socket /\ socket' = TRUE
           /\ UNCHANGED <<rec, outcome, told, heard, journal, typed, late>>

Disconnect == /\ socket /\ socket' = FALSE
              /\ UNCHANGED <<rec, outcome, told, heard, journal, typed, late>>

\* The record goes to an open socket, at the answer or at a hello, and again at a later hello only while it waits. Once
\* the window settles it, the inbox sends nothing, and a later report changes nothing and is acknowledged.
Send == /\ socket /\ rec \in {"stored", "sent"}
        /\ rec' = "sent"
        /\ UNCHANGED <<outcome, told, heard, socket, journal, typed, late>>

\* The carrier takes a frame. A journal line settles it with no typing.
Type == /\ socket /\ rec = "sent"
        /\ ~(JournalFirst /\ journal = "sent")
        /\ typed' = typed + 1
        /\ journal' = "sent"
        /\ UNCHANGED <<rec, outcome, told, heard, socket, late>>

\* Its report reaches the inbox only while the socket stays open and the claim still waits.
\* The carrier that holds the record may report it while it still reads "stored", since the frame is the only way
\* it learns the id. The model never leaves a record "stored" after a frame reached the carrier, so the added case is
\* the guard of the code and no new state.
Report == /\ socket /\ rec \in {"stored", "sent"} /\ journal = "sent" /\ outcome = "none"
          /\ rec' = "done"
          /\ outcome' = "sent"
          /\ UNCHANGED <<told, heard, socket, journal, typed, late>>

\* The window ends.
Window == /\ ~late /\ late' = TRUE
          /\ UNCHANGED <<rec, outcome, told, heard, socket, journal, typed>>

Settle == /\ late /\ rec \in {"stored", "sent"}
          /\ outcome' = IF rec = "stored" \/ ~UncertainOnSent THEN "expired" ELSE "uncertain"
          /\ rec' = "done"
          /\ UNCHANGED <<told, heard, socket, journal, typed, late>>

Tell == /\ ~told /\ rec # "none"
        /\ (HoldsAnswer => outcome # "none")
        /\ told' = TRUE /\ heard' = outcome
        /\ UNCHANGED <<rec, outcome, socket, journal, typed, late>>

Next == Answer \/ Connect \/ Disconnect \/ Send \/ Type \/ Report \/ Window \/ Settle \/ Tell
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* The agent reads one answer, with its final outcome.
HeldUntilOutcome == told => heard # "none"

\* A claim that says sent names a sentence that reached the pane.
SentWasTyped == outcome = "sent" => typed >= 1

\* A claim that says expired is right: the sentence never reached the pane.
ExpiredWasNot == outcome = "expired" => typed = 0

\* The sentence reaches the pane once, however often the inbox sends the frame.
OneTyping == typed <= 1

\* The answer the agent read still says what the claim says.
NeverReopened == told => outcome = heard
====
