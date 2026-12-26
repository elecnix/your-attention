# Agent instructions

Your Attention is one inbox where coding agents ask a person questions as cards, and each answer goes back to the agent that asked. Read [PRINCIPLES.md](PRINCIPLES.md) and [SPEC.md](SPEC.md) before you change anything. [docs/architecture.md](docs/architecture.md) gives the concepts, the boundaries between them and the four tests a new feature must pass.

## Check every change against the principles

[PRINCIPLES.md](PRINCIPLES.md) is the authority on how the system must work. Check your change against it before you open a pull request. A change that breaks a principle is not ready to merge. Cite a principle by its number, such as DP7.

1. Before you write code, find the principles your change touches.
2. If the change would break a principle, stop. Either change the design, or amend the principle in the same pull request and say why in the body.
3. When a change adds or changes a message, a route or a card state, update SPEC.md in the same change.

Reviewers, human or automated, check the diff against PRINCIPLES.md and block a change that breaks one. `test/unit/principles.test.ts` checks the principles that a test can read off the source. Add a check there when you find another one.

## Layout

```
src/core/          the protocol: types, the single-writer inbox, the HTTP handler. Web standards only.
src/adapters/      SQLite storage and mDNS discovery for the Node build, and the Mermaid and body checks of your own inbox and the posting client
src/node/          the Node HTTP server and the home directory
src/integrations/  Claude Code (MCP channel, AskUserQuestion hooks), pi, herdr, and the Bellwether watcher that reassigns a retired agent's cards
src/client.ts      the client every integration uses
src/cli.ts         the your-attention command
src/watch.ts       the line of JSON `your-attention watch` prints for each event of an agent stream
src/tui/           the terminal client: `your-attention tui`, on the page's web/answers.js and web/queue.js
web/               the built-in page: env.js, components.js, pin.js and app.js, plain JavaScript modules on the OpenUI browser bundle
web/stories/       Storybook stories for each component and for the whole page on a stand-in inbox
src/cloudflare/    the Worker and the Durable Object, with their storage adapters, and the usage collector
src/extensions/    the triage service and the pull request watcher
test/unit/         fast tests with in-memory storage
test/integration/  a real server, the CLI, the channel over MCP stdio, the pi extension, triage, links, the watcher and mDNS
test/cloudflare/   the Durable Object with stand-ins, and the hosted build on wrangler dev
test/browser/      Playwright on the page, two people in two browser contexts, and every story
```

## Rules a reader cannot find in the code

- **A change that touches a mutation updates the model.** The TLA+ specs in `model/` are the only place that says how two transitions may interleave, and they have found what tests did not: an answer the inbox recorded as given while the agent that posted the card was never told it, and a card the owner wrote whose credential was not the subscription's. A mutation is anything a transition writes. It covers a card's state, an answer, a grant, a sealed value and its file, a peer contact, and the handler that writes any of them. A change that touches one lands with its model change, in the same pull request or in one that merges first, and that change brings the spec (`Answer.tla`, `Sealed.tla`, `Free.tla`, `Report.tla`), the configurations beside it, and a row in the verdict table. Every row states the commit it speaks for. Run `model/check.sh`, which bounds the checker's memory and workers, and never a bare `everystate`. A change that provably cannot alter an interleaving says so in one sentence, and why.
- `src/core/` imports only other files in `src/core/`, so the same code runs on Node, Bun, Deno and Workers. Platform code goes in an adapter.
- Storage calls are synchronous. A method on `Inbox` finishes its change before the next change starts, which is how one inbox has one writer without locks. Never put an `await` between a read and the write that depends on it.
- Node runs the TypeScript sources directly, so write only syntax that Node can erase. Enums, namespaces and parameter properties fail at run time. Import local files with their `.ts` extension and types with `import type`.
- Logs from the Claude Code channel go to stderr, because stdout carries the MCP protocol, and Claude Code keeps that stderr. A part of this project that runs inside a coding session writes each log line to `<home>/<name>.log` through `src/log.ts`, because pi draws its session on the terminal behind stderr without capturing it. Set `YOUR_ATTENTION_DEBUG=1` to copy a line to stderr as well. The pi extension logs to `pi-extension.log`, its prompt cards to `pi-prompt.log`, `triage` and `pr-watch` to `triage.log` and `pr-watch.log`, the herdr sidecar to `herdr-blocked.log`, and the Mermaid check to `mermaid-check.log` when mermaid crashes on a diagram.
- The herdr integration may send keys only to the pane of its own session. Never send keys to another pane. The one exception is an approval: your own inbox types its sentence into the card's named pane, and only after the owner turns it on and sends the answer. It reads that pane's input box as the pane's own agent draws it, so a harness whose composer it cannot read gets a refusal that says so, never a send over a draft. The page shows that pane's agent and tab as herdr reports them, and the agent cannot supply them.
- Each user-visible string names the thing it shows. The person may leave any answer field empty.

## Card states

`open` to `answered` to `delivered` to `read`. A close or an expiry ends any of them. [SPEC.md](SPEC.md#card-states) holds the authority, and [DP20](PRINCIPLES.md#dp20-each-card-has-one-clear-state) the rule behind it.

| From | Event | To |
| -- | -- | -- |
| none | a post, no hook holds it | `open` |
| none | a post, a `card.created` hook holds it | `in-triage` |
| `in-triage` | every hook passes | `open` |
| `in-triage` | a hook holds, returns, or times out | `held` or `closed` |
| `held` | the owner releases it | `open` |
| `open` | the person answers | `answered` |
| `answered` | no connection takes the answer, `resume` is `answer`, and a spawner serves the session's host | `answered`, with a start request the card's line shows |
| `answered` | an agent stream receives the answer | `delivered` |
| `delivered` | the agent acknowledges | `read` |
| any | the agent closes it, or it expires | `closed` |
| any but `closed` | the person dismisses it, and the agent hears nothing | `closed` |
| `open` | the person answers a system card, and the inbox applies the answer | `closed` |
| `closed` | the person answers after the close | `answered` |
| any | the person moves the card to another agent | `open`, or the state its answer implies |
| any but `closed` and `read` | its agent retires, and an ancestor runs | the same state, held by that ancestor |
| `open` | its agent retires, and no ancestor runs | `orphaned` |
| `orphaned`, or `answered` with a held answer | the next run of its series connects with the same credential | `open`, or `delivered` once that run takes the answer |
| `answered` with a held answer | the owner clears it: the broom, or `your-attention archive --states held` | `closed`, as `cleared` |
| `answered` or `delivered` | the owner marks it handled with an outcome: `your-attention outbox handle` | `closed`, as `cleared` with that outcome |
| `answered` or `delivered` | the owner forwards it to a live agent: `your-attention outbox forward` | `closed`, as `forwarded` |

`orphaned` reads a card in `open` whose agent has been offline for an hour, or whose agent retired with no living ancestor, and another session may then claim it. A closed stream doesn't move a card. A retirement that Bellwether reports moves it, and so does the next run of its series once the run that posted it has been gone an hour or retired with no living ancestor ([SPEC.md](SPEC.md#a-card-whose-agent-retired), [SPEC.md](SPEC.md#a-recurring-jobs-series)).

The inbox derives the state from the card and its answer on every read. `answered` and `delivered` both mean the person answered and no agent has acknowledged yet, so the page's outbox holds your answer waiting for its agent, not a card waiting for you ([DP23](PRINCIPLES.md#dp23-answered-cards-go-to-an-outbox-then-to-sent)).

## Which inbox a client uses

In this order, the first line that has both values decides:

1. `YOUR_ATTENTION_URL` and `YOUR_ATTENTION_TOKEN`.
2. `client.json`, an agent pairing.
3. `server.json` with `agent-token`, the inbox this machine serves.
4. Nothing, and every card tool fails.

Owner commands read `owner.json`, then `client.json`. A browser does not read those files: it needs the token of a pairing, and an unlock token when the inbox has a PIN.

A harness reads this at session start, so a running session keeps the inbox it began with. The Claude Code channel reads `server.json` again every ten seconds, so a session there follows an address that a serve restart or a network change writes, while a pairing in `client.json` or `YOUR_ATTENTION_URL` still decides which inbox it is. Configure one inbox per machine ([DP42](PRINCIPLES.md#dp42-one-inbox-for-all-agents)). Two of them send cards where the person is not looking, and `your-attention status` shows the wiring.

## Trust boundaries

Each box is a place that stores a secret, and each arrow is a secret crossing into it. A step that needs a box the person has no way into is friction. When a change touches sign-in, pairing or tokens, update this diagram in the same commit.

```mermaid
flowchart TB
  subgraph HOME["inbox machine: ~/.your-attention, mode 0600"]
    OT["owner-token: owner, PIN-exempt"]
    AT["agent-token: agent"]
    ET["extension-token: extension"]
  end
  subgraph INBOX["inbox: your own, on a Node server, or hosted on a Durable Object at /i/inbox-id/"]
    DB[("SHA-256 of each token, SHA-256 of the PIN key, PIN salt, sign-in codes, pairings, answer webhook headers and signing secrets, the VAPID private key, the push subscriptions of the owner's devices, each one-time code key's label, allowlist and SHA-256 checksum, the id of each device that sealed it and the wrap that device made, with its tickets, and each secret record: ciphertext sealed to the session that received it, with its agent, name, deadline and how it ended, each passkey's credential id and public key with the origin it was made on, and one one-time challenge for a passkey sign-in, each spawner token's approved hosts and a carrier's public key, each spawner's last hello, and each start request with the steps its spawner reported. A sealed hosted inbox keeps every content row as AES-256-GCM ciphertext under keys derived from K, an HMAC check of K, and on a pairing record the session's public key and K sealed to it until the session collects its token")]
  end
  subgraph OBJMEM["sealed hosted inbox object: memory only"]
    KM["K, the keys derived from it, and each row a request opened, while a client has the inbox open, until it sleeps"]
  end
  subgraph OTPK["one-time code keys"]
    OK["your own inbox: otp-keys.json, mode 0600, beside owner-token. Hosted: ciphertext under the opening secret a client holds, which the inbox cannot open"]
  end
  subgraph DEVICE["the person's device: the page, or the command that enrolls a key for it"]
    DK["a device key pair, whose private half never leaves the device"]
  end
  subgraph WORKER["hosted Worker"]
    KV[("invite codes, uses left")]
    SIGN["inbox id, signed with the Worker secret"]
  end
  subgraph BROWSER["browser"]
    CK["cookie: owner token, HttpOnly, 1 year"]
    UT["sessionStorage: unlock token, per tab"]
    PK["authenticator: a passkey's private key, which never leaves the device"]
    IK["localStorage: K of a sealed hosted inbox, per inbox address"]
  end
  subgraph CLIENT["paired machine: ~/.your-attention"]
    CJ["client.json: agent token, and K of a sealed inbox"]
    OJ["owner.json: owner token, PIN-exempt, and K of a sealed inbox"]
    SJ["a spawner's own file: spawner token, which opens only its socket"]
    CR["a carrier's carrier.json, mode 0600: its private key, and the passkey it pinned"]
  end
  PERSON(("person"))
  LF[("inbox machine's files, each one a card from this machine contains as a file: address")]
  HOOK["agent's https webhook"]

  HOME -. "written by serve" .- INBOX
  OT -- "POST /v1/sign-in-codes" --> SC["sign-in code: once, 5 min"]
  CK -- "POST /v1/sign-in-codes, phone QR" --> SC
  OJ -- "POST /v1/sign-in-codes" --> SC
  SC -- "#signin=code, then POST /v1/login" --> CK
  SC -- "your-attention open: a 302 from a one-time 127.0.0.1 address, answered once, to a connection of this user alone, or inside WSL to one with no owner or with root's" --> CK
  SC -- "short code typed or link pasted on the sign-in page, then POST /v1/login: 10 wrong per 15 min" --> CK
  PERSON -- "invite code" --> WORKER
  WORKER -- "POST /new: #token=owner token, once, then POST /v1/login" --> CK
  BROWSER -- "POST /new, from the landing page: K, which seals the new inbox before the answer" --> KM
  CLIENT -- "POST /v1/pair: name, role, a public key whose private half stays in the pairing process" --> PC["pairing id + 6-digit code: 10 min"]
  PC -- "system card shows the code" --> PERSON
  PERSON -- "approves on a signed-in page" --> INBOX
  INBOX -- "GET /v1/pair/id: token, once, and K sealed to the public key the request sent when the approval carried it" --> CLIENT
  BROWSER -- "POST /v1/key, owner, once, for an inbox created without K: K, which seals every stored value" --> KM
  CLIENT -- "POST /v1/key/open: K, from an owner, agent or extension token" --> KM
  BROWSER -- "inside the pairing approval: K sealed to the session's public key" --> INBOX
  BROWSER -- "PIN key, derived in the tab: POST /v1/unlock" --> INBOX
  PK -- "an assertion over a one-time challenge: POST /v1/unlock/passkey" --> INBOX
  INBOX -- "that challenge, once, for a passkey of its own origin: POST /v1/unlock/passkey/options" --> PK
  CLIENT -- "PIN key, derived by the CLI or tui: PUT /v1/pin, POST /v1/unlock" --> INBOX
  INBOX -- "GET /v1/pin: salt, iterations" --> BROWSER
  INBOX -- "unlock token" --> UT
  IK -- "POST /v1/key/open: K, from the tab" --> KM
  AT -- "bearer" --> INBOX
  CJ -- "bearer" --> INBOX
  CLIENT -- "POST /v1/key/open: K, after a 428, held in the inbox's memory only" --> INBOX
  PERSON -- "your-attention login: the full address, #k=K, on standard input" --> CLIENT
  SJ -- "bearer, GET /v1/ws?spawner=id: a hello that lists only hosts the person approved" --> INBOX
  INBOX -- "start frames: card id, agent, session and host, never a card's text or answer" --> SJ
  INBOX -- "focus frames: an id and the herdr link the owner opened, sent once and never stored" --> SJ
  INBOX -- "type frames, for a carrier: ids and the approval sealed to the carrier's key, which the inbox cannot open and stores until the carrier reports or five minutes pass" --> SJ
  SJ -- "type-sent or type-failed: an id, a fixed reason, and the SHA-256 of the signed bytes it typed, never the sentence" --> INBOX
  PK -- "a signature over an approval, for one carrier, which the page seals to that carrier's key with the SHA-256 of the signed bytes beside it" --> INBOX
  PK -- "a signature over the enrollment record, which the page checks before it shows a fingerprint" --> BROWSER
  BROWSER -- "the passkey's id and that signature" --> INBOX
  INBOX -- "a passkey offer on the carrier's socket, which the inbox does not keep" --> CR
  PERSON -- "trust, in the carrier's terminal: both fingerprints are the same" --> CR
  ET -- "bearer" --> INBOX
  ET -- "POST /v1/cards/id/return, while its connection is on card.changed" --> INBOX
  CJ -- "system card: webhook url and headers" --> INBOX
  INBOX -- "signing secret, once" --> CJ
  INBOX -- "after the person approves: each answer, signed, with the headers" --> HOOK
  SRC[("secret sources of the inbox machine: their stores and keys")]
  INBOX -- "inside the owner's answer only: release a granted candidate to the card's public key" --> SRC
  CLIENT -- "GET /v1/secrets, PATCH, DELETE: metadata only, for an agent's own records" --> INBOX
  INBOX -- "GET /v1/secrets/id: the ciphertext, to the session that received it" --> CLIENT
  CLIENT -- "POST /v1/secrets/id/open: a public key, for a live source-backed record" --> INBOX
  INBOX -- "hand-on: the source seals it again to that key, and the inbox re-checks the record" --> SRC
  SRC -- "the value, sealed to the card's public key" --> INBOX
  subgraph PREVIEW["your own inbox's serve process: memory only"]
    PV["the Linear API key, and each link preview for 90 seconds"]
  end
  APIS(("GitHub, as this computer's gh is signed in, and Linear"))
  INBOX -- "POST /v1/previews, owner only: the links of the card on screen" --> PV
  LK["linear-key, mode 0600, in the inbox's home, or LINEAR_API_KEY of serve"] -- "the Linear API key" --> PV
  PV -- "the repository and number, or the ticket id, of each link" --> APIS
  APIS -- "title, state and the other preview fields" --> PV
  INBOX -- "agent stream: the sealed grant, which only the posting session opens" --> CLIENT
  INBOX -- "agent stream: a sent card's images, each a URL with a ticket that answers for 15 minutes" --> CLIENT
  CLIENT -- "GET /v1/send-images/id/image?ticket=: the bytes that URL buys, no token needed" --> INBOX
  UT -- "POST /v1/cards/id/file-ticket" --> FT["folder ticket: one card's file, its folder for HTML, until the card is cleared or the unlock ends"]
  FT -- "new tab and its assets: GET /v1/files/ticket/path" --> LF
  LF -- "sandboxed" --> BROWSER
  subgraph SESSION["agent session: memory only"]
    GR["grants: each value with its deadline and case id, until the session ends, a revoke or the deadline"]
  end
  subgraph SEALKEYS["agent session's machine: ~/.your-attention/seal-keys, files 0600 in folders 0700"]
    SK["each secret card's private seal key, until the session reads the answer, the agent closes the card or 7 days pass"]
  end
  SESSION -- "card_post: the card's private key, read back by a channel of the same session after a restart" --> SEALKEYS
  CMD["the shell of one command"]
  INBOX -- "agent stream: a value sealed to the card's key" --> GR
  GR -- "pi: spawn environment, or the socket when another extension owns its bash. Claude Code: Unix socket 0600, one-time token, through the hooks its plugin registers. opencode: shell.env. A session whose harness carries none of these keeps the value in that conversation, and the answer says so" --> CMD
  subgraph BROKER["your own inbox's serve process: memory only"]
    BK["broker private key, new at each start"]
  end
  RUN["the one command a privileged_action card shows, on the inbox's machine"]
  BROKER -- "GET /v1/privileged/key, owner only: the public key" --> BROWSER
  BROWSER -- "inside the owner's answer: the shown command and the password, sealed to the broker key" --> BK
  BK -- "the password on standard input, for one run" --> RUN
  RUN -- "what it printed, the password masked" --> INBOX
  subgraph FAR["another machine of machines.jsonl, which the broker reaches with the inbox user's ssh key"]
    FSUDO["sudo -S: the one command of the card, which the sudoers rule lists"]
    FLOG[("system log: the audit line, then sudo's own line")]
  end
  BK -- "the password on the standard input of ssh, through its encrypted channel, for one run" --> FSUDO
  FSUDO -- "what it printed, which the inbox masks" --> INBOX
  FSUDO -. "the audit line first, then sudo's own" .- FLOG
  OJ -- "otp enroll, owner only: the key, a current code, and this client's opening secret" --> DK
  DK -- "the key, sealed under the opening secret, and the SHA-256 of its bytes" --> INBOX
  INBOX -- "the key, at enrollment, to your own inbox alone" --> OK
  OK -- "the key, inside one redemption of your own inbox, to compute one code" --> INBOX
  INBOX -- "POST /v1/otp/open: which key a redemption needs, to a page that holds the opening secret" --> DK
  DK -- "the opening secret, for the one mint that waits on it, which the inbox never writes" --> INBOX
  INBOX -- "the code, computed for this moment and sealed to the card's key" --> GR
  INBOX -- "agent stream: the answer to an approved otp card holds a ticket, never a code" --> CLIENT
  INBOX -- "POST /v1/otp/redeem by the posting session: one code, sealed to the card's key" --> GR
```

- A [link preview](SPEC.md#link-previews) is read with the credentials of the inbox's computer, for the owner alone, so an agent can't use the inbox to read GitHub or Linear, although the links come from its card. The inbox keeps each answer in memory for 90 seconds, and writes none to storage or its log. The Linear key is a credential of that machine, in the environment of `serve` or in `linear-key`. A preview doesn't read a secret source, so each release from one still goes in front of the person.
- pi and Claude Code refuse a command that reads a name their session asked for on a card, while no live grant holds that name, and the refusal reports the card and its purpose. opencode doesn't refuse one yet, and a session there reads the sentence about the grant alone. A command that ran with the variable empty would fail as the tool's own authentication error, which sends its reader after the wrong problem.
- A sealed hosted inbox holds K in the memory of its object only, and storage, logs and telemetry never get it. The object opens each row when a request reads it and writes each change sealed within the call, and when it sleeps it drops K with every opened row. A locked inbox answers 428 to a route that needs content and keeps its sockets, while its alarm only purges. Every client keeps K, so a revoked token keeps the key it had. [SPEC.md](SPEC.md#a-sealed-hosted-inbox) holds the details.
- The inbox stores a hash of each token, never the token. Only the machine or tab named in its box holds the secret.
- An owner token is the only key that signs in a new browser. A browser gets one from a sign-in code, or once from `POST /new`. A sign-in code has a long form for links and an 8-character short form to type. The inbox refuses every short code for 15 minutes after 10 wrong ones. The page removes `#token=` and `#signin=` from the address bar, so a bookmarked address signs nobody in.
- A process's arguments show in the process list, so `open` gives the platform's opener a one-time address on 127.0.0.1 that redirects to the sign-in link, and never the link. The address shows there too, so its randomness guards nothing against that reader: the command answers only a connection whose other end the system reports as this user's, and refuses one with an unknown user. Inside WSL, a connection with no owner or with root's is answered too, because a Windows browser has no socket of its own there, and the address alone guards it. [SPEC.md](SPEC.md#how-open-hands-the-browser-its-link) holds the steps.
- Losing every owner credential closes the page. A cloud inbox's address does not sign a browser in, its sign-in link works once within five minutes, and an agent token cannot make a sign-in code, so recovery means a new inbox. The cards in the old one remain in a place nobody can open.
- A carrier pins a passkey only when the person confirms in its terminal that the page shows the same fingerprint, and only when that passkey signed the record for this carrier's key. An offer from the inbox alone pins nothing and replaces nothing. This covers a changed database, and not changed page code from a hosted operator. [SPEC.md](SPEC.md#enrolling-a-carrier) holds the steps.
- A spawner token opens its socket at `/v1/ws?spawner=<id>` and nothing else: every HTTP route answers it 403, and an agent socket refuses it. Its hello may list only hosts that the person approved on its pairing card, so a stolen spawner token can't reach another machine. A start frame identifies a session, and it never contains card text or an answer, so a spawner never reads what the person wrote. When the owner opens a herdr link, the spawner gets that link in a focus frame, and refuses it if its session fingerprint is another herdr's. The one approval a carrier types is the exception. It is sealed to the carrier's own key and signed by the passkey it pinned, so the inbox cannot read what it stores and forwards. The inbox refuses an approval whose signed bytes are not what the answer records, which it checks by their SHA-256. After typing, the carrier reports its own SHA-256 and the inbox compares the two. The carrier checks the signature, the card, the pane and the clock, and its journal and nonces stop a frame sent twice from typing twice. It runs as the person's user on its machine, so the token doesn't give it more power there.
- An agent token can't make a sign-in code, approve a pairing or read the state. On a machine paired only as an agent, the owner commands, `open`, `tui` and `pin`, say to pair as owner. That pairing goes in `owner.json` and leaves `client.json` to the agents.
- The PIN never leaves the device that types it. The tab, the CLI and the terminal client derive a key from it with PBKDF2, using the salt from `GET /v1/pin`, and send the key. The inbox stores a SHA-256 hash of that key.
- A passkey opens the same tab as the PIN, and never replaces it. Its private key stays in the authenticator, which signs a one-time challenge for the inbox's own origin and RP ID. The inbox stores its public half. A challenge is spent before any signature check, so one assertion opens one tab. Enrolling needs an unlocked tab and the key of its PIN, so a stolen cookie plants no credential that keeps working after the cookie is gone. Removing the PIN removes every passkey with it. A passkey attempt does not spend a PIN try, and no lockout moves.
- A token minted at `serve` or by pairing as owner skips the PIN. When the inbox has a PIN, a browser's owner token needs an unlock token as well, which the tab sends as `x-your-attention-unlock`. An unlock token ends after 12 hours without use.
- Your own inbox serves the owner a file on its computer only when a card from that computer contains the file's `file:` address. The agent that posted the card chooses what the route exposes. The new tab opens the file at the address of a folder ticket, and that address is the credential, since a sandboxed page loads its assets without the cookie. A ticket for an HTML file opens the files in its folder and below, except hidden ones, and never a symlink that leaves the folder. It ends when its card is cleared, and with a PIN, when the unlock of the tab that asked for it ends. The file opens in a sandbox, so a served HTML page can't run scripts or read the cookie. The hosted inbox has no such route.
- Your own inbox serves the owner a file on its computer only when a card from that computer contains the file's `file:` address. The agent that posted the card chooses what the route exposes. When the inbox has a PIN, the new tab opens the file only with a ticket that an unlocked tab asked for, which works once within 60 seconds. The file opens in a sandbox, so a served HTML page can't run scripts or read the cookie. The hosted inbox has no such route.
- A secret source releases a value inside the owner's `POST /v1/cards/<id>/answer`, and again only through `POST /v1/secrets/<id>/open` for a live record. It seals the value to the caller's public key before the value leaves the source. Of the value, the inbox stores only that ciphertext. A lookup answers metadata only, and an agent or extension token gets 403 on the answer and on the revoke route. Hooks, webhooks and triage never see a grant.
- The inbox keeps a record of each grant, apart from the card. The owner sees every agent's records, an agent token sees its own agent's, and the ciphertext goes only to the session that received it. A revoke, a forget or a deadline deletes the ciphertext from the record and from every stored version of the answer, and tells each session that holds the grant. A live, source-backed record can be sealed again to a key that an agent token specifies, since the source still has the value. A value the person typed cannot be sealed again: only the session that received it opens that one. The inbox never stores the plain value, and never re-seals ciphertext it stores.
- A password for a privileged action is sealed to the broker key, never to a key on the card, so no agent session can open it. Your own inbox opens it in memory inside the owner's answer and refuses a command that differs from the card's. It then writes the password to the command's standard input, and stores only the output, with the password masked. The `serve` process keeps the broker key in memory and makes a new one at each start. The hosted inbox has no broker and refuses the card.
- A privileged action on another machine runs over an `ssh` connection that the broker opens to the machine on the card, and to that one only. The password goes to the standard input of `ssh`, and from there to `sudo -S` on the far side. Argument lists, environment variables and files on either machine don't get it. When the connection fails, the run ends there, and the broker doesn't fall back to its own machine. The far side checks its own name, and writes the audit line to its system log before `sudo` starts. The broker uses the inbox user's `ssh` key. An agent that runs as that user can read the key too. On a machine whose sudoers rule doesn't ask for a password, an agent with that key can run the allowed commands.
- A granted secret opens only in the memory of the session that posted the card, and each command gets it in its environment, never in argv or a file. In Claude Code the shell reads it from the channel's socket, mode 0600 in a folder of mode 0700, with a token that works once within 30 minutes. A revoke ends the grant before the next command.
- A TOTP key is the one secret your own inbox keeps whole, which is the exception to the first rule above: each code comes from an HMAC keyed by the key itself, and a hash of the key computes nothing. Your own inbox keeps the keys in `otp-keys.json`, mode 0600, beside `owner-token`, and stores only each key's label, allowlist and SHA-256 checksum in SQLite. The hosted inbox receives the key only under the opening secret on a client, which is 32 bytes as 64 hex digits. The client checks the code against the key and seals the key with that secret, then sends the ciphertext. The storage keeps only that ciphertext, and the Worker's environment has no secret that opens it, so `OTP_KEY_SECRET` opens nothing a client sealed. That secret still opens a row the old scheme wrote, until the person enrolls that key again, and the inbox refuses such a row meanwhile. After enrollment, no route, page, terminal client or agent gets the key back. A code is computed only when the session that posted an approved otp card redeems its ticket. Your own inbox computes it. A hosted inbox requests the opening secret from a page of the owner. It opens the key inside that one request, and the redemption fails when no page with the secret answers. The code leaves sealed to that card's public key alone, and the inbox records when it issued a code, never the code. A key the old Worker-secret scheme enrolled is refused with a sentence that says to enroll it again. [SPEC.md](SPEC.md#key-storage) holds the details.
- `client.json` and `owner.json` keep a sealed inbox's key `K` beside the token, mode 0600, for every client but the page. A client sends `K` in `POST /v1/key/open` alone, after a 428. When a pairing is approved, the owner client that approves it seals `K` to the public key that the pairing process sent. An environment variable, an argument list, a log line and an error message never get `K`, and `npm run check:secrets` fails a home where another file contains it.
- An agent's answer webhook gets nothing until the person approves it on its system card. The inbox keeps the header values the agent gave, and sends them only to that webhook, never to a client or a page. The signing secret goes to the agent once.
- The inbox makes its own VAPID key pair for Web Push and keeps the private half in its storage, never in a route, a log or the repository. Each push device belongs to the owner token that saved it, and revoking the token removes it. A push contains only the card's title and id, encrypted for the device, so the service that relays it cannot read it.
- An invite code is the operator's secret. The hosted inbox keeps only its invite id, the first 16 hex digits of the code's SHA-256, for usage counts.

## Commands

```sh
npm ci
npm run typecheck        # tsgo and tsc-rs, and both must pass
npm test                 # unit, then integration
npm run test:cloudflare  # the Durable Object, and the hosted build on wrangler dev
npm run check:principles # every PRINCIPLES.md link reaches a heading, and the unit tests run it too
npm run check:secrets    # no plaintext secret file sits in a home that no live grant names, and linear-key is mode 0600
npm run storybook:build && npm run test:browser   # Playwright, after building the stories
vale *.md                # prose rules, the same ones CI runs
scripts/check-vale-styles.sh   # fails when a vendored style, or its ai-tells notice, is missing
```

The prose rules are vendored in `.github/vale/styles`, so a check never downloads one. `ai-tells` and `ai-tells-experimental` are `tbhb/vale-ai-tells` v1.34.0, and `noslop` is this repository's own. That style is MIT, and the MIT terms require the notice beside every copy, so `.github/vale/LICENSE-ai-tells` holds the upstream notice. `scripts/check-vale-styles.sh` fails, naming what is missing, when a style directory, a rule file or the notice is absent, or when the notice names another release. A style that is absent would report a missing style in every document, and a copy with no notice would not meet the license. To move to another version, change it in `.vale.ini`'s comment and in `.github/vale/packages.ini` together, run `scripts/vendor-vale-styles.sh` on a machine with network, and commit `.github/vale/styles` with `.github/vale/LICENSE-ai-tells`, which that script rewrites.

Set `YOUR_ATTENTION_SKIP_MDNS=1` to skip the mDNS test on a network that drops multicast.

The browser suite needs system libraries that `npx playwright install --with-deps chromium` installs, and that step needs sudo. [docs/browser-tests.md](docs/browser-tests.md) gives the commands, and the machines where they run.

## Releases

A release is a version on npm and a tag that names it. `release.yml` runs on a `v*` tag and refuses one that disagrees with `package.json` or `.claude-plugin/plugin.json`. The job stages the version for the owner's approval, and a rerun after that approval creates the GitHub release whose tarball the Homebrew formula installs.

The job authenticates with the OIDC token GitHub mints for it. The trusted publisher on npmjs.com specifies this workflow file, this repository and the `npm` environment in place of a stored npm token. That token also has npm sign an attestation, which ties the published tarball to this repository and this workflow run.

A package setting on npmjs.com holds the trusted publisher. Enter it once under Settings → Trusted Publisher, with these values: repository `your-attention`; workflow filename `release.yml`; and environment `npm`, with `npm publish` left off so the trust allows stage publishes only.

The owner approves each staged version on npmjs.com, and the account's passkey answers npm's check. Once a release has proven the trust, Publishing access can require two-factor authentication and disallow tokens, which stops a stored token from publishing even though the trust keeps working.

A push of a tag starts the job, which stages the version and then passes, with a notice that shows the approval page's URL. It fails when the tag and the version files disagree, and when npm refuses the stage.

1. Set `version` in `package.json`, and the same value in `.claude-plugin/plugin.json`, where a unit test checks it. The inbox reads its version from the package at run time, so `GET /v1/info` follows on its own.
2. Merge that bump to `main` through a pull request, so CI has passed on the commit you publish and tag.
3. Tag the merge commit and push the tag:

   ```sh
   git tag -a v1.2.3 -m "v1.2.3" <merge commit> && git push origin v1.2.3
   ```

   A pushed tag stages that one commit and nothing else, and it stays where it is. `livecheck` in the tap's formula follows the releases, so the next release is the new tag.
4. Watch the run with `gh run watch --workflow release.yml`. A green run has staged the version. Approve it at <https://www.npmjs.com/settings/elecnix/staged-packages>, where one passkey approves a batch of staged versions.
5. Rerun the run once npm serves the version: `gh run rerun <run id>`. The guard sees the version served, stages nothing, and the rerun creates the GitHub release.
6. Read what npm serves: `npm view your-attention@1.2.3 version dist.attestations` names the version and the attestation. A version that npm lists has no second publish, because npm answers `You cannot publish over the previously published versions`, so a release after a publish needs a new version number.
7. Move the `your-attention` ref in the `elecnix/claude-plugins` marketplace from `claude-plugin` to the new tag once the GitHub release exists, as its Bellwether entry does at each release.

A staged version is not a failure: it waits for the owner, and the rerun finishes the release. When a run goes red, the tag check or the stage itself failed; read the error, and `gh run rerun --failed` repeats it on the same commit. When the commit itself is wrong, release a new version.

## Invite codes on the hosted service

A hosted deployment gives each person an inbox through an invite code. Codes need 20 characters or more. `INVITES` keeps `invite:<code>` as `<uses> <moment>`: the first number counts the inboxes left to create, and the moment is when the code stops.

```sh
code=$(openssl rand -hex 16)
npx wrangler kv key put "invite:$code" "5 2027-01-01T00:00:00Z" --expiration-ttl 31536000 --namespace-id "$KV_NAMESPACE_ID" --remote
```

The moment is the code's life, so the registry refuses the code once the clock passes it. `--expiration-ttl` gives the key its own life in KV, in seconds, and the store deletes it as well: set it a little past the moment, because KV deletes on its own schedule. A value with only a count was minted before codes expired, and it would create inboxes for ever. Mint such a code again, since the registry refuses it.

`KV_NAMESPACE_ID` is the repository variable that `deploy-cloudflare.yml` substitutes into `wrangler.jsonc`. Wrangler needs `CLOUDFLARE_API_TOKEN`, or a `wrangler login` session when you mint from your own machine. Mint from a machine, never from a workflow: a code printed in a run of a public repository is a code anyone can spend.

A single-mode deployment has no invites. It takes `OWNER_TOKEN` instead, and that token is the way in.

Keep each code you give out as `<code> <label>` in a private file, which is what `your-attention telemetry report --invites FILE` reads to report usage per invite.

## Before you open a pull request

CI runs the same checks against the push, so a red run reports what the branch could have answered first. Merge `main` into the branch first, because the merge is where a conflict, or a name that both sides introduced, appears. Then run the gates with `mise run pre-pr -- path/to/body.md`. That task runs every job CI runs, the prose check on the pull request body included, and a failed gate does not stop the rest. The summary at the end lists each gate with its result, and the task exits non-zero when one failed. A fresh checkout asks `mise trust` once before the first run.

dupdelta has no local command, so read its annotations after the push: a run of about a hundred tokens is a helper that belongs in one place, and every `test/browser` spec opens with the same lines.

When a check fails for a cause that is not yours, say so in the body.

## Pull requests

A change a person can see needs a picture in the pull request body, because the picture is how a reviewer judges it.

A change to the web interface needs a screenshot of the screen it changes, and of the screen before it when the layout moved. A diff of JavaScript says nothing about what the page draws.

When a pull request changes what a terminal prints, put a terminal screenshot in the body. Take one with `scripts/terminal-shot.sh`, which runs the command in a tmux session of a fixed size and renders the capture to a PNG with the headless browser already on the machine. It needs tmux and a browser, and it doesn't call a service or a skill. It takes the browser that `TERMINAL_SHOT_BROWSER` names, or else the first one it finds on `PATH`, in `/Applications` as Google Chrome or Chromium, or in Playwright's download folder. On macOS, Chrome is not on `PATH`, so when the script doesn't find a browser, set `TERMINAL_SHOT_BROWSER` to the Chrome executable. Never wrap, link or replace a browser executable to make the script find it, because a write through a link replaces the browser itself:

```sh
scripts/terminal-shot.sh -W 132 -H 28 -o install.png -- your-attention install
scripts/terminal-shot.sh -W 132 -H 20 -o help.png -- your-attention install --help claude
```

Size the pane wider than every line the command prints, so no word wraps mid-line. Then upload the PNG and put it in the body:

```sh
repo_id=$(gh api repos/OWNER/REPO --jq .id)
header=$(mktemp)
chmod 600 "$header"
printf 'Authorization: Bearer %s\n' "$(gh auth token)" > "$header"
curl -sS -X POST "https://uploads.github.com/user-attachments/assets?name=shot.png&content_type=image/png&repository_id=$repo_id" \
  -H @"$header" -H "Accept: application/json" --data-binary @shot.png
rm -f "$header"
```

A GitHub Actions token is refused by that endpoint, so upload with a user token. Attach the picture to the pull request it belongs to before marking it ready, because a reviewer opens the body when the merge comes up.

Open the pull request as a draft, and mark it ready once the checks above are green. Cite reviews each pull request and reads this file, so a change that breaks a principle in PRINCIPLES.md is a request to amend the principle in the same pull request.

Cite posts its threads as its check completes, so a lane that merges on Cite waits for that check to finish. It then reads the thread list again a full cycle later, and merges only with every thread resolved. [.github/cite.yml](.github/cite.yml) states the same rule beside the reviewer's scope.
