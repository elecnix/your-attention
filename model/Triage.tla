---- MODULE Triage ----
\* A card.created hook checking a revision of a card the person already had, and what the person does to the card meanwhile:
\* answer it, or dismiss it.
\*
\* `hookVerdict` in src/core/inbox.ts takes the verdict while the person may have answered or dismissed the card. Without
\* a guard, a return closes a card the person decided, which is the defect #414 describes, and `returnCard` refuses both
\* cases: an answered card stays with the person, and a dismissed one tells its agent nothing. With the guards, an answer
\* holds and hears the finding as advice, and a close keeps its close.
\*
\* `AnswerGuarded = FALSE` prices the answer guard, and `CloseGuarded = FALSE` prices the close guard; the configurations
\* named `TriageUnguarded-*` and `TriageNoCloseGuard-*` show each break.
EXTENDS Naturals

CONSTANTS AnswerGuarded,   \* TRUE: a return that arrives after the answer leaves the card with the person
          CloseGuarded     \* TRUE: a return that arrives after the close leaves the card closed

VARIABLES
  answer,                  \* "none", "before" for an answer during the check, or "after" for a late answer
  closedAs,                \* "none" or "dismissed"
  state,                   \* "checking", "withPerson", "returned" or "dismissed"
  advice,                  \* TRUE once the extension's finding reached the agent as advice
  heard                    \* TRUE once anything about this verdict reached the agent

vars == <<answer, closedAs, state, advice, heard>>

Init == /\ answer = "none"
        /\ closedAs = "none"
        /\ state = "checking"
        /\ advice = FALSE
        /\ heard = FALSE

\* The person answers the card while the hook checks it.
Answer == /\ answer = "none"
          /\ closedAs = "none"
          /\ state = "checking"
          /\ answer' = "before"
          /\ UNCHANGED <<closedAs, state, advice, heard>>

\* The person dismisses the card while the hook checks it, and a dismissal is silent.
Dismiss == /\ answer = "none"
           /\ closedAs = "none"
           /\ state = "checking"
           /\ closedAs' = "dismissed"
           /\ state' = "dismissed"
           /\ UNCHANGED <<answer, advice, heard>>

\* The hook answers the card it called about, in the state the person left it in.
Return == \/ /\ answer = "none" /\ closedAs = "none" /\ state = "checking"
             /\ state' = "returned"
             /\ heard' = TRUE
             /\ UNCHANGED <<answer, closedAs, advice>>
          \/ /\ AnswerGuarded
             /\ answer = "before" /\ closedAs = "none" /\ state = "checking"
             /\ state' = "withPerson"
             /\ advice' = TRUE
             /\ heard' = TRUE
             /\ UNCHANGED <<answer, closedAs>>
          \/ /\ ~AnswerGuarded
             /\ answer = "before" /\ closedAs = "none" /\ state = "checking"
             /\ state' = "returned"
             /\ heard' = TRUE
             /\ UNCHANGED <<answer, closedAs, advice>>
          \/ /\ CloseGuarded
             /\ closedAs = "dismissed"
             /\ UNCHANGED vars
          \/ /\ ~CloseGuarded
             /\ closedAs = "dismissed"
             /\ state' = "returned"
             /\ heard' = TRUE
             /\ UNCHANGED <<answer, closedAs, advice>>

\* The person answers a card the hook already sent back, which reaches its agent as a late answer.
LateAnswer == /\ answer = "none"
              /\ closedAs = "none"
              /\ state = "returned"
              /\ answer' = "after"
              /\ UNCHANGED <<closedAs, state, advice, heard>>

Next == \/ Answer
        \/ Dismiss
        \/ Return
        \/ LateAnswer

Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* A return never closes a card the person answered while the hook checked it.
AnsweredStaysWithThePerson ==
  answer = "before" => state # "returned"

\* An answer that came during the check still hears the finding, as advice, since the card does not go back.
AnswerHearsTheFinding ==
  (answer = "before" /\ state # "checking") => advice

\* A dismissal keeps its close, and the agent hears nothing about it.
DismissalStaysSilent ==
  closedAs = "dismissed" => (state = "dismissed" /\ ~heard /\ ~advice)
====
