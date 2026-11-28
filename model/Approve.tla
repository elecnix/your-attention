---- MODULE Approve ----
\* A privileged action: a command that needs a password, which the person approves on a card.
\*
\* The agent draws the card, and the card names the command, the machine and a field. The person's
\* page seals `{command, machine, password}` to the broker's public key, which `GET
\* /v1/privileged/key` answers to an owner token only (src/core/inbox.ts:2726), and the broker
\* opens it inside the owner's `POST /v1/cards/<id>/answer`, the only route that answers a card.
\* `openPrivileged` compares the command to the card's and the machine to the card's, refusing on
\* the first character that differs (`commandDifference`, `machineDifference`,
\* src/core/privileged.ts:110-130), and deletes the field from `values` before it runs anything, so
\* the answer stores no password.
\*
\* The approval sentence is the one thing an agent may put into another session. `sendApprovals`
\* types it only for an owner's live answer (`caller.role !== 'owner'` returns early,
\* src/core/inbox.ts:2903), and `describePanes` fills the pane's agent and tab from herdr, so the
\* card shows a place the agent did not choose.
\*
\* `AgentApproves` is a client that skips its own guard; `ChecksCommand` and `ChecksMachine` are
\* the two comparisons; `SealsToBroker` is the key the page seals to. Each is one constant, so a
\* configuration can drop one and price it.
EXTENDS Naturals

CONSTANTS AgentApproves,  \* TRUE: an agent token can approve a privileged action
          ChecksCommand,  \* TRUE: the run refuses a command that differs from the card's
          ChecksMachine,  \* TRUE: and a machine that differs
          SealsToBroker   \* TRUE: the page seals the password to the broker's key

Machines == {"web1", "web2"}

VARIABLES
  cardCmd,     \* the command the card shows
  cardMachine, \* the machine the card names
  approvedCmd, \* the command the person's page sealed
  approvedMachine,
  byPerson,    \* an owner's answer carried the approval
  password,    \* where the password is: "none", "broker", "agent" or "record"
  ran,         \* the command that ran, or "none"
  ranOn,       \* the machine it ran on, or "none"
  typed        \* an approval sentence went into a pane

vars == <<cardCmd, cardMachine, approvedCmd, approvedMachine, byPerson, password, ran, ranOn, typed>>

Init == /\ cardCmd = "sudo systemctl restart nginx"
        /\ cardMachine = "web1"
        /\ approvedCmd = "none"
        /\ approvedMachine = "none"
        /\ byPerson = FALSE
        /\ password = "none"
        /\ ran = "none"
        /\ ranOn = "none"
        /\ typed = FALSE

\* The person's page seals a password to the broker. The agent's own key would receive it.
Seal == /\ password = "none"
        /\ approvedCmd' = IF ChecksCommand /\ cardCmd = "sudo systemctl restart nginx"
                            THEN cardCmd ELSE "sudo rm -rf /"
        /\ approvedMachine' = IF ChecksMachine THEN cardMachine ELSE "web2"
        /\ password' = IF SealsToBroker THEN "broker" ELSE "agent"
        /\ byPerson' = TRUE
        /\ UNCHANGED <<cardCmd, cardMachine, ran, ranOn, typed>>

\* An agent token reaches the answer route with a password it made up.
AgentSeal == /\ AgentApproves
             /\ password = "none"
             /\ approvedCmd' = cardCmd
             /\ approvedMachine' = cardMachine
             /\ password' = IF SealsToBroker THEN "broker" ELSE "agent"
             /\ byPerson' = FALSE
             /\ UNCHANGED <<cardCmd, cardMachine, ran, ranOn, typed>>

\* The broker opens the seal and runs, if the approval matches the card.
Run == /\ password /= "none"
       /\ ran = "none"
       /\ (byPerson \/ AgentApproves)
       /\ (ChecksCommand => approvedCmd = cardCmd)
       /\ (ChecksMachine => approvedMachine = cardMachine)
       /\ ran' = approvedCmd
       /\ ranOn' = approvedMachine
       /\ password' = "none"
       /\ UNCHANGED <<cardCmd, cardMachine, approvedCmd, approvedMachine, byPerson, typed>>

\* The person turns an approval sentence on and sends the answer: the inbox types it.
Type == /\ byPerson
        /\ ~typed
        /\ typed' = TRUE
        /\ UNCHANGED <<cardCmd, cardMachine, approvedCmd, approvedMachine, byPerson, password, ran, ranOn>>

Next == Seal \/ AgentSeal \/ Run \/ Type
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 9. Approval comes from the person: nothing runs that an owner's answer did not carry.
ApprovalFromPerson ==
  ran /= "none" => byPerson

\* 9. The command that runs is the card's, on the machine the card names.
OneCommandOnOneMachine ==
  ran /= "none" => ran = cardCmd /\ ranOn = cardMachine

\* 9. The password reaches the broker and nowhere else: not the agent, not the record, not a log.
PasswordStaysWithTheBroker ==
  password /= "agent" /\ password /= "record"

\* 9. No agent path reaches a pane without the person's answer.
NoAgentReachesThePane ==
  typed => byPerson
====
