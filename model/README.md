# A model of your-attention and Bellwether together

A person grants a secret in their inbox, and a Bellwether parent hands it to the agent that asked. That value is the one thing passing between the two systems. Both keep their own rules for it, and neither repository can check what the pair allows. This folder models both in one place.

Some breaches here are open defects in the code as it stands. Every other row is a trade a reader can decide about.

Layout and scope follow `bellwether/model`: a spec per subject, a configuration per invariant, `run-all.sh`, `check.sh` with a memory ceiling, and this file with every verdict and the trace behind it. It follows your-attention at 8d1ee57 and Bellwether at f46984b, including the sealed relay of issue #209 (pull request #316) and the relay forward of issue #310 (pull request #314), both in flight.

## Running it

```sh
npm install -g everystate                # or set EVERYSTATE to a local build
model/run-all.sh                         # every configuration, one verdict line each
model/check.sh -json -workers 2 -config model/Sealed-RevokeStopsNextRead.cfg model/Sealed.tla
```

`check.sh` comes from `bellwether/model`, unchanged, and the ceiling matters. The checker keeps every state it has seen in memory, so a configuration without a bound grows until the machine swaps: on 2026-11-27 an unbounded run reached 19.8 GB and the kernel killed it.

The wrapper stops the checker's whole process tree past `EVERYSTATE_MEMORY`, 4 GB by default. `-workers 2` keeps a loaded machine responsive. Every configuration here stayed under 180 distinct states, so a run that climbs past the ceiling has lost a guard rather than found a bigger problem. `EVERYSTATE` names the checker when `PATH` holds none. This machine keeps it at `~/.local/guards/everystate`.

`package.json` stays as it is. The model needs nothing from the package, and the package runs exactly as before.

## Specs

| Spec | Models | Invariants |
| --- | --- | --- |
| `Answer.tla` | the inbox handing an answer to the agent that posted the card | `NeverStranded`, `NoSilentDrop`, `NoStrangerGetsIt` |
| `Sealed.tla` | the sealed secret Bellwether carries from the inbox to a child | `OnlyGranteeHolds`, `RecordCarriesNoValue`, `RevokeStopsRead`, `RevokeStopsNextRead`, `ExpiryEndsAvailability` |
| `Free.tla` | one parent freeing one child | `FreeEndsEvents`, `FreeEndsReports`, `FreeEndsActs`, `FreeEndsReading` |
| `Report.tla` | a report from a child whose parent's record marks it exited | `CollectedOrRefused`, `NeverSilent`, `NoReportTwice` |

`Answer.tla` covers one inbox, with the token that wrote each card and the connections a session keeps, and it models the lookup `flush` performs. `Sealed.tla` is the only spec where both systems appear at once, with the source, the answer, the parent's session, the ledger, the child's adapter and its file. Constants choose the placement and the failure to explore.

`Free.tla` and `Report.tla` each model one pair of Bellwether machines.

## Verdicts

Each row is a configuration, named by its file without `.cfg`.

| Configuration | Verdict | Whose breach |
| --- | --- | --- |
| `Answer-NeverStranded` | **Breaks**, 5 states | **Code wrong.** Issue #183 is open and no change is in flight. |
| `AnswerSilence-NoSilentDrop` | **Breaks**, 10 states | **Code wrong.** The same defect, stated as the person experiences it. |
| `Answer-NoSilentDrop` | **Holds**, 30 states | The fix of #183's first ask. |
| `AnswerOwnerRoute-NeverStranded` | **Holds**, 180 states | The fix of its second ask. |
| `AnswerOwnerStream-NeverStranded` | **Holds**, 30 states | The workaround #183 describes. |
| `Answer-NoStrangerGetsIt` | **Holds**, 60 states | The isolation `test/unit/inbox.test.ts` keeps. |
| `AnswerOwnerRoute-NoStrangerGetsIt` | **Holds**, 180 states | Reach and isolation together. |
| `AnswerAgentRoute-NoStrangerGetsIt` | **Breaks**, 21 states | **Model only.** The obvious fix trades one defect for another. |
| `AnswerAgentRoute-NeverStranded` | **Holds**, 324 states | The same fix, seen from the other side. |
| `Sealed-OnlyGranteeHolds` | **Holds**, 46 states | The placement #209 asks your-attention for. |
| `SealedParentKey-OnlyGranteeHolds` | **Breaks**, 5 states | **The composition's**, not either code's: a card cannot carry a child's key yet. |
| `Sealed-RecordCarriesNoValue` | **Holds**, 5 states | The daemon's refusal of a plain value does its job. |
| `SealedPlainForward-RecordCarriesNoValue` | **Breaks**, 6 states | **Model only**, a daemon without that refusal. |
| `Sealed-RevokeStopsRead` | **Breaks**, 20 states | **Code permissive by design**, one model turn wide. |
| `SealedRelayDown-RevokeStopsRead` | **Breaks**, 16 states | **Code wrong.** The window is the grant's ceiling, and the code discards the failure. |
| `Sealed-RevokeStopsNextRead` | **Breaks**, 25 states | **Code wrong, in the change in flight** (pull request #316). |
| `Sealed-ExpiryEndsAvailability` | **Holds**, 46 states | The adapter's timer, while the adapter runs. |
| `SealedDeadAdapter-ExpiryEndsAvailability` | **Breaks**, 38 states | **Code wrong, narrow.** The ceiling needs a process to keep it. |
| `Free-FreeEndsEvents` | **Holds**, 16 states | `forget` drops every unread event. |
| `Free-FreeEndsReports` | **Holds**, 16 states | The child left the registry, so the daemon refuses the report. |
| `Free-FreeEndsActs` | **Holds**, 16 states | The parent's own tool refuses a freed child. |
| `Free-FreeEndsReading` | **Holds**, 16 states | The same, for a read. |
| `FreeBypass-FreeEndsActs` | **Breaks**, 9 states | **Model only**: a caller that skips its own client. |
| `FreeBypass-FreeEndsReading` | **Breaks**, 10 states | **Model only**, through `relay-read`. |
| `FreeLocal-FreeEndsReading` | **Holds**, 16 states | A child on the parent's machine has no relay to ask. |
| `Report-CollectedOrRefused` | **Breaks**, 5 states | **Code wrong today.** Issue #310. |
| `Report-NeverSilent` | **Breaks**, 5 states | **Code wrong today**, stated as the silence. |
| `ReportForward-CollectedOrRefused` | **Holds**, 15 states | Pull request #314 covers the case it handles. |
| `ReportForward-NeverSilent` | **Holds**, 15 states | The weaker claim #314 can make alone. |
| `ReportNoLink-CollectedOrRefused` | **Breaks**, 5 states | **Code wrong, in #314 as it stands.** The forward needs a link. |
| `ReportRefuse-CollectedOrRefused` | **Breaks**, 5 states | **Code wrong, in #310's second answer.** |
| `Report-NoReportTwice` | **Holds**, 15 states | The receipt makes a second copy harmless. |
| `ReportNoReceipt-NoReportTwice` | **Breaks**, 11 states | **Model only**, a daemon without a receipt. |

## Traces

### A card the owner wrote stops at the inbox

`Answer-NeverStranded`, 5 states:

```
Init → Connect(t1-a) → Answer(card 1)   ✗ NeverStranded
```

The person's own command wrote card 1 with the owner token, as the reporter of #183 did. The session connects with its paired token `t1`, and that connection is the only one. `flush` builds its key from the card's token, `owner` and a newline and the agent id, and no stream keeps that key.

The answer waits undelivered. The function has no logger, so nothing records why.

`AnswerSilence-NoSilentDrop` reaches the same state one step later, with `tried = TRUE` and `why = FALSE` for that card. Issue #183 asks for both halves of a fix, and the model prices each one.

`Answer-NoSilentDrop` adds the `else` branch that records why. The run holds, and a person who sees `answered` can read what happened.

`AnswerOwnerRoute-NeverStranded` routes an owner-written card by agent id, the rule `deliverSent` already uses (`inbox.ts:3314`). It holds at 180 states. Agent-written cards keep the token rule, because the isolation below needs it.

Routing every card by agent id costs that isolation. `AnswerAgentRoute-NoStrangerGetsIt` breaks in 21 states: client `t2` receives the answer to a card that `t1` wrote. `test/unit/inbox.test.ts` keeps that isolation, so a fix has to keep both properties.

`AnswerAgentRoute-NeverStranded` shows the other side. It reaches 324 states with no breach.

### A granted value opens in the parent, not the child

`SealedParentKey-OnlyGranteeHolds`, 5 states:

```
Request → PersonGrants → Deliver → ParentOpens   ✗ OnlyGranteeHolds
```

The child's adapter made a key and asked for `OPENAI_API_KEY`. The person granted a candidate from a source. The inbox seals the answer to the key on the card, and today a card can carry only the key of the session that posted it: `SecretRequests.prepare` overwrites whatever key the caller placed (`src/integrations/secrets.ts`).

So the parent's session opens the value. The child receives nothing.

The composition leaves this breach open, not either code. The inbox already seals to any RSA key a card names, as #209 records. What is missing is a `recipient` placement that carries the child's public key and doesn't keep a private half, which #316 asks of your-attention.

With `CardKey = "recipient"`, `Sealed-OnlyGranteeHolds` holds in 46 states. The parent forwards a ciphertext it cannot open. Only the child's adapter writes the file.

The same spec shows what keeps the value out of the ledger. `Sealed-RecordCarriesNoValue` holds because `secret_seal` refuses any field that is not a sealed value, so a session that opened a card's value cannot write it into the record. Turn that refusal off in `SealedPlainForward-RecordCarriesNoValue` and the value appears in the record within 6 states.

### A revoke that crosses a grant still in flight

`Sealed-RevokeStopsNextRead`, 25 states:

```
Request → PersonGrants → Deliver → ForwardSealed → Push
→ RevokeByPerson → CrossRevoke → WriteFile   ✗ RevokeStopsNextRead   (told = TRUE, childFile ∈ plain)
```

`Push` hands the ciphertext to the child's adapter. The person revokes, and `CrossRevoke` runs the adapter's `drop`. That function looks the request up in a table the grant has not entered yet, finds nothing, and returns.

The adapter then opens the ciphertext already in its hand and writes the file.

So the value stays on disk after the revoke, until the grant's ceiling. `revokeGrant` refuses to revoke twice, which leaves the record with one revocation and the adapter with none.

The code does exactly this. In pull request #316 the handler for a delivered grant awaits `openSealed` before it writes the file and calls `hold`. The handler for a revoke calls `drop`, which returns early when `values` has no entry for the request. A revoke line can arrive in that await window.

The fix belongs at the adapter: remember which requests the parent revoked, and check that set before `hold`. Delete the file again when the write already happened.

`Sealed-RevokeStopsRead` states the wider claim, and it breaks in every configuration. With the relay up, a command runs between the person's revoke and the delete arriving at the child. The window is one model turn in the parent, and in practice as long as the parent's model takes to call `secret_revoke`. The inbox cannot close that ordering.

`SealedRelayDown-RevokeStopsRead` is what the code can close and doesn't. `secret_revoke` awaits the transport and discards its failure (`catch(() => {})`), so a route to the child that fails leaves the file waiting for its ceiling. The record does not report the failed revoke. The record marks the grant revoked, while any process of that user can still read the value, for up to a day.

### A ceiling held by a process that ends

`SealedDeadAdapter-ExpiryEndsAvailability`, 38 states:

```
… → WriteFile → AdapterDies → CeilingMissed   ✗ ExpiryEndsAvailability
```

The adapter deletes the plaintext at the grant's ceiling with `setTimeout`, and that timer belongs to the process. When the child's harness ends before the ceiling, nothing deletes the file. A value granted for fifteen minutes remains on disk after its grant ended.

`clearEarlierFiles` removes it when a later adapter of the same child starts. That covers a resume. A child that never comes back leaves the file, and on the parent's own machine any process of the same user can read it.

`Sealed-ExpiryEndsAvailability` holds in 46 states while the adapter runs to its ceiling. One comment in #316 states the same fact: a value written by an earlier process of the session loses the timer that would have deleted it.

### Freeing, at the tool and on the wire

`Free-FreeEndsEvents`, `Free-FreeEndsReports`, `Free-FreeEndsActs` and `Free-FreeEndsReading` hold in 16 states each. `agent_free` writes the far machine's `freed` mark first, gives each side a book with one token, and then drops the child from the registry. `forget` clears the watcher's state and its unread events.

A report after a freeing gets a refusal, because no parent holds the child. A message to a freed relay record needs the pair's token.

Refusals for the other acts belong to the parent's client, not to the daemon. `agent_restart`, `agent_retire` and `agent_read` refuse a freed child in the client (`freedNotice`), and nothing behind them checks the far record's `freed` mark. `relay-read` (`src/daemon/server.ts:1036-1044`) answers a transcript from a harness, a session and a cwd, and asks for no record at all. Meanwhile the parent's `freed` history keeps the child's session and cwd (`src/core/free.ts:140`).

So `FreeBypass-FreeEndsActs` breaks in 9 states, and `FreeBypass-FreeEndsReading` in 10.

Both rows are the model's, not the code's. A caller that skips its own client is a process of the same user, and the same user is the boundary #209 states the daemon cannot hold.

The freed relationship rests on the former parent's own client. A guard on the wire, the way `relayMessage` already guards a freed child's message with the pair's token, would put it where the daemon can keep it. `FreeLocal-FreeEndsReading` holds, because a child on the parent's own machine has no relay link to ask.

### A report with no collector

`Report-CollectedOrRefused`, 5 states:

```
Init → Report → Quit   ✗ CollectedOrRefused   (outbox = "waiting", record = "exited")
```

The child's machine writes the report to its outbox. The parent's daemon then records the child's exit. That daemon dials a machine only for a child it holds there (`src/daemon/relay-links.ts:194`), so nobody comes for the report.

Issue #310 reports the order that happens in practice, exit first and reports after. Both orders leave the same hole, and the model finds the shorter one.

Each configuration prices a different answer.

`ReportForward-CollectedOrRefused` holds in 15 states. Pull request #314 hands the entry to a daemon on a machine the child's machine already reaches. `routeReport` still finds the child local for an exited record, and `acceptLocalReport` writes the parent's spool without checking for an exit. The parent's spool takes the report.

`ReportNoLink-CollectedOrRefused` breaks. The forward needs a link the child's machine already holds for a child of its own, and a machine whose last child there exited keeps none.

`ReportRefuse-CollectedOrRefused` breaks, and this row deserves a second read. Refusing `parent_report` for a child the record marks exited, the second answer of #310, stops the next report. It does nothing for the report already in the outbox, which is the one in the trace.

`Report-NeverSilent` states the weaker claim #314 can make alone: `bellwether doctor` names the parent that owes the report and what an operator can do. It breaks today and holds with #314, even without a link. `NoReportTwice` holds while the receiving daemon keeps the receipt, and `ReportNoReceipt-NoReportTwice` shows the second copy that arrives without it.

## Limits

- **The same user.** Both daemons take an adapter's identity on trust (`src/core/send.ts`, and #209's threat model). A process of the same user can claim a child id and answer a key request with its own key. It can also read a transcript by session. The `ParentBypassesTool` rows sit on that boundary, and no invariant here claims otherwise.
- **The value inside a command.** The child's command receives the file's path, and the session can print what it reads. Bellwether does not mask command output, and its docs say so. The invariants here stop at the file.
- **Time.** Both systems bound a grant with clocks, and the model treats a clock as a step. A ceiling that falls between two steps stays outside the model. I call `RevokeStopsRead` one turn wide rather than millisecond thin.
- **A card beyond its answer.** `Answer.tla` stops at delivery. The rest of a card's life, including who may answer it, lives in `src/core/inbox.ts` and its unit tests.
- **Machine failures.** No spec here crashes a daemon mid-write. `bellwether/model` covers that for Bellwether's own records, and its `Crossing.tla` covers a session moving between machines.

## Fixes and owners

The revoke that crosses an in-flight grant comes first, and it belongs to pull request #316, which builds that path now. A revoked set the adapter checks before it writes a file, and a second delete when the write already happened, close it.

The swallowed relay failure in the same change comes second, because it reports a revocation as done while any process of that user can still read the value.

The third is #183's missing `why` branch. One `else` at `inbox.ts:3432`, and the change needs nothing else.
