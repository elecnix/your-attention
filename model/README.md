# A model of your-attention and Bellwether together

A person grants a secret in their inbox, and a Bellwether parent hands it to the agent that asked. That value is the one thing passing between the two systems. Both keep their own rules for it, and neither repository can check what the pair allows. This folder models both in one place.

Some breaches here are open defects in the code as it stands. One row depends on a placement your-attention doesn't have yet, and two are limits the Bellwether author accepts and documents. The table below says which is which.

Eight more specs cover the inbox's security surface: which token reaches which route, who may pair, what the PIN gates, what an invite buys, which budget a write may spend, what a code needs before it is computed, and who approves a password, and which send a record describes. Each names the claim it holds or breaks, and the calibration configuration that prices the guard it removes.

Layout and scope follow `bellwether/model`: a spec per subject, a configuration per invariant, `run-all.sh`, `check.sh` with a memory ceiling, and this file with every verdict and the trace behind it. It follows your-attention at `87b1df1`, where #228 and #234 have merged and the security specs were added, and Bellwether at `dcdff9b`, where the sealed relay of issue #209 (pull request #316) and the relay forward of issue #310 (pull request #314) have merged. Each row names the commit it was judged against.

The two `Answer` configurations that replay `8d1ee57` say so.

## Running it

```sh
npm install -g everystate                # or set EVERYSTATE to a local build
model/run-all.sh                         # every configuration, one verdict line each
model/check.sh -json -workers 2 -config model/Sealed-RevokeStopsNextRead.cfg model/Sealed.tla
```

`check.sh` comes from `bellwether/model`, unchanged, and the ceiling matters. The checker keeps every state it has seen in memory, so a configuration without a bound grows until the machine swaps: on 2026-11-27 an unbounded run reached 19.8 GB and the kernel killed it.

The wrapper stops the checker's whole process tree past `EVERYSTATE_MEMORY`, 4 GB by default. `-workers 2` keeps a loaded machine responsive. The five `Pair` configurations reach 4,764 distinct states, the `Pin` configurations 3,610, the `Otp` ones at most 127,720, the `SameName` ones that hold: four at 10,134 and the fifth at 17,506, and the shipped `HandOver` configuration 68,784, because a hand-over may land in any state and four agents give it more places to go. The `Claim` configurations reach 2,128 with the sweep that drops settled lines. A run that climbs far past the count in its own row has lost a guard rather than found a bigger problem. The largest `Otp` run holds about 43 MB at its peak, measured with `/usr/bin/time -l`, far under the ceiling. `EVERYSTATE` names the checker when `PATH` holds none. This machine keeps it at `~/.local/guards/everystate`.

`package.json` stays as it is. The model needs nothing from the package, and the package runs exactly as before.

## Specs

| Spec | Models | Invariants |
| --- | --- | --- |
| `Answer.tla` | the inbox handing an answer to the agent that posted the card, and the live index the flush reads | `NeverStranded`, `NoSilentDrop`, `NoStrangerGetsIt`, `NoHistoryScan`, `LiveIndexCarriesTheAnswer` |
| `Sealed.tla` | the sealed secret Bellwether carries from the inbox to a child, and the stored values of a sealed hosted inbox with its key | `OnlyGranteeHolds`, `RecordCarriesNoValue`, `ExpiryTakesNoGrant`, `DeclineReachesChild`, `ValueOutOfTranscript`, `RevokeStopsRead`, `RevokeStopsNextRead`, `ExpiryEndsAvailability`, `StoreHoldsNoPlain`, `KeyNeverStored`, `KeyGoneMeansPlainGone`, `MemoryAgreesWithStorage`, `AnswerOnlyStored`, `OpenOpensNoRow`, `TellOncePerLock` |
| `SecretGrant.tla` | the record of a granted secret, from its grant to a revoke, a forget, a deadline and a hand-on | `ValueOnlyAgent`, `ValueOnlyGrantee`, `RevokedStopsRead`, `ExpiredNoHandOn`, `DeadHasNoCiphertext`, `WrongAgentNoValue`, `PlaintextNeverStored` |
| `SameName.tla` | one variable name, two cards that asked for it, and the one slot a command's environment gives that name | `WaitingCardHidesTheName`, `OlderAnswerTakesNoNameBack`, `OlderDecisionLeavesNewer`, `UnreadableLeavesNoOlder`, `OlderAnswerCannotReArm` |
| `Free.tla` | one parent freeing one child | `FreeEndsEvents`, `FreeEndsReports`, `FreeEndsActs`, `FreeEndsReading` |
| `Report.tla` | a report from a child whose parent's record marks it exited | `CollectedOrRefused`, `NeverSilent`, `NoReportTwice` |
| `Token.tla` | which role reaches which route, and what a webhook or hook is handed | `NoRoleEscalation`, `AgentNeverActsAsOwner`, `SealedNeverForwarded`, `OnlyOwnCards` |
| `Pair.tla` | a pairing request, the person's approval, and the one collect | `UnapprovedReadsNothing`, `ApprovedReadsOnce`, `ExpiryEndsTheRequest`, `OwnInboxOnly`, `CodeProvesClient` |
| `Pin.tla` | a gated browser tab, its unlock token, the guess count, and the passkey beside the PIN | `LockedPageReadsNoCard`, `LockedPageAnswersNothing`, `LockedPageReadsNoFile`, `GuessesBounded`, `NoSecondUnlockWithOneChallenge`, `WrongOriginOpensNothing`, `LockedTabEnrolsNothing` |
| `Invite.tla` | a hosted invite code and the address it hands out | `SpendsOnce`, `ExpiresAtAll`, `OnlyItsOwnInbox` |
| `Budget.tla` | the storage budget, the file budget and the day's downloads | `WriteBudgetNotExceeded`, `RefusedWriteLeavesNothing`, `RefusedReadSpendsNothing` |
| `FileDeletes.tla` | the files that a purge, a sweep, a reset or a post deletes, the list of them, and a stop at any step | `NoFileForgotten`, `NoListedFileDeleted` |
| `Otp.tla` | the one-time code, from enrollment to a code in an agent's hand, in both deployments | `NoCodeWithoutApproval`, `OneCodePerApproval`, `NoCodeToUnauthorizedAgent`, `NoCodeAfterEnd`, `ApprovalBindsTheKey`, `HostedHoldsNoPlaintext` |
| `Approve.tla` | a privileged action, its password and its pane | `ApprovalFromPerson`, `OneCommandOnOneMachine`, `RunsTheVersionRead`, `PasswordStaysWithTheBroker`, `NoAgentReachesThePane` |
| `Claim.tla` | one approval sentence on its way to a pane, the carrier's journal and the record of what became of it | `SentWasTyped`, `OneSendPerSentence`, `UntypedWasNot`, `NoStuckClaim`, `NoTypeAgainAfterPatch` |
| `Deliver.tla` | one signed approval sent to a carrier on another machine, the carrier's journal, and the agent's answer, which waits for the outcome |
| `HandOver.tla` | a card that changes hands, by a retirement the watcher plans or by the person handing it over in any state | `AnswerGoesWhereItWasSent`, `HolderIsWhatTheMovesSay`, `MoveReadOnlyByItsHolder`, `NoSilentLoss`, `ChainFromHolder`, `NoAnswerLeftBehind` |
| `Hook.tla` | an answer webhook call still running while the card changes hands | `ReadOnlyByItsHolder`, `OneCallPerWebhook`, `HolderHasItsCall` |
| `Triage.tla` | the `card.created` hook checking a revision of a card the person already had, and what the person does to it meanwhile: answer it, or dismiss it | `AnsweredStaysWithThePerson`, `AnswerHearsTheFinding`, `DismissalStaysSilent` |
| `Start.tla` | a start request from the person's act to the spawner's step, across a socket that drops | `OneKeyOneSession`, `LeavesOutboxOnlyAfterFrame` |
| `Resume.tla` | the requests a card makes over time: the answer route's step 3, the command, the `resume` setting, the alarm's bounds and the session that connects | `OnlyThePersonStarts`, `OneOpenRequest`, `OneCopy`, `AnswerOnce`, `NoMissWhileConnected` |
| `Return.tla` | triage returns stored on the card, the connections that open after them, and the acknowledgments that clear them | `ReturnReachesTheAgent`, `ReadOnlyItsReturn`, `EveryReturnAccounted` |
| `Guidance.tla` | an approved guidance update queued for an agent, carried by the agent's next message, and the acknowledgment that ends the queue | `AckedNeverPastSent` |
| `GuidanceHello.tla` | approvals that wake and approvals that don't, and an agent that drops and reads the version in its next `hello` | `NoUnaskedTurn` |
| `Series.tla` | a recurring job's runs sharing a series, the card one run leaves behind, the next run that takes it, and the owner clearing an answer nobody will read | `NoStrangerTakes`, `NeverFromLive`, `ClearedIsFinal`, `AnswerStaysInTheSeries` |
| `Outbox.tla` | a message the person sent that no session acknowledged, the next run that takes it, and the owner who handles or forwards it | `NoStrangerTakes`, `ClosedNeverDelivered`, `OneCopy` |

`Answer.tla` covers one inbox, with the token that wrote each card and the connections a session keeps, and it models the lookup `flush` performs. `Sealed.tla` is the only spec where both systems appear at once, with the source, the answer, the parent's session, the ledger, the child's adapter and its file. Constants choose the placement and the failure to explore.

`Free.tla` and `Report.tla` each model one pair of Bellwether machines.

`SecretGrant.tla` follows the record the inbox keeps beside the card: who may read the value, what a revoke or a deadline does, and what a source may seal again for a live session. It is the record #154 adds, and it follows this branch rather than `21f2b76`.

`HandOver.tla` follows a card through both ways it changes hands: the move a retirement report plans, and the hand-over the person makes, which works in every state. It states when the notice of a move is read, when an agent that lost the card may stop waiting for an answer, and that a plan made before a hand-over does not land on the card the person moved since. Issue #338 adds the hand-over, and the spec was written with it. A copy the person forwards (#408) writes one sent card and touches neither the card nor its answer, so it adds no transition to interleave and changes no count here. Since #594 both take the answer the person filled in. A forward saves it through the answer route before it writes the copy, which is the `Answer` action followed by no transition. A hand-over moves the card and stores the answer inside one call of `answer`, with no `await` between the two writes, and `HandOverWithAnswer` models it. The rows of this spec speak for the pull request that closes #594.

`Triage.tla` follows the hook's decision on a revision of a card the person already had. The card stays with them while the hook checks it, the person can answer or dismiss it meanwhile, and a return then has to leave the card as the person left it: answered with the finding as advice, or dismissed and silent. Issue #414 holds the defect, and the spec came with the fix.

`Series.tla` follows one card of a series through the runs of its job (issue #625). A run posts it and stops, the next run's stream takes it once the first run has been gone an hour, and the owner may instead clear an answer no session will read. It states that the card stays with its own credential, never leaves a run that still listens, and goes nowhere once cleared. The move is `writeMove` inside `connect`, with no `await` between the read of the card and the write, so one action models it. The rows of this spec speak for the pull request that adds the series, the first of #625.

`Outbox.tla` follows a message the person sent to an agent through the owner's outbox (issue #625). A message has no credential of its own, so the next run of its target's series takes it only under the credential on the gone run's presence row. The owner may close it instead, by handling it or forwarding it, and a closed message goes to no connection again. A forward reads the entry, writes the copy and closes the entry in one change, because the copy carries no images and so needs no `await`. The rows of this spec speak for the second pull request of #625.

`SameName.tla` follows the other half of the same secret: the store a session keeps in its own process, which holds one value per variable name. Two cards ask for one name, each for a different secret, and the store writes the card that gave the value beside it, so a command that reads the name does not get an answer another card brought. It follows `ebfa9b6`, where the session also remembers the newest card whose answer decided a name.

## Verdicts

The reading column uses three answers. **Holds in the code** means the shipped code keeps the invariant. **The code breaches it** means a reachable state of the shipped code breaks it. **The model cannot decide** means the verdict turns on a scenario the code's contract leaves open, and a person has to settle it.

| Invariant | Spec | Model | Reading |
| --- | --- | --- | --- |
| `NeverStranded` | Answer | **Breaks**, 5 states | **Holds in the code** since `21f2b76` (#228): `tokenCarries` routes an owner-written card by agent id. `Answer-NeverStranded` replays `8d1ee57`, where the answer waited under the owner token. |
| `NoSilentDrop` | Answer | **Breaks**, 10 states | **Holds in the code** since `21f2b76`: `undeliveredBecause` and `noteUndelivered` put the reason on the answer. `AnswerSilence-NoSilentDrop` replays the route before it. |
| `NoStrangerGetsIt` | Answer | **Holds**, 84 states | **Holds in the code** at `21f2b76`: `tokenCarries` keeps a second client of the same agent name out of an agent-written card's answer. |
| `NoHistoryScan` | Answer | **Holds**, 98 states | **Holds in the code** since #327: `src/core/live.ts` keeps one `live` row per answer its agent has not acknowledged, so `flush` reads the answers that wait, never the ones already taken. `AnswerNoIndex-NoHistoryScan` breaks in 18 states as the scan before it did, and `AnswerSkipsOne-NoHistoryScan` breaks in 4. |
| `AnswerGoesWhereItWasSent` | HandOver | **Holds**, 68,784 states | **Holds in the code.** A hand-over appends the agent it went to to `reassignedFrom` and points the card there, and a retirement adds its ancestor, so each agent that receives the answer is one the person answered or one the card moved to since. A hand-over with an answer writes the move before the answer in the same turn, so only the agent picked may take it. `HandOverTwoWrites-AnswerGoesWhereItWasSent` breaks in 39 states when the answer is stored first and the card moves later. |
| `HolderIsWhatTheMovesSay` | HandOver | **Holds**, 68,784 states | **Holds in the code.** Only `moveCard` writes a card's agent, and `postCard` keeps `reassignedFrom` through a revision. `HandOverRepost-HolderIsWhatTheMovesSay` breaks in 31 states when a repost from the agent that lost the card writes itself back. |
| `MoveReadOnlyByItsHolder` | HandOver | **Holds**, 68,784 states | **Holds in the code.** `sendReassignments` records `noticeSentAt` and `ackNotice` marks `noticeReadAt` only for the move at the card's newest `at`, so a retry of an earlier acknowledgment changes nothing. `HandOverLateAck-MoveReadOnlyByItsHolder` breaks in 961 states without that check. |
| `NoSilentLoss` | HandOver | **Holds**, 68,784 states | **Holds in the code.** Each hand-over keeps its own `leftSentAt` and `leftReadAt`, and `sendDepartures` sends each pending one on the agent's next connection, so a card that moves twice leaves no agent waiting. `HandOverOneDeparture-NoSilentLoss` breaks in 31 states when one slot holds the newest departure. |
| `ChainFromHolder` | HandOver | **Holds**, 68,784 states | **Holds in the code.** The watcher plans a move for the agent it read the card from and passes it as `from`, which `reassign` checks against the card's agent before it writes. `HandOverUnplanned-ChainFromHolder` breaks in 704 states when a plan lands on a card the person handed over meanwhile. |
| `NoAnswerLeftBehind` | HandOver | **Holds**, 68,784 states | **Holds in the code.** A hand-over clears the answer's delivered time, read time, forced time, delivery reason, late mark and hold, and the flush then sends it to the agent that took the card. `HandOverStaleAnswer-NoAnswerLeftBehind` breaks in 89 states when the hand-over leaves the delivery the earlier holder earned. |
| `ReadOnlyByItsHolder` | Hook | **Holds**, 50 states | **Holds in the code** at `af1e973d` plus the change for #731: `called` reads who holds the card before it records a result, so a late 2xx from the agent that lost the card leaves the answer unread. `HookAnyHolder-ReadOnlyByItsHolder` breaks in 14 states without that check, as the code did. |
| `OneCallPerWebhook` | Hook | **Holds**, 50 states | **Holds in the code** at the same commit: `queueAnswer` keeps an entry whose call still runs, so a card that comes back to an agent counts that call. `HookReplaces-OneCallPerWebhook` breaks in 26 states when a move writes a fresh entry over it. |
| `HolderHasItsCall` | Hook | **Holds**, 50 states | **Holds in the code** at the same commit: a move queues the unread answer for the new holder's webhook. The call waits while an approval of the answer waits for its machine, which `HeldUntilOutcome` covers. The model leaves out what else can drop a call, such as the end of retries after 24 hours and a card under a credential the webhook does not have. `HookNoQueue-HolderHasItsCall` breaks in 4 states without it, as the code did. |
| `ReturnReachesTheAgent` | Return | **Holds**, 41 states | **Holds in the code** since #433: `sendBack` writes the notice with the close, and `connectStream` calls `sendReturns`, so a session that was away hears the verdict on its next connection. `ReturnUnkept-ReturnReachesTheAgent` breaks in 4 states, which is the old `tellAgent` sending to one instant's connections. |
| `ReadOnlyItsReturn` | Return | **Holds**, 41 states | **Holds in the code.** `ackReturn` marks read only the notice that `at` names, so a late acknowledgment of an earlier return clears nothing. `ReturnStaleAck-ReadOnlyItsReturn` breaks in 14 states without that check. |
| `EveryReturnAccounted` | Return | **Holds**, 41 states | **Holds in the code.** `keptReturns` appends a return, so every verdict the card was sent is either waiting for its session or acknowledged by it, and a card the person hands over and returns again keeps the first session's notice beside the second one's. `ReturnReplaced-EveryReturnAccounted` breaks in 5 states when one slot holds the newest notice. |
| `AckedNeverPastSent` | Guidance | **Holds**, 30 states | **Holds in the code** at `1fc450a` plus the change that adds the queue: `guidanceCarried` ends a picked agent's queue only for a message that `bundle` recorded as a carrier of the version, and an approval starts the record over, so a late acknowledgment of an older carrier clears nothing. `GuidanceAny-AckedNeverPastSent` breaks in 3 states when any acknowledgment ends the queue. |
| `NoUnaskedTurn` | GuidanceHello | **Holds**, 44 states | **Holds in the code** at `9e5d3a0a` plus the change that keeps the waking approval's version: `guidanceHello` puts in `guidance` only a version whose approval asked to wake that agent, so an inbox restart starts no other turn. `GuidanceHelloNewest-NoUnaskedTurn` breaks in 4 states when the hello names the newest version, as it did through 0.2.12. |
| `LiveIndexCarriesTheAnswer` | Answer | **Holds**, 420 states | **Holds in the code** since #327: the reach, the why line, the isolation and the live index hold together, on the shipped route with two clients of one agent. |
| `OnlyGranteeHolds` | Sealed | **Breaks**, 17 states | **The model cannot decide.** It depends on the `recipient` placement your-attention lacks. With it, 464 states hold. |
| `RecordCarriesNoValue` | Sealed | **Holds**, 26 states | **Holds in the code.** `secret_seal` refuses a plain value. A daemon without that refusal puts it in the record within 23 states. |
| `ExpiryTakesNoGrant` | Sealed | **Holds**, 464 states | **Holds in the code.** A request past `expiresAt` takes no grant (`secrets.ts`). |
| `DeclineReachesChild` | Sealed | **Breaks**, 9 states | **The code breaches it**, which its docs name as intended. The daemon pushes a decline once and never replays it, so the request expires. |
| `ValueOutOfTranscript` | Sealed | **Breaks**, 49 states | **The code breaches it**, which its docs name as intended. Bellwether does not mask command output, so a command that prints the file puts the value in the child's conversation. |
| `RevokeStopsRead` | Sealed | **Breaks**, 85 states | **The code breaches it** where the relay is down: `secret_revoke` discards its failure, and the file waits for its ceiling. With the relay up the window is one parent turn, which no inbox can close. |
| `RevokeStopsNextRead` | Sealed | **Breaks**, 90 states | **The code breaches it** as merged. The adapter writes a grant already in its hand after the revoke ran. |
| `ExpiryEndsAvailability` | Sealed | **Breaks**, 141 states | **The code breaches it**, narrowly. The ceiling is a timer in a process. A restarted adapter deletes the file, and one that never returns leaves it. |
| `StoreHoldsNoPlain` | Sealed | **Holds**, 6,032 states | **Holds in the code** at `3495a85` (#511): `SealedStorage.seal` stores each row sealed and deletes its plain copy in one turn, and every later write reaches storage only through `put`, which seals it in the same call. `SealedPlainWrite-StoreHoldsNoPlain` breaks in 31 states when a write lands as it came. |
| `KeyNeverStored` | Sealed | **Holds**, 6,032 states | **Holds in the code** at `3495a85`: the `seal` table keeps an HMAC check of K, never K. `SealedKeyStored-KeyNeverStored` breaks in 14 states when K is written beside its check. |
| `KeyGoneMeansPlainGone` | Sealed | **Holds**, 6,032 states | **Holds in the code** at `3495a85`: the derived keys and the opened rows live in the object's memory, which an eviction drops, and `lock` drops them too. A woken object starts locked with none. |
| `MemoryAgreesWithStorage` | Sealed | **Holds**, 6,032 states | **Holds in the code** at `3495a85`: `put` writes to storage before it changes memory, so a write that fails leaves both as they were. `SealedKeepOnFail-MemoryAgreesWithStorage` breaks in 32 states when memory changes first. |
| `AnswerOnlyStored` | Sealed | **Holds**, 6,032 states | **Holds in the code** at `3495a85`: `put` stores the ciphertext inside the synchronous call, so the platform's output gate holds each response and frame until it is stored. `SealedAnswerEarly-AnswerOnlyStored` breaks in 64 states when the answer goes before the store. |
| `OpenOpensNoRow` | Sealed | **Holds**, 6,032 states | **Holds in the code** at `3495a85`: `SealedStorage.open` derives the keys and compares the check, and each row opens when a request reads it. A test counts the rows an open opens: none with 50 cards and nothing due. `SealedOpenAll-OpenOpensNoRow` breaks in 105 states when the open reads every row, as the first version of this pull request did. |
| `TellOncePerLock` | Sealed | **Holds**, 6,032 states | **Holds in the code** at `3495a85`: `tellLocked` sends the locked frame only while the `seal` table has no `told` marker, and the open deletes the marker. `SealedTellAgain-TellOncePerLock` breaks in 170 states when each alarm run sends it. |
| `FreeEndsEvents` | Free | **Holds**, 16 states | **Holds in the code.** `forget` drops the watcher's state and every unread event. |
| `FreeEndsReports` | Free | **Holds**, 16 states | **Holds in the code.** The child left the registry, so the daemon refuses the report. |
| `FreeEndsActs` | Free | **Holds**, 16 states | **The model cannot decide.** The parent's own tool refuses; the wire behind it doesn't check, and a process of the same user can ask. |
| `FreeEndsReading` | Free | **Holds**, 16 states | **The model cannot decide**, through `relay-read`, which asks for no record at all. |
| `CollectedOrRefused` | Report | **Holds**, 15 states | **The code breaches it** on a machine with no other link. With a link, #314 collects the report. |
| `NeverSilent` | Report | **Holds**, 15 states | **Holds in the code.** `bellwether doctor` names each parent whose reports wait. |
| `NoReportTwice` | Report | **Holds**, 15 states | **Holds in the code.** The receiving daemon keeps the receipt, so it drops a second copy. |
| `AnsweredStaysWithThePerson` | Triage | **Holds**, 6 states | **Holds in the code** since #415: `hookVerdict` turns a return into advice when the person answered during the re-check, as `returnCard` refuses the same case. `TriageUnguarded-AnsweredStaysWithThePerson` breaks in 5 states when the return closes the card. |
| `AnswerHearsTheFinding` | Triage | **Holds**, 6 states | **Holds in the code** since #415: the agent hears the finding as advice while the answer stands. `TriageUnguarded-AnswerHearsTheFinding` breaks in 5 states, because a returned card carries no advice. |
| `DismissalStaysSilent` | Triage | **Holds**, 6 states | **Holds in the code** since #415: a verdict that arrives after the card closed returns the card and writes nothing, as `returnCard` refuses the same case, so a dismissal keeps its close and tells its agent nothing. `TriageNoCloseGuard-DismissalStaysSilent` breaks in 6 states when the return lands on the dismissed card. |
| `NoStrangerTakes` | Series | **Holds**, 198 states | **Holds in the code.** `takeSeries` moves a card only when its `token` is the connecting caller's, so a session of another credential that names the series takes nothing. `SeriesStranger-NoStrangerTakes` breaks in 40 states without that check. |
| `NeverFromLive` | Series | **Holds**, 198 states | **Holds in the code.** `takeSeries` asks `streamless` and `noSessionComing`, through `answerHeld` or `orphaned`, before it moves a card, so a run that listens, or left less than an hour ago, keeps its cards. `SeriesEager-NeverFromLive` breaks in 5 states without them. |
| `ClearedIsFinal` | Series | **Holds**, 198 states | **Holds in the code.** `archive` with `held` closes the card as `cleared` before it archives it, and `takeSeries` and `flush` skip a closed card. `SeriesHideOnly-ClearedIsFinal` breaks in 78 states when clearing only archives. |
| `AnswerStaysInTheSeries` | Series | **Holds**, 198 states | **Holds in the code.** A move gives the card the new run's credential, and the answer then goes to that run's stream alone. |
| `NoStrangerTakes` | Outbox | **Holds**, 480 states | **Holds in the code.** `takeSeries` moves a message only when the gone run's presence row names the series and the connecting caller's token. `OutboxStranger-NoStrangerTakes` breaks in 72 states without the token check. |
| `ClosedNeverDelivered` | Outbox | **Holds**, 480 states | **Holds in the code.** `waitingSent` returns false for a message with `closed`, so `deliverSent` skips it. `OutboxNoStop-ClosedNeverDelivered` breaks in 15 states without that line. |
| `OneCopy` | Outbox | **Holds**, 480 states | **Holds in the code.** `outboxForward` has no `await`: `putSentCard` writes the copy and `closeAs` or `closeMessage` closes the entry in the same change. `OutboxSplitForward-OneCopy` breaks in 184 states when the forward awaits between its lookup and its copy, as it did before this change. |

| `NoRoleEscalation` |Token| **Holds**, 1,536 states | **Holds in the code.** Every route an actor reached named its role: the handler tests the page's routes, and the `Inbox` method tests the rest, so a second caller of the method cannot slip past a guard only the handler had. |
| `AgentNeverActsAsOwner` |Token| **Holds**, 1,536 states | **Holds in the code.** No owner-only route was reachable by an agent token. `TokenMintUnguarded-AgentNeverActsAsOwner` breaks in 10 states with the role test removed from `createSignInCode`. |
| `SealedNeverForwarded` |Token| **Holds**, 1,536 states | **Holds in the code.** The answer webhook and the `answer.saved` hook are handed `withoutSealed` (`inbox.ts:1230`). `TokenRaw-SealedNeverForwarded` breaks in 57 states when a payload carries the answer as stored. |
| `OnlyOwnCards` |Token| **Holds**, 1,536 states | **Holds in the code.** A subscriber hears the answers to cards its own token wrote. |
| `UnapprovedReadsNothing` |Pair| **Holds**, 4,764 states | **Holds in the code.** Only `resolvePairing` on the person's approve mints a token, and it marks the request approved before the `await`. `PairMintsOnAsk-UnapprovedReadsNothing` breaks in 2 states when a request mints on the ask. |
| `ApprovedReadsOnce` |Pair| **Holds**, 4,764 states | **Holds in the code.** `collectPairing` returns the secret and writes the request back without it in one synchronous step. `PairNoStrip-ApprovedReadsOnce` breaks in 76 states without that strip. |
| `ExpiryEndsTheRequest` |Pair| **Holds**, 4,764 states | **Holds in the code**, through `sweep` and the alarm `nextDeadline` arms, not through `collectPairing`, which reads no clock. `PairNoSweep-ExpiryEndsTheRequest` breaks in 230 states with the sweep off. |
| `OwnInboxOnly` |Pair| **Holds**, 4,764 states | **Holds in the code.** Each inbox holds the SHA-256 of its own tokens. `PairShared-OwnInboxOnly` breaks in 80 states with one table for every inbox. |
| `CodeProvesClient` |Pair| **Breaks**, 25 states | **The model cannot decide.** The inbox never asks for the code; the person's comparison is the whole check, and the pairing id is the secret. Safe while the id stays with the client that asked, and nothing says it must. |
| `LockedPageReadsNoCard` |Pin| **Holds**, 3,610 states | **Holds in the code.** A gated caller without a live unlock token gets 423 on every route but the PIN routes and the attachments, and a passkey that opens the tab returns the same unlock token. |
| `LockedPageAnswersNothing` |Pin| **Holds**, 3,610 states | **Holds in the code.** `POST /v1/cards/<id>/answer` calls `owner()`, and the gate runs before it. |
| `LockedPageReadsNoFile` |Pin| **Breaks**, 6 states | **The code breaches it**, by design: SPEC.md names `GET /v1/attachments/<id>` as the exception, because an `<img>` cannot send a header. `PinShut-LockedPageReadsNoFile` holds in 3,553 states with the route gated. |
| `GuessesBounded` |Pin| **Holds**, 3,610 states | **Holds in the code.** `check` writes the next count with no `await` before the hash, so tries sent at once all count. `PinLateCount-GuessesBounded` breaks in 46 states when the count is written only on a failed verify. A passkey step leaves the count alone, so opening a tab with one neither spends a try nor lifts a lockout. |
| `NoSecondUnlockWithOneChallenge` |Pin| **Holds**, 3,610 states | **Holds in the code** at `813d55f`. `passkeys.unlock` removes the challenge from storage before any await, so a captured assertion opens no second tab. `PinPasskeyOnceOff-NoSecondUnlockWithOneChallenge` breaks in 360 states when the challenge is kept. |
| `WrongOriginOpensNothing` |Pin| **Holds**, 3,002 states | **Holds in the code** at `813d55f`. `clientData.origin`, which is inside the signed bytes, must equal the request's Origin, so a page that copies the inbox collects nothing. `PinPasskeyOriginOff-WrongOriginOpensNothing` breaks in 189 states with the check removed. |
| `LockedTabEnrolsNothing` |Pin| **Holds**, 3,610 states | **Holds in the code** at `813d55f`. `POST /v1/passkeys/options` answers 423 to a locked tab, and to an unlocked one only with the key of the PIN it knows. `PinPasskeyEnrolOff-LockedTabEnrolsNothing` breaks in 8 states when a locked tab may enrol. |
| `SpendsOnce` |Invite| **Holds**, 164 states | **Holds in the code.** The registry's `get` and `put` queue behind each other in the Durable Object. |
| `ExpiresAtAll` |Invite| **Breaks**, 14 states | **The code breaches it.** Nothing gives a code a life: no `expirationTtl` on the KV entry, and no clock in the registry. `InviteExpiring-ExpiresAtAll` holds in 84 states with one. |
| `OnlyItsOwnInbox` |Invite| **Holds**, 164 states | **Holds in the code.** The address is the inbox id and an HMAC over it, which the Worker checks before any lookup. `InviteLoose-OnlyItsOwnInbox` breaks in 11 states with an address that is only the id. |
| `WriteBudgetNotExceeded` |Budget| **Breaks**, 6 states | **The code breaches it** for the storage budget: `storageFull` answers at the door, and the row commits after `describePanes`, `checkCard` and `blobs.put`. `BudgetReserve-WriteBudgetNotExceeded` holds in 30 states with the reservation the file budget already makes. |
| `RefusedWriteLeavesNothing` |Budget| **Breaks**, 6 states | **Holds in the code.** The file budget refunds its reservation when a put fails (`Uploads.save`). |
| `RefusedReadSpendsNothing` |Budget| **Breaks**, 5 states | **The code breaches it.** The day's download counter is charged before the blob is read, so a 410 for a file the lifecycle rule deleted still spends. `BudgetRefund-RefusedReadSpendsNothing` holds in 36 states with the charge given back. |
| `NoFileForgotten` |FileDeletes| **Holds**, 2,447 states | **Holds in the code** at `40615dcf`. Each file is on the list before its record goes or stops listing it, or in the same step when a purge makes room, and leaves the list only once its delete worked. `FileDeletesOldList-NoFileForgotten` breaks in 231 states, with the purge that wrote its own failures over the list. There, a post's failed delete of one file drops another file from the list. `FileDeletesRecordsFirst-NoFileForgotten` breaks in 28, with the code that listed a file only once its delete had failed. The model leaves out the cap of 1,000 files, a stop during an upload or a refund, and every new file. |
| `NoListedFileDeleted` |FileDeletes| **Holds**, 2,447 states | **Holds in the code** at `40615dcf`. Before a purge deletes the files on the list, it takes off each one that a record still lists, with no `await` between the two. `FileDeletesUnchecked-NoListedFileDeleted` breaks in 429 states, with a purge that deletes the whole list: a change lists a card's file and then keeps the card, and the purge deletes that file. The model leaves out a locked inbox, which can't read a sent card. Only a sweep or a reset lists the image of one, to delete that record too. |
| `NoCodeWithoutApproval` |Otp| **Breaks**, 13 states | At `50209cc`: **The code breaches it in your own inbox**, and in a hosted one whose owner paired the machine that runs the agent. An agent that runs as the inbox's user reads `otp-keys.json` and computes any code itself; one holding `owner-token` or `owner.json` approves its own card. `OtpHostedBrowser-NoCodeWithoutApproval` holds in 14,976 states, where no owner credential is on the machine. |
| `OneCodePerApproval` |Otp| **Holds**, 14,976 states | At `50209cc`: **Holds in the code.** `issuedAt` refuses a second redemption, `claimedTickets` covers the window inside one call, and `redeemLive` reads `issuedAt` again after each await. `OtpNoClaim-OneCodePerApproval` breaks in 4,109 states and `OtpNoOnce-OneCodePerApproval` in 3,776. |
| `NoCodeToUnauthorizedAgent` |Otp| **Breaks**, 14 states | At `50209cc`: **The code breaches it.** The allowlist stores the agent id the card carries, and `postCard` takes that id from the request, so a session sharing the machine's agent token claims an allowed id and receives the code sealed to its own key. SPEC.md gives the approval as the guard, which leaves this as a limit rather than a defect. |
| `NoCodeAfterEnd` |Otp| **Holds**, 14,976 states | At `50209cc`: **Holds in the code** since #302: `redeemLive` reads the ticket and the key record after each await, so a dismissal, a removal or an allowlist change inside the window answers 410, 409 or 403 and no code leaves. `OtpNoRecheck-NoCodeAfterEnd` breaks in 1,849 states as the build before #302 did. |
| `ApprovalBindsTheKey` |Otp| **Holds**, 14,976 states | At `50209cc`: **Holds in the code** for the released clients, which send the version they showed, and `decideOtp` refuses another. `OtpNoVersion-ApprovalBindsTheKey` breaks in 3,361 states for an answer without a version, after a patch to another key. At `53c7b33` with the version requirement, that answer gets 400 from any client, so the guard no longer rests on the client. |
| `HostedHoldsNoPlaintext` |Otp| **Holds**, 14,976 states | At `50209cc`: **Holds in the code** since #307. Each key reaches the Durable Object as a wrap the person's device made, and the object's own code cannot open it, so a dump plus the Worker's environment computes nothing. `OtpWorkerWrap-HostedHoldsNoPlaintext` breaks in 3 states as the build before #307, where `OTP_KEY_SECRET` opened every key. |
| `ApprovalFromPerson` |Approve| **Holds**, 75 states | **Holds in the code.** The answer route calls `owner()`, and `openPrivileged` runs only inside it. `ApproveAgent-ApprovalFromPerson` breaks in 32 states without that call. |
| `OneCommandOnOneMachine` |Approve| **Holds**, 75 states | **Holds in the code.** `commandDifference` and `machineDifference` refuse the run on the first differing character. `ApproveNoCheck-OneCommandOnOneMachine` breaks in 13 states without them. |
| `RunsTheVersionRead` |Approve| **Holds**, 75 states | On `53c7b33` with `refuseStale` added, it **holds in the code**. `refuseStale` refuses an answer whose version the card has left, before the broker opens anything and again before the run. `ApproveNoVersion-RunsTheVersionRead` breaks in 28 states without it. In that trace the agent revises only the words around the command, and the run takes the password sealed for the older words. `53c7b33` itself behaves that way. |
| `PasswordStaysWithTheBroker` |Approve| **Holds**, 75 states | **Holds in the code.** The page seals to the key `GET /v1/privileged/key` answers, and `openPrivileged` deletes the field from `values` before it runs anything. `ApproveAgentKey-PasswordStaysWithTheBroker` breaks in 2 states when the page seals to the key on the card. |
| `NoAgentReachesThePane` |Approve| **Holds**, 75 states | **Holds in the code.** `sendApprovals` returns early unless the answer came from an owner. |
| `SentWasTyped` |Claim| **Holds**, 15,844 states | At `940471d`: **Holds in the code.** Each claim has a random id, and `approvals.decide` writes an outcome only where that id still is. The sweep drops only the line of a settled claim, so a send still writing onto its claim keeps its line. `ClaimBlind-SentWasTyped` breaks when a send writes onto whichever claim it finds, as #589 reports. |
| `OneSendPerSentence` |Claim| **Holds**, 15,844 states | At `940471d`: **Holds in the code.** An answer starts no send while the record says the sentence is typed or on its way. `ClaimBlind-OneSendPerSentence` breaks after an earlier send marks the later claim refused. |
| `UntypedWasNot` |Claim| **Holds**, 15,844 states | At `940471d`: **Holds in the code.** The carrier writes `started` in its journal before it types, and `approvals.recover` reads it after a restart, so a claim it calls never typed reached no pane. The sweep that runs after recovery drops a line only once no answer holds that id as `sendingAt`, and an id it still holds keeps its line, so every line a restart asks about is still there. `ClaimNoJournal-UntypedWasNot` breaks when the restart does not ask the journal, and `ClaimPruneUnsettled-UntypedWasNot` breaks in 126 states when the sweep drops a line the record still says is on its way, as an age rule alone does. |
| `NoTypeAgainAfterPatch` |Claim| **Holds**, 15,844 states | At `ca9c5fb` with `restampApprovals` added: **Holds in the code.** A patch of the pull requests alone moves the card's version and leaves its approvals as they were, so `patchCard` carries each sent or sending result to the new version, and the next answer finds the sentence typed. A revision that posts the card again still asks again, which `approvals.test.ts` checks. `ClaimNoRestamp-NoTypeAgainAfterPatch` breaks in 544 states: the answer after the patch types the same sentence a second time. |
| `NoStuckClaim` |Claim| **Holds**, 15,844 states | At `940471d`: **Holds in the code.** `recoverActs` settles each unfinished claim before the server reads a request, and `serve` runs the carrier's sweep after it. |
| `HeldUntilOutcome` | Deliver | **Holds**, 44 states | At `9a77026`: **Holds in the code.** `flush` and `deliverAnswers` skip an answer while `awaitsMachine` finds a pending approval, so the agent and the answer webhook read one answer with its final line. The call that a move queues for a new holder goes through the same check. `DeliverNoHold-HeldUntilOutcome` breaks in 7 states when the agent reads the answer at once. |
| `NeverReopened` | Deliver | **Holds**, 44 states | At `9a77026`: **Holds in the code.** `Deliveries.report` ignores a report for a record the sweep dropped, so an answer the agent has read keeps its outcome. `DeliverNoHold-NeverReopened` breaks in 21 states. |
| `SentWasTyped` | Deliver | **Holds**, 44 states | At `9a77026`: **Holds in the code.** Only a carrier's `type-sent` report writes `sent`, and a carrier writes it after the pane took the sentence. |
| `OneTyping` | Deliver | **Holds**, 44 states | At `9a77026`: **Holds in the code.** `deliverer` reads its journal before it opens the payload, so a frame the inbox sends again at a hello types nothing. `DeliverNoJournal-OneTyping` breaks in 18 states for a carrier that types each frame it receives. |
| `ExpiredWasNot` | Deliver | **Holds**, 44 states | At `9a77026`: **Holds in the code.** `sweep` settles a record that reached a socket as `uncertain` and only one that never did as `expired`. `DeliverExpired-ExpiredWasNot` breaks in 26 states when a typed sentence settles `expired`. |
| `PaneGotTheRecord` | Deliver | **Holds**, 44 states | At `eaf1d8a`: **Holds in the code.** `Deliveries.refuse` computes the digest from what the answer records and refuses another one, and `openApproval` refuses a payload whose bytes have another digest than the frame states. `DeliverNoBind-PaneGotTheRecord` breaks in 23 states when both take any signed text, as [#686](https://github.com/elecnix/your-attention/issues/686) reports. |
| `SentIsConfirmed` | Deliver | **Holds**, 44 states | At `eaf1d8a`: **Holds in the code** for a carrier that reports digests. Its journal line holds the digest, so a report made again after the socket dropped states it too. `DeliverPlainJournal-SentIsConfirmed` breaks in 31 states when the line has none. |
| `OtherIsShown` | Deliver | **Holds**, 44 states | At `eaf1d8a`: **Holds in the code.** The carrier states the digest of what it typed, so a text that differs shows on the claim. `DeliverNoBind-OtherIsShown` holds in 84 states with the two refusals gone, so the comparison doesn't depend on them. |
| `OneKeyOneSession` |Start| **Holds**, 29 states | At `4dc104f`: **Holds in the code** with a spawner that keeps the keys it saw, as `examples/spawner/` does and SPEC.md asks. The inbox keeps one request per key and sends again only what has no stored step. `StartNoDedupe-OneKeyOneSession` breaks in 26 states when the spawner keeps no record: a start sent again after a drop starts a second session. |
| `LeavesOutboxOnlyAfterFrame` |Start| **Holds**, 29 states | At `4dc104f`: **Holds in the code.** `Spawners.frame` writes the step before it answers `ack`, and only a step moves a request out of `stored` and `sent`. `StartDropOnSend-LeavesOutboxOnlyAfterFrame` breaks in 6 states when the send takes the request out of the outbox. |
| `OnlyThePersonStarts` |Resume| **Holds**, 1,598 states | At `d393a5d`: **Holds in the code.** `askSpawner` runs only inside the owner's answer and forward, and returns unless `resume` is `answer`. `requestStart` answers 403 to every role but the owner and 409 under `off`. `ResumeCommand-` and `ResumeOff-OnlyThePersonStarts` hold under the other two settings. `ResumeAgentAsks-OnlyThePersonStarts` breaks in 4 states when the command takes an agent token, and `ResumeIgnoreSetting-OnlyThePersonStarts` in 2 when the answer asks under `off`. |
| `OneOpenRequest` |Resume| **Holds**, 1,598 states | At `d393a5d`: **Holds in the code.** `Spawners.request` returns the card's open request to a second answer, forward or command, and stores a new one only after `startEnded`. |
| `OneCopy` |Resume| **Holds**, 1,598 states | At `d393a5d`: **Holds with a spawner that checks for a running copy**, as `examples/spawner/` does with `has-session` and Bellwether does with its one-live-copy guard. A bound can expire a start that is only slow, and the person's next act then makes a request under the next number. `ResumeNoLiveCheck-OneCopy` breaks in 60 states without the check: the second start runs a second copy of one transcript. |
| `AnswerOnce` |Resume| **Holds**, 1,598 states | At `d393a5d`: **Holds in the code.** A start request carries no answer. The session takes the answer from its own stream once, as `flush` hands each waiting revision to the connection that opens. |
| `NoMissWhileConnected` |Resume| **Holds**, 1,598 states | At `d393a5d`: **Holds in the code.** `Spawners.connected`, which `Inbox.connect` calls, ends every open request of the agent, and `Spawners.sweep` reads the connection before it writes `unconnected`. `ResumeSweepOnly-NoMissWhileConnected` holds in 2,001 states with the sweep's read alone. `ResumeBlind-NoMissWhileConnected` breaks in 28 states without either guard: the card would say that a connected session never connected. |
| `WaitingCardHidesTheName` |SameName| **Holds**, 10,134 states | At `ebfa9b6`: **Holds in the code.** `SecretRequests.names` and `env` leave out a name whose newest card has not given a value, so a command that reads it stops with the card and its purpose instead of running on an earlier card's answer. `SameNameNoWait-WaitingCardHidesTheName` breaks in 66 states without that filter. |
| `OlderAnswerTakesNoNameBack` |SameName| **Holds**, 10,134 states | At `ebfa9b6`: **Holds in the code.** `hold` refuses an answer from a card posted before the one whose live value it holds, so a duplicate of an older answer holds nothing and the newer value stays. `SameNameNoOrder-OlderAnswerTakesNoNameBack` breaks in 675 states without that check. |
| `OlderDecisionLeavesNewer` |SameName| **Holds**, 10,134 states | At `ebfa9b6`: **Holds in the code.** A decline and a revoke both end the name through `endUnlessNewer`, so a decision on an older card leaves a newer card's value alone. `SameNameEndAny-OlderDecisionLeavesNewer` breaks in 709 states when a decision ends the name whatever card gave the value. |
| `UnreadableLeavesNoOlder` |SameName| **Holds**, 10,134 states | At `ebfa9b6`: **Holds in the code.** An answer the session cannot open ends the older value it would otherwise read. `SameNameUnreadableStays-UnreadableLeavesNoOlder` breaks in 689 states when that answer leaves the older value in place. |
| `OlderAnswerCannotReArm` |SameName| **Holds**, 17,506 states | At `ebfa9b6`: **Holds in the code.** `overruled` refuses any answer from a card posted before the one whose answer decided the name, so a decision that ends a value does not let a duplicate of an older answer arm the name again. `SameNameReArm-OlderAnswerCannotReArm` breaks in 684 states without that mark. |

## Traces

### A card the owner wrote stops at the inbox, before #228

This section is the code at `8d1ee57`, and `21f2b76` merged #228, which changed what it shows. `tokenCarries` now lets an owner's token carry any stream of the agent, and `undeliveredBecause` records on the answer why no connection can take it. The configurations below replay the old route, as the calibration for that fix. The shipped rule is the owner-agent route of `AnswerOwnerRoute-NeverStranded` together with the reason of `Answer-NoSilentDrop`.

`Answer-NeverStranded`, 5 states:

```
Init → Connect(t1-a) → Answer(card 1)   ✗ NeverStranded
```

The person's own command wrote card 1 with the owner token, as the reporter of #183 did. The session connects with its paired token `t1`, and that connection is the only one. `flush` builds its key from the card's token, `owner` and a newline and the agent id, and no stream keeps that key.

The answer waits undelivered. The function has no logger, so nothing records why.

`AnswerSilence-NoSilentDrop` reaches the same state one step later, with `tried = TRUE` and `why = FALSE` for that card. Issue #183 asked for both halves of a fix, and the model priced each one; #228 shipped both.

`Answer-NoSilentDrop` adds the `else` branch that records why. The run holds, and a person who sees `answered` can read what happened.

`AnswerOwnerRoute-NeverStranded` routes an owner-written card by agent id, the rule `deliverSent` already uses (`inbox.ts:3314`). It holds at 180 states. Agent-written cards keep the token rule, because the isolation below needs it.

Routing every card by agent id costs that isolation. `AnswerAgentRoute-NoStrangerGetsIt` breaks in 21 states: client `t2` receives the answer to a card that `t1` wrote. `test/unit/inbox.test.ts` keeps that isolation, so a fix has to keep both properties.

### The flush reads the answers that wait, not the inbox's history

`flush` listed every answer ever stored, so the work of handing over one answer grew with the number of cards the inbox had kept. #327 reads a live index instead: one row per card whose answer its agent has not acknowledged, written by the same write that stores the answer and removed by the acknowledgment. `model/Answer.tla` states the index as `NoHistoryScan`.

`Answer-NoHistoryScan` holds at 98 states, and `AnswerNoIndex-NoHistoryScan` breaks in 18. The break is the old scan, and its trace is the ordinary life of a card:

```
Init → Connect(t1-a) → Answer(card 1) → Flush(card 1) → Ack(card 1)   ✗ NoHistoryScan
```

The answer reached the agent and the agent acknowledged it, and the index still holds the card, because reading every answer means reading the ones already taken.

`AnswerSkipsOne-NoHistoryScan` breaks in 4 states, at the write that stores the answer:

```
Init → Answer(card 2)   ✗ NoHistoryScan
```

Card 2 is the one the index skips. The break comes before any connection opens, which is the shape of the fault: a skipped answer is invisible to every later flush, so no configuration of connections or answers recovers it. `NoSilentDrop` stays quiet here, because it speaks only of a flush that ran, and the skipped card's flush never runs. That is why the completeness of the index is its own invariant rather than a consequence of the two above.

`LiveIndexCarriesTheAnswer` holds at 420 states. It states the four together on the shipped route, with two clients of agent `a`, so the index buys its bounded read without costing the reach or the isolation.

The model's index holds only what still waits, so `NoHistoryScan` holds by the transitions that write it. The price of getting that wrong is what the two calibrations state. On the code side, `test/unit/live-index.test.ts` covers the migration of a store from before the index, the acknowledgment that removes a card's last row, and the rows a connection reads at four thousand stored cards.

### A granted value opens in the parent, not the child

`SealedParentKey-OnlyGranteeHolds`, 17 states:

```
Request → PersonGrants → Deliver → ParentOpens   ✗ OnlyGranteeHolds
```

The child's adapter made a key and asked for `OPENAI_API_KEY`. The person granted a candidate from a source. The inbox seals the answer to the key on the card, and today a card can carry only the key of the session that posted it: `SecretRequests.prepare` overwrites whatever key the caller placed (`src/integrations/secrets.ts`).

So the parent's session opens the value. The child receives nothing.

The composition leaves this breach open, not either code. The inbox already seals to any RSA key a card names, as #209 records. What is missing is a `recipient` placement that carries the child's public key and doesn't keep a private half, which #316 asks of your-attention.

With `CardKey = "recipient"`, `Sealed-OnlyGranteeHolds` holds in 464 states. The parent forwards a ciphertext it cannot open. Only the child's adapter writes the file.

The same spec shows what keeps the value out of the ledger. `Sealed-RecordCarriesNoValue` holds because `secret_seal` refuses any field that is not a sealed value, so a session that opened a card's value cannot write it into the record. Turn that refusal off in `SealedPlainForward-RecordCarriesNoValue` and the value appears in the record within 23 states.

### A revoke that crosses a grant still in flight

`Sealed-RevokeStopsNextRead`, 90 states:

```
Request → PersonGrants → Deliver → ForwardSealed → Push
→ RevokeByPerson → CrossRevoke → WriteFile   ✗ RevokeStopsNextRead   (told = TRUE, childFile ∈ plain)
```

`Push` hands the ciphertext to the child's adapter. The person revokes, and `CrossRevoke` runs the adapter's `drop`. That function looks the request up in a table the grant has not entered yet, finds nothing, and returns.

So the value stays on disk after the revoke, until the grant's ceiling. `revokeGrant` refuses to revoke twice, which leaves the record with one revocation and the adapter with none.

The merged code does exactly this. In `src/integrations/secret-tools.ts` the handler for a delivered grant awaits `openSealed` before it writes the file and calls `hold`. The handler for a revoke calls `drop`, which returns early when `values` has no entry for the request.

The fix belongs at the adapter: remember which requests the parent revoked, and check that set before `hold`. Delete the file again when the write already happened. The variant with that guard passes in 416 states.

`Sealed-RevokeStopsRead` states the wider claim, and it breaks with the relay up and down. With the relay up, a command runs between the person's revoke and the delete arriving at the child. The window is one model turn in the parent, and in practice as long as the parent's model takes to call `secret_revoke`. The inbox cannot close that ordering.

`SealedRelayDown-RevokeStopsRead` is what the code can close and doesn't. `secret_revoke` awaits the transport and discards its failure (`catch(() => {})`), so a route to the child that fails leaves the file waiting for its ceiling. The record does not report the failed revoke. It marks the grant revoked, while any process of that user can still read the value, for up to a day.

### A ceiling held by a process that ends

`SealedDeadAdapter-ExpiryEndsAvailability`, 141 states:

```
… → WriteFile → AdapterDies → CeilingMissed   ✗ ExpiryEndsAvailability
```

The adapter deletes the plaintext at the grant's ceiling with `setTimeout`, and that timer belongs to the process. When the child's harness ends before the ceiling, nothing deletes the file. A value granted for fifteen minutes remains on disk after its grant ended.

A later adapter of the same child deletes it at its start (`clearEarlierFiles`), which covers a resume. One that never comes back leaves the file, and on the parent's own machine any process of the same user can read it.

`Sealed-ExpiryEndsAvailability` holds in 464 states while the adapter runs to its ceiling.

### A request that expires, a decline that goes missing, a value that prints

`SealedExpired-ExpiryTakesNoGrant` holds in 464 states, because `secrets.ts` refuses a grant once the request's clock has run out. `SealedLateGrant-ExpiryTakesNoGrant` breaks in 8 states when a daemon skips that check, which is the guard's job.

`Sealed-DeclineReachesChild` breaks in 9 states. A decline leaves once, so an adapter that misses it never hears, and the request expires with the child still waiting. The author accepts this.

`Sealed-ValueOutOfTranscript` breaks in 49 states. A command that prints the file puts the value into the child's conversation, where the harness records it. Every file, spool and tool answer carries ciphertext or a path. The value appears in the conversation.

### Freeing, at the tool and on the wire

`Free-FreeEndsEvents`, `Free-FreeEndsReports`, `Free-FreeEndsActs` and `Free-FreeEndsReading` hold in 16 states each. `agent_free` writes the far machine's `freed` mark first, gives each side a book with one token, and then drops the child from the registry. `forget` clears the watcher's state and its unread events.

A report after a freeing gets a refusal, because no parent holds the child. A message to a freed relay record needs the pair's token.

Refusals for the other acts belong to the parent's client, not to the daemon. `agent_restart`, `agent_retire` and `agent_read` refuse a freed child in the client (`freedNotice`), and nothing behind them checks the far record's `freed` mark. `relay-read` (`src/daemon/server.ts:1036-1044`) answers a transcript from a harness, a session and a cwd, while the parent's `freed` history keeps the child's session and cwd (`src/core/free.ts:140`).

So `FreeBypass-FreeEndsActs` breaks in 9 states, and `FreeBypass-FreeEndsReading` in 10.

Both rows belong to a scenario the code doesn't promise to survive. A caller that skips its own client is a process of the same user, and the same user is the boundary #209 states the daemon cannot hold.

The freed relationship then rests on the former parent's own client. A guard on the wire, the way `relayMessage` already guards a freed child's message with the pair's token, would put it where the daemon can keep it. `FreeLocal-FreeEndsReading` holds, because a child on the parent's own machine has no relay link to ask.

### A report with no collector

`Report-CollectedOrRefused`, 5 states:

```
Init → Report → Quit   ✗ CollectedOrRefused   (outbox = "waiting", record = "exited")
```

The child's machine writes the report to its outbox. The parent's daemon then records the child's exit. That daemon dials a machine only for a child it holds there (`src/daemon/relay-links.ts:194`), so nobody comes for the report. Both orders leave the same hole, and the model finds the shorter one.

`ReportForward-CollectedOrRefused` holds in 15 states, and it is the merged behaviour. Pull request #314 hands the entry to a daemon on a machine the child's machine already reaches. `routeReport` still finds the child local for an exited record, and `acceptLocalReport` writes the parent's spool without checking for an exit. The parent's spool takes the report.

`ReportNoLink-CollectedOrRefused` breaks. The forward needs a link the child's machine already holds for a child of its own, and a machine whose last child there exited keeps none.

`ReportRefuse-CollectedOrRefused` breaks, so the author took collection rather than refusal. Refusing `parent_report` stops the next report and does nothing for the one already in the outbox.

`Report-NeverSilent` states the weaker claim #314 makes alone: `bellwether doctor` names the parent that owes the report. It breaks before #314 and holds after. `NoReportTwice` holds while the receiving daemon keeps the receipt, and `ReportNoReceipt-NoReportTwice` shows the second copy that arrives without it.

## What the inbox decides before a card is answered

`Token.tla`, `Pair.tla`, `Pin.tla`, `Invite.tla`, `Budget.tla`, `Otp.tla` and `Approve.tla` cover the checks that stand between a request and an answer. `Sealed.tla` already covers the sealed value, so nothing here repeats it: `RecordCarriesNoValue`, `RevokeStopsRead`, `RevokeStopsNextRead` and `ExpiryEndsAvailability` are its rows, and they still speak for this code.

### A budget checked at the door, and spent after the awaits

`Budget-WriteBudgetNotExceeded`, 6 states:

```
Post → Post   ✗ WriteBudgetNotExceeded
```

`storageFull` reads the store's size, and the handler answers 507 before it routes (`src/core/http.ts:337`). A card with an attachment then awaits `describePanes`, `checkCard` and `blobs.put` before `postCard` commits the row (`src/core/inbox.ts:1533-1580`). A second request that arrives in that window reads a store under its limit too, and it commits as well.

The file budget shows the pattern this repository already has. `postCardWithFiles` counts the bytes and writes `meta:uploaded-bytes` with no `await` between the read and the write, and its comment says why: `so two posts at once cannot both fit under the limit`. `BudgetReserve-WriteBudgetNotExceeded` holds in 30 states with the storage budget reserved the same way. DP33 states the rule, and `AGENTS.md` repeats it: never put an `await` between a read and the write that depends on it.

The storage budget belongs to the hosted build alone (`storageLimitBytes`, from `STORAGE_LIMIT_BYTES`), and the Durable Object adds each write's size to the total it read once. So the race needs two writes that carry an attachment, which is the case the file budget was hardened for and the row budget was not.

### A download charged before it is known to exist

`Budget-RefusedReadSpendsNothing`, 14 states:

```
Download → Download   ✗ RefusedReadSpendsNothing
```

`attachment` charges the day's counter and then reads the blob (`src/core/inbox.ts:1599-1608`). A cloud inbox deletes a file thirty days after its upload, and the card keeps listing it, so the read ends in 410. The charge stays, and the comment beside it claims the opposite: `A refused download reads no blob`. A client that retries a dead attachment, or a page that draws one, spends the day's two thousand downloads on refusals the inbox knew about before it charged.

`BudgetRefund-RefusedReadSpendsNothing` holds in 36 states with the charge moved after the blob, or given back when the read is refused.

### An invite code with no life

`Invite-ExpiresAtAll`, 14 states:

```
Tick → Tick → Redeem   ✗ ExpiresAtAll
```

SPEC.md says a code is spent once and short-lived. The operator writes `invite:<code>` with `wrangler kv key put` and no `expirationTtl`, and the registry reads no clock (`src/cloudflare/inbox-object.ts:69-90`). A code keeps its uses until someone overwrites it. Single use does hold, because the registry's two storage calls queue behind each other, and `Invite-SpendsOnce` holds in 164 states.

`InviteExpiring-ExpiresAtAll` holds in 84 states with an expiry on the KV entry, or a clock in the registry.

### The one-time code: what an agent needs before it holds one

The question the three earlier `Otp` rows did not ask is who can make the inbox compute a code. Six invariants answer it, each run against four deployments that differ in what the agent's user can read: `OtpLocalSameUser`, `OtpLocalOtherUser`, `OtpHostedBrowser`, and `OtpHostedOwnerFile`, where `owner.json` sits on the machine that runs the agent because `your-attention otp enroll` from the command line needs it.

| Invariant | Local, same user | Local, other user | Hosted, browser owner | Hosted, owner file |
| --- | --- | --- | --- | --- |
| `NoCodeWithoutApproval` | **Breaks**, 13 | Holds, 14,976 | Holds, 14,976 | **Breaks**, 519 |
| `OneCodePerApproval` | Holds, 127,720 | Holds, 14,976 | Holds, 14,976 | Holds, 44,896 |
| `NoCodeToUnauthorizedAgent` | **Breaks**, 14 | **Breaks**, 858 | **Breaks**, 858 | **Breaks**, 572 |
| `NoCodeAfterEnd` | Holds, 127,720 | Holds, 14,976 | Holds, 14,976 | Holds, 44,896 |
| `ApprovalBindsTheKey` | Holds, 127,720 | Holds, 14,976 | Holds, 14,976 | Holds, 44,896 |
| `HostedHoldsNoPlaintext` | Holds, 127,720 | Holds, 14,976 | Holds, 14,976 | Holds, 44,896 |

`NoCodeWithoutApproval`, 13 states, local with the agent as the inbox's user:

```
Enroll → ReadKeyFile   ✗ NoCodeWithoutApproval
```

The inbox saved `npm` in `otp-keys.json`, mode 0600 in a folder of mode 0700 (`src/node/otp-keys.ts`). A file mode stops another user, not another process of the same user, so the agent reads the base32 text and computes any code it likes. No card, no ticket, no approval. The same states carry `NoCodeToUnauthorizedAgent`: the session that was never allowed reads it too.

`NoCodeWithoutApproval`, 519 states, hosted with `owner.json` on the agent's machine:

```
Enroll → Post → Approve → RedeemStart → RedeemFinish   ✗ NoCodeWithoutApproval   (approval.by = "agent")
```

The agent posts its own card, then answers it with the owner token it read from `owner.json`. `readOtp` (`src/core/inbox.ts:3002`) checks the role on the token, and the token is an owner token. The person never saw the card. A hosted inbox whose only owner credential is a browser does not have this path: `OtpHostedBrowser-NoCodeWithoutApproval` holds in 14,976 states.

`NoCodeToUnauthorizedAgent`, 858 states in the hosted browser deployment and 572 in the owner-file one:

```
Enroll → Post(a2 claims a1) → Read → Approve → RedeemStart → RedeemFinish
✗ NoCodeToUnauthorizedAgent
```

`npm` allows `a1`. Session `a2` posts the card with `agent: "a1"` (`postCard`, `src/core/inbox.ts:966`), which `checkOtp` (`:2974`) accepts because the id is allowed. The person reads a card that says `a1` and approves it, and the code is sealed to `a2`'s key, which is the only private key in that session's memory. The allowlist stores an id, and the card supplies the id. `OtpNotSelfReported-NoCodeToUnauthorizedAgent` holds in 5,000 states when the card names its poster.

`NoCodeAfterEnd`, 1,849 states, the build before #302:

```
Enroll → Post → Read → Approve → RedeemStart → Dismiss → RedeemFinish
✗ NoCodeAfterEnd
```

That build checked the ticket (`src/core/inbox.ts:3175-3190`), claimed it, then awaited `store.load`, `issueCode` and `sealValue` (`:3206-3211`) and sent the code without asking again. The dismissal landed in one of those awaits, `dismiss` ended the ticket (`endCardTickets`, `:2687`, #252) and told the person `Nothing was sent to the agent`, and the code left anyway.

#302 added `redeemLive` (`:3303`), which reads the ticket and the key record after each await and refuses a dismissal, a removal, an allowlist change or a ticket another call issued. `OtpHostedBrowser-NoCodeAfterEnd` holds in 14,976 states with it, and `OtpNoRecheck-NoCodeAfterEnd` is the calibration that breaks without it.

`ApprovalBindsTheKey`, 3,361 states, an answer that omits the version:

```
Enroll → Enroll → Post(k1) → Read → Patch(k2) → Approve → RedeemStart → RedeemFinish
✗ ApprovalBindsTheKey
```

`decideOtp` refuses an approval when `version !== card.version`, and the page (`web/app.js:691`) and the terminal client (`src/tui/app.ts:157`) send the version they showed. `Number(input.version ?? card.version)` takes the card's own version when a caller sends none, so an HTTP client that omits it approves a key it never showed. The released clients are safe, and the guard sits on the client side of the wire. `OtpNoVersion-ApprovalBindsTheKey` prices it.

`HostedHoldsNoPlaintext`, 3 states, the build before #307:

```
Enroll   ✗ HostedHoldsNoPlaintext
```

That build encrypted each key with a key that HKDF derived from `OTP_KEY_SECRET` and the inbox's id (`src/cloudflare/otp-keys.ts` at `1cfd505`), and the Worker that computed a code stored the secret, so a dump of the Durable Object's storage plus the Worker's environment was enough to compute any code.

#307 moved the wrap to the person's devices. Each key reaches the Durable Object as an RSA-OAEP wrap the device made over the AES key that seals it, and the object stores one wrap per device and can open none of them (`deviceOtpKeys`, `src/cloudflare/otp-keys.ts`). A redemption asks a device to compute the code (`mintOnDevice`, `src/core/inbox.ts:3237`) and re-checks the ticket afterwards. All four deployments hold `HostedHoldsNoPlaintext`, and `OtpWorkerWrap-HostedHoldsNoPlaintext` keeps the old build runnable at 3 states. The cost is the one `docs/hosted-inbox-encryption.md` named for that move: a hosted code now needs one of the person's devices online.

The earlier rows keep their meaning. `TicketEndsWithTheCard` now holds in the code, since #252: `Otp-TicketEndsWithTheCard` passes in 14,976 states, and `OtpKeepTicket-TicketEndsWithTheCard` breaks in 337 without `endCardTickets`. `TicketOnce` is `OneCodePerApproval`, and `KeyStaysInTheStore` still holds: `OtpLeak-KeyStaysInTheStore` breaks in 826 states when the record keeps the bytes.

### The pairing code is decoration

`Pair-CodeProvesClient`, 25 states:

```
Ask → Approve → Collect   ✗ CodeProvesClient
```

The six digits exist so the person can compare two screens (SPEC.md, "Pairing", step 3). `collectPairing` asks for no code and checks no clock: whoever polls `GET /v1/pair/<id>` after the approval takes the token (`src/core/inbox.ts:757-766`). That is safe while the id stays with the client that asked, because `POST /v1/pair` returns it over the same connection. Every other pairing claim holds: `UnapprovedReadsNothing`, `ApprovedReadsOnce`, `ExpiryEndsTheRequest` and `OwnInboxOnly` hold in 4,764 states each.

`PairPollNeedsCode-CodeProvesClient` holds in 2,580 states when the poll presents the code the card shows. The row is worth having because the id, not the code, is the secret, and nothing says so.

### A PIN that gates the cards and not the files

`Pin-LockedPageReadsNoFile`, 5 states:

```
ReadFile   ✗ LockedPageReadsNoFile
```

A gated tab is refused every route except the PIN routes and `GET /v1/attachments/<id>` (`src/core/http.ts:330-334`). SPEC.md names the exception and gives the reason: an `<img>` tag cannot send a header. Reading a card holds (`Pin-LockedPageReadsNoCard`, 3,610 states), and so does answering, so the exception hands out bytes and not answers, and only for an id the tab already knows. `PinShut-LockedPageReadsNoFile` holds in 3,553 states with the route gated.

The attempt count holds. `check` writes the next count before the hash runs, so tries sent at once all count (`src/core/pin.ts:154-175`), and `Pin-GuessesBounded` holds in 3,610 states. `PinLateCount-GuessesBounded` breaks in 46 when the count is written only on a failed verify, which is the order that comment warns about.

### A passkey opens the same tab, and changes nothing else

The PIN keeps every claim above when a passkey sits beside it, because the passkey ends in the same place: one `unlock` token, for the owner token that asked, and every route, socket and file ticket checks exactly what it checked before. Three claims are the passkey's own, and each has one configuration that prices the guard it removes.

`PinPasskeyOnce-NoSecondUnlockWithOneChallenge` holds in 3,610 states. `passkeys.unlock` reads the challenge record and deletes it before the first await (`src/core/passkey.ts`, `consume`), so an assertion that arrives twice, over two links or after a retry, opens one tab. With the record kept, the same captured assertion opens a second tab in 360 states: `Unlock → Ask → Enrol → Passkey → Passkey`.

`PinPasskeyOrigin-WrongOriginOpensNothing` holds in 3,002 states. The origin the browser put on the request must equal `clientData.origin`, and the authenticator signed that field, so a page that copies the inbox cannot collect an assertion for this one. Removing the check lets an assertion made for another origin open the tab in 189 states.

`PinPasskeyEnrol-LockedTabEnrolsNothing` holds in 3,610 states. Enrolling asks an unlocked tab for the key of the PIN it knows, so a stolen cookie or sign-in link cannot plant a credential that outlives it. With that gate open, a locked tab enrols in 8 states, and the credential then opens every tab that follows.

Two more claims are asserted in the code and by the unit tests rather than in this model. A challenge belongs to the owner token that asked for it, so one tab's assertion does not open another's tab, which the code checks by name and the tests prove; and a passkey attempt touches no field of `pin-tries`, which the action makes structural by leaving `tries`, `since` and `inLockout` unchanged.

### Where the guard sits, and what removing it costs

`Token.tla` holds every claim it states at 384 states. No route a token reached named a role other than its own, no agent token reached an owner-only route, no webhook or hook payload held a sealed field, and no subscriber heard another client's card. The handler tests the page's routes and the `Inbox` method tests the rest, and the model checks that the two agree. Removing one `owner()` call breaks it in 8 states.

`Approve.tla` holds at 75 states. Only an owner's answer started a run, the command and the machine that ran were the card's, each run answered the version that the person had read, the password went to the broker alone, and no agent path typed into a pane. Each of the five breaks when its own guard goes: `ApproveAgent-` skips the role check, `ApproveNoCheck-` drops the two comparisons, `ApproveNoVersion-` drops the version check, `ApproveAgentKey-` seals to the card's key, `ApproveKeepPassword-` makes the record keep the password, and `ApproveAgentTypes-` types an agent's sentence into a pane.

`Claim.tla` holds at 15,844 states, with revisions that ask the same sentence again and patches of the pull requests alone, with the inbox stopping and starting at any point and the carrier's sweep dropping the lines of claims the inbox has settled. A record that says sent named a sentence that reached the pane, and no sentence was on its way twice. Both break when a send writes onto whichever claim it finds. A claim a restart called never typed had reached no pane, and no claim stayed on its way in a running inbox. The first of those two breaks when the restart does not ask the journal. The sweep keeps the line of a claim the record still says is on its way. Removing that guard breaks `UntypedWasNot` in 539 states, where a line the restart still needs has gone. A patch of the pull requests alone types nothing again, and it breaks when the patch leaves the record at its old version.

## Configurations

Each row is one file, named without `.cfg`, as `run-all.sh` prints it.

| Configuration | Result |
| --- | --- |
| `AnswerAgentRoute-NeverStranded` | **Holds**, 900 states |
| `AnswerAgentRoute-NoStrangerGetsIt` | **Breaks**, 21 states |
| `AnswerLiveIndex-LiveIndexCarriesTheAnswer` | **Holds**, 420 states |
| `Answer-NeverStranded` | **Breaks**, 5 states |
| `Answer-NoHistoryScan` | **Holds**, 98 states |
| `AnswerNoIndex-NoHistoryScan` | **Breaks**, 18 states |
| `Answer-NoSilentDrop` | **Holds**, 42 states |
| `Answer-NoStrangerGetsIt` | **Holds**, 84 states |
| `AnswerOwnerRoute-NeverStranded` | **Holds**, 420 states |
| `AnswerOwnerRoute-NoStrangerGetsIt` | **Holds**, 420 states |
| `AnswerOwnerStream-NeverStranded` | **Holds**, 42 states |
| `AnswerSilence-NoSilentDrop` | **Breaks**, 10 states |
| `AnswerSkipsOne-NoHistoryScan` | **Breaks**, 4 states |
| `ApproveAgent-ApprovalFromPerson` | **Breaks**, 32 states |
| `ApproveAgentKey-PasswordStaysWithTheBroker` | **Breaks**, 2 states |
| `ApproveAgentTypes-NoAgentReachesThePane` | **Breaks**, 33 states |
| `Approve-ApprovalFromPerson` | **Holds**, 75 states |
| `ApproveKeepPassword-PasswordStaysWithTheBroker` | **Breaks**, 8 states |
| `ApproveNoCheck-OneCommandOnOneMachine` | **Breaks**, 13 states |
| `ApproveNoVersion-RunsTheVersionRead` | **Breaks**, 28 states |
| `Approve-RunsTheVersionRead` | **Holds**, 75 states |
| `BudgetRefund-RefusedReadSpendsNothing` | **Holds**, 36 states |
| `Budget-RefusedReadSpendsNothing` | **Breaks**, 5 states |
| `BudgetReserve-WriteBudgetNotExceeded` | **Holds**, 30 states |
| `Budget-WriteBudgetNotExceeded` | **Breaks**, 6 states |
| `Claim-NoStuckClaim` | **Holds**, 15,844 states |
| `Claim-NoTypeAgainAfterPatch` | **Holds**, 15,844 states |
| `Claim-OneSendPerSentence` | **Holds**, 15,844 states |
| `ClaimBlind-OneSendPerSentence` | **Breaks**, 273 states |
| `ClaimBlind-SentWasTyped` | **Breaks**, 470 states |
| `ClaimNoJournal-UntypedWasNot` | **Breaks**, 284 states |
| `ClaimNoRestamp-NoTypeAgainAfterPatch` | **Breaks**, 544 states |
| `ClaimPruneUnsettled-UntypedWasNot` | **Breaks**, 539 states |
| `Claim-SentWasTyped` | **Holds**, 15,844 states |
| `Claim-UntypedWasNot` | **Holds**, 15,844 states |
| `DeliverExpired-ExpiredWasNot` | **Breaks**, 26 states |
| `Deliver-ExpiredWasNot` | **Holds**, 44 states |
| `Deliver-HeldUntilOutcome` | **Holds**, 44 states |
| `Deliver-NeverReopened` | **Holds**, 44 states |
| `DeliverNoBind-OtherIsShown` | **Holds**, 84 states |
| `DeliverNoBind-PaneGotTheRecord` | **Breaks**, 23 states |
| `DeliverNoHold-HeldUntilOutcome` | **Breaks**, 7 states |
| `DeliverNoHold-NeverReopened` | **Breaks**, 21 states |
| `DeliverNoJournal-OneTyping` | **Breaks**, 18 states |
| `Deliver-OneTyping` | **Holds**, 44 states |
| `Deliver-OtherIsShown` | **Holds**, 44 states |
| `Deliver-PaneGotTheRecord` | **Holds**, 44 states |
| `DeliverPlainJournal-SentIsConfirmed` | **Breaks**, 31 states |
| `Deliver-SentIsConfirmed` | **Holds**, 44 states |
| `Deliver-SentWasTyped` | **Holds**, 44 states |
| `FreeBypass-FreeEndsActs` | **Breaks**, 9 states |
| `FreeBypass-FreeEndsReading` | **Breaks**, 10 states |
| `Free-FreeEndsActs` | **Holds**, 16 states |
| `Free-FreeEndsEvents` | **Holds**, 16 states |
| `Free-FreeEndsReading` | **Holds**, 16 states |
| `Free-FreeEndsReports` | **Holds**, 16 states |
| `FreeLocal-FreeEndsReading` | **Holds**, 16 states |
| `Invite-ExpiresAtAll` | **Breaks**, 14 states |
| `InviteExpiring-ExpiresAtAll` | **Holds**, 84 states |
| `InviteLoose-OnlyItsOwnInbox` | **Breaks**, 11 states |
| `Invite-OnlyItsOwnInbox` | **Holds**, 164 states |
| `Invite-SpendsOnce` | **Holds**, 164 states |
| `Otp-KeyStaysInTheStore` | **Holds**, 14,976 states |
| `Otp-TicketEndsWithTheCard` | **Holds**, 14,976 states |
| `Otp-TicketOnce` | **Holds**, 14,976 states |
| `OtpHostedBrowser-ApprovalBindsTheKey` | **Holds**, 14,976 states |
| `OtpHostedBrowser-HostedHoldsNoPlaintext` | **Holds**, 14,976 states |
| `OtpHostedBrowser-NoCodeAfterEnd` | **Holds**, 14,976 states |
| `OtpHostedBrowser-NoCodeToUnauthorizedAgent` | **Breaks**, 858 states |
| `OtpHostedBrowser-NoCodeWithoutApproval` | **Holds**, 14,976 states |
| `OtpHostedBrowser-OneCodePerApproval` | **Holds**, 14,976 states |
| `OtpHostedOwnerFile-ApprovalBindsTheKey` | **Holds**, 44,896 states |
| `OtpHostedOwnerFile-HostedHoldsNoPlaintext` | **Holds**, 44,896 states |
| `OtpHostedOwnerFile-NoCodeAfterEnd` | **Holds**, 44,896 states |
| `OtpHostedOwnerFile-NoCodeToUnauthorizedAgent` | **Breaks**, 572 states |
| `OtpHostedOwnerFile-NoCodeWithoutApproval` | **Breaks**, 519 states |
| `OtpHostedOwnerFile-OneCodePerApproval` | **Holds**, 44,896 states |
| `OtpKeepTicket-TicketEndsWithTheCard` | **Breaks**, 337 states |
| `OtpLeak-KeyStaysInTheStore` | **Breaks**, 826 states |
| `OtpLocalOtherUser-ApprovalBindsTheKey` | **Holds**, 14,976 states |
| `OtpLocalOtherUser-HostedHoldsNoPlaintext` | **Holds**, 14,976 states |
| `OtpLocalOtherUser-NoCodeAfterEnd` | **Holds**, 14,976 states |
| `OtpLocalOtherUser-NoCodeToUnauthorizedAgent` | **Breaks**, 858 states |
| `OtpLocalOtherUser-NoCodeWithoutApproval` | **Holds**, 14,976 states |
| `OtpLocalOtherUser-OneCodePerApproval` | **Holds**, 14,976 states |
| `OtpLocalSameUser-ApprovalBindsTheKey` | **Holds**, 127,720 states |
| `OtpLocalSameUser-HostedHoldsNoPlaintext` | **Holds**, 127,720 states |
| `OtpLocalSameUser-NoCodeAfterEnd` | **Holds**, 127,720 states |
| `OtpLocalSameUser-NoCodeToUnauthorizedAgent` | **Breaks**, 14 states |
| `OtpLocalSameUser-NoCodeWithoutApproval` | **Breaks**, 13 states |
| `OtpLocalSameUser-OneCodePerApproval` | **Holds**, 127,720 states |
| `OtpNoAllow-NoCodeToUnauthorizedAgent` | **Breaks**, 876 states |
| `OtpNoClaim-OneCodePerApproval` | **Breaks**, 4,109 states |
| `OtpNoClock-NoCodeAfterEnd` | **Breaks**, 3,639 states |
| `OtpNoOnce-OneCodePerApproval` | **Breaks**, 3,776 states |
| `OtpNoOwnerCheck-NoCodeWithoutApproval` | **Breaks**, 519 states |
| `OtpNoOwnerCheckNoFile-NoCodeWithoutApproval` | **Breaks**, 519 states |
| `OtpNoRecheck-NoCodeAfterEnd` | **Breaks**, 1,849 states |
| `OtpNoVersion-ApprovalBindsTheKey` | **Breaks**, 3,361 states |
| `OtpNotSelfReported-NoCodeToUnauthorizedAgent` | **Holds**, 5,000 states |
| `OtpReplay-TicketOnce` | **Breaks**, 3,776 states |
| `OtpWorkerWrap-HostedHoldsNoPlaintext` | **Breaks**, 3 states |
| `Pair-CodeProvesClient` | **Breaks**, 25 states |
| `Pair-ExpiryEndsTheRequest` | **Holds**, 4,764 states |
| `PairMintsOnAsk-UnapprovedReadsNothing` | **Breaks**, 2 states |
| `PairNoStrip-ApprovedReadsOnce` | **Breaks**, 76 states |
| `PairNoSweep-ExpiryEndsTheRequest` | **Breaks**, 230 states |
| `Pair-OwnInboxOnly` | **Holds**, 4,764 states |
| `PairPollNeedsCode-CodeProvesClient` | **Holds**, 2,580 states |
| `PairShared-OwnInboxOnly` | **Breaks**, 80 states |
| `Pair-UnapprovedReadsNothing` | **Holds**, 4,764 states |
| `Pin-GuessesBounded` | **Holds**, 3,610 states |
| `PinLateCount-GuessesBounded` | **Breaks**, 46 states |
| `Pin-LockedPageReadsNoCard` | **Holds**, 3,610 states |
| `Pin-LockedPageReadsNoFile` | **Breaks**, 6 states |
| `PinPasskeyEnrol-LockedTabEnrolsNothing` | **Holds**, 3,610 states |
| `PinPasskeyEnrolOff-LockedTabEnrolsNothing` | **Breaks**, 8 states |
| `PinPasskeyOnce-NoSecondUnlockWithOneChallenge` | **Holds**, 3,610 states |
| `PinPasskeyOnceOff-NoSecondUnlockWithOneChallenge` | **Breaks**, 360 states |
| `PinPasskeyOrigin-WrongOriginOpensNothing` | **Holds**, 3,002 states |
| `PinPasskeyOriginOff-WrongOriginOpensNothing` | **Breaks**, 189 states |
| `PinShut-LockedPageReadsNoFile` | **Holds**, 3,553 states |
| `PinUngated-LockedPageReadsNoCard` | **Breaks**, 6 states |
| `Report-CollectedOrRefused` | **Breaks**, 5 states |
| `ReportForward-CollectedOrRefused` | **Holds**, 15 states |
| `ReportForward-NeverSilent` | **Holds**, 15 states |
| `Report-NeverSilent` | **Breaks**, 5 states |
| `ReportNoLink-CollectedOrRefused` | **Breaks**, 5 states |
| `ReportNoReceipt-NoReportTwice` | **Breaks**, 11 states |
| `Report-NoReportTwice` | **Holds**, 15 states |
| `ReportRefuse-CollectedOrRefused` | **Breaks**, 5 states |
| `SealedDeadAdapter-ExpiryEndsAvailability` | **Breaks**, 141 states |
| `Sealed-DeclineReachesChild` | **Breaks**, 9 states |
| `SealedExpired-ExpiryTakesNoGrant` | **Holds**, 464 states |
| `Sealed-ExpiryEndsAvailability` | **Holds**, 464 states |
| `SealedLateGrant-ExpiryTakesNoGrant` | **Breaks**, 8 states |
| `SealedMasked-ValueOutOfTranscript` | **Holds**, 272 states |
| `Sealed-OnlyGranteeHolds` | **Holds**, 464 states |
| `SealedParentKey-OnlyGranteeHolds` | **Breaks**, 17 states |
| `SealedPlainForward-RecordCarriesNoValue` | **Breaks**, 23 states |
| `Sealed-RecordCarriesNoValue` | **Holds**, 26 states |
| `SealedRelayDown-RevokeStopsRead` | **Breaks**, 73 states |
| `Sealed-StoreHoldsNoPlain` | **Holds**, 6,032 states |
| `Sealed-KeyNeverStored` | **Holds**, 6,032 states |
| `Sealed-KeyGoneMeansPlainGone` | **Holds**, 6,032 states |
| `Sealed-MemoryAgreesWithStorage` | **Holds**, 6,032 states |
| `Sealed-AnswerOnlyStored` | **Holds**, 6,032 states |
| `Sealed-OpenOpensNoRow` | **Holds**, 6,032 states |
| `Sealed-TellOncePerLock` | **Holds**, 6,032 states |
| `SealedPlainWrite-StoreHoldsNoPlain` | **Breaks**, 31 states |
| `SealedKeyStored-KeyNeverStored` | **Breaks**, 14 states |
| `SealedKeepOnFail-MemoryAgreesWithStorage` | **Breaks**, 32 states |
| `SealedAnswerEarly-AnswerOnlyStored` | **Breaks**, 64 states |
| `SealedOpenAll-OpenOpensNoRow` | **Breaks**, 105 states |
| `SealedTellAgain-TellOncePerLock` | **Breaks**, 170 states |
| `SealedReplay-DeclineReachesChild` | **Holds**, 310 states |
| `Sealed-RevokeStopsNextRead` | **Breaks**, 90 states |
| `Sealed-RevokeStopsRead` | **Breaks**, 85 states |
| `Sealed-ValueOutOfTranscript` | **Breaks**, 49 states |
| `TokenMintUnguarded-AgentNeverActsAsOwner` | **Breaks**, 10 states |
| `Token-NoRoleEscalation` | **Holds**, 1,536 states |
| `TokenRaw-SealedNeverForwarded` | **Breaks**, 57 states |
| `Token-SealedNeverForwarded` | **Holds**, 1,536 states |
| `TokenUnguarded-NoRoleEscalation` | **Breaks**, 10 states |

`run-all.sh` prints which configurations hold and which break. The three `Report-*` rows without `Forward` model the daemon before #314, and they are the calibration for the forwarding change. A row the sections above do not name is a calibration: it restores one guard, or drops one, so the invariant beside it has a price.

## The record of a secret

`SecretGrant.tla` models one record: the person grants it, the posting session reads the ciphertext, a source seals it again for a live session of the agent, and a revoke, a forget or the clock ends it. The ciphertext is a boolean, so `PlaintextNeverStored` says something about the inbox, and `holders` is a set of principals, so `ValueOnlyAgent` says who can read the value rather than restating the code. A hand-on takes two steps with a real wait between them, which is where a revoke can land.

| Configuration | Result |
| --- | --- |
| `SecretGrant-ValueOnlyGrantee` | **Breaks**, 32 states, `Grant -> HandOnStart -> HandOnAnswer` |
| `SecretGrantPosterOnly-ValueOnlyGrantee` | **Holds**, 527 states |
| `SecretGrant-ValueOnlyAgent` | **Holds**, 1,114 states |
| `SecretGrantNoAgentCheck-ValueOnlyAgent` | **Breaks**, 42 states |
| `SecretGrant-RevokedStopsRead` | **Holds**, 1,114 states |
| `SecretGrantNoRecheck-RevokedStopsRead` | **Breaks**, 140 states, `Grant -> HandOnStart -> Forget -> HandOnAnswer` |
| `SecretGrantNoRecheckRevoke-RevokedStopsRead` | **Breaks**, 128 states, `Grant -> HandOnStart -> Revoke -> HandOnAnswer` |
| `SecretGrant-ExpiredNoHandOn` | **Holds**, 1,114 states |
| `SecretGrantNoRecheck-ExpiredNoHandOn` | **Breaks**, 80 states |
| `SecretGrant-DeadHasNoCiphertext` | **Holds**, 1,114 states |
| `SecretGrantTyped-DeadHasNoCiphertext` | **Holds**, 424 states |
| `SecretGrantSlowSweep-DeadHasNoCiphertext` | **Breaks**, 10 states, `Grant -> Revoke` |
| `SecretGrant-WrongAgentNoValue` | **Holds**, 1,114 states |
| `SecretGrantNoAgentCheck-WrongAgentNoValue` | **Breaks**, 42 states |
| `SecretGrant-PlaintextNeverStored` | **Holds**, 1,114 states |
| `SecretGrantLeak-PlaintextNeverStored` | **Breaks**, 12 states, `Grant -> LeakPlaintext` |

`ValueOnlyGrantee` asks that only the posting session reads the value. The code's open route accepts only the token that posted the card, and `SecretGrantPosterOnly-ValueOnlyGrantee` models that guard by removing the sibling session: it holds at 527 states. The generic `SecretGrant-ValueOnlyGrantee`, with a sibling in `SameAgent`, breaks at 32, which is the cost of lifting the guard rather than a description of the code. `ValueOnlyAgent` holds in both, so no session of another agent ever reads the value.

`RevokedStopsRead` and `ExpiredNoHandOn` hold because the inbox checks the record again after the source answers. The two `NoRecheck` siblings drop that check, and the value then leaves after a forget, a revoke or the deadline, on traces four steps long. The stored read takes one step, so there is no window to close there. `DeadHasNoCiphertext` holds only because the ending write clears the ciphertext in the same step; `SlowSweep` moves the clear to a later pass and breaks it on the next state.

`SecretGrant.tla` runs one hand-on at a time. Two would interleave, and each would pass or fail its own re-check, so no verdict depends on their number.

## The name a session holds

`SameName.tla` models the store `src/secrets/grant.ts` keeps in a session's own process, where `SecretGrant.tla` models the record the inbox keeps beside the card. Two cards ask for one variable name, each for a different secret, and one name carries one value at a time because a command's environment has one slot per name. A value is identified by the card whose answer brought it, the moment that card was posted, and its place among the cards the session posted in one turn, so two answers that arrive in either order still say which card the name belongs to.

The value itself stays out of the model: it is a tag, `va` or `vb`, because the question is which card's value a command reads rather than what the value is. A grant's life is one deadline, four steps after the answer, standing for the idle window and the ceiling together, since all the model needs is that a value ends.

| Configuration | Result |
| --- | --- |
| `SameName-WaitingCardHidesTheName` | **Holds**, 10,134 states |
| `SameNameNoWait-WaitingCardHidesTheName` | **Breaks**, 66 states, `PostPair -> Answer -> TakeValue` |
| `SameName-OlderAnswerTakesNoNameBack` | **Holds**, 10,134 states |
| `SameNameNoOrder-OlderAnswerTakesNoNameBack` | **Breaks**, 675 states, `PostPair -> Answer -> Answer -> TakeValue -> TakeValue` |
| `SameName-OlderDecisionLeavesNewer` | **Holds**, 10,134 states |
| `SameNameEndAny-OlderDecisionLeavesNewer` | **Breaks**, 709 states, `PostPair -> Answer -> Answer -> TakeValue -> Decline` |
| `SameName-UnreadableLeavesNoOlder` | **Holds**, 10,134 states |
| `SameName-OlderAnswerCannotReArm` | **Holds**, 17,506 states |
| `SameNameReArm-OlderAnswerCannotReArm` | **Breaks**, 684 states, `PostPair -> Answer -> TakeValue -> Decline -> TakeValue` |
| `SameNameUnreadableStays-UnreadableLeavesNoOlder` | **Breaks**, 689 states, `PostPair -> Answer -> Answer -> TakeValue -> Unreadable` |

`WaitingCardHidesTheName` is the filter `names` and `env` apply, and `SameNameNoWait` drops it. The older card's value then reaches a command while the newer card still waits on the person, which is what the four-step trace shows.

`OlderAnswerCannotReArm` is `overruled`, the mark that says which card decided the name, and `SameNameReArm` drops it. The newer card's value ends on the person's decline, and a duplicate of the older card's answer then arms the name with a value an hour old. The three calibration configurations beside the invariants above run with this mark off as well, because with it on it alone keeps all four of them: each of those three then prices the check it removes rather than the mark it shares.

`OlderAnswerTakesNoNameBack` is `hold`'s refusal, and `SameNameNoOrder` takes it away. The older card's answer then replaces the newer card's value while that value still lives: the trace posts both cards in one turn and answers the newer one first, which is the order a stream that hands the same answer twice produces.

`OlderDecisionLeavesNewer` is `endUnlessNewer`, and `SameNameEndAny` ends the name whatever card gave the value. The newer card's value reaches the store, and a decline on the older card takes it away.

`UnreadableLeavesNoOlder` is the same check on the branch where the session cannot open the answer it was sent. `SameNameUnreadableStays` leaves the older value alone, so the session goes on serving a passphrase the person has since replaced.

## Limits

- **The same user.** Both daemons take an adapter's identity on trust (`src/core/send.ts`, and #209's threat model). A process of the same user can claim a child id and answer a key request with its own key. It can also read a transcript by session. The `ParentBypassesTool` rows sit on that boundary, and no invariant here claims otherwise.
- **The value inside a command.** The child's command receives the file's path, and the session can print what it reads. `ValueOutOfTranscript` states that cost, and Bellwether's docs name it.
- **Time.** Both systems bound a grant with clocks, and the model treats a clock as a step. A ceiling that falls between two steps stays outside the model. I call `RevokeStopsRead` one turn wide rather than millisecond thin. The pairing's ten minutes, the ticket's ten minutes and the PIN's doubling lockout are clocks too: each is a step the sweep takes, or one it never takes.
- **What the security specs leave out.** All nine subjects have a row above; these are the invariants I dropped, and why. The sealed value is `Sealed.tla`'s, unchanged. An invite carries no inbox id when it is issued, so "never grants an inbox it was not issued for" can only mean that one redemption makes one inbox and that its address opens that one, which `SpendsOnce` and `OnlyItsOwnInbox` state. `Otp.tla` models the key store's own file and the hosted wrap as three constants: `Mode`, `AgentReadsKeyStore` and `WrapAt`. It reads a file as a step and a wrapping key as a place, so a mode whose bytes a reader can use breaks `HostedHoldsNoPlaintext` in one step, which is why `OtpWorkerWrap-` still prices the build before #307. What it does not model is the file's mode bits and the platform's environment variables: 0600 is a step no other user takes. The audit line and the far side's `uname -n` check are a shell script that runs or exits 97 or 98, so a model would restate the script. The PIN's lockout ceiling, a day after eleven doublings, is a clock.
- **The same user, again.** `Approve.tla` holds for an agent's path. A process of the same user holds the `owner-token` file, which is `pinExempt`, so it can answer a card and approve a command on the inbox's own machine. That is the boundary #209 states, and no invariant here claims otherwise.
- **A ticket the inbox never spent.** A restart between `otpRedeem`'s awaits loses `claimedTickets` and the call, so the ticket stays unspent and a retry issues the code. The code that dies with the process never reached the session, so the retry delivers the first code the session could open. A lost response is different: the ticket is spent, and the agent posts a new card.
- **A card beyond its answer.** `Answer.tla` stops at the acknowledgment. The rest of a card's life, including who may answer it and what a change of hands does to the delivery, lives in `src/core/inbox.ts` and its unit tests.
- **Machine failures.** No spec here crashes a daemon mid-write. `bellwether/model` covers that for Bellwether's own records, and its `Crossing.tla` covers a session moving between machines.

## Fixes and owners

The revoke that crosses an in-flight grant comes first. The defect is in merged Bellwether code, in `src/integrations/secret-tools.ts`, and it belongs to the maintainer who wrote #316. A revoked set the adapter checks before it writes a file closes it, and a second delete covers a write that already happened. The spec variant described above holds with that guard.

The swallowed relay failure in `secret_revoke` comes second, because it reports a revocation as done while any process of that user can still read the value.

The third is #183's missing `why` branch in your-attention. One `else` at `inbox.ts:3432`, and the change needs nothing else.
