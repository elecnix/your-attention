# Architecture, today and target

Your Attention grew feature by feature over six weeks. Each feature arrived with its own storage, its own delivery and its own refusals. This document specifies the system's current concepts. It gives the smallest set that still explains every feature. Then it marks the boundaries between them. Last, it lists the refactors that move the code toward that set, and the four tests a new feature must pass.

[PRINCIPLES.md](../PRINCIPLES.md) says what the system must do, and [SPEC.md](../SPEC.md) says what goes over the wire. This document says how the parts fit, and it wins over neither. Where it disagrees with a principle, the principle stands until a pull request amends it.

## The system in one paragraph

A person runs many coding agents. Each agent that needs the person posts a card to one inbox, and the person answers cards in a browser, on a laptop or a phone. The inbox stores each card and answer. It owes the answer to the session that asked, until that session acknowledges it. Everything else is a refinement of that loop.

## Today

### What runs

| Part | Where | Code |
| -- | -- | -- |
| The inbox, your own build | one Node process with SQLite, on the person's own computer | `src/core/`, `src/adapters/`, `src/node/` |
| The inbox, hosted build | one Durable Object per inbox behind a Worker | `src/core/`, `src/cloudflare/` |
| The page | a browser, served by the inbox | `web/` |
| The terminal client | a terminal, on the page's routes | `src/tui/` |
| Harness integrations | inside each agent session (Claude Code, pi or opencode) | `src/integrations/` |
| Sidecars | beside the inbox, as the owner: triage, the pull request watcher, the herdr sidecar, the Bellwether watcher | `src/extensions/`, `src/integrations/herdr/`, `src/integrations/bellwether/` |
| Spawners | on each machine that starts sessions, as a paired client | `src/core/spawners.ts`, and a program outside this repository |

Both builds run the same core. The hosted build lacks every part that needs a machine. That covers secret sources, the privileged broker and approvals typed into a pane. A hosted inbox takes an approval only for a machine that a paired carrier serves, and the carrier types it. It also lacks files served from disk, and the body and diagram checks.

### Code layout

`src/core/inbox.ts` is one class of 6,030 lines and about 330 methods. The class covers tokens, pairing, cards, triage, webhooks, Web Push, attachments, templates, settings, guidance, every move of a card, answers, one-time codes, privileged actions, secret grants, approvals, delivery, presence and the sweep. [DP25](../PRINCIPLES.md#dp25-the-core-is-small-and-features-are-extensions) says the core is small. The protocol is small, and this class is the largest file in the repository, at three times the size of the next one.

At a smaller scale, the page has the same structure: `web/components.js` has 2,477 lines and `web/app.js` 1,342. SPEC.md has 1,818 lines, about 51,000 tokens. It mixes the wire with what the page draws and with how each harness passes a value to a command.

### Repeated patterns

The system does five things in more than one way.

1. **Seven deliveries.** The inbox owes a session an answer, a triage return, a notice that a card arrived by reassignment, a notice that a card left by hand-over, a revoke, the end of a secret record, and a card the person sent. Each has its own send method, its own acknowledgment route and its own repeat rule. Triage advice is an eighth that the inbox does not keep at all. [Issue #433](https://github.com/elecnix/your-attention/issues/433) was a return that nobody stored, and the fix gave returns their own stored list.
2. **Answers that act.** A secret, a secret access grant, a privileged action, a one-time code and an approval (five kinds) each do something inside the owner's answer beyond storing values. Each has its own check at post time and its own branch in the answer route. It also has its own rule for hooks and webhooks, and its own rule for a closed card.
3. **Machine access runs in both directions.** A spawner dials in to the inbox and takes requests. The privileged broker and the approval sender connect outward instead, with `ssh` and with `herdr` on the inbox's own machine. So an approval works only where the inbox and the pane share a computer ([#341](https://github.com/elecnix/your-attention/issues/341), [#421](https://github.com/elecnix/your-attention/issues/421)).
4. **One loop, repeated across integrations.** The Claude Code channel, the pi extension and the opencode plugin each receive an event, show it to the model, wait for the receipt and acknowledge it, once per kind of event.
5. **Practice differs from the one-inbox rule.** [DP42](../PRINCIPLES.md#dp42-one-inbox-for-all-agents) says one inbox for all agents. A fleet whose machines pair to different inboxes sends cards where the person is not looking ([#419](https://github.com/elecnix/your-attention/issues/419)). The product allows it, and `your-attention status` is the only thing that shows it.

## Target

### Eight concepts

Every feature the system has today is one of these, or a combination of two.

| Concept | What it is | Scope |
| -- | -- | -- |
| **Inbox** | one writer over one store | every write, the clock, the sweep |
| **Credential** | a token with a role: owner, agent, extension, or machine | who may call what. Pairing makes one. The PIN and a passkey gate an owner credential in a browser |
| **Card** | one question, with versions | its content and tags, its origin and its state |
| **Answer** | what the person sent for one card | values, comment, remarks, images, and how far it got |
| **Session** | an agent id under a credential, with a presence row | which connections receive what. A card has one session at a time, and a move changes it |
| **Outbox** | everything the inbox owes a session, kept until acknowledged | delivery, repeats, acknowledgments, dead letters |
| **Capability** | a widget whose answer acts | its check at post time, its act inside the answer, what observers may see, what a close takes back |
| **Machine** | a paired client on one computer that acts there for the inbox | starting a session or typing an approval. Reading a link preview is one too, as any later act that needs that computer will be |

People often ask about three things that the table deliberately leaves out.

- **A template and a saved widget** are card content with a name and versions. They belong to Card.
- **Triage** is an extension on a hook. The core knows hooks, and it does not know triage.
- **The page, the terminal client and Web Push** are clients of the owner routes. The core has no notion of a page beyond the person's presence.

### Boundaries

```mermaid
flowchart LR
  PERSON(("person"))
  subgraph CLIENTS["owner clients"]
    PAGE["page"]
    TUI["terminal client"]
  end
  subgraph INBOX["inbox: one writer"]
    CARDS["cards and answers"]
    OUTBOX["outbox"]
    CAPS["capabilities"]
    HOOKS["hooks"]
  end
  subgraph SESSION["agent session"]
    HARNESS["harness integration"]
  end
  MACHINE["machine client"]
  EXT["extensions: triage, watchers"]

  PERSON --> CLIENTS
  CLIENTS -- "owner routes" --> CARDS
  HARNESS -- "post, patch, close" --> CARDS
  CARDS --> OUTBOX
  OUTBOX -- "events, until acknowledged" --> HARNESS
  CARDS --> CAPS
  CAPS -- "requests for one computer" --> MACHINE
  CARDS --> HOOKS
  HOOKS -- "calls with a deadline" --> EXT
```

Each boundary has one rule.

1. **The inbox is the only writer.** A client, an extension or a machine changes state only through a route. Inside the inbox, a module reads and writes the store only for its own concept and calls another module through its exported functions.
2. **A session hears from the inbox through the outbox, and through nothing else.** Each new kind of event is a new entry type in the outbox. It gets storage, repeats, acknowledgment and the dead-letter list without new code.
3. **An answer that acts goes through the capability interface.** The answer route knows that a field belongs to a capability. It does not know which one.
4. **An act that needs a computer goes to that computer's machine client.** The inbox never opens a connection to a machine. The machine dials in, as an agent does ([DP39](../PRINCIPLES.md#dp39-agents-connect-to-the-inbox-from-wherever-they-run)). A build with no machine client for a host refuses the card at post time, with a sentence that identifies the host.
5. **Every action an extension takes is one the core can undo.** It passes, holds or returns a card, and the person can release a hold.
6. **Clients draw, and they don't make decisions.** The page and the terminal client share `web/answers.js`, `web/queue.js` and `web/field-ids.js`, so both read a card the same way. Any rule that changes what an answer means belongs in the inbox.

### The capability interface

A capability is a module in `src/core/capabilities/` that exports one object.

| Member | When the inbox calls it | What it does |
| -- | -- | -- |
| `fields(card, post)` | at post and patch with `post`, and whenever it needs the names | lists the answer fields it covers. With `post`, it checks the draft card, keeps its part in its stored form, or refuses the card with a sentence |
| `needs(input)` | at post | `none`, or the machine act the card asks for, with the sentence that refuses the card on a build without it |
| `prepare(input, machine)` | at a post that can wait, before the card is made. A capability may leave it out | looks up what the card needs, such as the name of a pane, and hands it to `fields` |
| `decide(card, values, context)` | in an answer, before the inbox stores it, once over all its fields and without a wait | returns what the answer stores for them, what it records beside them, and the act to run once that is stored |
| `redact(field, value)` | before a hook or a webhook reads the answer | returns what an observer may see |
| `describe(card, field, answer)` | when a client builds the answer text for the agent | returns the line the model reads |
| `revoke(card, field)` | on a close, a dismissal, a revoke or a deadline | takes back what `decide` gave |

`decide` runs once for a capability, not once for a field, because one answer may record its fields together, as approvals do in one list. The act runs after the answer and its record are stored, so a crash during the act leaves a pending record.

All capabilities of today fit it, five of them. Approvals are behind it, and the other four still have their own branches in `inbox.ts`. A sixth arrives as one module and one entry in a list, and the answer route does not change.

### Trust

The target keeps three statements that are true today.

- **The browser seals a value the person gives to its recipient before the value leaves the browser.** The inbox stores ciphertext.
- **An agent credential cannot answer a card.** So an agent on a machine that has only an agent credential cannot approve its own request.
- **An agent that runs as the inbox's own user has the owner's power.** It can read `owner-token`. On that one computer, the inbox is only a convenience, and each capability sets its own boundary: a fingerprint for a secret source, a password for a privileged action.

The third statement is why one-time code keys should sit in the same hardware-bound envelope as the age source's passphrases ([#299](https://github.com/elecnix/your-attention/issues/299)). The design declines a second user account for the inbox, because it would break `file:` links and add an operator step to every install.

### The person's device approves

Some stores cannot put one request in front of the person. 1Password is one: its command line authorizes a process for a session, and its service accounts use a standing token. For such a store, the inbox supplies the approval ([#275](https://github.com/elecnix/your-attention/issues/275)). The source keeps its standing credential only as ciphertext. A passkey on the person's device derives the key that opens it, and the page sends that key sealed to the source, inside the answer to one card. The source uses the credential for that one release and forgets it. A hosted one-time code already works this way, with an opening secret that a page supplies for one mint.

So a machine alone cannot release a value, and neither can the inbox. Secrets stay in the store that had them, and the inbox does not become a vault.

A carrier is the only path by which an inbox types into a pane on a machine it does not run on. Beyond its own machine, the inbox types only through a carrier the person paired, and it refuses at post time a card whose approval names a pane on a host outside the hosts its paired carriers serve. Before it types, a carrier checks that the person's own passkey signed the sentence for that card and that pane, and the inbox forwards those bytes without reading them. [Enrolling a carrier](../SPEC.md#enrolling-a-carrier) says how a carrier and a passkey come to trust each other, and [Delivering to a carrier](../SPEC.md#delivering-to-a-carrier) says how the inbox sends an approval to one.

### One inbox

One person uses one inbox. In the target, a second inbox is hard to create by accident and easy to see. When a client finds two candidate inboxes, it lists both and uses the documented order. Where the page can know which machines pair their sessions with another inbox, it shows them. Which inbox a fleet uses is the operator's choice. Your own inbox has every capability, and a relay or a bridge gives it an address other machines and a phone can open. On the hosted inbox, a capability works when it doesn't need a machine or when a paired machine client provides it.

## Refactors, in order

Each refactor is one issue and a short series of pull requests that doesn't change behaviour. The unit and integration suites are the net, and a refactor that needs a test changed says why.

1. **Split SPEC.md by audience.** ([#483](https://github.com/elecnix/your-attention/issues/483)) `SPEC.md` keeps the wire: routes, messages, states. What the page draws moves to `docs/page.md`, and how each harness delivers a value moves to `docs/harness-delivery.md`. The sentences themselves stay as they are. It goes first because every later pull request reads the specification.
2. **One outbox.** ([#484](https://github.com/elecnix/your-attention/issues/484)) The outbox is a stored list of what the inbox owes each session. Sends take one path. Acknowledgments take one route, which identifies the entry. The receipt loop in `src/client.ts` serves the three integrations, and each of them calls it. Old acknowledgment routes stay as aliases for one protocol version. The models in `model/` change in the same pull requests.
3. **The capability interface.** ([#485](https://github.com/elecnix/your-attention/issues/485)) Move the secret, secret access, privileged action, one-time code and approval code out of `inbox.ts` into five modules behind the interface above.
4. **The rest of the Inbox class, by concept.** ([#486](https://github.com/elecnix/your-attention/issues/486)) Credentials, cards, moves, hooks, the catalog of templates, widgets, guidance, priorities and settings, presence, and upkeep. `Inbox` remains as the single-writer facade that routes call.
5. **The machine client.** ([#487](https://github.com/elecnix/your-attention/issues/487)) The spawner role gains a `type` capability, and an approval for a pane goes to the machine client that serves the pane's host. In `serve`, the local `herdr` call becomes the built-in machine client of your own inbox. This closes #341 and #421 together.
6. **The page.** ([#488](https://github.com/elecnix/your-attention/issues/488)) Split `web/components.js` by widget family, with the stories as the net and no visual change.

## Admitting a feature

A proposal passes when all four hold.

1. It is one of the eight concepts. It can also be a new entry in a list that one of them already has, and those lists cover event types, capabilities, hooks, widgets and machine acts.
2. Both builds support it, or the proposal identifies the machine client that provides it.
3. The proposal doesn't add a second way to do something the system already does.
4. It serves a card the person answers. The inbox is not a chat, a document store, a secret store or a scheduler ([DP24](../PRINCIPLES.md#dp24-most-cards-are-short-lived-requests-and-the-conversation-stays-in-the-session)).

Maintainers decline a proposal that fails one of them. They give the reason on its issue. Others wait for the refactor that would make them an entry in a list.

## Testing on real machines

Unit tests prove a method and the models prove an interleaving. Neither opens a browser on a phone-width screen against an inbox that restarts under it. A test lab on a second machine runs a real inbox, real agent sessions that post cards, and a browser at 390 pixels in the dark theme. Each scenario is an issue, from [#489](https://github.com/elecnix/your-attention/issues/489) to [#496](https://github.com/elecnix/your-attention/issues/496). The scenarios are an inbox restart between the answer and its delivery, a connection lost on each side, a tab left open across a revision and a close, an upgrade from the last release with cards waiting, and a pass of the whole page at phone width. A scenario records what the person saw as screenshots, and what each session received as its log.
