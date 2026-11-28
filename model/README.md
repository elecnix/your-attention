# Model of a granted secret record

A person grants an agent a secret. The inbox keeps a record of the grant: metadata, a deadline, and the value sealed to the session that asked for it. That session reads the sealed value with its token, and any live session of the same agent can request a fresh copy re-sealed to a key it names.

A revoke by the person, a forget by the person or the agent, or the deadline can end the record. The inbox never stores the plaintext.

A grant opens the record, and nothing opens it again afterwards.

Before any of this code exists, one question matters: which sequences of the record's actions can give the value to a principal that should not have it, or leave a ciphertext under a record that has ended? Those actions run from a read and a hand-on through a revoke, a forget and an expiry, to a session ending and a sweep.

## The record and its actions

One record is enough, because each invariant is about one record's life. A configuration chooses whether that record is source-backed, which is what makes hand-on possible.

| Variable | Meaning |
| --- | --- |
| `state` | `"none"` before the grant, then `"live"`, `"revoked"`, `"expired"` or `"forgotten"` |
| `ct` | whether the inbox still stores the sealed ciphertext |
| `meta` | whether the inbox still lists the record's metadata |
| `live` | the sessions whose key is alive, so their token authenticates |
| `holders` | the principals that can read the plaintext `VALUE` |
| `plain` | whether the inbox itself stores the plaintext |
| `pendingWho`, `pendingStart` | the session whose hand-on waits on the source, and when it asked |
| `endedAt` | when a revoke or a forget ended the record, `0` for none |
| `lastKind`, `lastWho`, `lastStart`, `lastFinish` | the last request that returned a value |
| `clock` | every step advances it by one |

`Principals` contains the sessions, `"inbox"` and `"person"`. Membership in `holders` means that principal can read the plaintext. `holders` is a variable, so the invariants say something about who has the value rather than restating the code. `ct`, a boolean, is the ciphertext. Plaintext never appears as a string in the state. `plain` is the marker for the one thing the inbox must not store. Only the `Leaks` defect writes it.

Constants fix each session's agent. `Poster` is the session that posted the card, and its token is the record's token. `SameAgent` contains the record's agent's other sessions, and `OtherAgent` contains a different agent's sessions. `Grantee` is `{Poster}` with `SameAgent`.

| Action | What it does |
| --- | --- |
| `Grant` | the person answers the card, the source seals the value to the posting session's key, and the record appears |
| `Read` | the posting session's token asks for the stored ciphertext, in one step, because the inbox has no await between its check and its answer |
| `HandOnStart` | a live session of the record's agent requests a re-seal of a source-backed record to a key it names. The inbox checks liveness, then the source takes real time |
| `HandOnAnswer` | the source answers and the inbox returns a value, after the re-check when `RecheckLiveness` is true |
| `HandOnRefuse` | the re-check failed, so the inbox answers nothing |
| `Revoke` | the person revokes the record |
| `Forget` | a live session of the record's agent gives the record up, and the record reads `"forgotten"` |
| `ForgetPerson` | the person gives the record up through the same route without an agent session, which writes `"forgotten"` too |
| `Expire` | the clock passed the deadline and the inbox writes the dead state down |
| `SweepCt`, `SweepMeta` | the sweep deletes a dead record's ciphertext, then its metadata |
| `EndSession` | a session's key ends, so nothing can open the value sealed to it again. A hand-on it had in flight keeps going |
| `LeakPlaintext` | the defect that `Leaks` enables: the inbox cached the opened value |
| `Tick` | time passes, which lets the deadline pass while the source works |

A session ending doesn't cancel its hand-on. The inbox has already asked the source. The source seals the fresh copy to the key that the session named, and the answer leaves on the request's connection. When that session has ended, nobody reads the response and the session never opens the value.

The inbox doesn't store anything either way, and the model still counts the request as answered for `RevokedStopsRead` and `ExpiredNoHandOn`.

Rather than store liveness, the model derives it from the clock: `Live == state = "live" /\ clock < Deadline`. Every route reads it, so the record serves nobody from the instant its deadline passes, before `Expire` writes the dead state down. `DeadHasNoCiphertext` reads the stored state, so the ending step must clear the ciphertext itself.

A clock orders a trace and bounds it. `Deadline` is three steps and `MaxClock` is five. `s1` posts the card, `s2` is another session of the same agent, and `s3` belongs to another agent. A trace of four actions is the longest below, so the same bound that passes an invariant also finds the shortest breach in its sibling configuration.

It also leaves out the cryptography, the card that offers the grant, the sources' own storage and the network. One hand-on runs at a time, which bounds the state count. If two ran at once, they would interleave, and each would pass or fail its own re-check.

OTP keys and the privileged-action broker follow a different path, so the model leaves them out too. The record's `endedBy` field stays out as well. Each ending has its own state, and no invariant reads whether a forget came from the person or the agent.

## How to run

`everystate` is a TLA+ model checker written in Rust, and it runs without Java:

```sh
npm install -g everystate     # or: brew install mattzcarey/tap/everystate
./run-all.sh
```

`run-all.sh` runs every one-invariant configuration through `check.sh`. Each line gives the exit code, the invariant, the number of distinct states and the action names of the shortest trace. Exit `0` means the invariant is true at that bound, and exit `12` means a reachable state breaks it. Set `EVERYSTATE` to point at the binary's path if you keep it elsewhere.

One configuration on its own:

```sh
EVERYSTATE_MEMORY=2G ./check.sh -json -workers 2 -config SecretGrant-RevokedStopsRead.cfg SecretGrant.tla
```

I copied `check.sh` from `bellwether/model/check.sh`. It stops the checker once the process tree passes a memory ceiling: 2G here, or the size in `EVERYSTATE_MEMORY`.

The checker keeps every state it has seen in memory and doesn't offer an option that bounds it, so a configuration whose state space has no bound grows until the machine swaps. On 2026-11-27 one such run reached 19.8 GB on a 32 GB machine, filled its 16 GB of swap, froze the desktop for two minutes, and ended only when the kernel's OOM killer chose it. Never run `everystate` on these models without the wrapper.

The whole set took 4.5 seconds on this machine, the slowest configuration included. That leaves room under the 120 second budget.

## Verdicts and traces

`EVERYSTATE_MEMORY=2G ./run-all.sh` produced this table on 2026-11-28. The state count gives distinct states, and the trace lists actions only, without the initial state.

| Invariant | Configuration | Verdict | States | Shortest trace |
| --- | --- | --- | --- | --- |
| `ValueOnlyGrantee` | `SecretGrant-ValueOnlyGrantee.cfg` | **Breaks**, exit 12 | 32 | `Grant -> HandOnStart -> HandOnAnswer` |
| `ValueOnlyGrantee` | `SecretGrantPosterOnly-ValueOnlyGrantee.cfg` | Passes, exit 0 | 527 | none |
| `ValueOnlyAgent` | `SecretGrant-ValueOnlyAgent.cfg` | Passes, exit 0 | 1114 | none |
| `ValueOnlyAgent` | `SecretGrantNoAgentCheck-ValueOnlyAgent.cfg` | **Breaks**, exit 12 | 42 | `Grant -> HandOnStart -> HandOnAnswer` |
| `RevokedStopsRead` | `SecretGrant-RevokedStopsRead.cfg` | Passes, exit 0 | 1114 | none |
| `RevokedStopsRead` | `SecretGrantNoRecheck-RevokedStopsRead.cfg` | **Breaks**, exit 12 | 140 | `Grant -> HandOnStart -> Forget -> HandOnAnswer` |
| `RevokedStopsRead` | `SecretGrantNoRecheckRevoke-RevokedStopsRead.cfg` | **Breaks**, exit 12 | 128 | `Grant -> HandOnStart -> Revoke -> HandOnAnswer` |
| `ExpiredNoHandOn` | `SecretGrant-ExpiredNoHandOn.cfg` | Passes, exit 0 | 1114 | none |
| `ExpiredNoHandOn` | `SecretGrantNoRecheck-ExpiredNoHandOn.cfg` | **Breaks**, exit 12 | 80 | `Grant -> Read -> HandOnStart -> HandOnAnswer` |
| `DeadHasNoCiphertext` | `SecretGrant-DeadHasNoCiphertext.cfg` | Passes, exit 0 | 1114 | none |
| `DeadHasNoCiphertext` | `SecretGrantTyped-DeadHasNoCiphertext.cfg` | Passes, exit 0 | 424 | none |
| `DeadHasNoCiphertext` | `SecretGrantSlowSweep-DeadHasNoCiphertext.cfg` | **Breaks**, exit 12 | 10 | `Grant -> Revoke` |
| `WrongAgentNoValue` | `SecretGrant-WrongAgentNoValue.cfg` | Passes, exit 0 | 1114 | none |
| `WrongAgentNoValue` | `SecretGrantNoAgentCheck-WrongAgentNoValue.cfg` | **Breaks**, exit 12 | 42 | `Grant -> HandOnStart -> HandOnAnswer` |
| `PlaintextNeverStored` | `SecretGrant-PlaintextNeverStored.cfg` | Passes, exit 0 | 1114 | none |
| `PlaintextNeverStored` | `SecretGrantLeak-PlaintextNeverStored.cfg` | **Breaks**, exit 12 | 12 | `Grant -> LeakPlaintext` |

`SecretGrant.cfg` is the configuration used while writing the spec, with every invariant that the code keeps at once. `run-all.sh` skips it because its name has no invariant segment.

`ValueOnlyAgent`, `RevokedStopsRead`, `ExpiredNoHandOn`, `DeadHasNoCiphertext`, `WrongAgentNoValue` and `PlaintextNeverStored` also passed at `MaxClock = 7` and `Deadline = 4`, at 8,845 distinct states each. Those calibration runs used a temporary configuration with the same constants. The numbers in the table come from the wrapper.

## `ValueOnlyGrantee` breaks, and `ValueOnlyAgent` is the implemented property

The posting session is `s1`. `Grant` writes the record with the ciphertext sealed to `s1`'s key.

`HandOnStart(s2)` requests a copy sealed to `s2`'s key, and `HandOnAnswer(s2)` adds `s2` to `holders`. Now `s2` has the value, so `holders` is not a subset of `{Poster}` and the invariant fails at 32 states.

`ValueOnlyGrantee` asks for more than the design can deliver. Hand-on exists so that a record the posting session left behind can still serve the same agent, so a session other than the poster gets the value on purpose. If "the granting session" means one session id, the invariant can't be true while hand-on exists.

The property that the code keeps is `ValueOnlyAgent`: `holders` stays inside `{Poster}` with `SameAgent`, and never reaches the inbox, the person or another agent's session. That invariant passes at 1,114 states, and the sibling that drops the same-agent check breaks it at 42.

`SecretGrantPosterOnly-ValueOnlyGrantee.cfg` removes the agent's second session (`SameAgent = {}`), so hand-on can serve only the poster. `ValueOnlyGrantee` passes there at 527 states.

That isolates the cause: hand-on to a sibling session. No other action in the record's life adds a holder outside `{Poster}`.

## `ValueOnlyAgent` passes

`holders` never grows past `{s1, s2}`. `Read` adds only the poster. `HandOnAnswer` adds the asking session only while its key is alive. `EndSession` can only shrink the set.

Dropping the same-agent check breaks the invariant at 42 states: `Grant -> HandOnStart -> HandOnAnswer`, with `s3`, a session of another agent, doing the asking. The `WrongAgentNoValue` sibling produces the same trace.

## `RevokedStopsRead` passes at 1,114 states

A read takes one step, because the inbox has no await between its liveness check and its answer, so a revoke can't land inside one.

Hand-on has an await. `HandOnStart` records the session and the clock, `Revoke` or `Forget` can commit while the source works, and `HandOnAnswer` asks `FinishedLive` again before it answers.

`lastStart < endedAt <= lastFinish` marks a value returned to a request that straddled the record's end. With the re-check in place, an answering step can't run after the record ends, so the model never records such an interval.

Both breaking siblings drop `RecheckLiveness`, and together they show that the re-check is what stops the answer. The first sibling leaves the agent's `Forget` available and turns the person's forget off, and the checker finds `Grant -> HandOnStart -> Forget -> HandOnAnswer` at 140 states. While the source works, the record ends, and the answer still goes out.

The second sibling turns both forgets off, so the same breach comes through the person's revoke: `Grant -> HandOnStart -> Revoke -> HandOnAnswer`, at 128 states. That revoke is the one the requirement names.

`endedAt` records a `Revoke`, a `Forget` or a `ForgetPerson`. Each ends the record, and the design has no other ending. The invariant keeps the required name.

## `ExpiredNoHandOn` passes at 1,114 states

`HandOnAnswer` requires `FinishedLive`, which is `state = "live" /\ clock < Deadline`. The inbox refuses a hand-on that started before the deadline and finished at or after it, and that refusal is the whole point of asking liveness a second time.

Drop the re-check and the invariant breaks at 80 states, on `Grant -> Read -> HandOnStart -> HandOnAnswer`. At clock 2 the start passes the liveness check. Clock 3 is the deadline, and the answer leaves there. No `Expire` step appears in the trace. Liveness follows from the clock, so the deadline passes between the two steps of the await on its own, and the re-check exists for that case.

## `DeadHasNoCiphertext` passes with an immediate clear

One write does the clear. `Revoke`, `Forget`, `ForgetPerson` and `Expire` clear `ct` in the same step that writes the dead state, so no reachable state pairs a dead record with a ciphertext. A typed configuration, with `SourceBacked = FALSE`, passes as well at 424 states, so the result doesn't depend on the hand-on feature.

Move the delete into a later sweep step and the invariant breaks at 10 states: `Grant -> Revoke`. That configuration turns both forgets off, so the trace ends with the person's revoke. After the revoke, `ct = TRUE` survives until `SweepCt` runs, and that one state is enough.

The design says the sweep deletes a dead record's ciphertext "immediately", so the model reads that as the same write as the ending. Code that leaves the delete to a background pass opens this window.

## `WrongAgentNoValue` passes at 1,114 states

Every value that leaves the inbox goes to a session in `Grantee`. `Read` answers the poster's own token, and `HandOnStart` checks the session's agent while the record is still live. No action gives another agent's session anything, so `lastWho` always names a session in `Grantee`.

Dropping `CheckAgent` breaks the invariant at 42 states with `Grant -> HandOnStart -> HandOnAnswer`, where `s3` of the other agent asks and receives the value. The `ValueOnlyAgent` sibling removes the same step.

## `PlaintextNeverStored` passes at 1,114 states

`plain` stays `FALSE`, and `"inbox"` never joins `holders`. Only `LeakPlaintext` writes either, and that action exists only where `Leaks` is true. A state that could store the plaintext marker is in the model, and no step in the design writes it.

`SecretGrantLeak-PlaintextNeverStored.cfg` breaks it at 12 states with `Grant -> LeakPlaintext`: the inbox cached the opened value, as an answer path that caches it for a command's environment would. The person's own knowledge of a typed secret predates the record, so `holders` starts empty and the person never joins it. The model tracks what the inbox's flow does with the value, not what the person already knew.

## Design tensions

- **The implemented property is `ValueOnlyAgent`, and `ValueOnlyGrantee` is stricter than the design can hold.** Hand-on serves a sibling session on purpose, so the value leaves the granting session by design. The model reports `ValueOnlyGrantee` breaking at 32 states and `ValueOnlyAgent` passing at 1,114. The requirement's wording needs to name the agent, or hand-on needs to stay with the posting session.
- **A source-backed hand-on asks the source again.** The inbox can't re-seal a stored ciphertext without opening it, so the model has the source release the value again, sealed to the key that the asking session named. The record's stored ciphertext stays as it was. The design says the inbox "awaits the source", and this reading follows. On its own, "re-seal" could suggest an operation on the stored bytes.
- **"Immediately" must mean the same write.** `DeadHasNoCiphertext` is true only when the ciphertext goes in the step that ends the record. A sweep that runs a pass later breaks it, and the sibling configuration shows the state.
- **The model runs one hand-on at a time.** If two requests ran at once, they would only interleave. Each request passes or fails its own re-check. The count never changes a verdict.

## Scope and limits

The checker has not seen a recorded run, and it can't. The inbox's log records outcomes, not steps. Each verdict here is a statement about the model. To turn one into a statement about the code, write the test that replays its trace and watch it fail.
