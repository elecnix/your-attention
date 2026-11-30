# A card's answer, when the session that posted it has gone

A card belongs to the session that posted it, and the inbox delivers its answer to that session's stream. A session that lasts a minute leaves a card that no stream will take, so the answer waits for a reconnect that never comes. The person then posts the question again from a session that lasts longer. The change removes that second post.

The trigger is the answer. When the person answers a card and no stream of the card's agent can take the answer, the inbox walks the chain above that agent inside the same request. A card that merely waits does not move, and a session that is asleep keeps its card.

## Today's behaviour

The answer route stores the answer and then calls `flush` on the card's agent (`src/core/inbox.ts`). `flush` delivers through `streamsFor`, which finds only streams whose credential carries the card's token. With no such stream, the answer waits in the outbox, `deadLetters` lists it, and the card shows **Not connected**, which the page computes from the presence row rather than from a stored sentence (`web/queue.js`).

Presence is all the inbox knows about a session: a stream that is open, or one that closed two seconds ago, and a row that keeps `leftAt`. A closed stream does not prove a session ended, because a laptop lid and a finished child look alike. So the card reads **Not connected** and never claims the session has gone, which is [DP18](../PRINCIPLES.md#dp18-each-card-shows-if-its-agent-is-listening-busy-or-not-connected).

The inbox cannot name the session above the posting one. The harness cannot either: the pi extension knows one thing about a session, `pi:<its own session id>`, and pi records a parent only for a fork or a clone, as a path to a session file. A child started as its own process records no parent at all, and the Claude Code channel matches it. Parentage belongs to whatever started the session, which sits outside the inbox.

That is why the only source of an ancestor today is the ancestry call in `src/integrations/bellwether/`. It asks Bellwether for the chain above an agent and moves a card when Bellwether reports a retirement. The dependency runs one way only: the inbox sends the question, and the supervision tool learns nothing about the inbox.

## The chain, recorded with the card

The card gains one optional field, `successors`, which records what the inbox learned about the sessions above the poster, and when.

```json
{"successors": {"chain": ["pi:9a01…", "pi:44de…"], "at": 1732982400000}}
```

A card whose question could not be answered carries the same field with no `chain`, and a `problem` that says why.

```json
{"successors": {"at": 1732982400000, "problem": "the command took longer than 5 seconds"}}
```

The chain is ordered nearest first and holds at most 8 entries. Each entry is the same `<harness>:<session>` string that the card's `agent` holds. The post body takes `successors` as a list of agent ids, the CLI takes `--successor` once per entry, and a revision may replace the field.

The inbox checks each entry before it stores it. An entry holds 1 to 80 characters, the limit `reassign` already applies to a new agent, and it carries no line break. It does not repeat another entry, and it does not name the card's own agent. A post that carries more than 8 entries is a 400. A post that carries the field at all on a system card, or on a card with `deliver: "none"`, is a 400 too, because no session waits on such a card. A post without the field is unaffected on every kind of card.

A posting client may name the chain itself, and the inbox stores the list as given once it passes those checks, with `at` set to the moment of the post.

Otherwise the inbox sends one question to an adapter, a command configured on the inbox.

```json
{"schema": 1, "agent": "pi:1f3c…", "card": "abc123"}
```

The adapter replies with the sessions above that agent, nearest first.

```json
{"schema": 1, "chain": ["pi:9a01…", "pi:44de…"]}
```

The inbox checks a reply the way it checks a declared list. `schema` must be 1, and `chain` must be an array of at most 8 agent ids. The inbox drops a duplicated entry and one that names the poster. It reads presence itself and takes only order from the adapter, so an adapter never has to judge which session runs.

A reply with `"chain": []` stores an empty chain, which says that the inbox asked and no session sits above the poster. A reply the inbox cannot read stores the time and a `problem` instead, and the inbox logs the reason once: a missing field, another schema number, a value that is not a string, more than 8 entries, a command that fails, and a command that takes longer than five seconds. It never stores a chain it could not read.

Which of those fills the field depends on the card.

| Case | `successors` on the card | At answer time |
| --- | --- | --- |
| the post names them | the chain, after the checks | the walk follows it |
| no field, an adapter configured | the reply's chain, or a `problem` | the walk follows it, and asks again when `at` is older than the card's last change or a `problem` is recorded |
| no field, no adapter | the field is absent | nothing changes |
| a system card, or `deliver: "none"` | a post carrying the field is a 400; one without it is unaffected | no answer reaches it |

## When no adapter is configured

The adapter is optional, and a deployment does not need one. With no adapter configured and no `successors` in the post, the card stores no `successors` key at all. The answer route then runs the statements it runs today, in the same order: it stores the answer, calls `flush` on the card's agent, and `deadLetters` lists the answer when no stream can take it. No subprocess starts, no card changes hands at answer time, no event is emitted, and the answer row is the one this version writes today.

The sentence on the card is the one visible difference, and it says that this inbox was not told which sessions sit above this one, so the answer comes to the person. That is a weaker statement than "no session above it can take the answer", and the only true one: without an adapter the inbox never asked.

The ancestry call that exists today becomes the default adapter rather than a special case in the core. An installation that has it keeps its behaviour, and one that uses another supervision tool replaces a command.

## The sentence on the card

The stored chain does not promise a listener, so the page computes the sentence beside the presence pill from the field and the current presence, the way it already computes the pill. One of five sentences follows from what the card holds.

When at least one entry has a stream, the card reads *If this session ends before you answer, your answer goes to `<name>`*, and `<name>` is the first such entry. The sentence names the session the walk tries first, and the walk takes the next one above it when that session cannot take the answer.

When the chain holds at least one entry and none of them has a stream, the card reads *If this session ends before you answer, the answer comes to you unless a session above it can take it when you answer.*

When the chain is empty, the card reads *No session above this one can take your answer, so if it ends before you answer, the answer comes to you, unless a session above it can take it when you answer.* A root session gets this, and so does a freed agent.

When the field records a `problem`, the card reads *The inbox could not read the chain above this session, so if it ends before you answer, the answer comes to you, unless a session above it can take it when you answer.*

When the card carries no field at all, the card reads *This inbox is not told which sessions sit above this one, so if it ends before you answer, the answer comes to you.*

The person reads the sentence before he writes, and the walk at answer time follows the same rule the sentence describes, so the outcome matches what he read.

## The walk, at the moment the inbox saves the answer

The answer route changes in one place, after it stores the answer and before it delivers.

1. When a stream of the card's agent carries the card's credential, delivery happens exactly as it does now. A connected session never loses its card.
2. When the card carries no `successors` and the inbox has no adapter configured, the walk does nothing. That is the no-adapter case, and the answer route behaves as it does today.
3. Otherwise, with an adapter configured and the field absent, carrying a `problem`, or older than the card's last change, the inbox asks the adapter. It captures the card and the answer first, and reads the card again after the request. The read after the request keeps one writer: a claim, a close or a second answer that arrives meanwhile takes effect first, and the walk stops.
4. The walk takes the first candidate whose presence row is online, then sets the card's agent and token through the same `reassign` the retirement path uses. A flush follows. The card records the move with its reason, and the successor receives the same `reassigned` notice as today.
5. When that flush hands the answer to no stream, the candidate took the card without taking the answer, so the walk continues to the next candidate in the same pass. A stale presence row costs one hop and not the answer.
6. When the walk has moved the card at least once in this pass and runs out of candidates, the inbox reassigns the card with no successor, even when one of them still shows an online presence row. It reads **No agent left** with the reason, the answer waits in the outbox as `undelivered`, and the page shows that no session can receive it. A card whose chain is empty never moves, so this step never runs for it. The walk judges by what a stream took, never by what a presence row claims.

The walk runs inside the answer request, which already waits on file writes and privileged runs. The inbox stores the answer before the walk starts, so a slow adapter costs the page a moment and never the answer. A walk that does not finish leaves the card where it was, which is today's behaviour.

## A freed agent

A freed session has no parent to report, and the card must say so before the person answers rather than at answer time. A free ends supervision in both directions: the parent's record stops naming the child, and the child's record stops naming the parent.

An ancestry call about such a session answers with no level above it. Bellwether either holds no record of the session or answers with a known agent whose chain is empty, and a chain that stops at a machine boundary names no reachable level either.

So a card from a freed session is the empty-chain case. The adapter answers with `"chain": []`, the card reads *No session above this one can take your answer*, and the walk at answer time has no candidate to move to. It moves nothing, because a free is not a retirement and the session may still run: the card's answer belongs to it for as long as its stream is open. Once that stream goes, the answer waits for the person as any orphaned card does, and another session may claim it. [Handing a card to a session the person picks](https://github.com/elecnix/your-attention/issues/338) is the escape hatch, and it is separate work.

## Tests

Unit tests, with in-memory storage and a stubbed adapter:

- posting with an adapter configured stores the chain the adapter replied with, in its order, and asks once per card;
- posting with no adapter stores no `successors` key, and an answer to that card moves nothing and emits no event;
- posting with an adapter that fails, or that answers past five seconds, stores the time and a `problem` and logs once;
- a post that names more than 8 successors, repeats one, names its own agent, or arrives with the field on a system card is refused with a 400, and a post without the field on such a card is accepted;
- an adapter reply with another schema number, a value that is not a string, or more than 8 entries stores a `problem` and logs once;
- a reply whose only entry names the poster stores an empty chain, and one that names the poster beside `pi:b` stores `["pi:b"]`;
- a card whose adapter failed at post is asked again when its answer arrives, and one whose field is older than the card's last change is asked again too;
- an answer to a card whose agent has an open stream moves nothing and delivers as today;
- an answer to a card whose agent has no stream and whose first heir has one moves the card to that heir, records the move with its reason, and delivers the same answer there, once;
- an answer whose whole chain has no stream and no online presence row moves nothing, and the answer records no delivery;
- an answer whose first candidate has an online presence row and no stream hops to the next candidate, and one with no next candidate ends with no agent;
- a freed agent's card stores an empty chain, shows the empty-chain sentence before the answer, and the walk moves nothing;
- a claim or a close between the adapter's reply and the write leaves the card as the claim or the close left it.

Integration tests run the real server and the CLI: post, stop the posting session's stream, answer, and assert that the successor's stream receives the answer event with the card already its own.

The page gets a browser test for each of the five sentences, because the sentence is computed from the field and presence, and a wrong one is a lie about where the answer goes.

## The change that follows this note

The walk writes a card's agent at answer time, which is a new interleaving between saving an answer, claiming a card and closing it. That change lands with a `model/` update and a row in the verdict table.

It amends [DP18](../PRINCIPLES.md#dp18-each-card-shows-if-its-agent-is-listening-busy-or-not-connected), which says a retirement reported by the tool that started the agent is the one thing that moves a card. It extends [DP19](../PRINCIPLES.md#dp19-an-answer-to-an-offline-agent-is-kept-and-agents-can-find-it), which already promises that the answer of a retired agent reaches a successor. It adds the card field and its two routes to `SPEC.md`, with the adapter's message and the sentences on the card.

It adds no timer, no watcher and no background pass. A card that merely waits never moves, and a sleeping session never loses its card. The inbox walks the chain only at the moment an answer exists.
