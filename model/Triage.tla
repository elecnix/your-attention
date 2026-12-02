---- MODULE Triage ----
\* A card.created hook checking a revision of a card the person already had, and the answer the person gives meanwhile.
\*
\* `hookVerdict` in src/core/inbox.ts takes a `return` while the person answers the card. Without a guard the card closes
\* as `returned` although the person decided it, which is the defect #414 describes, and `returnCard` already refuses that
\* case with "the person answered the card, so it stays with them". The guard turns the return into advice, so the finding
\* reaches the agent while the card stays answered.
\*
\* `Guarded = FALSE` is the code before the guard, and the configurations named `TriageUnguarded-*` show the break.
EXTENDS Naturals

CONSTANTS Guarded     \* TRUE: a return that arrives after the answer leaves the card with the person

VARIABLES
  answer,             \* "none", "before" for an answer during the check, or "after" for a late answer on a returned card
  state,              \* "checking", "withPerson" or "returned"
  advice              \* TRUE once the extension's finding reached the agent

vars == <<answer, state, advice>>

Init == answer = "none" /\ state = "checking" /\ advice = FALSE

\* The person answers the card while the hook checks it.
Answer == /\ answer = "none"
          /\ state = "checking"
          /\ answer' = "before"
          /\ UNCHANGED <<state, advice>>

\* The hook answers the card it called about. On a card nobody answered, a return closes it. On a card the person answered,
\* a return keeps it with them and reaches the agent as advice, and without the guard it closes the card anyway.
Return == \/ /\ answer = "none"
             /\ state = "checking"
             /\ state' = "returned"
             /\ UNCHANGED <<answer, advice>>
          \/ /\ Guarded
             /\ answer = "before"
             /\ state = "checking"
             /\ state' = "withPerson"
             /\ advice' = TRUE
             /\ UNCHANGED answer
          \/ /\ ~Guarded
             /\ answer = "before"
             /\ state = "checking"
             /\ state' = "returned"
             /\ UNCHANGED <<answer, advice>>

\* The person answers a card the hook already sent back, which reaches its agent as a late answer.
LateAnswer == /\ answer = "none"
              /\ state = "returned"
              /\ answer' = "after"
              /\ UNCHANGED <<state, advice>>

Next == \/ Answer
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
====
