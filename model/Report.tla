---- MODULE Report ----
\* A report from a child whose parent's record marks it exited (Bellwether issue #310).
\*
\* A Claude Code session was adopted as a child on one machine, quit with `/exit`, and resumed
\* in the same pane with `--resume`. The parent's daemon recorded the exit (`exitedAt` on the
\* child's record). The resumed session answers to the same child id and keeps calling
\* `parent_report`, so each report lands in the relay outbox of the machine that runs it. The
\* parent's daemon dials a machine only for children it holds there (daemon/relay-links.ts:194),
\* and it holds no live child on that machine, so nothing collects the outbox: `bellwether
\* doctor` said "3 report(s) wait for a parent's daemon to collect them" and no daemon came.
\*
\* Two changes answer it, and the spec models both:
\*
\* - RefuseAtReport: a report from a child whose parent's record marks it exited is refused at
\*   `parent_report`, with a reply that names the exit and says to re-adopt (issue #310's second
\*   answer).
\* - Forward: the child's machine hands a waiting report to a daemon on a machine it already
\*   reaches, over that link (`relay-forward`, pull request #314, merged as 94b1fc8). The parent's daemon takes it
\*   when `routeReport` finds the child local, which it still does for an exited child, and
\*   `acceptLocalReport` writes the parent's spool with no exit check, so a forwarded report is
\*   collected. `DoctorNames` is the same pull request's doctor line, which names each parent
\*   whose reports still wait.
EXTENDS Naturals

CONSTANTS Forward,        \* TRUE: a daemon's outbox forwards a waiting report over a link it holds (pull request #314)
          LinkToParent,   \* TRUE: the child's machine already holds a link to the parent's machine, for a child of its own
          RefuseAtReport, \* TRUE: parent_report refuses a child the parent's record marks exited (issue #310's second answer)
          DoctorNames,    \* TRUE: doctor names each parent whose reports still wait (pull request #314)
          ReceiptKept     \* TRUE: the receiving daemon keeps the report's receipt, so a second copy is dropped (acceptLocalReport)

VARIABLES
  record,   \* the parent's record for the child: "live" or "exited"
  session,  \* the child's session on its own machine: "running" or "gone"
  outbox,   \* the report in that machine's outbox: "empty", "waiting" or "gone"
  taken,    \* the parent's daemon accepted the report, and its spool holds it
  refused,  \* the child was told why its report was refused: "none" or "exit"
  copies,   \* copies the parent's spool holds
  named     \* doctor printed the line that names this parent's waiting reports

vars == <<record, session, outbox, taken, refused, copies, named>>

Init == /\ record = "live" /\ session = "running" /\ outbox = "empty"
        /\ taken = FALSE /\ refused = "none" /\ copies = 0 /\ named = FALSE

\* The child's session quits, and the parent's daemon writes `exitedAt`.
Quit == record = "live" /\ session = "running"
        /\ record' = "exited" /\ session' = "gone"
        /\ UNCHANGED <<outbox, taken, refused, copies, named>>

\* The same session resumes in the same pane. The child id stays with it, so it reports as before.
Resume == session = "gone" /\ session' = "running"
          /\ UNCHANGED <<record, outbox, taken, refused, copies, named>>

\* parent_report. A refusal at the tool leaves nothing in the outbox; otherwise the report waits
\* on disk until a daemon collects it (relay-records.ts saveForward).
Report ==
  /\ session = "running" /\ outbox = "empty"
  /\ IF RefuseAtReport /\ record = "exited"
     THEN /\ refused' = "exit"
          /\ UNCHANGED <<outbox>>
     ELSE /\ outbox' = "waiting"
          /\ UNCHANGED <<refused>>
  /\ UNCHANGED <<record, session, taken, copies, named>>

\* The parent's daemon dials the child's machine, which it does only for a child it holds there,
\* and drains the outbox (daemon/server.ts relay-subscribe, outbox.subscribe).
Collect == record = "live" /\ outbox = "waiting"
           /\ outbox' = "gone" /\ taken' = TRUE /\ copies' = 1
           /\ UNCHANGED <<record, session, refused, named>>

\* The child's machine forwards the report over a link it already holds (relay-forward, #314).
\* The parent's daemon takes it when it holds the child, exited or not.
Forwarded == Forward /\ LinkToParent /\ outbox = "waiting"
             /\ outbox' = "gone" /\ taken' = TRUE /\ copies' = 1
             /\ UNCHANGED <<record, session, refused, named>>

\* A second copy of a report the parent already took: the receipt drops it, or it lands twice.
SecondCopy == taken /\ outbox = "gone"
              /\ copies' = (IF ReceiptKept THEN copies ELSE 2)
              /\ UNCHANGED <<record, session, outbox, taken, refused, named>>

\* doctor, on the machine whose outbox holds a report.
Doctor == DoctorNames /\ outbox = "waiting" /\ named' = TRUE
          /\ UNCHANGED <<record, session, outbox, taken, refused, copies>>

Next == Quit \/ Resume \/ Report \/ Collect \/ Forwarded \/ SecondCopy \/ Doctor
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 5 (the collection). A report never waits where no daemon can take it: the parent still dials
\* the machine, or the machine's own link carries it.
CollectedOrRefused ==
  outbox = "waiting" => (record = "live" \/ (Forward /\ LinkToParent))

\* 5 (the silence). When a report waits with no collector, doctor names the parent that owes it,
\* so nobody has to find it. This is the weaker claim the forwarding change can make, and the
\* one a daemon that only drains cannot.
NeverSilent ==
  outbox = "waiting" => (record = "live" \/ (Forward /\ LinkToParent) \/ DoctorNames)

\* Calibration. A receipt makes a second copy harmless.
NoReportTwice == copies <= 1
====
