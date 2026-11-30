# A card's answer, when the session that posted it has gone

A card belongs to the session that posted it, and the inbox delivers its answer to that session's stream. A session that lasts a minute leaves a card that no stream will take, so the answer waits for a reconnect that never comes. The person then posts the question again from a session that lasts longer. The change removes that second post.

The trigger is the answer. When the person answers a card and no stream of the card's agent can take the answer, the inbox walks the chain above that agent inside the same request. A card that merely waits does not move, and a session that is asleep keeps its card.

## Today's behaviour

The answer route stores the answer and then calls `flush` on the card's agent (`src/core/inbox.ts`). `flush` delivers through `streamsFor`, which finds only streams whose credential carries the card's token. With no such stream, the answer waits in the outbox, `deadLetters` lists it, and the card shows **Not connected**, which the page computes from the presence row rather than from a stored sentence (`web/queue.js`).

Presence is all the inbox knows about a session: a stream that is open, or one that closed two seconds ago, and a row that keeps `leftAt`. A closed stream does not prove a session ended, because a laptop lid and a finished child look alike. So the card reads **Not connected** and never claims the session has gone, which is [DP18](../PRINCIPLES.md#dp18-each-card-shows-if-its-agent-is-listening-busy-or-not-connected).

The inbox cannot name the session above the posting one. The harness cannot either: the pi extension knows one thing about a session, `pi:<its own session id>`, and pi records a parent only for a fork or a clone, as a path to a session file. A child started as its own process records no parent at all, and the Claude Code channel matches it. Parentage belongs to whatever started the session, which sits outside the inbox.

That is why the only source of an ancestor today is the ancestry call in `src/integrations/bellwether/`. It asks Bellwether for the chain above an agent and moves a card when Bellwether reports a retirement. The dependency runs one way only: the inbox sends the question, and the supervision tool learns nothing about the inbox.

## The chain, recorded with the card

A card gains an ordered list of the sessions above the poster, nearest first, and the posting client sends it with the card.

A posting client may name the chain itself. `--successor` on the CLI and a field in the post body give one or more agent ids, which the inbox stores as given.

Otherwise the inbox sends one question to an adapter, a command configured on the inbox.

```json
{"schema": 1, "agent": "pi:1f3c…", "card": "abc123"}
```

The adapter replies with the sessions above that agent, nearest first.

```json
{"schema": 1, "chain": ["pi:9a01…", "pi:44de…"]}
```

The inbox reads presence itself and takes only order from the adapter, so an adapter never has to judge which session runs.

A reply this version cannot read gives an empty chain. So does a command that fails, and so does one that takes longer than five seconds. The inbox logs the reason once, and it writes an empty chain rather than a wrong one.

Where nobody configures an adapter, every chain is empty, and the inbox behaves as it does today apart from the sentence on the card. The ancestry call that exists today becomes the default adapter rather than a special case in the core. An installation that has it keeps its behaviour, and one that uses another supervision tool replaces a command.

## The sentence on the card

The stored chain does not promise a listener, so the page computes the sentence beside the presence pill from the chain and the current presence, the way it already computes the pill.

When the first reachable session has a stream, the card reads *If this session ends before you answer, your answer goes to `<name>`.*

When the chain is not empty and no session in it has a stream, the card reads *If this session ends before you answer, the answer comes to you, because no session above it can receive it.*

When the chain is empty, the card reads *No session above this one can take your answer, so if it ends before you answer, the answer comes to you.*

The third form is what a root session gets, and what a freed agent gets. The person reads the sentence before he writes, so the walk at answer time confirms a fact he already had rather than surprising him.

## The walk, at the moment the inbox saves the answer

The answer route changes in one place, after it stores the answer and before it delivers.

1. When a stream of the card's agent carries the card's credential, delivery happens exactly as it does now. A connected session never loses its card.
2. Otherwise the inbox captures the card and the answer, asks the adapter when the chain is empty or older than the card's last change, and then reads the card again. The read after the request keeps one writer: a claim, a close or a second answer that arrives meanwhile takes effect first, and the walk stops.
3. The walk takes the first session in the chain with an online presence row, then sets the card's agent and token through the same `reassign` the retirement path uses. A flush follows. The card records the move with its reason, and the successor receives the same `reassigned` notice as today.
4. When that stream still cannot take the card, the walk continues to the next candidate in the same pass, so a stale presence row costs one hop and not the answer. With no candidate at all, the inbox reassigns the card with no successor. It reads **No agent left** with the reason, the answer waits in the outbox as `undelivered`, and the page shows that no session can receive it.

The walk runs inside the answer request, which already waits on file writes and privileged runs. The inbox stores the answer before the walk starts, so a slow adapter costs the page a moment and never the answer. A walk that does not finish leaves the card where it was, which is today's behaviour.

## A freed agent

A freed session has no parent to report, and the card must say so before the person answers rather than at answer time. A free ends supervision in both directions: the parent's record stops naming the child, and the child's record stops naming the parent.

An ancestry call about such a session answers with no level above it. Bellwether either holds no record of the session or answers with a known agent whose chain is empty, and a chain that stops at a machine boundary names no reachable level either.

So a card from a freed session is the empty-chain case. The posting client sends an empty chain, the card says *No session above this one can take your answer*, and the walk at answer time has one candidate, the person. It moves nothing, because a free is not a retirement and the session may still run: the card's answer belongs to it for as long as its stream is open. Once that stream goes, the answer waits for the person as any orphaned card does, and another session may claim it. [Handing a card to a session the person picks](https://github.com/elecnix/your-attention/issues/338) is the escape hatch, and it is separate work.

## Tests

Unit tests, with in-memory storage and a stubbed adapter:

- posting with an adapter configured stores the chain the adapter replied with, in its order, and asks once per card;
- posting with no adapter, or with a command that fails, stores an empty chain and logs once, and the card shows the empty-chain sentence;
- an answer to a card whose agent has an open stream moves nothing and delivers as today;
- an answer to a card whose agent has no stream and whose first heir has one moves the card to that heir, records the move with its reason, and delivers the same answer there, once;
- an answer whose whole chain is offline leaves the card with no agent, and the answer records no delivery;
- an answer whose first heir has a stale presence row hops to the next heir and delivers there;
- a freed agent's card stores an empty chain, shows the empty-chain sentence before the answer, and the walk moves nothing;
- a claim or a close between the adapter's reply and the write leaves the card as the claim or the close left it.

Integration tests run the real server and the CLI: post, stop the posting session's stream, answer, and assert that the successor's stream receives the answer event with the card already its own.

The page gets a browser test for each of the three sentences, because the sentence is computed from the chain and presence, and a wrong one is a lie about where the answer goes.

## The change that follows this note

The walk writes a card's agent at answer time, which is a new interleaving between saving an answer, claiming a card and closing it. That change lands with a `model/` update and a row in the verdict table.

It amends [DP18](../PRINCIPLES.md#dp18-each-card-shows-if-its-agent-is-listening-busy-or-not-connected), which says a retirement reported by the tool that started the agent is the one thing that moves a card. It extends [DP19](../PRINCIPLES.md#dp19-an-answer-to-an-offline-agent-is-kept-and-agents-can-find-it), which already promises that the answer of a retired agent reaches a successor. It adds the card field and its two routes to `SPEC.md`, with the adapter's message and the sentence on the card.

It adds no timer, no watcher and no background pass. A card that merely waits never moves, and a sleeping session never loses its card. The inbox walks the chain only at the moment an answer exists.
