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
\* The page seals what it drew. An agent can revise its card after the person read it, so the
\* command the page sealed need not be the command the card now shows: that is what
\* `commandDifference` and `machineDifference` refuse, and it is why `Seal` here picks the sealed
\* command freely and `Revise` can move the card afterwards. Writing the mismatch into `Seal`
\* instead would leave both checks untested.
\*
\* The approval sentence is the one thing an agent may put into another session. `sendApprovals`
\* types it only for an owner's live answer (`caller.role !== 'owner'` returns early,
\* src/core/inbox.ts:2903), and `describePanes` fills the pane's agent and tab from herdr, so the
\* card shows a place the agent did not choose.
\*
\* Each constant prices one guard: `AgentApproves` a client that skips its own role check,
\* `ChecksCommand` and `ChecksMachine` the two comparisons, `SealsToBroker` the key the page
\* seals to, `KeepsPassword` a record that keeps the password instead of masking the output, and
\* `AgentTypes` an answer route that types an agent's sentence into a pane.
EXTENDS Naturals

CONSTANTS AgentApproves,   \* TRUE: an agent token can approve a privileged action
          ChecksCommand,   \* TRUE: the run refuses a command that differs from the card's
          ChecksMachine,   \* TRUE: and a machine that differs
          SealsToBroker,   \* TRUE: the page seals the password to the broker's key
          KeepsPassword,   \* TRUE: the record keeps the password, which the code masks away
          AgentTypes       \* TRUE: an agent's answer types its sentence into a pane

Commands == {"sudo systemctl restart nginx", "sudo rm -rf /"}
Machines == {"web1", "web2"}

VARIABLES
  cardCmd,       \* the command the card shows now
  cardMachine,   \* the machine it names now
  sealed,        \* the person's page sealed a password
  sealedCmd,     \* the command the page sealed, which need not be the card's
  sealedMachine, \* the machine the page sealed
  approver,      \* who approved: "none", "person" or "agent"
  password,      \* where the password is: "none", "broker", "agent" or "record"
  ran,           \* the command that ran, or "none"
  ranOn,         \* the machine it ran on, or "none"
  ranBy,         \* who approved the run, or "none"
  typed          \* who typed into a pane: "none", "person" or "agent"

vars == <<cardCmd, cardMachine, sealed, sealedCmd, sealedMachine, approver,
          password, ran, ranOn, ranBy, typed>>

Init == /\ cardCmd = "sudo systemctl restart nginx"
        /\ cardMachine = "web1"
        /\ sealed = FALSE
        /\ sealedCmd = "none"
        /\ sealedMachine = "none"
        /\ approver = "none"
        /\ password = "none"
        /\ ran = "none"
        /\ ranOn = "none"
        /\ ranBy = "none"
        /\ typed = "none"

\* The person reads the card and sends an answer. Their page seals what it drew, and a revision
\* that landed after the page drew it leaves the seal behind the card.
SealPerson == /\ ~sealed
              /\ \E c \in Commands, m \in Machines :
                   /\ sealedCmd' = c
                   /\ sealedMachine' = m
              /\ sealed' = TRUE
              /\ approver' = "person"
              /\ password' = (IF SealsToBroker THEN "broker" ELSE "agent")
              /\ UNCHANGED <<cardCmd, cardMachine, ran, ranOn, ranBy, typed>>

\* An agent token reaches the answer route with a command and a password it made up.
SealAgent == /\ AgentApproves
             /\ ~sealed
             /\ \E c \in Commands, m \in Machines :
                  /\ sealedCmd' = c
                  /\ sealedMachine' = m
             /\ sealed' = TRUE
             /\ approver' = "agent"
             /\ password' = (IF SealsToBroker THEN "broker" ELSE "agent")
             /\ UNCHANGED <<cardCmd, cardMachine, ran, ranOn, ranBy, typed>>

\* The agent revises its card after the person read it, and before the command runs. A revision
\* that lands after the run cannot change what already ran, so this model leaves it out.
Revise(c, m) == /\ sealed
                /\ ran = "none"
                /\ c \in Commands /\ m \in Machines
                /\ (c /= cardCmd \/ m /= cardMachine)
                /\ cardCmd' = c
                /\ cardMachine' = m
                /\ UNCHANGED <<sealed, sealedCmd, sealedMachine, approver, password, ran, ranOn, ranBy, typed>>

\* The broker opens the seal and runs, refusing a command or a machine the card does not name.
Run == /\ sealed
       /\ password /= "none"
       /\ ran = "none"
       /\ (ChecksCommand => sealedCmd = cardCmd)
       /\ (ChecksMachine => sealedMachine = cardMachine)
       /\ ran' = sealedCmd
       /\ ranOn' = sealedMachine
       /\ ranBy' = approver
       /\ password' = "none"
       /\ UNCHANGED <<cardCmd, cardMachine, sealed, sealedCmd, sealedMachine, approver, typed>>

\* A record that keeps the password beside the output, which the code masks away instead.
Keep == /\ KeepsPassword
        /\ password = "broker"
        /\ password' = "record"
        /\ UNCHANGED <<cardCmd, cardMachine, sealed, sealedCmd, sealedMachine, approver, ran, ranOn, ranBy, typed>>

\* The person turns an approval sentence on and sends the answer, and the inbox types it.
Type == /\ sealed
        /\ typed = "none"
        /\ approver /= "none"
        /\ (AgentTypes \/ approver = "person")
        /\ typed' = approver
        /\ UNCHANGED <<cardCmd, cardMachine, sealed, sealedCmd, sealedMachine, approver, password, ran, ranOn, ranBy>>

Next == SealPerson \/ SealAgent \/ \E c \in Commands, m \in Machines : Revise(c, m)
        \/ Run \/ Keep \/ Type
Spec == Init /\ [][Next]_vars

\* ---- Invariants ----

\* 9. Approval comes from the person: nothing ran that a person's answer did not carry.
ApprovalFromPerson ==
  ran /= "none" => ranBy = "person"

\* 9. The command that runs is the card's, on the machine the card names, however the card moved
\* between the person reading it and the run.
OneCommandOnOneMachine ==
  ran /= "none" => ran = cardCmd /\ ranOn = cardMachine

\* 9. The password goes to the broker and nowhere else. A record that kept it would put it in
\* every backup of the inbox, beside the output the person reads.
PasswordStaysWithTheBroker ==
  password /= "agent" /\ password /= "record"

\* 9. No agent path reaches a pane.
NoAgentReachesThePane ==
  typed /= "agent"
====
