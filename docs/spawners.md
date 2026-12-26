# Restarting a session to deliver its answer

A person answers a card, but the session that asked has disconnected. Today the answer waits. The inbox delivers it when the session reconnects or when the person picks a successor. Failing both, it moves to the dead-letter queue ([DP19](../PRINCIPLES.md#dp19-an-answer-to-an-offline-agent-is-kept-and-agents-can-find-it)). Today the system does not restart the session. A session that has stopped permanently never gets its answer, so the person asks again somewhere else.

This document decides who restarts that session, on which machine, under whose authority, and what the card says at each step. It covers an inbox on your own computer and the hosted inbox. The hosted inbox is a Cloudflare Worker, and it can't reach a machine behind a home router.

This document is in this repository because it defines part of the inbox protocol. It sets out a client role and the messages it sends, along with the card's sentences. A program that starts sessions needs only [SPEC.md](../SPEC.md) to serve an inbox. Bellwether is one such program, and its side is an issue in its own repository.

## The answer in short

- **Who starts it.** A *spawner* is a program on a machine. It keeps a connection to the inbox and starts sessions on that machine. The inbox never starts a process. It asks a spawner, and the card shows what the spawner replied.
- **Discovery.** A spawner pairs with the inbox once, as any device does, sending `{name, role: "spawner", hosts, machines}` where each machine is `{host, id}`. The person approves the machines it may serve, by host name and by machine id, and the pairing card shows both. A hello repeats the ids of the machines it serves, as it repeats their hosts, and every start lists the card's `machine` beside its `host`. The spawner then dials out and keeps a WebSocket open. The inbox never dials a spawner.
- **The machine id.** A posting client stamps its origin with its machine's id: the fingerprint of an ed25519 key the machine makes once and keeps at `machine-key` in the your-attention home. The inbox matches the spawner that approved that id before it matches a host name, so a Bonjour name that macOS changes after a collision never breaks an answer. An older card has only a host in its origin, and the host match serves it as before.
- **The hosted case.** The WebSocket delivers a request that the inbox has already stored, even while the Durable Object hibernates. A machine that sleeps receives the request when it reconnects.
- **Where.** On the machine where the session last ran, because its transcript is there. A hand-over sends the answer to another agent. The session never starts on another machine.
- **Parent link.** The session comes back under the session that holds it now: its parent, or the adopter that its parent's retirement named. With neither, it comes back as a root. It never becomes a child of the spawner.
- **Authority.** Only an act of the person starts a session through the inbox. An answer does so, and so does a hand-over to an offline agent. The card's **Start this session** command does too. An agent starts its own children through its spawner directly, never through the inbox.
- **What comes back.** A resume. It is the same harness session, which reconnects with the same agent id, so the inbox delivers the answer through its own stream. The request has no answer text. A consultation never takes a card's answer.
- **Failure.** Each step has a bound, enforced by the platform alarm. Each miss puts one sentence on the card. The card never says that a session ended.

## Terms

- **Spawner.** A client of the inbox, with its own token role. It can start a session on the machines it serves. Bellwether offers one through a plugin. Anyone can write another.
- **Host.** A machine name as a card's `origin.host` gives it: the short name that the machine's `uname -n` prints, up to its first dot.
- **Machine id.** The fingerprint of the ed25519 key a machine keeps at `machine-key`, which a card's `origin.machine` and a spawner's pairing and hello carry. It stays the same through a rename, so it decides the match before the host does.
- **Resume.** Starting a harness again on an existing session, so that the session reconnects to the inbox as the same agent id, `<harness>:<session>`.
- **Consultation.** Starting a harness on an existing session to ask it questions, as `bellwether knowledge consult` does. The session reports to nobody, and the work stays where it ended.
- **Start request.** One record in the inbox that asks one spawner to resume one session for one card. It has a key, a state, and the spawner's last answer.

## The rule that splits the work

**The inbox stores what the person said and sets who may receive it. A spawner manages processes. Neither reads the other's records.**

| Owner | Owns | Never does |
| --- | --- | --- |
| The inbox | the card, the answer, presence, the chain of successors, the start request and its state, the sentence on the card, the decision to ask | start a process, name a harness binary, read a spawner's files, choose a pane |
| A spawner | choosing the harness command, the working directory, the pane or the process; checking that no copy of the session runs; restoring the parent link; reporting each step | read a card's text or its answer (a carrier opens the one approval sealed to its own key), answer a card, move a card, decide that a session ended |
| Bellwether, as one spawner | its records, its guards (load band, `RESUME_CAP`, one live copy, dedupe, worktree recovery), the parent and adopter records | anything the inbox owns |

**The test.** A second spawner, written by someone else, can serve the same inbox if it follows the messages in this document. The pairing card shows the inbox only a display name, a list of hosts and their machine ids. No branch in the inbox reads that name. The reference spawner in `examples/spawner/` is that second spawner, and the conformance suite runs against it.

### The direction this replaces

In Bellwether, the plugin bus ([elecnix/bellwether#538](https://github.com/elecnix/bellwether/pull/538)) makes the inbox dial *into* the daemon socket as an attached plugin and send `resume-request` there. That works for an inbox on the same computer as the daemon. That approach fails for the hosted inbox, which cannot open a Unix socket on a machine. The design also makes the inbox a Bellwether client, so a second spawner would require the inbox to learn a second protocol.

This design keeps Bellwether's `resume-request` and every guard behind it ([elecnix/bellwether#545](https://github.com/elecnix/bellwether/pull/545)). It moves only the connection. A Bellwether plugin dials the inbox and takes start requests. It hands each one to its own daemon as a `resume-request`. The inbox speaks one protocol to every spawner, local or hosted. Agents keep dialling out, as [DP39](../PRINCIPLES.md#dp39-agents-connect-to-the-inbox-from-wherever-they-run) says.

## Discovery

### Pairing

Like any client, a spawner pairs ([DP38](../PRINCIPLES.md#dp38-every-client-proves-who-it-is-even-on-a-lan)), with `POST /v1/pair {name, role: "spawner", hosts, machines}`. Its `hosts` list names the hosts it asks to serve, at most 16, and `machines` lists at most 16 `{host, id}` pairs for the same machines. The person approves or denies the whole request on a pairing card that shows the name, the code, each host and each id. The token's record keeps the approved hosts and ids.

A spawner that will also type approved sentences is a carrier, and pairs with `carrierKey` as well. The reference spawner does so with `pair --carrier`, and keeps the private key and the pinned passkey in `carrier.json`, mode 0600. Its `trust` command pins a passkey the page offered, after the person compares fingerprints ([SPEC.md, "Enrolling a carrier"](../SPEC.md#enrolling-a-carrier)). A carrier says `type` in its hello, with the credential id of the passkey it pinned, and then receives `type` frames for the approvals the person signs for it ([SPEC.md, "Delivering to a carrier"](../SPEC.md#delivering-to-a-carrier)). `run` reads the pin when it connects, so restart `run` after `trust`. It types through herdr, keeps a journal and its nonces in files, and reports `type-sent` or `type-failed` for each frame. The reasons of `type-failed` are the seven that [SPEC.md, "Delivering to a carrier"](../SPEC.md#delivering-to-a-carrier) lists, among them `refused` for a failed check of the sealed approval, `expired` for a payload whose time ran out, and `uncertain` for an id it started and never finished.

Once `trust` has pinned a passkey, restart `run`. From then on, an approval on a card from that machine opens a passkey prompt when you send the answer. After it types, the carrier reports the SHA-256 of what your passkey signed, and the card shows a difference if there is one ([SPEC.md, "The digest of a signed approval"](../SPEC.md#the-digest-of-a-signed-approval)). The digest is not a defense against the operator of a hosted inbox. A passkey prompt shows the origin and not the sentence, so a hosted operator who serves changed page code can show the owner one sentence and sign another. Use a carrier with a hosted inbox only when you trust its operator.

A spawner may declare fewer hosts when it connects, as when one of its machines is offline. It may never declare more. To serve another host, it pairs again. A compromised spawner cannot widen the hosts it serves without a card the person approves.

On your own inbox, a spawner on the same machine reads `server.json` the way an agent does ([Which inbox a client uses](../AGENTS.md#which-inbox-a-client-uses)). It still pairs once for its own `spawner` token, because an `agent` token must never start a session.

### Finding the inbox

A spawner finds its inbox the way a session on the same machine does, in the order that AGENTS.md gives: `YOUR_ATTENTION_URL`, `client.json`, then `server.json`. On a LAN, it may also browse `_cardinbox._tcp` ([DP37](../PRINCIPLES.md#dp37-on-a-local-network-the-inbox-advertises-itself)). So the spawner serves the inbox that the machine's sessions post to. The person configures one inbox per machine, as [DP42](../PRINCIPLES.md#dp42-one-inbox-for-all-agents) already asks.

### Connecting

Connection starts with `GET /v1/ws?spawner=<id>`, sent with the spawner's token. It generates a stable `id` once and keeps it. Its first frame is:

```json
{"type": "spawner-hello", "protocol": 1, "self": "vandenberg", "hosts": ["vandenberg", "hawthorne"], "machines": [{"host": "vandenberg", "id": "0123456789abcdef0123456789abcdef"}, {"host": "hawthorne", "id": "fedcba9876543210fedcba9876543210"}], "harnesses": ["claude", "pi"], "capabilities": ["resume"], "instance": "<per process>"}
```

The inbox keeps a presence row per spawner, as it does per agent ([DP34](../PRINCIPLES.md#dp34-presence-comes-from-connections-and-it-survives-hibernation)). The row records the spawner's connection state, `leftAt`, and the hosts, machine ids, harnesses, capabilities, `self` and `instance` of the last hello. The Cloudflare build stores the hello in the socket attachment, so a hibernated inbox still knows its spawners. A second connection with the same id and token closes the first.

`capabilities` leaves room for other machine-side work. A carrier lists `type`, which is how an approval sent from the hosted inbox ([#341](https://github.com/elecnix/your-attention/issues/341)) reaches a pane: the connection carries `type` frames and their reports, as [SPEC.md](../SPEC.md#delivering-to-a-carrier) says.

A spawner whose machine runs herdr lists `focus`. When the person opens a herdr link on a card in the hosted inbox, that spawner gets `{"type": "focus", "id", "href"}`. It answers `focus-done`, or `focus-failed` with a reason. The inbox picks the spawner by the rule in [Which spawner serves a card](#which-spawner-serves-a-card), without the harness. Each focus goes out once and never reaches storage. If no spawner of that machine is online, the card shows at once what to run there. A spawner that serves several machines leaves `focus` out, because the frame doesn't say which one the link is for. [SPEC.md](../SPEC.md#focusing-a-session) gives the answers and the checks.

The reference spawner lists `focus` when it finds `herdr`. To run it, use a checkout of this repository on the machine that has the tabs:

```sh
node examples/spawner/spawner.ts pair <inbox address> --hosts <host>
node examples/spawner/spawner.ts run
```

Approve the pairing card that the first command posts. The second keeps the connection open, so leave it running. A machine whose spawner serves other machines too needs a second one for `focus`: set `YOUR_ATTENTION_SPAWNER_HOME` to another folder for both commands, or the new pairing replaces the first.

### Which spawner serves a card

The card's host comes from `origin.host`, or else from the agent's presence row, and its machine id from `origin.machine`, or else from that row. Every paired spawner whose approved hosts include that host, or whose approved machine ids include that id, is a candidate, connected or not, unless its last hello listed harnesses without the card's harness.

A candidate whose pairing approved the card's machine id ranks before the rest, then a connected spawner before a sleeping one, then a spawner whose `self` is the card's host, then the earliest pairing, and the id breaks a tie. A connected spawner whose last hello left out both the card's host and its machine id ranks with the sleeping ones, because it declared that machine offline, so a request for it waits rather than ending in `host offline`. A hello's `self` names the spawner's own machine, which must be one of its `hosts`.

Each request goes to the first connected candidate in that order, so a host-only match answers only while no candidate that approved the id has a connection. While no candidate has a connection, the request waits for the first one that connects. A `no such agent` refusal passes the request to the next candidate in the same pass, because a spawner on the parent's machine may hold the record of a child that ran elsewhere. Any other refusal ends the pass, because the spawner that knows the session has spoken.

A card whose host and machine id no paired spawner lists has no candidate. The card says so before the person answers.

### A spawner that is offline

A request for a paired spawner that is offline waits in storage, and it goes when that spawner connects. On the hosted inbox, the wait is free, because it is one row. The card shows the spawner's name and the time it left. The person then knows that the answer waits for a machine, and can hand the card over instead.

## The hosted case

The Worker cannot open a connection to a machine behind NAT, so either the machine keeps a connection open or it asks. A table compares the options. Each option first stores the request in the inbox, because [DP32](../PRINCIPLES.md#dp32-all-state-is-in-storage-and-memory-is-a-cache) requires it. Had it lived only on a socket, it would disappear when the Durable Object hibernated.

| Shape | Latency | What the Worker stores | A machine that sleeps | Idle cost |
| --- | --- | --- | --- | --- |
| **A. The spawner keeps a WebSocket open** | under a second | the request rows, and the hello in the socket attachment | the socket closes; the inbox closes it 5 minutes after its last ping; the request waits and goes in the first frames after the reconnect | none: the Durable Object hibernates, and `setWebSocketAutoResponse` answers the 20-second ping without waking it |
| **B. An outbound queue, as Bellwether's relay** | as fast as the collector | the queue rows and their acknowledgements | the queue waits; the queue deletes a request only after the spawner acknowledges it | depends on how the spawner collects, which is A or C again |
| **C. A request the spawner polls for, signed** | half the poll interval on average: 30 seconds at one poll a minute | the request rows, plus a signing key | polls stop and resume; no request disappears | one Worker request and one Durable Object wake per poll: 1,440 a day per machine at one a minute; the Cloudflare build answers 410 to `/v1/poll` today, so this needs a new route |

**The choice is A, with B's acknowledgement.** The spawner keeps the same kind of socket that agents already keep on the hosted build. The request is a stored row, and it leaves the outbox only when the spawner acknowledges it, the same way a report leaves Bellwether's relay outbox. B is not a transport by itself. Something must still collect the queue, and that is either a socket or a poll.

The inbox doesn't adopt C's signature now. A key stored in the Durable Object doesn't protect against the operator of that Worker, who can read the key too. A signature helps only when the person's device makes it, as [hosted-inbox-encryption.md](hosted-inbox-encryption.md) introduces.

Once that design exists, a start request includes the device's signature over its key, card, and agent. A spawner that has the device's public key refuses an unsigned request. Until then, the spawner's own rules below are the gate.

On your own inbox, shape A runs on the Node build's WebSocket server. A spawner that cannot keep a socket may use the long-poll there, as an agent may.

## The messages

The inbox sends this frame on the spawner's socket:

```json
{"type": "start", "id": "s_7Kq2", "key": "c1:a3", "card": "c1", "agent": "claude:8d93…", "harness": "claude", "session": "8d93…", "host": "hawthorne", "machine": "fedcba9876543210fedcba9876543210", "origin": {"name": "fix-login", "handle": "cc-steady-shark-44", "herdrPane": "w1:p3", "cwd": "/home/…"}, "by": "person", "why": "answer", "at": 1764694922000}
```

- `key` is the card id and a sequence number that the inbox keeps per card. A second answer, hand-over or command reuses the key of the card's open request, so two answers to one card start one session. A request ends with `start-refused`, with `start-failed`, at any bound in [Failure](#failure), or when its session has not connected 3 minutes after `start-started`. It also ends when its session connects, which is the start's success. After that, the person's next act opens a request under the next number, so a retry starts a session again. A spawner that sees a key again returns its first outcome.
- This version sends `by` only as `person`. The field lets a spawner refuse anything else.
- `why` is `answer`, `forward` or `command`. `forward` is the wire's name for a hand-over.
- The frame has **no answer text**. The session receives the answer through the inbox's own stream once it connects, so a spawner never reads what the person wrote.

The spawner sends one frame for each step. The inbox writes each frame on the start request before it replies `{"type": "ack", "id"}`:

| Frame | Fields | Meaning |
| --- | --- | --- |
| `start-accepted` | `id` | the spawner took the request and checked it, and starts it now; a spawner sends it again when a queued request leaves the queue |
| `start-queued` | `id`, `position`, `reason` | the spawner will start it later, such as behind a load cap |
| `start-started` | `id`, `host`, `place` | the harness runs; `place` is a pane, a tmux window or a process id, as text for the card |
| `start-refused` | `id`, `reason`, `detail` | nothing started, with one of the reasons below |
| `start-failed` | `id`, `reason`, `detail` | the start began and did not finish |
| `start-state` | `requests: [{id, state}]` | sent after each hello, so a spawner that restarted lists the requests it has on record |

A spawner may give these reasons: `no such agent`, `already live`, `consulted now`, `transcript gone`, `worktree unrecoverable`, `machine busy`, `harness missing`, `not allowed`, and `host offline`. The inbox shows a reason outside the list as given, under `detail`.

When every candidate spawner, whether it matches the host or the card's machine id, has answered `no such agent`, no start can work, so the card's start view carries `resumeGone`. The card then reads "This session has no connection to the inbox, and no machine that serves it has a record of it. The inbox has stored your answer. Hand the card over to another agent to act on it." (a card with no answer yet reads the same without the sentence about the stored answer) and hides **Start this session**. The button returns when the session connects, when a spawner that has not refused pairs for the host or the card's machine id, or when a new start request replaces the refused one. The page, the terminal client and `card_read` draw the same sentence.

## Choosing the machine

The session restarts on the machine where it last ran. A harness reopens a session from its transcript, and the transcript is a file on that machine. The inbox doesn't choose a spawner by capacity. A busy spawner answers `start-queued` or `machine busy`, and that answer is the spawner's to give.

A person who wants the answer elsewhere hands the card over to another agent ([A card the person hands over](../SPEC.md#a-card-the-person-hands-over)). Moving a session between machines belongs to the spawner, such as `agent_move` in Bellwether. The inbox never requests a move.

## The parent link

A session that comes back is a child of whatever holds it now. The spawner decides this from its own records, which the inbox does not read.

| What the spawner's record says | The session comes back as |
| --- | --- |
| a parent that has not retired, running or not | that parent's child again; the parent hears a `resumed` event, and a parent that is offline reads it from its spool later |
| a parent that retired, and an adopter its retirement named | the adopter's child |
| a parent that retired and freed its children, or a session the person freed | a freed session, at its peer address, as before |
| no parent at all, such as a root session or one a person started by hand | a root |

It never becomes a child of the spawner. A spawner isn't a session, and it doesn't read reports. A child of it would report to nobody while appearing supervised.

In Bellwether, this changes one refusal in [elecnix/bellwether#545](https://github.com/elecnix/bellwether/pull/545). Today Bellwether answers `no parent record` for a record that has no parent and no adopter. For a request whose `by` is `person`, it resumes as a root instead, because the person asked and a refusal would leave the answer waiting. A request from any other plugin keeps the refusal. The lineage records `resumed`, with `by: inbox` and the card.

## Authority

**The rule.** A start request goes out only on an act of the owner. One such act is saving an answer. Another is handing the card over to an offline agent. The third is pressing the card's **Start this session** command. No other act causes one.

| Who | May cause a start? | Through |
| --- | --- | --- |
| the person, by an answer, a hand-over or the command | yes | the inbox |
| a successor the person named by a hand-over | yes, because the hand-over is the person's act | the inbox |
| an agent, for its own children | yes | its own spawner, such as `agent_spawn` with `resume`; never the inbox |
| an agent, for any other session | no: an `agent` token gets 403 on the command route, and agents cannot answer cards | |
| an extension or a webhook | no: 403 | |
| a knowledge consultation | never starts a resume, and never takes an answer | |

On top of that, the spawner applies its own rule. It resumes only a session that it has a record of, on a host or for a machine id the person approved, through the harness's own resume path. It never runs a command that a request names. A request identifies one session and nothing more.

**A compromised spawner** can lie about outcomes, so the card says *started* while nothing runs. The next bound catches that, because no connection arrives. It can also refuse every request, or start known sessions on its approved hosts when nobody asked.

It can't read a card or an answer, answer a card, move a card, see other spawners, or reach a host the person did not approve. A carrier is the one exception to the first limit: it opens the single approval sealed to its own key. It runs as the person's user on its machine, so it could already start any process there. The token gives it no further power on the machine.

**A compromised inbox** can send forged start requests. An operator of the hosted inbox who changes the Worker is one way this happens. A spawner then starts a session it already knows, on a host or for a machine id the person approved, and the request has no text. The session reads only what the inbox later delivers. That arrives as an answer framed as the person's.

The dedupe key, Bellwether's load band, and `RESUME_CAP` limit how often this can happen. The device signature described under [The hosted case](#the-hosted-case) closes it.

## The session that comes back

**Resume** and **consultation** both start a harness on an existing session. The difference lies in whom the session answers to and whether it takes answers.

| | Resume | Consultation |
| --- | --- | --- |
| Started by | a spawner, on a start request, or a parent's `agent_spawn` with `resume` | a session or a person, with `bellwether knowledge consult` |
| Reports to | its holder, or nobody when it is a root | nobody |
| Takes the card's answer | yes: it connects as the same agent id, and the inbox delivers through its stream | no: it connects with `deliver=off` |
| Lineage stage in Bellwether | `resumed` | `consulted` |

With `agent_spawn` and `resume` in Bellwether, the session gets a new child id. Child ids are unknown to the inbox, because the agent id is `<harness>:<session>` and the resume keeps it. The inbox keeps its delivery path as it is.

Meanwhile, the answer stays in storage. A resumed session connects as a new `instance` of that agent, and the inbox sends it each answer that it delivered and no session read, as [Delivery](../SPEC.md#delivery) already specifies.

On the same harness session, a consultation would connect as the same agent id and take the answer meant for the work. A client started with `YOUR_ATTENTION_DELIVER=off` adds `&deliver=off` to its stream address. The inbox then keeps that connection out of `streamsFor` for answers, and records it on the presence row as `consulting`. **Open as a consultation** appears on the card, and it is neither listening nor busy.

For a start request on that session, the spawner answers `consulted now`, because a resume beside a consultation would be a second copy of one transcript.

### The line on the card

The presence pill keeps its three states. It comes from connections, as [DP18](../PRINCIPLES.md#dp18-each-card-shows-if-its-agent-is-listening-busy-or-not-connected) requires. A line under the pill, built from the start request, says what happens to the answer:

| Moment | The line |
| --- | --- |
| before the answer, a spawner serves the host or the card's machine id, and `resume` is `answer` | *This session has no connection to the inbox. When you answer, the spawner on hawthorne starts it again, and your answer goes to it.* |
| before the answer, `resume` is `command` | *This session has no connection to the inbox. Press **Start this session** and the spawner on hawthorne starts it again. Otherwise your answer waits until the session reconnects.* |
| before the answer, `resume` is `off` | *This session has no connection to the inbox, so your answer waits until it reconnects.* |
| before the answer, a spawner serves the host or the machine id but not the harness | *This session has no connection to the inbox. The spawner on hawthorne can't start pi sessions, so your answer waits until the session reconnects.* |
| before the answer, no spawner serves the host or the machine id | *This session has no connection to the inbox. No spawner on hawthorne connects to this inbox, so your answer waits until the session reconnects.* |
| request stored, spawner not connected | *The inbox has stored your answer. The spawner on hawthorne has been offline since 13:40, so the start waits for it.* |
| sent, not yet acknowledged | *Asked the spawner on hawthorne to start this session at 14:02.* |
| queued | *The spawner on hawthorne queued the start: 2nd in line, because the machine is busy.* |
| started | *Started again on hawthorne at 14:03, in w1:p3. Waiting for it to connect.* |
| connected | the pill reads **Listening** or **Busy**, and the line becomes the note *Started again on hawthorne at 14:03, after your answer*, kept with the card's history |

The words *ended*, *stopped*, and *gone* never describe a session. A failure describes the start, not the session.

## Failure

Each bound is a deadline on the platform alarm ([DP32](../PRINCIPLES.md#dp32-all-state-is-in-storage-and-memory-is-a-cache)), never a timer in a process. A failure leaves the answer stored in `GET /v1/dead-letters`. The card then offers **Start this session** again and **Forward to another agent**, except after a `no such agent` refusal from every candidate, which hides the start button ("The messages" above gives its sentence).

| Failure | How the inbox learns it | The sentence on the card |
| --- | --- | --- |
| no spawner serves the host or the machine id | at the answer, from the candidates | *No spawner on hawthorne connects to this inbox, so nothing can start this session. Your answer waits for it to reconnect.* |
| the spawner is offline | the request waits past 24 hours with no connection from any candidate | *The spawner on hawthorne has not connected since 13:40, so the start expired after 24 hours. The inbox has stored your answer.* |
| the start never leaves the queue | a connected spawner sent `start-queued` and nothing after it for 24 hours | *The spawner on hawthorne queued the start at 14:02 and has not started it in 24 hours, so the request expired. The inbox has stored your answer.* |
| the spawner refuses | `start-refused` | *The spawner on hawthorne did not start this session: the machine is busy.* One sentence per reason, and `transcript gone` has the row below. |
| the spawner does not acknowledge | no frame within 30 seconds of the send | *The spawner on hawthorne took the request at 14:02 and has not answered. It may have stopped. The request goes again when it reconnects.* |
| the spawner stops mid-start | no `start-started` or `start-failed` within 5 minutes of the latest `start-accepted`, and no `start-state` that still holds it; a `start-queued` stops this bound, and the queued row covers that request instead | *The spawner on hawthorne began starting this session at 14:02 and has not reported since, so it may have stopped part way.* |
| the start fails | `start-failed` | *The spawner on hawthorne could not start this session: the harness exited with code 1.* |
| the session never connects | no agent connection within 3 minutes of `start-started` | *Started on hawthorne at 14:03, but the session has not connected to this inbox. The inbox has stored your answer.* |
| the transcript has gone | `start-refused` with `transcript gone` | *The spawner on hawthorne cannot start this session, because its transcript is no longer on that machine. Hand the card over to another agent.* |

After a reconnect, a spawner sends `start-state`. It keeps the state of each request it has on record. A request it no longer knows, sent before the stop, goes again under the same key. The dedupe then returns the first outcome, if there was one.

## The answer route

The answer route keeps the order in [card-ownership-chain.md](card-ownership-chain.md). It gains one step at the end:

1. A stream of the card's agent takes the answer. The route ends there.

2. The successors walk moves the card to the first session above it that has a stream, and that session takes the answer.

3. **New:** if no stream takes the answer, the inbox stores a start request for the card's agent and sends it. This step runs only when the person's setting allows a restart and a spawner serves the card's host or its machine id.

4. Otherwise the answer waits, as it does today.

A card whose agent retired while an ancestor ran has already moved to that ancestor. Resuming its child through its own spawner is the ancestor's choice. A card labeled **No agent left** has no ancestor, so step 3 asks to resume the retired agent itself. Bellwether's worktree recovery exists for this case.

The setting `resume` takes one of three values. `answer`, the default, asks at step 3. `command` asks only when the person presses **Start this session**. `off` turns the asking off: the page hides the command, and its route answers 409. Under `answer` and `command`, the command appears on every card whose agent is offline and that has a candidate spawner, except a card whose candidates all answered `no such agent`. It takes an answer the person has already saved, or none.

A hand-over to an offline agent starts a request for that agent, under the same setting. A forward sends a copy and starts nothing.

## Your own inbox

This does not require the Worker. The Node build serves the same `/v1/ws?spawner=` route. It stores start requests in SQLite and runs the bounds on its alarm adapter. A spawner on the same machine pairs once and connects over loopback. Without a paired spawner, the inbox behaves as it does today. It doesn't store a start request, and the card's line says that no spawner serves the host.

## Principles this changes

- **New, DP46.** A spawner starts a session that the inbox requests, and the inbox starts none itself. An answer to a session that is offline can start it again, through a spawner that the person paired for that machine. The inbox stores each request and shows its steps. A spawner manages the processes. *Why: the inbox runs where it cannot start a process, and the machine that can start one must not need the inbox to know how.*
- **DP19** gains one sentence. Where a spawner serves the session's machine, it receives a start request. The answer goes when the session connects.
- **DP25** lists spawners among the integrations that are extensions: the core works with none.
- **DP18** names the consultation state, **Open as a consultation**, beside the three states.

## The work

| Piece | Repository | Section |
| --- | --- | --- |
| The `spawner` role, pairing with hosts, the socket on both builds, the messages, SPEC, the TLA+ model, and a reference spawner in `examples/spawner/` | your-attention | [Discovery](#discovery), [The hosted case](#the-hosted-case), [The messages](#the-messages) |
| The answer route's step 3, start requests and their bounds, the card's line and the command, the setting, `deliver=off`, and the principle changes | your-attention | [The answer route](#the-answer-route), [Failure](#failure), [The line on the card](#the-line-on-the-card), [Principles this changes](#principles-this-changes) |
| A Bellwether plugin that serves an inbox as a spawner, started by the daemon, mapping `start` to `resume-request` | bellwether | [The direction this replaces](#the-direction-this-replaces), [Choosing the machine](#choosing-the-machine) |
| The parent link on a resume a person asked for, and the consultation's `deliver=off` | bellwether | [The parent link](#the-parent-link), [The session that comes back](#the-session-that-comes-back) |

## Out of scope

- It doesn't start new agents from a card. A start request identifies an existing session.
- It doesn't move a session to another machine.
- It does not type an approval. A spawner that lists `type` in its hello does, as [SPEC.md](../SPEC.md#delivering-to-a-carrier) says ([#341](https://github.com/elecnix/your-attention/issues/341)).
- It doesn't change how a retirement moves a card to a living ancestor.
