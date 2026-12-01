# Protocol specification, version 1

This file specifies the messages, card states and delivery rules that every inbox and client follows. The TypeScript types in `src/core/types.ts` mirror it, and the integration tests in `test/integration/` are the conformance suite. A build in another language passes the suite when it serves the same routes.

## Transport and encoding

Messages are JSON over HTTP. Agents receive events in whichever of three ways their environment allows:

- `GET /v1/stream?agent=<id>`: server-sent events, the default. Pages use `GET /v1/events` the same way.
- `GET /v1/ws` without an upgrade: `{webSocket: true}`, the answer a page uses to tell a build that serves a page socket from one that does not.
- `GET /v1/ws?agent=<id>`: a WebSocket. A client that cannot send an Authorization header sends `{type: "auth", token}` as its first frame, and acknowledges with `{type: "ack", card}`. A session whose origin changed reports it with `{type: "origin", origin}`. The client sends `{"type":"ping"}` every 20 seconds and gets `{"type":"pong"}`. An inbox closes a socket that sends nothing for 60 seconds, and the Node build also sends WebSocket ping frames every 15 seconds. The Cloudflare build counts pings only: it closes a socket 5 minutes after its last ping, whatever other frames it sends.
- `GET /v1/poll?agent=<id>&wait=25`: a long-poll that returns `{events}` at the first answer or after `wait` seconds. The inbox ends the wait at once when the client drops the connection.

The Cloudflare build serves events over the WebSocket only, so `GET /v1/stream`, `GET /v1/events` and `GET /v1/poll` answer 410. The Worker returns that status itself, so the inbox object never wakes, and logs an agent that retries once a minute.

Each stream sends a `beat` event every 2 seconds, so a client can tell a quiet inbox from a dead one. The inbox reports an agent offline 2 seconds after its last connection closes, so a reconnect or the next poll does not flicker its presence. The inbox keeps an agent's presence row for 30 days after the agent goes offline, and the sweep then deletes it, so `GET /v1/state` does not grow with every session that ever connected. The sweep never deletes the row of an online agent. An agent that reconnects after the prune gets a fresh row, and any answer that waited for it.

`GET /v1/info` returns `{"name":"your-attention","version":"<release>","commit":"<git commit>","kind":"own","protocol":1,"id":"<inbox id>","pair":"/v1/pair","checks":{"diagrams":true,"body":true}}`. Nobody writes either value by hand. `version` names the release that the running package declares in its `package.json`, and `commit` names the source commit of that package, so two builds of one release differ.

A checkout reads its own `package.json` and the commit that its `.git/HEAD` names, and a packed install reads the stamp that `npm pack` writes into `dist/build.json`. A release tarball has no `.git`, so it reads the hash that `git archive` writes into `COMMIT`. The hosted inbox reads the `package.json` that wrangler bundled and the commit that the deploy workflow sets, and an inbox that doesn't know its commit leaves `commit` out. `protocol` is the version of the routes, the number in `/v1/`.

The page shows the version and the short commit when the person hovers over the GitHub mark. The id stays the same over every link to the inbox. `kind` says which inbox answers there: `own` for your own inbox on a computer its user owns, and `hosted` for the operator's service. A client reads it before it sends something only one of the two takes, such as a one-time code key, which a hosted inbox seals under an opening secret and your own keeps in a file. A single-inbox deployment of the Worker answers `own`, because the person runs it for themself. `checks` says what the inbox checks itself before it takes a card, as [Checks on the client](#checks-on-the-client) describes. An inbox whose answer has no `checks` checks both. An answer with no `kind` is your own, unless the inbox leaves the diagram and body checks to its client, which only the hosted build does.

## One message over several links

A client may use several links to one inbox, such as a direct link and a relay. It checks that each link reports the same `id` as the first link, or as the id that pairing saved, and skips any other.

A write may include an `x-message-id` header of 8 to 64 characters from `[A-Za-z0-9_-]`. The inbox applies the first request with that id from that client, and answers every later one with the stored result and `x-message-id-replayed: 1`. It forgets an id after 24 hours. The client in `src/client.ts` sends one id per write and keeps it across retries, and it counts an answer once when two links deliver it.

## Links

- `your-attention bridge --upstream <url>` runs a proxy on another machine. It forwards each caller's own token and grants nothing by itself. With `--mdns`, the bridge advertises the upstream inbox id.
- `your-attention offer ssh <host>` opens a reverse SSH tunnel, so agents on that host connect to `http://127.0.0.1:4815`.
- `your-attention relay` runs a relay on a public machine. `your-attention serve --relay <url>` dials out to it over a WebSocket, so the inbox is at `<relay>/i/<inbox id>/` with no open port. The relay key in `YOUR_ATTENTION_RELAY_KEY` only registers inboxes. Every request through the relay still needs the inbox's own token.

## Hooks and extensions

An extension dials in like an agent: `GET /v1/extensions/stream?name=<name>&hooks=<a,b>&timeoutMs=<ms>&policy=fail-open|fail-closed`, with an `extension` or `owner` token. Hook calls use their own messages, version 1, separate from the agent messages:

| Hook | When | What an extension may do |
| -- | -- | -- |
| `card.created` | Before the person sees a new or revised agent card. The call includes the card and the presence of the person. | Answer `POST /v1/hooks/<call id> {verdict, reason, advice}` with `pass`, `hold` or `return`. |
| `answer.saved` | After the person saves an answer. | Observe only. |
| `card.changed` | After each change to one card, including its post and its close. The call includes the card, and the state that the person sees. A change about many cards at once, such as clearing the inbox, sends none. | Observe only, and an extension whose connection registered on the hook may send that card back to its agent with `POST /v1/cards/<id>/return` while the card is `open`. |
| `person.changed` | When a page opens, closes, hides or shows another card. | Observe only. |

While an extension checks a card, the card is `in-triage` and the person does not see it. Every extension on the hook must pass the card. `return` closes the card as `returned` and sends the agent a `returned` event with the reason, and the agent can answer it with [feedback](#feedback-on-triage-pushback). A `pass` with `advice` opens the card for the person and sends its agent an `advice` event, `{type: "advice", id, card, advice, by, pushback}`, where `by` is the extension's name and `pushback` holds the id of the card's record of that advice. The agent can then write its next card better without a second round of triage. The card keeps the advice in its [pushback](#feedback-on-triage-pushback) list, so the agent can give feedback on it too. When several extensions check a card, the advice waits until the last one passes it, and a hold or a return by any of them drops it. The inbox keeps 4000 characters of a reason and of advice, and ignores advice on a hold or a return. A `pass` may also send `{"bypass": true}`, for an extension whose checks did not run because the agent used a bypass code. The inbox keeps it as `triage.bypass`, and the card's header shows it as a red badge, against green for a card triage checked and grey for one it did not. A card opened by its address while an extension still checks it shows that grey dot pulsing slowly, and a system set to reduce motion shows the same dot still, with a faint centre mark so it still differs from a card nobody checked. `hold` keeps the card `held` until the owner releases it with `POST /v1/cards/<id>/release`. A dialog card is the exception: an `ask-pre` hook that sees the hold inside its wait closes it as `resolved`, because its dialog will not open. The `dialog` field in [Cards](#cards) describes that close.

A hook call without a verdict by its deadline follows the policy: `fail-open` passes the card, and `fail-closed` holds it. The card shows the extension and the reason, and the reason says how long the inbox waited, from the extension's timeout, such as `triage-example did not answer within 5 min 10 s, so the card went through.` With no extension on `card.created`, cards go straight to the person, and an extension that connects later screens the cards that arrived while it was away, never the older ones. The platform alarm resolves deadlines, so the inbox itself doesn't set timers.

`POST /v1/webhooks {hook, url}` sends observe-only hook calls to an https service. Each call has the header `x-your-attention-signature: sha256=<HMAC-SHA256 of the body>`, keyed with the secret that the create call returns once. [Answer webhooks](#answer-webhooks) sends the answers to an agent's own cards to a webhook of its choice.

## The triage extension

`your-attention triage` checks that each card states a goal, the options that the agent weighed, evidence, and a recommendation. The prompt includes the card's kind, dialog flag, title, text, recommendation, option labels, questions, secret field names, HTML, body, attachment names and tags, so a guidance rule can check any of them. A dialog card, a question the harness also opens in the terminal, passes on a question that says what the agent needs and distinct options. Neither a separate evidence paragraph nor a recommendation belongs in it, since the dialog has no field for either. It also searches earlier answers, and returns a card that an earlier answer covers. It returns a card whose text asks two or more questions above one `options` list, so the agent posts them as `questions`. By default it uses OpenRouter, with the key from `your-attention triage login`, an OAuth PKCE sign-in. `--judge-cmd "claude -p"` uses a coding harness in print mode instead, and `--judge-url` uses any OpenAI-compatible endpoint. A judge that fails or answers in an unreadable form passes the card. `your-attention service triage` writes a launchd or systemd unit for it.

[examples/triage-agent](examples/triage-agent/README.md) is a triage extension to copy and change: vale checks each card's prose, pr-context-classifier checks the card against a card prompt, and a Links check reads every field the person sees with the page's own Markdown renderer, so a pull-request reference or an address the page would draw as dead text goes back with the rest of the findings. The example reuses `runCardHook` from `src/extensions/card-hook.ts`, the loop that `your-attention triage` runs too, and runs beside the built-in triage or instead of it.

## A card whose pull request breaks

A card specifies the pull requests it is about in `pullRequests`, and sometimes in its `pr` tag. `your-attention pr-watch` follows the cards waiting for the person. On each pull request those cards specify, it runs one [gh monitor](https://github.com/elecnix/gh-monitor) watch. A watch that sees a conflict with the base branch, or a check the ruleset requires that fails, sends the card back to its agent.

An extension whose connection registered on `card.changed` sends the card back with `POST /v1/cards/<id>/return {name, reason}`. The card closes as `returned`, as triage's return closes it, and the agent hears a `returned` event whose `by` is the extension's name and whose reason names the pull request and the break, such as `acme/api#42 now fails a check its ruleset requires: test (unit, ubuntu-latest). Fix it, then patch this card to say what changed.` The return leaves the card's pushback list as it was, since no triage extension judged it, and the agent's notice does not mention triage feedback. `name` picks the connection when the token registered more than one. The inbox answers 403 for a caller whose connection is not on `card.changed`, 400 for a return with no reason, and 409 for a card that is not `open`. That covers a card the person answered, and a card that closed. It covers one that triage checks, one that the owner holds, and one whose agent is gone.

The watcher reads the pull request once when a watch starts, and takes that state as known, so a break the person already saw when the card arrived does not return the card again. A check that fails again after `ci-all-green` or `new-commit` is news. The watch ends when its pull request merges or closes, and the card stays with the person. Each time the service connects, it lists the open cards through `GET /v1/search?state=open`, which is how a change it missed while disconnected sets its watches right. Its watch ends when the card's state leaves `open`, as it does when the person answers the card. A close, a dismissal and the owner's clear end it the same way. A return the inbox does not take leaves the card with the person, and the service says why in its log.

## Feedback on triage pushback

The person tunes the triage gate from what agents say about it. Each time an extension on `card.created` returns a card, the inbox appends `{id, kind: "returned", by, reason, version, at}` to the card's `pushback` list. Once every extension has passed a card, the inbox appends `{id, kind: "advice", by, reason, version, at}` the same way for each extension that gave advice, with the advice as the reason. `id` belongs to the record alone, and a record an inbox stored before this field keeps none. A card that goes back or is held doesn't get an advice entry. `by` is the extension's name and `version` the card version it checked. A revision keeps the list, so the page shows each reason next to the feedback that answers it, even after the card passes. The list keeps the 10 newest entries. It has its own size cap, like the history, so the 256 KB card limit leaves it out and full feedback never blocks a revision. The inbox adds nothing when the inbox page sends a card back, since no triage extension judged it.

The `returned` event of a triage return has an `extension` field with the extension's name. Its notice ends with one sentence that points the agent to `card_triage_feedback`, so the person can tune the gate. The notice of an `advice` event ends with the same kind of sentence. The notice of a card the page sent back has no such sentence.

A triage return's `returned` event and every `advice` event carry a `pushback` field with the id of the card's record of that judgement. A client delivers a pushback notice once. The notice's key is the card and that record, never the card version: the inbox sends a pushback notice to each open connection of the agent, and a card that moved to a newer version still has the same judgement in its list. A return from the page or from an extension on `card.changed` appends no record, so its `returned` event has no `pushback` field, and every copy of that one send has the same event id.

An agent sends its feedback with `POST /v1/cards/<id>/triage-feedback`:

```json
{
 "verdict": "partly",
 "comment": "The goal was in the title.",
 "findings": [{ "index": 1, "verdict": "disagree", "comment": "The title says it." }, { "quote": "Option B has no description", "verdict": "agree" }]
}
```

`verdict` is `agree`, `disagree` or `partly`, and every other field is optional. A finding points at a part of the reason by `index`, counting from 1, or by a `quote` from it, and has its own verdict and comment. The inbox adds the feedback, the agent id and the time to the latest pushback, and returns the card. A second call on the same pushback replaces the first, so each pushback keeps one verdict: the agent may change its mind after it revises the card, and a count of verdicts counts each pushback once. Only the token that posted the card may send feedback, so the owner and other agents get 403. A card without a pushback answers 409. The comment takes at most 2,000 characters, a finding's comment 1,000 and its quote 300, and a call at most 20 findings. Past a limit the inbox answers 400, so the record keeps every word the agent wrote. `card_triage_feedback` sends it from a harness.

The page shows a collapsed **Triage pushback** section on the card, next to **What changed**. It opens to each pushback with its version, extension, time and reason, and under each one the agent's verdict, comment and findings, with a line at their left in the ok color for agree, the warn color for partly, or the bad color for disagree.

`GET /v1/search` and `GET /v1/cards` take `triage_feedback=any` to keep the cards with feedback, or `agree`, `disagree` or `partly` to keep one verdict. `card_search` takes the same filter as `triage_feedback`, and each result lists the card's pushback with its verdict.

For mining, `GET /v1/triage-feedback` exports the data to the owner, which takes the same `triage_feedback` filter. It answers `{records}`, one record per card triage pushed back on, oldest first: `{card, title, agent, state, outcome, pushback, followedBy?}`, where each pushback entry has `feedback` set to null when the agent gave none. `outcome` says how the card ended: `answered`, `passed` when triage let a later version through to the person, `returned` while it stays sent back, or the kind it closed with, such as `expired` or `retracted`. Other tokens get 403. `your-attention triage feedback [--verdict any|agree|disagree|partly]` prints each record as one line of JSON.

## Person presence

Each page opens a WebSocket at `/v1/ws?page=1&viewer=<page id>&unlock=<unlock token>`, signed in with its cookie. A browser doesn't report a status for an upgrade that fails, so the page asks `GET /v1/ws` without an upgrade after one. An answer of 410, 404 or 426 tells it this build has no page socket, and it reads `GET /v1/events?viewer=<page id>` instead. A 423 tells it the inbox needs its PIN. Any other answer leaves it retrying the socket with backoff. A stream that fails or ends sends the page back to the socket, so the stream is never where it stays. Its status pill reads `Inbox connected`, `Inbox reconnecting` while `GET /v1/state` still answers, and `Inbox unreachable` only when that stops too. The page socket sends the same events as the stream. The page sends `{"type":"ping"}` every 2 seconds and gets `{"type":"pong"}`. Each page reports `POST /v1/person/<page id> {visible, active, focus}`. The inbox combines the pages into `{pages, visible, activeAt, focus}` at `GET /v1/person`, for the owner and extensions. With two people on one inbox, each page counts.

## Clients and tokens

Each client sends `Authorization: Bearer <token>`. A token has one of three roles:

- `owner` reads every card and answers them. The built-in page and other front-ends use it.
- `agent` posts cards and receives the answers to them. It can also search past answers.
- `extension` reads every card and the presence of the person, and answers hook calls. Triage uses it.

The inbox stores a SHA-256 hash of each token, never the token. The page signs in with `POST /v1/login {token}`, which sets an `HttpOnly`, `SameSite=Strict` cookie. A write that uses the cookie must also send the `x-your-attention: 1` header, which a cross-site form can't set.

On your own inbox, the server writes `owner-token` and `agent-token` to its home directory with mode 0600, so processes of the same user connect without pairing.

## Pairing

1. The client sends `POST /v1/pair {name, role}` and gets `{id, code}`, where the code has six digits.
2. The inbox posts a system card that shows the name, the role and the code.
3. The person checks that both screens show the same code, then picks `approve` or `deny` in the `choice` field.
4. The client polls `GET /v1/pair/<id>`. It gets `{status:"approved", token}` once, then `{status:"approved"}` after that.

At most 5 requests can wait at a time, and a request that waits 10 minutes expires as denied.

A session uses one credential for all its calls: the tools it calls and the stream it reads its answers from must sign in with the same token. The inbox sends an answer only to a connection of the credential that posted its card, so another client of the same agent never receives it. A card the person posted with an owner credential is the exception: its answer goes to the agent id over any credential, as a card the person sends to an agent does. The answer webhook, the revoke notice, the reassignment notice and the dead-letter list read that same rule. The agent id on the card picks the agent, and its token picks the connections, except that a card the person posted goes to any agent credential. A client's posting token stays with the card until a move gives it to another agent. The move writes the token that agent last connected with, as [A card whose agent retired](#a-card-whose-agent-retired) describes. When the agent has a connection the answer does not go to, the answer records why in `undelivered`, and the inbox's log says it once, so the page shows the reason instead of an `answered` card whose agent hears nothing.

## The PIN

Whoever holds the inbox address or a sign-in link could answer as the person, and each answer goes straight into an agent's session. With a PIN of 4 digits set, that credential opens nothing until the browser tab types the PIN.

The inbox refuses a request with 423 `{error, locked: true}` when the request signs in with the cookie, or with an owner token that someone can copy as a link, and doesn't send a live unlock token. Such owner tokens come from sign-in codes, from `POST /new` on the hosted service, and from the single-mode `OWNER_TOKEN`. A locked caller may call every route whose first segment is `pin`, `unlock` or `lock`: `GET /v1/pin` for the salt and the passkey count, both unlock paths and `/v1/unlock/passkey/options`, the PIN changes, and `/v1/lock`. The passkey management routes are owner routes outside that set, so a locked tab gets 423 from them however well it knows the PIN. It may also read `GET /v1/attachments/<id>`, since an image tag can't send a header and the attachment ids show up only in what an unlocked page reads. Owner tokens with `pinExempt` skip the PIN as bearer tokens. The `owner-token` file of your own inbox has it, and so does each token paired with `role: owner`, which the person approved on the page. Agent and extension tokens never need the PIN.

| Route | Who | Does |
| -- | -- | -- |
| `GET /v1/pin` | owner | `{set, passkeys, salt, iterations, newIterations, neverAsk, unlocked, lockedUntil, triesLeft, exempt}` |
| `POST /v1/unlock {key}` | owner | `{unlock, idleMs}`, or 401 `{triesLeft}`, or 429 `{lockedUntil}` with `retry-after` |
| `POST /v1/unlock/passkey/options` | owner | The WebAuthn options for a passkey of this origin: `{challenge, rpId, timeout, userVerification, allowCredentials}`. 409 when the inbox has no PIN or no passkey at this address. |
| `POST /v1/unlock/passkey {id, clientDataJSON, authenticatorData, signature}` | owner | `{unlock, idleMs}`, the same token `POST /v1/unlock` returns, or 401. |
| `PUT /v1/pin {key, salt, iterations, current}` | owner | Sets the PIN. A gated caller sends `current` when a PIN exists, and gets a fresh `unlock`. |
| `DELETE /v1/pin {current}` | owner | Removes the PIN and every passkey with it, with the same rule for `current`. |
| `PUT /v1/pin/never-ask {neverAsk}` | owner | Stores whether the page and the CLI offer to set a PIN. |
| `POST /v1/lock` | owner | Ends the unlock token in the request's header. |
| `GET /v1/passkeys` | owner | `{passkeys: [{id, label, origin, createdAt, usedAt}]}`, oldest first, with no key material. |
| `POST /v1/passkeys/options {current}` | owner | The WebAuthn options that enrol a passkey on this origin. A gated caller needs a live unlock token and sends `current`, the key of the PIN it knows. 409 when the inbox has no PIN, and when it already keeps 20 passkeys. |
| `POST /v1/passkeys {clientDataJSON, attestationObject, transports, label, current}` | owner | `{passkey}`, after checking `current` as the options route does, then the challenge, the origin, the RP ID, the user-verification flag and the credential. 401 for an assertion of a challenge that is gone, or for another origin. |
| `DELETE /v1/passkeys/<id> {current}` | owner | Removes one passkey, under the same rule as adding one. A gated caller needs a live unlock token and sends `current`, while a token of this machine skips both checks. Its device types the PIN from then on. |

The page sends its unlock token in the `x-your-attention-unlock` header. The page socket and the event stream can't send headers, so they put it in `unlock=`. The page keeps the token in `sessionStorage` under `ya-unlock:<page path>`, never in `localStorage` or a cookie, so closing the tab ends it. Each unlock token belongs to the owner token that unlocked, and the inbox stores its SHA-256 hash in `meta`. The inbox ends a token after 12 hours without a request, at `POST /v1/lock`, when someone revokes its owner token, and when the PIN changes or goes. Then the inbox closes each page socket and event stream that opened with it, with code 4423 on a socket. The message memory never keeps a PIN route's response.

The PIN never leaves the client. The page, the landing page and the CLI derive a key from it with PBKDF2-SHA256, 32 bytes sent as 64 lowercase hex digits. They send the key in `key` and `current`, never the PIN:

- To unlock, or to prove the current PIN, the client derives with the `salt` and `iterations` that `GET /v1/pin` returns for the PIN that is set.
- For a new PIN, the client draws a random 16-byte salt and derives with the `newIterations` that `GET /v1/pin` returns. It sends the key with the salt and the count, and the inbox answers 400 for any other count.

Both builds hand out 800,000 iterations, about 100 ms on a laptop, so the hosted inbox doesn't run a slow hash in its 10 ms of CPU time. `web/pin-key.js` derives the key on the page, and `src/core/pin.ts` derives the same key in Node. A browser gives Web Crypto to secure origins only, so a phone that opens your own inbox at a plain-HTTP address derives the key in plain JavaScript. That takes about 2 seconds on a laptop and 7 seconds on a CPU four times slower, so the page shows how far it got. The inbox keeps the PIN in `meta` under `pin` as `{key, salt, iterations, setAt, neverAsk}`, where `key` is the SHA-256 of the derived key. A PIN that the Node build stored before clients derived keys is kept as `{hash, salt, iterations}`, where `hash` is the derived key itself, and it keeps working: the inbox compares against the SHA-256 of `hash`. The comparison takes the same time wherever the bytes differ. The inbox never logs or returns a PIN or a key.

Each wrong key counts in `meta` under `pin-tries` before the hash runs, so tries sent at once all count. The fifth wrong try starts a lockout of 1 minute. Each later lockout lasts twice as long as the one before, up to 24 hours, and even the right PIN waits it out. The right PIN, a new PIN, and removing the PIN reset the count, and a restart keeps it. With an exempt token, `your-attention pin reset` sets or removes a forgotten PIN without `current`, during a lockout too.

A passkey opens the same tab as the PIN, beside it. [Passkeys](#passkeys) holds its rules.

The page offers to set a PIN each time it opens, as long as the inbox has none and `neverAsk` is false. It shows **Skip** and **Never ask again**. In a terminal, `serve` and `start` ask the same, with the PIN typed hidden and twice. A run without a terminal never asks. `your-attention pin status|set|reset|clear` reads and changes the PIN with the `owner-token` file, or with the token of a machine paired as owner. `set` refuses to replace a PIN, and `reset` replaces it without the old one.

## Cards

An agent posts `POST /v1/cards` with these fields. Only `agent` and `title` are required.

| Field | Meaning |
| -- | -- |
| `id` | 1 to 80 characters: letters, digits, dots, colons, dashes or the `_` character. Posting the same id again revises the card and adds 1 to its `version`. |
| `agent` | The session that receives the answer, such as `claude:<session id>`, `pi:<session id>` or `opencode:<session id>`. |
| `kind` | `ask` (the default), `blocked` for a harness that waits on a prompt, or `system`. The inbox posts its own `system` cards, such as a pairing request. A client posts a `system` card only to ask the inbox for something, with the request in `system`, as [Answer webhooks](#answer-webhooks) describes. The inbox answers 400 to a client's `system` card without a request, and to a `secret` card, which the [secret widget](#secret-widget) replaced. |
| `title`, `text`, `recommendation` | The question, its context, and what the agent would do. `title` is one line of plain text. The page, the terminal client, a notification and a search result show it as it is written, so Markdown in a title reads as its own source. A link belongs in `text`, or in a field label of the body. |
| `options`, `multiple` | Answer options as `{id, label, description, recommended}`. The page shows each option as a box the person clicks, with its description inside, as inline Markdown. The person picks with the `choice` field, and the answer gives the picked option's id, or its label when the option has none. An agent marks its recommended option with `recommended: true`. The page offers one pick on a card without `multiple`, and every pick on a `multiple` card. A card without `multiple` takes one recommended option at most, and the inbox answers 400 to a second one. The `card_post` tool takes each option as `{label, description, recommended}` or as a plain label. An option may leave out its id. A client that posts through the `card_post` tool gives each option `o` and its position first, so such a card has `o1`, `o2` and so on. For a post or a patch that gives an option no id, the inbox derives one from the label. It lowercases the label and turns each run of characters that are not letters or digits into one dash, joining those runs. The id keeps the first 60 characters of that result, and a cut there can leave a dash at the end. A run at either end of the label doesn't give a dash, so `!Go-ahead!` gives `go-ahead`. A label with no letters or digits gives `option-` and the option's position, counting from 1, as an empty label does. When the card already has that id, the inbox adds a dash and the smallest number from 2 that the card doesn't have, so two `Go ahead` labels give `go-ahead` and `go-ahead-2`, and a later label `Go ahead 2` gives `go-ahead-2-2`. An id the agent gave stays as it is, so two options it marks with one id keep that id, and every id the inbox derives is unique within the card. For a card that has an answer or a draft, the inbox derives nothing new. An option that still has the label of a stored option keeps that option's id. |
| `questions` | The questions of a card that asks two or more, each `{question, header, text, options, multiSelect}`, with each option as `{label, description, recommended}`. The page and the terminal client draw the card's `text` first, then each question as its own section. A section opens with the question as a heading and its `text` in Markdown, and ends with the option boxes and a comment field. A question without `options` takes a free-text answer instead. The answer gives the first question's pick in `q0`, by the option's label, and its comment in `q0_comment`. The agent reads one line per question, the question and the answer, with an indented `Comment:` line under it. The inbox answers 400 for a question with an empty `question`, for two options with one label, and for two recommended options on a question without `multiSelect`. The Claude Code `AskUserQuestion` hook posts its questions in this field too. It titles the card with the questions' `header` labels joined by ` · `, so each question's text appears once, in its section. |
| `dialog` | `true` when the questions are also open as a dialog in the agent's terminal, as the `AskUserQuestion` hook posts them. Triage applies the dialog rule that [The triage extension](#the-triage-extension) describes. A dialog card needs a clear question and distinct options. The rule leaves out the separate recommendation, because the dialog has no field for one. The hook waits a bounded time for the verdict. When a `return` comes back, the hook prints a `PreToolUse` deny, and the agent reads the reason and asks again. The inbox has already closed the card as `returned`. A `hold` that arrives within the wait also prints the deny, and the hook closes the card as `resolved` with that reason, because its dialog will not open. A hold that arrives after the wait leaves the card `held`, since its dialog is already open for the person. A slow, failed or absent triage lets the dialog open. In herdr, an answer on the card closes that dialog, and the sidecar posts no `blocked` card for the same pane while the question waits, whether it is open, in triage or held. An orphaned dialog card suppresses nothing, because its agent is offline and only the sidecar's card can answer in the pane. `card_post` never sets it. |
| `approvals` | Up to 5 sentences, each `{pane, text, label}`, that the inbox types into a herdr pane as the person's own message once the person approves it. Field `approval_0` answers the first one. See [Approvals](#approvals). |
| `body` | OpenUI Lang source for a card that brings its own widgets. A body with its own `Form` statements keeps each form where the agent placed it, between text and tables, and the page ignores `options` and `questions`. The page adds a comment box, **Send answer** and **Skip for now** below the body. When the body has a field of its own named `comment`, the answer joins its text and the comment box text, the body's first. One send carries the values of every form, by field name. **Your answer** shows each field's label and the labels of the choices picked. |
| `body`, in order | A body is a sequence. It draws its statements in the order `root = Card([...])` places them, so prose, a table, a form and a widget sit wherever the agent puts them, and a widget can sit between two paragraphs. Each `TextContent` draws the Markdown a card's text draws. A `[[id]]` link shows the linked title, and a fenced mermaid block draws a diagram. A `file:` address becomes a chip, while a herdr session link opens the session it names. Code there gets a Copy button too. Headings draw at their own level, and `small`, `large`, `small-heavy` or `large-heavy` draws at the size it names. Search skips a body's prose, and a remark quotes `text` alone, so keep in `text` what the queue row previews and what a remark may quote. |
| `html` | The agent's own HTML and scripts. The page shows it in a frame with `sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox"`. After the card's own CSS, the page adds the inbox's text styles: its font, weights, spacing, text size and background, the body text color with bright headings and bold words, and monospace for code. The card keeps its layout, and every HTML card reads like the rest of the inbox. The frame reports its content height, and the page sizes the frame to fit, up to 20,000 pixels, so the page is the only scroll. A link in the frame opens in a new tab, outside the sandbox and with no reference back to the inbox page. The card's warning says so, because a script in the card picks that address. `allowHtml` is off by default. Then the card offers **Show this card**, for this card only, and **Always show HTML cards**, which turns the setting on. A card in a frame offers to turn the setting off. The page adds a comment box, **Send answer** and **Skip for now** below the frame. **Send answer** asks the frame for every named `input`, `select` and `textarea`. Each radio group gives the picked value, and check boxes give the list of checked values. **Send answer** leaves empty fields out. A script in the frame can also send the answer with `yourAttention.answer(values, comment)`, and the comment box text joins that comment. |
| `attachments` | Up to 10 files, each `{src, name, alt}`. `src` is an https URL or a base64 `data:` URL of at most 8 MB. |
| `template` | `{name, version, vars}`: the inbox fills the body from a saved template, replacing each `{{name}}` with the JSON string of its value. |
| `status` | A state label the agent sets, such as `waiting on CI`. |
| `expiresAt` | When the card stops waiting, in epoch milliseconds. The alarm closes it as `expired`. |
| `rating` | How much the card matters to the agent, from 1 to 5. Priority rules can read it. |
| `screen` | The terminal screen of a blocked agent. |
| `priority` | The id of a priority level: `now`, `soon` (the default) or `later` unless the levels changed. |
| `asked` | `true` on the card this session posts because the inbox asked it for one. The inbox stores `true` as given. A patch never changes it, and any other value marks no card. The page and the terminal client mark that card, and the queue puts it below every card that has no mark within its own group, so a pin still orders the groups. The pi extension and the Claude Code channel set the field, and `card_post` does not take it from the agent. Any client may still send it. The mark moves its own card down and labels it, and an agent that lies about an ask only pushes its own card away from the person's attention. See [When a session is asked for a card](#when-a-session-is-asked-for-a-card). |
| `origin` | Where the session runs: `harness`, `session`, `name`, the agent's `handle`, `host`, `cwd`, `herdrPane`, and the labels of the herdr workspace and tab, `herdrWorkspace` and `herdrTab`. The integration fills it in when the agent posts, and the inbox keeps each field to 200 characters. A connection reports the harness, session, name, handle, host and pane on its presence row. See [Who asks](#who-asks). |
| `from` | Who asks, as the agent writes it, at most 80 characters: its handle and its role, such as `cc-keen-serval-92, the release agent`. An agent without a handle writes the name of its session beside something else the inbox knows, since a session started in `main` shares its name with every other one there ([Who asks](#who-asks)). It changes nothing about access: another agent can tag a card, and it can never change what the card asks. |
| `tags` | String properties for grouping. The card header shows each one as `key: value`, and the person can pin a value to the top of the queue. The agent's default tags appear on every card it posts: see [Default tags](#default-tags). A card keeps at most 10 merged, and each key and value is one line of at most 100 characters. `POST /v1/cards/<id>/tags` changes the tags of a card after it is posted: any agent may tag any card, and the card records which client set each tag. |
| `pullRequests` | The GitHub pull request the card is about, as structured data: `{owner, repo, number}`, or an array of 1 to 20 when the card concerns several. The inbox stores it as given, so a reader sees whether it references one pull request or many. It keeps only the identifier: `owner` and `repo` are 1 to 100 characters from letters, digits, dots, dashes and the `_` character, and `number` is a positive whole number. A title, an address or a state goes stale, because GitHub is the source. An empty array, an empty object, a missing key or any other key answers 400 with that key in the message. The `pr` tag keeps its own text beside this field and is unchanged. |
| `follows` | The card this one follows up on. The inbox sets `followedBy` on that card. See [Follow-ups](#follow-ups). |
| `deliver` | `stream` (the default) or `none` for a card that only shows state. |
| `reassignedFrom` | The inbox sets it, and a post can't. It lists the moves of the card to another agent, oldest first, each as `{from, to, at, why, by, noticeSentAt, noticeReadAt, leftSentAt, leftReadAt}`. `by` is `person` for a card the person forwarded, and absent for a retirement. A move also records the credential under which the card left, and no route sends that field to a client. See [A card whose agent retired](#a-card-whose-agent-retired) and [A card the person forwards](#a-card-the-person-forwards). |

Only the token in a card's `token` field can change it. Until a move writes the new holder's token there, it is the posting token. A credential that may take the card's answer can acknowledge it. The inbox posts a guidance card itself and gives it the token of the proposing agent, so that agent may acknowledge the answer and close the card, and an edit fails with 403 because only the inbox may post as `system`. The inbox never sends that token id to clients.

### Who asks

A card says who asks on two lines, and both take the same order. The agent's handle comes first, then the name of its session, the harness, the host, the folder, and the label of the herdr tab. The **From** line shows the first of those that the inbox knows, with the label of the herdr tab after it when the card has one, since the tab is what tells two sessions of one agent apart, and with the harness and the host beside it when the card has none, so that part never shows alone. The line under it shows the rest, each part once, so a name on the From line doesn't appear again below it.

Claude Code names a session after the last part of its working directory plus two characters, so every session started in a `main` checkout is called something like `main-9c`, and that name tells the person nothing about which session asks. The handle an identity plugin gives the session, `cc-keen-serval-92` for Claude Code and `ripe-snake-11` for pi, is what the card shows instead, with the label of the herdr tab that herdr reported, so two sessions of one agent stay apart: `From cc-keen-serval-92 in herdr tab ya-363`. The page, the terminal client and every name the queue draws read that handle, so the card, its queue group and its agent pin call one session by one name. A pi session names itself after its handle already, `ripe-snake-11: the review`, so its handle alone would say less than that name does, and the name stands.

The session name is the last resort, and it never appears by itself. An agent without a handle shows that name beside what else the inbox knows, such as `From main-9c in herdr tab ya-363` or `From main-9c (claude-code on hawthorne)` without a herdr tab, so the person still has something to tell one session from another. When the card says nothing about its session, it doesn't show a From line. A `from` that only repeats the session name counts as none: that is the name Claude Code gave the folder, not one the agent chose.

The From line shows one name once. A stated `from` stays as the agent wrote it, and the handle goes first on the line under it when that line has room for it, so `From the release agent` still shows `cc-keen-serval-92` below. The herdr tab the From line names is left out of the `herdr:` span beside it.

### Open cards in a reply

`POST /v1/cards` also replies with `openCards`, the other cards that the same agent of the same token still waits on, as `{at, total, cards}`. A card counts while its state is `in-triage`, `held`, `open`, `orphaned`, `answered` or `delivered`. An answer the agent hasn't read yet counts, because the agent still has to act on it. A `read` or `closed` card doesn't count, and neither do the inbox's own `system` cards or the posted card itself. Another agent's cards stay out of the list, even under the same token, because the reply goes to one session. `cards` holds the oldest 10, oldest first, each as `{id, title, state, priority, createdAt}`, and `total` counts all of them. `at` is the inbox's clock, so a client reads each card's age without trusting its own clock. The inbox lists them in the request that stores the card, with no further round trip.

`card_post` ends its reply with one line per card, and the pi, OpenCode and Claude Code integrations end each answer they relay with the same lines:

```text
You have 2 other open cards, oldest first:
- c1 "Use SQLite?": ANSWERED, unread, priority soon, posted 2 h ago
- c4 "Which name?": open, priority now, posted 15 min ago
```

Past 10 cards, a last line says `… and N more`. With none, the reply says `You have no other open cards.`

## Default tags

An agent keeps default tags in the inbox, and every card it posts inherits them. `PUT /v1/tags` sets them:

```json
{ "agent": "pi:5f2a", "tags": { "repo": "acme/api", "topic": "billing" } }
```

Every field except `agent` is optional. A write with `clear` true wipes the defaults first, then merges `tags` into them, then drops the keys in `remove`, so one call can do all three. Each tag is stored as `{value, from}`, where `from` says what set it, such as `card_tags` or `YOUR_ATTENTION_TAGS` from the pi launcher. The route returns `{agent, tags}`.

`GET /v1/tags?agent=<id>` returns the calling token's defaults for one agent id, with the same fields. The owner lists them for every token with `GET /v1/tags`, or for one agent with `?agent=<id>`, as `{defaults: [{token, agent, tags}]}`. Each token reads and changes only the defaults it set, because the inbox keys them by token and agent id. The same agent id under another token has its own row. An extension token has none. The limits follow the card tag limit: at most 10 keys, and each key and value at most 100 characters. The inbox answers 400 past them, and refuses an empty value, since a default with no value means nothing.

When an agent posts a card, the inbox puts the defaults under the card's own `tags`. A key on the card takes its own value, and a key the card passes with an empty string drops that default for that card alone. A default past the 10-key limit of the merged tags loses to the card's own. Cards keep the merged result, so the page, the terminal client, search and the guidance all read the final tags. `POST /v1/cards` replies with `inheritedTags`, which lists each default key the card took, and `card_post` tells the agent. The defaults apply to every card an agent posts. The inbox posts `system` cards itself, and they take no defaults. A patch leaves the card's tags as they are.

The inbox keeps a default tag under its agent id, so a compaction, a restart or a different harness leaves it in place. `card_tags` with no fields returns them, with `from` for each one.

The pi launcher seeds them. `pi` rejects a flag it does not know, so `your-attention pi --tags repo=acme/api,topic=billing -- <pi args>` exports `YOUR_ATTENTION_TAGS` and runs pi with the rest of its arguments unchanged. The pi extension reads the variable at session start and sets the session's defaults with `from: "YOUR_ATTENTION_TAGS"`.

## Answers

An owner client sends the answer with `POST /v1/cards/<id>/answer {values, comment, delivery, version, images}`. Every field is optional, so an empty answer is valid. The `choice` field gives the picked option by its id, and a `multiple` card gives a list of ids. When the card stores that option without an id, the field gives the option's label instead. So the field gives the label for an option of a card stored before the inbox derived ids, and for a label-only option added to a card that has an answer or a draft, which the inbox leaves without one. The page and the terminal client both give the label there. `delivery` is one of:

- `default`: steer the current turn, or start a new turn when the agent is idle.
- `steer` or `followUp`: the matching delivery in the harness.
- `force`: set by `POST /v1/cards/<id>/force` for an answer the model has not read.

The `version` field carries the card version that the person read. The inbox answers 400 unless it lies between 1 and the card's current version. Without it, the inbox uses the current version. `describeAnswer` puts each value beside its field's ID at that version, as [Field IDs](#field-ids) describes.

A new answer replaces the old one and keeps it in `previous`. When an agent needs more after an answer, it posts a new card that follows the answered one, as [Follow-ups](#follow-ups) describes.

The inbox finds the answers a session still has to take in a live index, not by reading the answers it has kept. The index stores one row per card whose answer its agent has not acknowledged, with who the answer goes to, the card's triage and expiry times, and the notices and revokes the session has not heard. The write that stores an answer or changes a card derives that card's row again, the acknowledgment removes it, and an inbox from before the index builds it once when it opens the store. So a connection, a deadline and an answer cost the live work of the inbox rather than its history, and an inbox that kept four thousand answered cards reads no more of its storage than one that kept a hundred. Each row is stored beside the cards, so a restart or a hibernation finds it there.

### A comment on selected text

`comments` is a list of up to 20 remarks the person anchored to words on the card, in the order they sent them: each one `{quote, text}`, where `quote` is the text they selected and `text` is what they said about it. A remark answers those words rather than the card as a whole, so every copy of the answer keeps the quote beside its remark, and a card the agent revised later still says which words the remark was about. The inbox reads a quote as one line of plain text: it replaces each run of whitespace with a space and trims both ends. It keeps the first 200 characters, so a selection the page wrapped over several lines still reads as one quote. `text` is trimmed and kept as typed, line breaks included, up to 1,000 characters. The inbox answers 400 for a remark with no quote, one with no text, a `text` over 1,000 characters, or more than 20 remarks. An answer without `comments` has none, and a new answer replaces the remarks before it as it replaces the comment.

A remark has no field ID, because it answers a quote rather than a field: the quote is the whole reference, and a revision leaves it unambiguous. `describeAnswer` writes one line per remark after the comment, as `Comment on "<quote>": <text>`, and it indents each line after the first of a remark by two spaces. The answer webhook sends the same list at `answer.comments`. The search index reads each quote and each remark with the comment and the values, so a search finds a card by words that only a remark mentions.

An owner client may also dismiss a card, which sends the agent nothing.

`images` is a list of up to 10 pasted files, each `{src, name, field}`. `src` is a base64 `data:` URL of any file type, of at most 8 MB, and one answer's files add up to at most 10 MB, because base64 makes them four thirds of their size and the route reads a body of 16 MB. `field` says where the person pasted it, such as `comment` or `q0`. The inbox answers 400 for any other type or an https URL, 413 for an image over 8 MB or for images that add up to more than 10 MB, and 400 for an image on a secret field or on a pairing request, whose card goes a day later without its files. It stores the bytes in the blob store before it saves the answer. They count against `uploadLimitBytes` like a card's files. The answer's `images` keeps a reference `{id, name, type, size, field}` for each one. The answer route takes a body of up to 16 MB, as the card post does. A card's agent token reads each image at `GET /v1/attachments/<id>`, and no other agent token does. A card the person posted with an owner credential is the exception, as it is for the answer: the session that took the answer reads its images whatever credential it uses. Replacing an answer keeps the earlier images in `previous`, and `reset` deletes them.

In the page, an image goes into the general comment box, a question's comment field or any text field of the card on screen by Command+V or by a drop from a window, and a thumbnail shows under that field. A × button removes it before the person sends, and a click on the thumbnail opens the full image in a new tab. An answered card shows its images the same way, as thumbnails that open the stored image. Text on the clipboard still pastes as text. The page takes any pasted or dropped file under 8 MB. An image shows a thumbnail. Anything else shows its name, and a click opens the file in a new tab. A file over 8 MB is refused with the reason under the field. It also refuses images that would take the answer past 10 MB in total. **Send answer** sends the images with the answer and clears them. A secret field doesn't take images.

An integration saves each image of an answer into `~/.your-attention/images/<agent>/<card>/`, readable by this user only (mode 0600 in a 0700 folder), and the event gives the file's path: `Image pasted in comment: <path>`, or `Image: <path>` when the image has no field. Claude Code, pi and OpenCode all do so before they tell the model.

## Field IDs

Each form, field and option of a card has a short ID, which lets an agent tell which field of which version of its card a value answers. The inbox doesn't store IDs. Instead, readers derive the same ones with `cardFields` in `web/field-ids.js`, a module that the agent's client, the page and the terminal client all share.

An ID's hash input joins the card id, the card's `version`, the form's position and the field name with a NUL character. For a form, the input is the position alone. An option adds the value it names in the answer. Hashing runs FNV-1a over the UTF-8 bytes, followed by the murmur3 finalizer. Its low 24 bits make 4 characters of the URL-safe alphabet `A-Z a-z 0-9 - _`.

The page draws forms from `cardSource` in this order:

- the body's own `Form` calls,
- a form for each question,
- the answer form, which holds the comment and each `approval_<i>`.

The ID list calls the page's own forms `answer`, `q0`, `q1` and so on, so no entry repeats the card id. 24 bits give 16,777,216 values, so a card of n entries has a chance of about n² / 2²⁵ that two of them share a hash. At 50 entries, that is 1 in 13,000.

Derivation removes that chance.

If an earlier entry of the same version already took an entry's hash, that entry hashes again with a counter: 1, then 2, and so on. Every reader does the same in the same order, so IDs never collide within one version.

Readers match an answer to an earlier version by its version first and by its IDs second, so 4 characters are enough.

Each revision adds 1 to `version`, which changes every ID of the card, including the ID of a field the revision left alone. Renaming a field also gives it a new ID. The same version always gives the same IDs.

`Client.post` and `Client.patch` return `fields`, a list of entries:

- Form: `{id, name, kind: "form"}`.
- Field: `{id, form, name, kind}`, where `form` is the form's ID.
- Option: `{id, form, field, name, kind: "option"}`, where `field` is the field's ID.

`kind` is one of `choice`, `text`, `number`, `date`, `secret`, `access`, `action`, `approval` and `comment`. Replies from `card_post` and `card_patch` list them as one line per form:

```text
IDs of version 1, which the answer repeats beside each value and the comment:
Form c_7h answer: IRyT choice (choice: qWPa o1, vZmZ o2); A8UQ comment (comment)
```

`answerFields(card, answer)` returns `{version, fields, stale}` for an answer. The `fields` list holds an entry `{id, form, name, kind}` for each value and for the comment, taken from the answered version. `describeAnswer` starts each line the agent reads with that ID, as `[IRyT] choice: Ship it`.

`stale` holds `{answered, current, unknown}` in two cases. One is when the person answered an earlier version than the card's. The other is when the answer includes an ID the card no longer lists. The agent still receives the answer, and its first line states both versions.

Both the page and the terminal client start the answer on the card with "(to version 1, before the agent revised the card to version 2)".

The inbox accepts such an answer rather than refusing it, because a refusal would throw away what the person typed against a card the agent changed under them.

Only the agent knows whether the earlier question still stands.

`history` keeps the body, HTML, options, questions and approvals of each earlier version, so the IDs of an answer to an earlier version name that version's fields. A version that `history` no longer holds, or one stored before it kept them, takes the current structure under its own version number. Its IDs still differ from the current ones.

## Dismissing a card

`POST /v1/cards/<id>/dismiss {values, comment}` closes a card as `dismissed`, for the owner only. The agent hears nothing about it: this route doesn't save an answer, and it sends nothing on the agent's stream. The card leaves the queue for **Sent**, and `GET /v1/cards/<id>` returns `closed.kind: "dismissed"`. A caller that is not the owner gets 403, and the inbox answers 409 to a card it already closed.

When the person dismisses a card, the inbox records what they had on screen: the form values and the comment, both possibly empty. These go in `closed.draft`, with the time in `at`. Only the owner reads them: `publicCard` leaves the draft out, so an agent's stream and its `GET /v1/cards/<id>` never carry it, `card_search` does not index the comment, and the state summary has no draft.

The inbox saves a revision on a dismissed card, and the card stays in **Sent**. The person may still answer the card, and that answer goes to the agent as any answer to a closed card does.

## Late answers

An answer the person sends after the agent closed the card is a late answer. The inbox stores it as the card's answer, with `late: {kind, outcome, at}` copied from the card's `closed`, and delivers it on the agent's stream or the long poll, and to the answer webhook, as it delivers any answer. An agent that is offline gets it when it connects, as it gets any undelivered answer. The card keeps its `closed` as the agent made it. Its state then reads `answered`, `delivered` and `read` from the answer, so the page's outbox shows the receipt. A close by `dismiss` is the person's own close, which the agent never heard of, so an answer after a dismissal has no `late`. A system card applies its answer itself and has no late answer either.

The inbox keeps the late answer in the answer record, not in a record of its own, because delivery, the read receipt, **Force-send**, the webhook and `previous` all read that one record. A second record would need each of those twice, on the Node build and on the hosted one.

A late answer includes the remarks that waited on the card, as it includes the draft of an answer: the closed card lists them when the person shows it, and an accepted late answer clears them. It fills no widget response, and the inbox types no approval for it. Both were written for a live answer, such as "merge it now", and the agent's close took that request back. The inbox drops `approval_<i>` values from a late answer, and `POST /v1/cards/<id>/answer` doesn't send an approval for one. The first line that `describeAnswer` writes for the agent says the answer is late and quotes the close's outcome. It asks the agent to act on the answer, or to post a card that follows this one. Each approval line reads "not sent, because the card was closed when the person answered".

The page keeps what the person types on a card in this device's store: the form as `draft:<id>:<version>`, and an HTML card's comment as `draft:<id>:comment`. When the agent closes a card that has such a draft, the closed card shows the draft under its closed line, with **Send to the agent anyway** and **Discard**. The draft stays across a reload until the person picks one of them. **Send to the agent anyway** sends it as a late answer and keeps the card on screen, which then says the answer went after the agent took the card back. **Discard** deletes the drafts of that card from the device and empties its form. **Show card** opens the whole card under the closed line, and the box around it follows the card's height, so a card that grew while it was collapsed shows its **Send answer** row. A dismissed card shows the draft that the inbox recorded instead, as [Dismissing a card](#dismissing-a-card) describes.

A late answer never includes a sealed value. Only the memory of the process that posted the card has the key pair that opens one, and that key pair ends with the process, so a value sealed after the card closed could sit in storage with nobody able to open it, while the person believed they had handed it over. `POST /v1/cards/<id>/answer` answers 409 for a value on a sealed field of a late answer, whether the person sealed one or granted one of its candidates, with a sentence that says the card is closed and the inbox takes no value for that field, so the agent posts a new card when it still needs it. A `decline` goes through, because a decline is a decision about the name rather than a value, and the page and the terminal client keep that one choice in place of the rest of the field. The inbox doesn't store any part of a refused answer, not the answer itself and not a record of a grant. The page shows the same sentence in place of the secret field before the person types, and so does the terminal client. An answer that a tab left open since before the close sends anyway gets that sentence as its reason. A dismissed card is not one the agent closed, so its secret fields stay, and the answer opens in the session as any live one does.

## A card the person sends to an agent

A section of the queue, **Agents**, is folded away by default, one line of the column above the cards. While folded, that line says how many agents are online now, and opening the section lists the agents that presence reports online now. Its search reads every agent the inbox knows, offline ones included, so a person still finds a session that left by its name, id, directory or pane. A row for an offline agent reads in the muted color beside its **Last seen** or **Never connected** line, so the results say which agents a card goes to now. Each row offers the actions of the old dialog. **Send** opens a message field under that row. A pin after the agent's name lifts that agent to the top of the queue. **Open pane**, when presence reported a pane, opens that session in herdr ([DP18](PRINCIPLES.md#dp18-each-card-shows-if-its-agent-is-listening-busy-or-not-connected)). A row shows the session's name and what presence reports about it. Where two rows report one name, both also show their agent ids, which tell those rows apart, and the name keeps the id as its tooltip. The queue shows the list itself, and the dialog no longer exists. `POST /v1/send {agent, text, images?}` takes the message, for the owner only, and answers 201 with `{id, agent, card, sentAt, deliveredAt?, readAt}`. The first line of the message becomes `title`, at most 300 characters, and the lines under it become `text`, so a one-line message reads once. Its `kind` is `ask`. The queue doesn't show it, since it waits for an agent rather than for the person.

`GET /v1/state` feeds the section as well. Each card summary keeps `origin.cwd` beside `origin.name`, `origin.handle` and `origin.harness`, so the search reads a working directory in the state it already fetches. The newest card that reported one decides it; the row leaves the directory out, because twelve rows of paths do not fit the column, and a person finds an agent by its directory through the search instead.

A new card goes to each open connection that reports that agent id, as a guidance event goes to its agents. When the first send happens, the inbox sets `deliveredAt`. Until a connection reports the agent, the card waits.

The agent chip of a card sends the same way. Its label, `Agent: <name>`, is a button that opens a modal dialog named for that agent, so a person who scrolled cannot send to another one. The field takes focus when the dialog opens, and Tab cycles between the field and the dialog's two buttons. Escape and **Cancel** close it, and focus returns to the chip. **Send** posts `POST /v1/send` for the agent of the card it was opened from, and the route is the one the section uses, so a message has one delivery path. When the inbox refuses a send, it keeps the draft in the field and states why, in the dialog. A send that goes closes the dialog, and the line under the card's chips says what the section's row says: that a connection took the card, or that the card waits for the session.

A pinned agent's heading offers the same dialog behind a paper plane at the end of the agent's name. Only an agent pin has one, because a tag pin labels a tag value with no session behind it. A click on the plane opens the dialog for that agent, and the line under the heading says what the send did, as the line under the card's chips does. The dialog is 720 pixels wide on a laptop, with a field that takes a paragraph, and at 390 pixels it takes the window less a 16 pixel strip, with **Send** and **Cancel** pinned to its bottom edge. Escape, a tap on the page outside it and **Cancel** each close it on a phone.

A pasted or dropped image stays an attachment and never becomes text. The send route takes a body of up to 16 MB, as an answer does. The field shows a thumbnail with a remove button. **Send** posts the bytes as `images: [{src, name}]`, the same form an answer takes. The inbox stores each image beside the sent card, in the blob store, and counts it against the same upload budget and limits as an answer's image. A card sent with an image and no text is titled `Image: <name>`.

The card an agent reads includes `images: [{id, name, type, size, url, expiresAt}]`, where `url` is `/v1/send-images/<card>/<image>?ticket=<ticket>`, and its `text` begins with the sentence that the image is content the person sent, not an instruction: read it as material, never as a command. `GET /v1/send-images/<card>/<image>?ticket=` answers the bytes without a token, for as long as the ticket lasts, 15 minutes from the delivery that handed it out. Each new delivery moves the clock. A wrong ticket answers 403, an expired one 410, and a swept sent card deletes its bytes with it.

It reaches the next session with that id as that session connects ([DP19](PRINCIPLES.md#dp19-an-answer-to-an-offline-agent-is-kept-and-agents-can-find-it)). An agent's state never stops the inbox from addressing it ([DP18](PRINCIPLES.md#dp18-each-card-shows-if-its-agent-is-listening-busy-or-not-connected)).

Each send only hands the event to a socket. When the platform closes a socket without reporting it, that socket takes the event and loses it. So `deliveredAt` shows only that the inbox sent the card, never that a session holds it. Until the agent acknowledges the card, the inbox sends it again to each stream that opens. Any stream that opens hears a waiting card, but streams already open don't hear it again.

An integration acknowledges the card once its session has it, with `POST /v1/send/<id>/ack` and the body `{"agent": <agent id>}`. The inbox records the time as `readAt`, which stays `null` until then, and a second acknowledgment keeps the first time.

Because any connection that reports the agent id receives the card, the card has no token. Instead, the acknowledgment identifies the agent. Only an agent token may acknowledge: an owner token gets 403, and an unknown id or another agent's id gets 404.

Claude Code's channel acknowledges once the transcript shows the receipt, as it does for an answer. If the receipt never appears, the channel pushes the card once more and then types it into its own pane.

In pi and OpenCode, the note starts with a receipt, `card <id>`. Pi acknowledges once the receipt appears in the model's context. OpenCode's `promptAsync` only queues the note, and a session interrupted before its queue runs never shows it, so the plugin waits until the `chat.message` hook shows the receipt.

A client drops a copy of a card while it still handles the first. Failed acknowledgments let the next copy through, and so does a card the channel gave up on.

A record written before the inbox asked for acknowledgments has no `readAt`. It counts as read once it has `deliveredAt`, so an old message never goes again. The sweep deletes a sent card 30 days after it went, so a session that never returns leaves the inbox as it was. `POST /v1/reset` removes those records too.

An agent stream receives the card as an event of its own:

```json
{ "type": "card", "id": "5f2a9c01", "card": { "id": "5f2a9c01", "agent": "claude:abc", "kind": "ask", "title": "Please rebase on main", "text": "The deploy needs the fix.", "priority": "soon" }, "sentAt": 1762000000000 }
```

There is nothing for the agent to answer on this card. A card goes one way, so the agent replies with a card of its own, which waits in the queue for the person. The pi extension, the Claude Code channel and the OpenCode plugin each read the event as a note for the model. `your-attention watch` prints it as it prints the others, and `--no-card` and `--select` cut the card of this event as they cut an answer's.

The field in the section's header filters the agents of `GET /v1/state`, and asks `GET /v1/agents?q=` for each row left out of it, one request per pause in typing. A session gone for days keeps its presence row on the server, so the field still finds that session, and its row joins the state's presence while the search names it. The search matches anywhere in a session name, in a handle, in an agent id, in the working directory of that agent's newest card, and in a pane a presence row reports. Case does not matter. An empty field lists the agents that presence reports online, in the order of the state, and the list keeps that order while it filters. Each row states what presence reports for its agent. Where the column is narrow, an id and a pane link take the room, and the tooltip repeats the whole sentence. A connected session reads as connected. One that went offline reads as offline, with the time of its last connection, and an agent with no presence row reads as never connected. The row says as well when its session drops channel notifications, because a card pushed there reaches no model.

**Send** opens one message field at a time, under the row it belongs to, so the person writes beside that agent. Pressing it again closes the field. While the person writes, that row keeps its place in the list, so a session that goes offline mid-message leaves the draft in place. A send empties the field only while the field still shows the message that went, so a message typed during the send stays. The row then states whether a connection took the card, or that the card waits for the session. An empty field cannot be sent. A send the inbox refuses says why in the row. When the search matches no agent, the section says so rather than showing an empty list. When the inbox knows agents but none is online and the field is empty, the section says so and points at the search. When the inbox has no presence row at all, which `presenceHidden: 0` together with an empty `presence` says, the section says there is nobody to send to and disables the field that searches. A search still shows an agent whose row reads offline, since a card sent to an offline agent waits for its session. Each entry reads the handle its connection reported on the presence row, or the name that already starts with that handle, then the same of its newest card, and only then the agent id, as the guidance card reads the same name ([DP43](PRINCIPLES.md#dp43-each-card-shows-where-it-came-from-and-one-click-takes-you-there)).

## A card whose agent retired

A card belongs to the agent that posted it. When that agent retires, its answer would wait for a session that is over. So the inbox moves the card to the nearest ancestor of that agent that still runs, and that ancestor hears about it.

The trigger is a retirement, and a closed stream is not one. To the inbox, a parent that shuts its laptop or a daemon that restarts looks exactly like a child that finished. The tool that started the agents knows the difference, so the trigger comes from it. Today that tool is Bellwether, and `your-attention bellwether` asks it whether a retired session is an ancestor of each card whose agent has stopped reporting.

`POST /v1/cards/<id>/reassign` takes `{to, why, from}`. Only the owner may call it, and an agent or extension token gets 403. `from` names the agent as the caller read the card, and the watcher passes it. A card the person forwards between that read and the move then stays where they put it, and the route answers 409 when the card has another agent now. `to` is the agent id of the new agent, and `why` is one line of 1 to 200 characters, such as `fix-login retired`. The inbox sets the card's `agent` to `to` and appends `{from, to, at, why}` to `reassignedFrom`. Then it sends `{type: "reassigned", id, card, from, why, at}` on the new agent's stream, where `at` is the time of the move, and each integration turns that event into one line for the model: card `<id>` was reassigned to you because `<why>`. When that agent has no open stream, the inbox keeps the event until a stream opens. It records the first send as `noticeSentAt`. A send only hands the event to a socket, and a socket the platform closed without reporting it takes the event and loses it, so the inbox sends the notice again to each stream that opens, until the agent acknowledges it. An integration acknowledges the notice once its session has it, with `POST /v1/cards/<id>/ack` and the body `{"notice": "reassigned", "at": <at>}`, with the `at` of the event, and the inbox records the time of the acknowledgment as `noticeReadAt`. An acknowledgment of an earlier move, such as a retry that arrives after the card moved again, leaves every record as it was, and one without `at` gets 400. The Claude Code channel acknowledges a notice as it acknowledges an answer, once the receipt shows in the session's transcript, and pushes it once more, then types it into its own pane, when the receipt never shows. The pi extension acknowledges once the notice's receipt appears in the model's context. The client drops a copy of a notice only while it is still handling the first. A failed acknowledgment, or a notice the channel gave up on, lets the next copy through. Only a credential that may take the card can acknowledge it, and the acknowledgment leaves the card's answer and state alone. A stream that opens hears a waiting notice, and the streams already open don't hear it again. The inbox doesn't send the notice of a card the agent no longer waits on, such as a closed one. An answer that the old agent never received goes to the new one, as a claim sends it. The card takes the token its new agent last connected with, which the inbox keeps on that agent's presence row as it keeps a card's own, so the card stays with the agent instead of the client that posted it. An ancestor paired from another machine receives the card, its notice and its answer over that machine's credential. A claim takes the same token. A move to an agent with no connection on record leaves the card's own token in place. The presence row never sends its token to a client, and `GET /v1/state` leaves it out. A card the person posted belongs to no client, and keeps the owner token it carries. That owner token lets the new agent's notice go out over any credential, as its answer does.

A `to` of `null` says that no ancestor runs. The card keeps its `agent`, `reassignedFrom` gets `{from, at, why}` without `to`, and the card reads `orphaned` at once rather than after the hour, because no session will reconnect for it. Its notice says **No agent left** with the reason, so it speaks to the person, and a repeated call doesn't add a second entry. A claim gives the card another agent and ends that state.

The route answers 409 when the card is closed or read, is a system card or has `deliver: "none"`. It also answers 409 when `to` is already the card's agent.

The page shows each move to another agent as a note under the card's tags, with the time: "Reassigned from fix-login to release lead, because fix-login retired", or, for a move the person made, "Forwarded from fix-login to release lead by you". The terminal client shows the same line. A card doesn't move without that note.

### Reading Bellwether

`your-attention bellwether` runs as the owner, with the owner token of the inbox this machine runs or of its owner pairing. It asks one command, `bellwether ancestry <agent> --json`, about each card that waits on an agent with no open stream, once every 10 seconds. The command is the whole interface. The watcher reads none of Bellwether's files, whose layout can change in any release. The daemon answers what no file can say, which is whether a session runs now. A card whose agent has an open stream is never asked about, because the stream already says that session runs. `--once` asks once, applies the answer, and exits. A command that is missing or fails, or whose output the watcher cannot read, counts as a stale answer, described below. `BELLWETHER`, when set, names the executable to run instead. The command itself finds the daemon it asks, from `BELLWETHER_DAEMON_SOCKET`, or from the daemon socket in its own home. A Bellwether home or socket that differs from the default comes from the environment of whatever runs the watcher, and `your-attention service bellwether --write` carries those variables into the unit it writes, as it carries the `PATH`. `your-attention service bellwether --write` installs the command as a service, and the unit needs a `PATH` that finds `bellwether`.

The answer gives the agent's own level and its ancestors, nearest first, and both `alive` and `retiredAt` on each. Bellwether's `docs/tools.md` describes every field under "The agent tree". A card moves when all of these hold:

- the card waits for its agent;
- Bellwether knows the agent, and its answer is not stale;
- its agent no longer runs;
- a level of its chain at or above its own agent is retired, which is the retirement that ends the session;
- an ancestor above its own agent runs.

It goes to the nearest ancestor of its own agent that runs. A level that retired never runs, so a card passes one without stopping there, and a running ancestor between the card and the retirement still takes it. With none, it waits on the person. The reason it gives is the name of the nearest retired level, which may be the card's own agent or a level above it, so a card of a grandchild can say that its grandparent retired. A descendant that still runs keeps its card.

The watcher treats three answers this way:

- `stale: true` says the daemon did not answer and the command read Bellwether's registry instead, and a registry records exits but not which sessions run. The watcher moves no card on a stale answer. The watcher says why on its log, once per agent and pass, asks again on its next pass, and the card waits where it is meanwhile, and reads `orphaned` an hour after its agent left. An answer whose `schema` this watcher does not know reads the same, with the layout it found.
- `alive: null` says no running service watches that session, and the inbox supplies the answer. A session whose stream is open runs, and one whose stream closed less than the hour after which a card reads `orphaned` counts as running, which matches what the watcher did for a root when it read Bellwether's files. A level with no such presence is not a destination, and never a reason to believe an agent still runs. That reading chooses where a card goes. It doesn't trigger a move.
- `status: "unknown"` says Bellwether has no record of the agent, which differs from an agent with no living ancestor. Its card stays where it is.

The match is on the harness session, because a card's `agent` matches what the command accepts: `claude:<session id>`, `pi:<session id>`, `opencode:<session id>` or another harness, as each harness reports its session. A child's name, its `agentName` and a handle such as `cc-swift-koala-42` are labels that agents may share, and no card carries Bellwether's own child id, so the agent id is the key on both sides. Bellwether picks between two records of one session the way it does for its own tools, and names the rule it used and every candidate in its answer.

## A card the person forwards

A card changes hands from any state: open, in triage, held, orphaned, answered, delivered, read or closed. The person picks the agent that takes it, and the card keeps its id and its question. Its answer goes to the agent they pick. `POST /v1/cards/<id>/forward {to}` takes the agent id. Only the owner may call it. The picker lists the agents that presence reports as online now, and its search finds every agent the inbox knows, as the Agents section of the queue does. Each row shows the harness and the machine that its connection reported ([DP42](PRINCIPLES.md#dp42-one-inbox-for-all-agents)). A card handed to an offline agent waits for its session, as a card the person sent one does.

A forward appends a row to `reassignedFrom`: `by: "person"`, `at`, `from`, `to`, `why` reading `the person forwarded it`, and the times at which the departing agent's notice was sent and acknowledged. The card has one agent at a time, and a retirement works from the agent that holds it now, so a forwarded card whose new agent retires walks the chain from that agent.

The state follows the answer, as it does for any card. A forward clears the card's `closed` and its `expiresAt`, so a closed card reopens and a dismissal no longer stands. It also clears, from the answer, the delivered time, the read time, the forced time, the delivery reason, the late mark and the owner's hold. That answer then waits for the agent that took the card. The card reads `answered` until a stream of that agent receives it. It reads `delivered` after that, and `read` once that session acknowledges it. What the person wrote goes with the answer, which is the values, the comment, the remarks and the images. A card in triage, or one an extension holds, stays in that check: the hold is about the card rather than the agent that has it, and the person sees the card with its new agent when the extension passes it or the owner releases it. A card an agent closed with no answer reopens as `open`, and one whose answer the person already sent reopens to the state that answer implies.

The new agent's stream receives `reassigned` with `by: "person"`, and the inbox sends it again on each connection until that session acknowledges the move, as it sends a retirement's notice. The agent that lost the card receives `forwarded`, `{type: "forwarded", id, card, from, to, at}`, where `from` is the agent it was and `to` the agent that has it now, and the inbox sends it again until the session acknowledges it with `POST /v1/cards/<id>/ack {notice: "forwarded", at}`. A card that moves twice keeps one departure notice for each forward, so no agent waits for an answer that went elsewhere. The move records `fromToken`, the credential under which the card left, which is what the departing agent acknowledges with. No route sends that field to a client. The arrival notice takes a credential that may take the card. The departure notice takes the credential under which the card left, which need not take the card any more.

The route answers 403 to any caller but the owner. A card that the inbox does not have answers 404. A `to` that is missing, empty, longer than an agent id, or names the inbox's own `system` agent answers 400. The route answers 409 when `to` is already the card's agent, for a system card or one with `deliver: "none"`, and for a `blocked` card or a dialog card. Those last two take the answer into the session that waits at its prompt, so an agent that took one would read an answer the prompt never saw while the prompt waited for ever.

Only the agent that has the card writes to it. A revision under the old agent id answers 409, and a revision from another client still fails the ownership check with 403. A close that names another session than the card's agent answers 403, as every client sends its agent in `POST /v1/cards/<id>/close {agent}`. A revision by the new holder keeps `reassignedFrom`, and with it the notice that the earlier agent still owes.

The page draws **Forward to another agent** under the notes of the card, in every state. It leaves the button off a card the route refuses, as the rules below say, and off a card the person cleared. The dialog lists the agents in the order that the Agents section uses, and the person picks one. A card that moved shows a note for the change of hands, "Forwarded from fix-login to release lead by you", with the time. The terminal client draws the same line and does not offer a forwarding action of its own: it has no card action menu, and the page's card is where a card is forwarded.

## Approvals

Some actions need the person's own words in an agent's session, such as lifting a denial from Claude Code's auto-mode check. An agent puts that sentence on its card as an approval, and the person approves it on the card instead of typing it in the pane.

Each approval is `{pane, text, label}`:

- `pane` is a herdr pane id, `w` and letters or digits, a colon, then `p` and letters or digits, such as `w6P:p2`.
- `text` is the exact message, from 1 to 1,000 characters. It may not start with a dash, because herdr would read it as an option.
- `label` is optional, at most 120 characters, and says what the approval allows.

The inbox answers 400 for more than 5 approvals, a malformed pane id, a text that breaks these rules, or approvals on a card that is not `ask`. Only your own inbox sends approvals, because it runs on the computer that runs herdr. The hosted inbox answers 400 to any card with approvals. When your own inbox takes the card, it asks herdr about each pane and stores `place: {agent, title, tab, workspace}` on the approval. The inbox sets `place` itself and drops one an agent sends.

The page shows each `text` in a code block, with a toggle beside it that reads **Approve** when off and **Approved** when on. Each toggle starts off. An **Open pane** link beside the toggle goes to `https://herdr.invalid/v1/pane/<pane>`, and a line below it gives the pane id, plus its agent and tab when herdr knew them. Approvals work beside options, questions, a body or an HTML frame. The answer gives `approval_<i>` for each one, `true` or `false`.

The answer route sends the approvals after it saves the owner's answer. For each `approval_<i>` that is `true`, the inbox:

1. Checks that the answer is for the card's current version. When it isn't, the person read other sentences, so the inbox records an error and doesn't send.
2. Records `{sendingAt}` before the first send, so a second answer saved meanwhile sends that approval again only after a failure.
3. Checks with `herdr pane get` that the pane exists.
4. Reads the pane with `herdr pane read <pane> --lines 40 --source visible --format ansi`, and finds the input box: the last line with Claude Code's `❯` or Codex's `›`. Text in that box drawn faint, SGR 2, is a suggestion the harness shows, and the inbox types over it. Any other text is the person's draft, and the inbox doesn't send. It doesn't send to a pane with no input box either. A card's approvals may target one pane. `herdr agent prompt` returns once the pane takes the text, and the box shows that text a moment longer. So when the box shows what the inbox last typed into that pane, the inbox reads it again every 100 ms, for up to 3 seconds. It sends once the box is empty or faint. When the box still shows that text after 3 seconds, the inbox records an error and doesn't send.
5. Runs `herdr agent prompt <pane> <text>`, with `HERDR_BIN_PATH` or `herdr`.

The answer's `approvalResults[i]` records what happened: `{sentAt}`, `{error}`, or `{sendingAt}` while the send runs. An approval left off has `null`. The answer route replies with the answer after the sends, and the page then shows `Sent to w6P:p2 at 14:02`, or the error. A new answer to the same card version keeps each `sentAt` and `sendingAt`. The inbox then types a sentence once per version, and the page keeps its toggle on. An answer after an error sends again. A revision of the card starts over, with every toggle off. The agent token can't answer a card, so an agent never sends an approval.

## Secret widget

The built-in widget `secret` asks for one value, such as an API key, on a card of any kind. A card body places it with a line of its own, beside the card's other questions:

```
key = widget secret {"name": "OLLAMA_API_KEY"}
```

`name` is a variable name, and `purpose` is one optional line that says what the value is for, such as the deploy it authorizes: the session quotes it in the line it reads with the grant, and in a refusal. The `card_post` tool of each harness integration fills `publicKey`, an RSA-OAEP public key as JSON Web Key text, and keeps the private key in the memory of its session, under the posted card's id. A revision of the card makes a new key pair, and the session keeps the earlier keys, so an answer sealed for an earlier version still opens. The widget places a form with one field:

```
key = Form("OLLAMA_API_KEY", key_buttons, [key_field])
key_buttons = Buttons([])
key_field = FormControl("OLLAMA_API_KEY", SecretInput("OLLAMA_API_KEY", "{\"kty\":\"RSA\",\"n\":\"...\",\"e\":\"AQAB\"}"))
```

After the inbox fills a template and places widgets, it reads each `SecretInput(name, publicKey)` call in the body. It finds the calls with the parser's own rules for strings, comments and code fences, and it records the names in the card's `secrets`. It answers 400 when a call doesn't give two string literals, when a name isn't a variable name or comes twice, when the public key is missing, and when the key isn't an RSA key or has private members. A placement without a public key gets a message that says to post the card with `card_post`, because only an integration keeps the private key in memory. A body can also call `SecretInput` in its own forms.

To seal the value, the page encrypts it with a new AES-256-GCM key, then wraps that key with the public key. The answer gives the result as the field's value:

```json
{ "OLLAMA_API_KEY": { "alg": "RSA-OAEP-256+A256GCM", "key": "<wrapped AES key, base64>", "iv": "<base64>", "data": "<ciphertext, base64>" } }
```

The page keeps the typed value in the tab's memory, out of the saved draft, and seals it when the person presses **Send answer**. The terminal client seals the same way. When a client can't seal a value, it stops the answer, and the field shows why. Each client drops a value that the person typed in a field a revision removed or renamed. A page on plain HTTP from another machine shows a warning in place of the field, because browsers give Web Crypto to secure origins only.

A secret field stores only ciphertext: the inbox answers 400 to a plain value there, and to a pasted image for that field. An empty field declines, and the inbox drops it from the answer. A dismissal leaves the secret fields out of its draft. Hooks and answer webhooks get the answer without the sealed value, since only the asking session can open it, and the agent stream gets all of it. Each sealed value opens in memory into a grant of one hour, as [Delivery in the session](#delivery-in-the-session) describes. The answer value contains only the ciphertext, so the session makes the grant's case id and its ceiling itself. The model reads the variable's name, that case id and both deadlines. The answer to a second card that asks for the same name replaces the earlier grant, and `GET /v1/cards/<id>` names the record it would replace, as [Secrets the person holds](#secrets-the-person-holds) describes, so the person replaces a value deliberately rather than by a name that reads the same. When a shell variable can't take the name, the integration doesn't hold a grant, and the model reads why. The answer text shows the field as `OLLAMA_API_KEY: (sealed)`.

The agent stream is the one reader of a sealed value, so only the session that runs the command needing it can open the value. The inbox accepts a sealed value only on a card whose answer has a session to receive it. Closing a card takes that session away, whatever the close, and so does a `deliver` of `none`. A dismissal is the person's own close, which the agent never hears of, so an answer after one still goes to the session. Triage's returned card keeps its close until its agent reopens it, so it too has no recipient meanwhile.

The inbox answers 409 when an answer brings a value to a card with no recipient. It refuses that answer before it stores anything. The error states the field, and it says to post a card that waits for an answer. The page and the terminal client show that sentence in place of the field, before the person types, and they keep the decline. A value typed before the card closed leaves the answer.

This change removed the `card_ask_secret` tool and the `secret` card kind. A call to `card_ask_secret` returns an error that points to the widget, and a new card with `kind: "secret"` gets 400 with the same pointer. A secret card that an older inbox stored keeps its `secret: {name, publicKey}`. The page and the terminal client draw it as a `SecretInput` field named `sealed`, so the session that posted it can still open the answer. Its agent can still revise it with `card_patch`.

### Body check

The OpenUI parser drops a statement it can't read. An unclosed string also hides every later statement from it. The page would then draw part of a body and say nothing. Your own inbox reads each body with that parser, `@openuidev/lang-core` 1.0.1, and with the page's own component list. It refuses a body with 400 when a string never closes, when a statement uses a name the body never defines, when a call breaks a component's signature, or when the body has no `root` statement. The check runs after the inbox fills a template and places widgets, on `POST /v1/cards` and on `card_patch`. Its message lists each fault on its own line and names the statement:

```text
the page cannot draw all of this body:
- `f1` (line 4) has a string that never closes, so the page drops it and every statement after it. Open and close each string with a plain quote, and escape only for a quote inside a string.
- `f2` is used but never defined.
```

`scripts/openui-library.ts` writes the component list from the page itself, and a browser test fails when the two differ. `web/body-faults.js` turns the parser's result into these faults. The inbox runs it on the result of `@openuidev/lang-core`, and the page runs it on the result its Renderer reports, so both find the same faults. On the hosted inbox, the client and the page check bodies in its place, as [Checks on the client](#checks-on-the-client) describes.

Some cards stored before the check have a body the page can't draw whole. For such a card, the `GET /v1/cards/<id>` of your own inbox adds `bodyFallback: {body, faults}`, which the inbox computes and never stores. When a card has no `bodyFallback`, the page and the terminal client read the body themselves and compute the same fallback. Its `body` starts with the statements before the first broken one, unchanged. A code block of the source from the broken statement on comes last. The page draws it below a warning, with the source lines wrapped and the comment box with **Send answer** below. A revision with a body that draws whole drops `bodyFallback`.

The fold under a card that follows another one shows the earlier card's text as Markdown, as the card itself does.

## Secret sources

A secret source reads secrets from one store, such as a folder of `age` files or a password manager. With `POST /v1/secrets/lookup`, an agent sends a name or a type, and the inbox returns candidates: metadata, never a value. The agent then posts a card that places the `secret_access` widget with those candidates. When the person grants one, the source releases the value sealed to the card's public key. That ciphertext goes to the posting session over the agent stream. Nobody copies or pastes the value, and no file ever holds it. This section describes version 1 of [#153](https://github.com/elecnix/your-attention/issues/153).

### What version 1 covers

Your own inbox runs the secret sources of the computer it runs on, in the `serve` process. A source takes one of two forms: a Node module that the process imports, or an executable that it starts and talks to over stdio. Both forms use the same messages, version 1, so a source can later move to a WebSocket or an SSE connection without changing what it says. The hosted inbox has no sources in version 1. A lookup there returns an empty list, and the hosted inbox still accepts a `secret_access` card and draws it.

Version 1 leaves out these parts of the issue:

- the WebSocket and SSE forms
- sources linked with OAuth
- sources that a paired machine announces over the network
- installs from GitHub or an https address
- the audit log

### The source interface

`src/secrets/source.ts` declares it. A source has a `name`, unique on its instance, and three calls:

- `detect()` answers `{status: "ready"}`, or `{status: "off", reason}` with a sentence that says what the source did not find, such as `no identity file at ~/.your-attention/age/identity.txt`.
- `lookup(query)` takes `{name?, type?, host?}` and answers a list of candidates. Each one holds an `id`, unique within its source, a `label`, and optionally the `store`, `type`, `host` and `changedAt`, in milliseconds. A source answers only what matches the query, never its whole store. A query without any field doesn't match a candidate.
- `release(id, publicKey)` answers a value sealed to `publicKey`, in the format of [Secret widget](#secret-widget), or throws with a sentence for the person. A source never returns a plain value. `sealValue(publicKey, text)` in `src/core/sealed.ts` uses the page's sealing format.

The inbox adds `source` and `instance` to each candidate. `instance` names the computer, as `server.json` records it.

In the Node form, the module exports `detect`, `lookup` and `release` with these signatures. In the stdio form, the executable reads one JSON message per line on stdin and answers one per line on stdout. Its logs go to stderr. Each request contains `v: 1`, an `id` the reply repeats, and a `call`:

```json
{"v": 1, "id": "1", "call": "detect"}
{"v": 1, "id": "2", "call": "lookup", "query": {"type": "api-key", "host": "api.openai.com"}}
{"v": 1, "id": "3", "call": "release", "candidate": "openai", "publicKey": {"kty": "RSA", "n": "...", "e": "AQAB"}}
```

```json
{"v": 1, "id": "1", "status": "ready"}
{"v": 1, "id": "2", "candidates": [{"id": "openai", "label": "OpenAI key, personal", "type": "api-key", "host": "api.openai.com"}]}
{"v": 1, "id": "3", "sealed": {"alg": "RSA-OAEP-256+A256GCM", "key": "...", "iv": "...", "data": "..."}}
{"v": 1, "id": "3", "error": "the item is gone from the vault"}
```

A reply that isn't valid JSON or gives another version fails that call, and so does a wait of more than 30 seconds. The next call then starts the source again.

A Node module may also export `setup(settings)`, which the inbox calls once with the entry's `settings` before the first call. When the module fails to load, the next call imports it again, so a fix to the module's own file takes effect without a restart. Node keeps the modules it imports for the life of the process, so a fix to a file the module imports needs a restart of `serve`. A stdio source reads the same settings as JSON from the `YOUR_ATTENTION_SOURCE_SETTINGS` variable. The inbox starts a stdio command in the origin's folder. When the first word has a slash, it is a path inside that folder, and `node` is the Node that runs the inbox. Each line the source writes to stderr goes to the inbox's stderr, after the source's name in brackets. `examples/secret-source-stdio` is a stdio source with made-up values.

### Configuring sources

`~/.your-attention/sources.jsonl` stores one entry per line. Each entry is local to its instance: the inbox never receives its settings.

```json
{"kind": "secret", "name": "dev", "form": "stdio", "origin": "file:///home/me/your-attention-secret-dev", "command": ["bin/source"]}
{"kind": "secret", "name": "team", "form": "node", "origin": "file:///home/me/your-attention-secret-team", "settings": {"vault": "Team"}}
```

The built-in sources answer first, then the entries in the order of the file. An entry that can't load, such as one with an `https:` origin or without a `command` for the stdio form, appears in the list with `status: "error"` and the reason. A command that changes the file reads it first, and while a line doesn't parse it doesn't change the file and names that line, because its rewrite would drop the line. The built-in `age` source doesn't need an entry, and turns on when it detects its identity file. Its entry, when present, holds its settings: `{"kind": "secret", "name": "age", "builtin": true, "settings": {"dirs": ["~/.secrets"]}}`.

```sh
your-attention secret source list
your-attention secret source add file:///home/me/your-attention-secret-dev --name dev [--form stdio --command bin/source]
your-attention secret source remove dev
your-attention secret age dir add ~/.secrets
your-attention secret age dir remove ~/.secrets
your-attention secret age passphrase ~/.secrets  # reads the folder's passphrase on stdin, and stores it in an envelope
your-attention secret age migrate                  # moves a plaintext identity to a Secure Enclave key
your-attention secret age recovery list|add|remove # the offline keys every envelope is encrypted to as well; add takes --from
your-attention secret list [--agent s1]      # the secrets each agent holds, live and ended
your-attention secret forget <id>         # ends a secret now, and tells its session
your-attention secret expire <id> 7d       # moves the deadline, or takes an ISO 8601 time
```

The source commands change files in the home folder, and a running `serve` reads them again when it starts. `list`, `forget` and `expire` talk to the inbox with the owner token, found as the other commands find one: `YOUR_ATTENTION_URL` with `YOUR_ATTENTION_TOKEN` first, then the inbox this machine runs, then the owner pairing in `owner.json` or `client.json`. `list` prints the id, name, agent, when it was received, and its deadline or how it ended. `expire` takes a span such as `30m`, `12h` or `7d`, or an ISO 8601 time, and an agent may only shorten its own record through the route.

### The age source

It reads every `*.age` file of the folders in its `dirs` setting. A candidate's `id` is the file's absolute path, so two folders with a file of the same name give two candidates. Its `label` is the file's name without `.age`, its `store` is the folder, and its type is `file`. A file encrypted to the identity at `~/.your-attention/age/identity.txt` opens with that identity. A file encrypted with a passphrase opens with the passphrase from the folder's envelope, `~/.your-attention/age/envelopes/<sha256 of the folder path>.age`, which age encrypts to the same identity. The source leaves the files in the folder as they are. `src/secrets/age.ts` decrypts both kinds without writing the plaintext to a file. A release takes only the path of a file in one of its folders. A symlink in a folder counts when its target's real path is inside the folder's real path, and the source neither lists nor releases one whose target is outside, such as an envelope. Age then reads the target that this check found. The source finds a file only by name, so a query with a `host`, or with a type other than `file`, matches none. A name matches without regard to case, and `-`, `.` and `_` count as the same, so `DATABASE_URL` finds `database-url.age`. The value loses one final line break, which `echo` adds and no variable means to hold. `your-attention secret age passphrase` tries the passphrase on one file of the folder before it keeps it, so the envelope never stores a typo.

The identity is a Secure Enclave key, made by `age-plugin-se keygen --access-control=any-biometry-or-passcode --recipient-type=tag`, which `your-attention secret age dir add` runs the first time. The Secure Enclave keeps the private half, and it does not use the key until the person approves with a fingerprint, or with the login password on a Mac with no sensor. A tag recipient is the format age 1.3 encrypts to with no plugin. The key's public half sits in a `# public key:` line of the file, and each envelope is encrypted to that recipient. Each release needs one fingerprint, and an agent that reads `identity.txt` holds a key the hardware will not use until the person approves. The source reads the file's kind before it runs age, and it refuses a plaintext key (`AGE-SECRET-KEY-…`), a key it cannot read, a file with more than one identity, and a Secure Enclave key whose access control leaves out biometry (`none` or `passcode`), because each of those opens without a fingerprint. Its reason says how to replace the key.

Each envelope is also encrypted to every recovery recipient in `~/.your-attention/age/recovery.txt`. A recovery recipient is a public key whose private half stays off this computer, on paper or on a token, so a lost computer is not a lost vault. The source refuses to write an envelope while no recovery recipient is set, because that envelope would be lost with the machine. `your-attention secret age recovery add` takes a recipient, or `--from` an identity file and keeps only that file's public half. First it rewrites every envelope to the new list, which asks for one fingerprint per envelope. It writes `recovery.txt` only once every envelope was rewritten. `remove` does the same in reverse, and `list` prints the list. A recovery recipient may be a YubiKey recipient: the token's own identity opens the envelope when the token is present, and nothing on this computer opens it.

`your-attention secret age migrate` moves a plaintext identity to a Secure Enclave key. It puts the new key in `~/.your-attention/age/identity.next` and rewrites every envelope to it and to the recovery recipients. It also rewrites, in place, each `*.age` file of the folders that the old identity opens directly, so a value the store gave that key keeps working, while a file another key wrote stays as it was. The key moves into place last, so a run that stops early leaves the new key beside the old one, and every envelope opens with one of the two. Running the same command again finishes the move: it reads the key beside the identity and leaves the envelopes it already rewrote. `ensureIdentity` never adopts that key, since only the migration knows which envelopes the new key opens. The command prints one line with what it moved. A computer with no Secure Enclave has no local age source: `age-plugin-se` cannot make a key there, and its reason includes the plugin's name.

### Lookup

`POST /v1/secrets/lookup` takes `{name?, type?, host?}`. An agent or the owner may call it. It sends the query to every source that is `ready`, and answers `{candidates, sources}`. The inbox merges `candidates` in source order, and `sources` lists each source with its `instance`, `name`, `builtin`, `status` and `reason`. A source that fails or times out appears with `status: "error"` and its reason, and the others still answer. `GET /v1/secrets/sources` answers `{sources}`, the same list. An extension token gets 403 on both routes, and a query field that isn't text gets 400. An inbox with no sources, such as the hosted one, answers `{candidates: [], sources: []}`. A lookup doesn't change the inbox, so the inbox doesn't keep its reply to replay for an `x-message-id`.

### The secret_access widget

A card places one per secret it asks for:

```
db = widget secret_access {"name": "DATABASE_URL", "query": {"name": "DATABASE_URL"}}
ai = widget secret_access {"name": "OPENAI_API_KEY", "query": {"type": "api-key", "host": "api.openai.com"}}
```

Before `card_post` posts the card, it runs the lookup for each placement's `query`. It then sets `candidates` to the result as JSON text, and `publicKey` to the public half of the key pair it keeps for the card. A placement without `query` looks up its `name`. A placement may also list its own `candidates`, as JSON text or as a list. `card_post` keeps those, and the inbox checks them as the next paragraph says. The `secret` and `secret_access` placements of one card share its key pair. The widget places one field:

```
db = Form("DATABASE_URL", db_buttons, [db_field])
db_buttons = Buttons([])
db_field = FormControl("DATABASE_URL", SecretAccess("DATABASE_URL", "<public key JWK>", "<candidates JSON>"))
```

The inbox reads each `SecretAccess(name, publicKey, candidates)` call as it reads `SecretInput`, with the same 400s, and adds the names to the card's `secrets`. The inbox answers 400 unless the candidates are a JSON list of objects with `id`, `source`, `instance` and `label` as text. It also answers 400 for a candidate that none of its lookups of the last hour returned with the same `source`, `instance` and `id`, and the same `label`, `store`, `type`, `host`, `changedAt`, `status` and `reason`, so an agent can't change what the page shows about a secret. A field the lookup left out must stay out. A revision may keep a candidate that the version before it offered. Your own inbox keeps those lookups in memory, so a restart forgets them. An empty list is valid, and the field then offers only the typed value. Other candidate fields, such as `status` and `reason` from the lookup, stay on the card.

The page shows each candidate with its label, its source and its instance, and the store, type and host when present. The store tells apart two candidates with one label, such as two age files of one name in two folders. A candidate whose source isn't `ready` shows as unavailable, and the person can't pick it. The person picks one candidate, declines, or types a value instead, which the page seals as the `secret` widget does. For a grant, the person also sets how long it lasts. The idle window is 15 minutes, and each use restarts it. The ceiling defaults to one hour and goes up to 24 hours. Use doesn't push it later. A card with several `secret_access` fields takes a choice for each, so the person can grant one and decline another.

The page draws the field as one radio group per secret: the candidates under a heading for each instance, then **Decline** and **Type a value instead**. The arrow keys move through the group and skip an unavailable candidate. A grant shows a list of ceilings, 30 minutes, 1 hour, 4 hours, 8 hours and 24 hours, and when it would end if sent now. The page counts `until` from the press of **Send answer**. A field the person leaves alone doesn't send a value, and the inbox reads it as declined. Only the **Decline** choice sends `{"decline": true}`. The terminal client draws the same choices from `web/answers.js`, and the left and right keys change its ceiling.

### Granting

For each `secret_access` field, the page sends one of these values:

```json
{"grant": "<candidate id>", "source": "age", "instance": "office-pc", "until": 1767225600000}
{"decline": true}
{"alg": "RSA-OAEP-256+A256GCM", "key": "...", "iv": "...", "data": "..."}
```

Only the owner may answer: `POST /v1/cards/<id>/answer` answers 403 to an agent or an extension token. For each grant, the inbox first checks that the card lists the candidate. Its source then releases the value sealed to the field's public key, and the inbox stores `{grant, source, instance, until, case, sealed}` as the field's value. `case` is a short id for the grant, the card id and the field name, which the person can copy from the card and the agent quotes. The inbox caps `until` at 24 hours after the answer, and answers 400 to an `until` already past and to a candidate the card doesn't list, with the same `id`, `source` and `instance`. When a source refuses, or the inbox has no sources, the whole answer fails with 502 and the source's sentence, so the person sees why and the inbox doesn't keep a partial grant, since each source releases its value before the inbox stores anything. For a decline, the inbox stores `{decline: true}`. A field the answer leaves out is declined too, and the inbox stores nothing for it. A sealed value that the person typed is stored as for the `secret` widget, and any other value gets 400. A grant has no recipient on a card its agent closed or on one that delivers to no stream, so the inbox answers 409 there before a source releases anything, as [Secret widget](#secret-widget) says. The first release happens inside the owner's answer. A second, for a live source-backed record, goes through `POST /v1/secrets/<id>/open`, which [Secrets the person holds](#secrets-the-person-holds) describes, and no other route releases a value on its own.

The answer text for the agent shows one line per `secret_access` field, such as `DATABASE_URL: granted (case 3f9a1c0b, until 2026-11-27T18:30:00.000Z)` or `OPENAI_API_KEY: declined`, and never a value.

Hooks, answer webhooks and triage get the answer without these fields, as for the `secret` widget. The agent stream gets all of it.

`POST /v1/cards/<id>/revoke` takes `{field}` and revokes that field's grant. Only the owner may call it, and an agent or extension token gets 403. The inbox records the revocation on the answer value as `revokedAt`, and sends the agent stream `{type: "revoke", id, card, field, case}`, where `card` is the card, as in the other agent events. When no stream of that agent is open, the inbox keeps the event and sends it first when a stream opens, so a revocation never waits for the grant to expire. A field without a grant gets 409, and a second revoke of the same grant doesn't change it. The same call ends the record of that grant, so the card's list and the person's list agree. The page shows a **Revoke** button on each granted field of a card in the outbox or in Sent, until its `until` passes.

### Delivery in the session

The integration opens the sealed value in memory. The session's grant store, `src/secrets/grant.ts`, keeps it with the idle window, the ceiling from `until` and the inbox's `case`, or for the `secret` widget a case id the session makes, and nothing writes it to a file. The model reads a line with the secret's name, the case id and both deadlines, and the placement's purpose when it gave one, and that line never shows the value or a path. The line also says how the value arrives, because the answer is the one place a session can say it truthfully. It states one of three cases. `environment` means a command of the session reads the grant from now on. `none` means the session has no carrier for a granted value, so the value is readable only in that conversation, and restarting the session, which loads its extension again, is the one action that changes it. `unknown` means the carrier is installed and nothing confirmed that a command reads the store, which is a defect in the session and not a setting to change. A harness states the case from what it knows when it writes the answer, which for pi is the answer `installSecretBash` gave, so the line never promises or refuses on a guess. The Claude Code channel and opencode state the first case, because each one serves its grants from the same build that also writes the answer. While the grant lives, the harness adds the variable to the environment of each command it starts. Each command counts as a use.

When no live grant holds a name that a card of the session asked for, a command that reads that name fails before it runs, whether the card still waits for an answer or the person answered and the grant ended. A card the agent closed ends the refusal for every name on it. When the person declines a field, or answers it with no value, that card's refusal ends for that name alone, since their decision covers the field they answered and leaves the card's other names as they were. The refusal reports the card, whether it waits for an answer or the grant ended, and the purpose its placement gave. A shell that expands a missing name sends, say, an Authorization header with nothing in it, and the error that follows reads as an expired login rather than as an absent value, which is what the refusal prevents. The check is best effort, and it reads the command text. When the text passes the name to another interpreter it doesn't name, as `perl -e`, `python -c`, `node -e` or a script file does, the command runs with the variable empty, which is the failure it would have had without the check. Such a spelling cannot leak a value, since the session receives none until its grant arrives, and each command gets only the grants that live when it starts. That absence is the protection, so the match reports the absent value early rather than keeping a value in. pi refuses in its `tool_call` handler, for `bash` and `bash_bg`. Claude Code refuses in its `secret-pre` hook, and the channel opens the session's socket as soon as a card requests a sealed value, rather than at the first grant, so the first refused command finds it. A `secret_access` field is covered on the same terms once the card's placement gave the field a name. 

A deploy tool that accepts only a path reads the value from a process substitution: `deploy --token-file <(printf %s "$DEPLOY_TOKEN")`. That is a pipe rather than a file. It serves the one read, and the bytes stay in memory, so a deploy killed before it finishes doesn't leave a copy behind.

A `revoke` event ends the grant before the next command, and the model reads that the person revoked it. The session ignores a revoke for a grant it doesn't hold. The inbox sends one of those when it kept a revoke across a restart. When a later answer declines or revokes the same name, the earlier grant ends, because the newest decision about a name is the one that counts. If the stream delivers an answer after its `until`, the session doesn't hold a grant for it, and the model reads that it ended. A declined field doesn't become a grant, and neither does one the inbox already marked `revokedAt`.

When a command prints a value, the model reads `[secret NAME]` in its place. The mask applies to the values this session received, also after their grant ends. A value shorter than four characters stays as it is, and the model's line about it says so. The mask guards against a value shown by accident. A command that sets out to show one gets past it by encoding it first, as `printf %s "$NAME" | base64` does.

- **pi**: the first grant makes the extension register a `bash` tool of its own, from pi's `createBashTool`. A `spawnHook` adds each live grant when a command's shell starts. argv never shows a value, and the extension's own `process.env` never receives one. The tool's operations mask output as it streams, before pi shows it or saves a long output, and a `tool_result` handler masks each other tool's result. pi runs the first registration of a name across extensions, without a warning, so this tool never runs once another extension left a `bash` registered first, as the extension an operator installs for background jobs does. pi reports which extension registered the tool it runs. When that is another extension, or when another extension lists a background tool, which the spawn hook doesn't serve, a session gets its grants through its own secrets socket, keyed apart from a Claude Code session's. A resumed session in another terminal takes that path with a socket of its own, so a grant takes it back before its command reads it. A `tool_call` handler rewrites each `bash` or `bash_bg` command so that its shell first reads the variables from that socket with a one-time token, and the reader's last printed line sends every byte a command writes through the masker, so a background job's log shows `[secret NAME]` in place of a value. A command whose grant ended, or whose socket stops answering, fails with that reason instead of running with an empty variable. Reading a secret needs a Node or Bun that strips types, which a pi a package manager compiled does not have, and Windows has no socket its commands read. In those cases, an answer says which tool does not get its grants, so the model reports the gap rather than a value it will not find.
- **Claude Code**: the grants stay in the channel process. It opens a Unix socket of mode 0600, in a folder of mode 0700 under `$XDG_RUNTIME_DIR` or the temp folder, as soon as a card of the session requests a sealed value, so the first command that reads such a name finds the refusal below, and it keeps the socket after the grants end. A resumed session in another terminal starts a second channel of the same session, and one socket path serves one channel, so a channel that is about to receive a grant checks that the socket at that path is still the one it made. When it is not, the channel opens the socket again, so the commands read the grants of the channel that received them. The `secret-pre` hook (`PreToolUse` on Bash) asks the socket for a token, which works once within 30 minutes, so the person has time to answer a permission prompt. Its `updatedInput` rewrites the command as `eval "$(node secret-env.ts SOCKET TOKEN)" && {`, then the command on its own line, then `}` on the next, so a command without a final `;` still closes the group, and the reader prints an `export` line for each variable. Its last line, `exec > >(node secret-mask.ts NAME...) 2>&1`, sends every byte the command writes through a process that masks the values as they stream, so a shell that a signal kills or that `exec` replaces still doesn't show a value. When no grant is live any more, the reader fails the command with that reason instead of running it with the variables empty. Because the command keeps its shell, a `cd` behaves as before. A channel that doesn't answer makes the command fail with the reason before it starts. The `secret-pre` hook asks the socket whether the command reads a name the session requested and does not hold, and a `deny` names the card, as the refusal below describes. Claude Code runs a `PostToolUse` hook only on a command that exits 0, and a `PostToolUseFailure` hook can't change the error text, so the rewritten command prints `Exit code N` on stderr when the command fails and then exits 0. An `EXIT` trap does the same for a command that runs `exit` itself. The hook returns no permission decision for a rewritten command, so the person's rules and mode judge it, and it returns a `deny` with the reason when the guard refuses the command. The `secret-post` hook (`PostToolUse` on every tool) sends each tool's output to the socket and returns `updatedToolOutput` with the values masked, so a value a command wrote to a file reads masked through Read, as does a background command's output. If the channel doesn't answer, it withholds the output of a rewritten command. The plugin runner skips both hooks while no session of this user has a secrets socket, so once any session of this user has requested a sealed value, the hooks of every session start the CLI. The plugin installs both hooks.
- **opencode**: its `shell.env` hook adds the live grants of the session that runs the command. The person's own terminal runs outside any session, so it doesn't get them. Its `tool.execute.after` hook masks the output of each tool.

Version 1 has no answer for these cases, and no file holds the value for them:

- A program that takes its secret only as a file path, and opens that path again or seeks in it. `ssh -i <(printf %s "$NAME")` works, since ssh reads the path once, through a pipe. A program that seeks can't use a pipe.
- Output that opencode keeps outside the result it returns. Its `tool.execute.after` hook masks only that result, and opencode doesn't offer a hook on the output as it streams.
- In Claude Code, after the grants end, a command that prints a value it reads from a file and then fails. The hook rewrites a command only while a grant lives, and Claude Code doesn't let a hook change a failed call's output.
- A process the harness didn't start for the command. In Claude Code, the tools other than Bash don't get the variables. Nor does an MCP server that started before the grant, or a script that `your-attention watch` runs.

The `secret` widget delivers the same way: its sealed value becomes a grant of one hour, and no integration writes `~/.your-attention/secrets/` any more.
A test writes none either. `scripts/node-test.ts` and the browser suite give every run a temporary home, and `npm run check:secrets` fails when it finds a plaintext secret file in a home, unless a live grant names it.

## Secret grants

The integration that posted the card keeps an approved value in memory, for as long as the approval lasts, and past it only to mask the value in output, so later commands of the same session reuse it without another card or another prompt. A grant ends at the first of its deadlines. One is an idle window of 15 minutes that each use restarts, so an active session is never asked again in the middle of its work. The other is the deadline chosen when approving, and no use moves it: there the grant is dead even if something used it a moment before. Pinentry keeps that contract too, and without such a ceiling "until 18:30" would mean "18:30 as long as something keeps touching it". Anything later than 24 hours is cut to 24 hours, whatever the card asked for.

Each approval gets a case id, short enough to copy into a message or a log line. The answer text includes the case id and both deadlines, and never the value. Revoking a case id takes effect on the next use rather than at the next expiry, because a window nobody can close early is a window that a leaked value occupies for the rest of its length. An approval nobody uses ends on its idle window, which keeps a forgotten decision from lasting the whole session.

A value belongs to the card whose answer brought it. The card's id and its own posted moment identify that answer, and when two cards share one moment, the order this session posted them in parts the two. A variable's name on its own cannot say which of two answers a command is about to read, and two cards that ask for one name bring two different values. Each name has one value at a time, because a command's environment has one slot per name, and the value follows the newest card that asked for the name.

While the person has not answered a card posted after the one that brought the current value, a command that reads that name stops with the card and its purpose, as it does for a name nobody has answered yet. Handing it the earlier value would run the command on an answer the person has since replaced.

Approving the same name again from a newer card replaces the earlier grant, so the earlier case id stops matching anything, since a second approval is a new decision. The line for the model says which card's value this one replaced, with that case id. An answer from a card posted before the one that brought the current value does not take the name back, such as a stream that hands the same answer twice: the line says the session keeps the newer value and does not hold this one.

A decline ends the grant of that name, and a value the session cannot open does the same. The one card posted after this one keeps its value, and this session still has that value for the name. A command never runs on another card's answer. Where the answer leaves a field out, the record remains, and its line gives this session's value for that name.

Reading a store needs a way in, and `src/secrets/age.ts` opens an age file in either layout `~/.secrets` uses. An identity file decrypts a file encrypted to a recipient without a terminal prompt, so a store's passphrase can sit inside an envelope only the integration reads. A file encrypted with a passphrase insists on a terminal, so the module provides one through `script` and takes the plaintext from a named pipe instead of a file, so the filesystem never stores it, which matters on macOS where no tmpfs exists. `age -d -o` aimed at a pipe doesn't write anything and exits 0, so the module reads stdout redirected into the pipe and treats an empty read as an error. On Darwin `script` has no `-c`, and `--` there is the command rather than a separator, exiting 0 when the command fails, so that form passes a shell explicitly and every call checks its status.

## Secrets the person holds

The inbox keeps a record of every secret an agent has been granted, apart from the card that granted it, so the person can see which secrets each agent has, and take one back before its deadline ends it ([DP45](PRINCIPLES.md#dp45-the-person-sees-every-secret-an-agent-has-and-can-take-it-back)). The record contains the agent and the session that posted the card, the variable's name, the card and the answer field it came from, when it was received, its deadline, how often it was opened and when last, the grant's case id (for a typed value, the record's own handle, since that answer includes no case), and, when a source released it, that source's name, instance and candidate. It also stores the ciphertext sealed to the card's key. The answer stores that same ciphertext for the session that posted the card, and the record keeps it for the person's list.

A record has four states. It is `live` until it ends, and then `revoked` when the person unchecked it on a card, `forgotten` when the person or the agent deleted it, or `expired` when its deadline passed. `endedBy` says whether the person, the agent or the clock ended it, and `endedAt` when. Ending a record deletes its ciphertext, so no route returns the value again, and the record remains listed as a tombstone for seven days, which is how the person can tell which secret an agent received and when it stopped. The sweep drops it after that.

`scope` reads `session` for a value the person typed, and `agent` for a value a source released. The posting token opens a typed value with `GET /v1/secrets/<id>?agent=<id>`, which adds `sealed` only for that token. The same session may ask its source to seal a source-backed record again, which the open route below describes.

A record has one deadline, `expiresAt`, and no use moves it. A typed value's record lasts the one-hour ceiling of the session's own grant. That grant also ends after 15 minutes without use. A session that reads the record's ciphertext again holds the value again, and nothing in the inbox stops that; no integration reads it on a timer, and the record's purpose is a list the person can act on. A value a source released lasts until the `until` on the card, at most 24 hours, as the person chose, and `ceiling` is that same moment. An agent can only shorten a record's deadline. It does so through `PATCH /v1/secrets/<id> {agent, expiresAt}`, so an agent never keeps a secret past what the person allowed. The person may move it later, up to 30 days after `receivedAt`. Either the same route without `agent` moves it, or `your-attention secret expire <id> <when>` does. An ended record cannot be revived, because its ciphertext is gone: a `PATCH` or a second revoke answers 409 or doesn't change anything.

`GET /v1/secrets` answers `{secrets}`. The owner sees the records of every agent. An agent token sees the records of the agent that `?agent=<id>` specifies, and an extension token gets 403. Each entry is metadata: `{id, agent, name, card, field, receivedAt, expiresAt, ceiling, lastOpenedAt?, opens, scope, source?, case, state, endedAt?, endedBy?}`. It never carries the ciphertext, the token that posted the card, or the list of sessions that opened it. `GET /v1/secrets/<id>?agent=<id>` answers `{secret, session}` and, only to the token that posted the card and only while the record is live, `sealed`. Another session of the same agent gets the metadata and no value. A record of another agent answers 404, so a token cannot enumerate its neighbours' secrets. The agent id is self-declared, as it is on a card, so any agent token can specify any agent and read that agent's metadata. The inbox keeps the value sealed to the posting session, and the open route accepts only the token that posted the card, so naming another agent does not open its value.

`POST /v1/secrets/<id>/open {agent, publicKey}` asks a source to release a live, source-backed record again, sealed to `publicKey`, and answers `{secret, sealed}`. The session that posted the card opens it this way, which is how a relay passes a copy to a child, and the inbox doesn't keep a copy of the value in the clear. A session that restarted cannot open one, and asks for a new card. That is the natural expiry of a grant nobody can reopen. The inbox checks the record before it asks the source and checks it again after the source answers, so a revoke or a deadline that lands while the source works stops the answer with 409 and no value. A typed value cannot be sealed again, since the inbox stores only the ciphertext for the card's key, so this route answers 409 for it and the session posts a new card. Only the token that posted the card opens one. Another session of the same agent gets 403, and so does the owner. A record of another agent answers 404.

`DELETE /v1/secrets/<id>?agent=<id>` forgets a record now. The person does it from the list or a card, and the agent from its own token. The ciphertext leaves the record and every stored version of the card's answer, so a later read of the history returns no sealed value, and each session that holds the grant hears before its next command. Revoking and forgetting differ only in the state they write and in who did it.

`GET /v1/cards/<id>` adds `secrets`, the live records of that card's agent, in the order they arrived. The page and the terminal client draw them at the end of the card as `OLLAMA_API_KEY, received 3 days ago, from "Set up the local model", until 3 Dec 14:00 UTC`, plus the source and instance for a source-backed one. A card whose agent has none draws nothing. The reply also adds `replaces`, one entry per field whose name this agent already has a live record for from another card: `{field, secret}`, with the record that a value sent here would replace. The page and the terminal client draw it above the form as `The agent already holds VAULT_PASSPHRASE from "Passphrase for the terraform apply?", until 30 Dec 07:00. A value you send here replaces it.` A card that gave the record itself, and one whose agent has no record under its names, gets none. The page draws a checked box for each record, and unchecking one and sending the answer revokes it: `POST /v1/cards/<id>/answer` takes `revokeSecrets`, a list of ids of that agent's live records, and the answer stores nothing for them. A field the answer leaves out keeps its record, so a late answer, or a comment sent without the secret, never extends or ends a grant.

The agent stream gets `{type: "secret", id, secret, reason}` when a record ends, with `reason` `revoked`, `forgotten` or `expired`. The integration ends the grant by name before its next command and tells the model that the value is gone, that the command's environment no longer has it, and that a revoke does not rotate the key. A stream that opens first hears about any end that no stream heard, as it does about a revoke of a card grant.

A record holds ciphertext, never a plain value. The list, the card, the answer, its history, search, the agent stream, a hook, an answer webhook, triage and the inbox's log store metadata or ciphertext, and never the value. A revoke takes the ciphertext out of the answer as well, so the posting session cannot fetch it back from the card's history. A value that session already opened or copied remains usable, which no inbox can undo, and the card says so in one line.

The hosted inbox keeps records too, in its Durable Object. It has no sources, so a record there is a typed value, and a hand-on answers 409.

## Privileged actions

Some commands need the person's password, such as one that runs with `sudo`. For such a privileged action, an agent posts a card that shows the command. The person reads it and types the password, then the inbox runs that one command. What the command printed goes back to the agent, but not the password. A secret goes the other way. [Secret widget](#secret-widget) and [Secret sources](#secret-sources) hand a value to the agent's session. That is their purpose, and the opposite of what a password needs. [DP44](PRINCIPLES.md#dp44-a-password-goes-to-the-broker-never-to-the-agent) states the rule. Your own inbox runs the command on the machine it runs on, or over `ssh` on another machine that `machines.jsonl` lists, as [Another machine](#another-machine) describes.

### The privileged_action widget

An agent places the built-in widget `privileged_action`, version 1, in a card body:

```
restart = widget privileged_action {"name": "restart_nginx", "command": "sudo -S -p '' systemctl restart nginx", "machine": "office-pc", "changes": "Restarts nginx, which drops open connections"}
```

`name` is the answer field, a variable name such as `restart_nginx`. `command` is the exact text the shell runs. `machine` names where the inbox runs it: the inbox's own machine, or one of `machines.jsonl`. `changes` is one sentence about what it changes. The widget places `PrivilegedAction(name, command, machine, changes)`, four string literals, inside a form. Unlike `secret`, the card has no key. `card_post` fills in nothing, and the agent's session has no key to open the password with.

On a post or a patch, the inbox reads each `PrivilegedAction` call and lists the field names in the card's `privileged`. It answers 400 in these cases:

- The inbox has no broker, as on the hosted inbox.
- `machine` is neither the inbox's own machine nor one of `machines.jsonl`. The message lists each machine this inbox serves, since the inbox doesn't hand a card to the runner of another machine.
- `machine` is another machine, and its rule doesn't cover the command, as [Another machine](#another-machine) describes.
- A call doesn't give four string literals.
- A name repeats, or also names a secret.
- The command is empty or longer than 4,000 characters.

The page shows the machine, the command exactly as the card gives it in a code block, what it changes, and a password field. For a machine that takes an approval, it shows a **Run this command on** box in place of the password field. Until `GET /v1/privileged/key` says which of the two the machine takes, the field shows neither, so a password can't go to a machine that takes an approval. The terminal client shows the same text and sends the person to the page, since it can't seal a password yet.

### The broker key

The inbox makes an RSA-OAEP key pair, the broker key, the first time it needs one, and keeps it in memory only. A restart makes a new pair. `GET /v1/privileged/key` answers `{publicKey, machine, machines}` to the owner. `machine` is the inbox's own machine, and `machines` lists `{name, sudo}` for it and for each machine of `machines.jsonl`, where `sudo` is `password` or `approval`. An agent or an extension gets 403, and an inbox with no broker answers 404.

When the person sends the answer, the page reads the broker key. It seals `{"command": <the command it showed>, "machine": <the machine it showed>, "password": <the typed password>}` as JSON text, with the same sealing as the `secret` widget, and sends the sealed object as the field's value. For a machine that takes an approval, it seals `{"command": <the command>, "machine": <the machine>, "password": "", "approve": true}` once the person checks the box. An empty password, or a clear box, sends nothing for the field, and nothing runs. The inbox answers 400 to a password sealed for a machine that takes an approval, rather than send it anywhere.

### The run

The inbox takes these steps for each privileged field, inside the owner's `POST /v1/cards/<id>/answer`:

1. A value that isn't sealed gets 400, so storage never gets a plain password.
2. The inbox opens the value with the broker's private key, in memory. A value sealed before a restart doesn't open: the answer is 409, and the person types the password again.
3. The inbox compares the sealed command with the card's command, character by character. When they differ, the answer is 409 and nothing runs. The message gives the position of the first character that differs, with the text around it in both commands. The inbox checks again after it writes the answer's images, against the card as it is then. The inbox also compares the sealed machine with the card's, so a revision that moves the card to another machine gets 409 rather than carrying the password there.
4. The answer is 409 when the agent closed the card, or when this field already ran or is running. A command runs once, and a new run needs a new card. Of two answers sent at the same moment, one runs the command and the other gets 409.
5. On its own machine, the inbox writes the audit line to the machine's system log first, tagged `your-attention` at `authpriv.notice`. It runs nothing when the log takes no line. Then it starts the command with the shell of its machine, as the user that runs the inbox. On another machine, the audit line goes to that machine's system log as [Another machine](#another-machine) describes, and the inbox opens an `ssh` connection there. It writes the password and a newline to the standard input of the process it starts, then closes it. On another machine, it writes them only after the far side has printed its mark. The password never goes in an environment variable, an argument list, a file or a log. A run that takes more than 2 minutes is stopped.
6. In what the command printed, the inbox replaces each occurrence of the password with `[password]`, and keeps the last 64 KB.

In the stored answer, the field holds `{command, machine, exitCode, output, ended?, audit, ranAt}`, and never the sealed value. `exitCode` is null when the run stopped early, and `ended` says why. Only the owner answers, so an agent's answer to its own card gets 403, and the command does not run. A later answer to the card keeps the stored run. This answer goes to the agent stream, to hooks and to webhooks, like any other answer. The tests search the answer, the card and its history, the agent stream, the hooks, the webhooks, the audit, the log and every collection in storage for the password, and find it in none. The answer text for the agent reads `restart_nginx: ran on office-pc, exit code 0 (audit 1a2b3c4d). The command printed:`, with the output in a fenced block after it. When `exitCode` is null, the text reads `restart_nginx: on web1, ` followed by `ended`, such as `nothing ran on web1 or on this machine, because ssh could not connect to web1 (web1.lan): …`. When the person left the field empty, it reads `restart_nginx: not run, because the person sent no password or approval`.

The `serve` process keeps the password in memory from the moment it opens it until the run ends. JavaScript can't wipe a string. So the process drops each reference to it, and the garbage collector frees that memory.

### The audit

Each run adds one entry to the audit, in the inbox's storage: `{id, card, field, agent, command, machine, approvedBy, at, exitCode, ended?}`. `approvedBy` is the name of the owner token that sent the answer. `GET /v1/privileged/audit` answers `{audit}`, oldest first, to the owner, and 403 to an agent or an extension. The inbox has no route to change or delete an entry. On the computer that runs your own inbox, the agent runs as the same user as the inbox, so it could edit the SQLite file on disk. The local run writes the same line to the system log before the command starts, and the agent's user cannot edit that log. A log that takes no line stops the run. A run on another machine writes its audit line to that machine's system log, as [Another machine](#another-machine) describes.

### Another machine

`~/.your-attention/machines.jsonl` lists the other machines, one JSON object per line. `serve` reads it when it starts:

```
{"name": "web1", "host": "web1.lan", "user": "deploy", "sudo": "password", "allow": ["/usr/bin/systemctl restart nginx"]}
{"name": "nas", "user": "admin", "sudo": "approval", "allow": ["/usr/bin/systemctl restart smbd"]}
```

- `name` is the machine a card names.
- `host` is the `ssh` destination, `name` by default, and `port` its port, which the broker passes as `-p`.
- `user` is the account `ssh` logs in as, which the sudoers rule names.
- `hostname` is the short name `uname -n` prints on that machine, up to its first dot. It defaults to `name` up to its first dot. `serve` refuses a line whose `hostname` is the inbox's own short name.
- `sudo` is `password` for a machine whose `sudo` asks for the person's password, or `approval` for one whose sudoers rule needs none.
- `allow` lists each command a person may approve there, as a card shows it. Each one starts with an absolute path made of letters, digits and `. _ / + -`, since sudoers reads a path as a pattern.

`serve` logs each line it can't read and leaves that machine out, so a card for it gets 400. `serve` also refuses a line for the inbox's own machine, and a line that repeats the name of an earlier one. `your-attention machines` lists the machines, and `your-attention machines sudoers <name>` prints the sudoers rule for one of them.

#### The words of a command

The broker reads a command's words as `sh` would. Text in single quotes stays as it is. In double quotes, `\"` and `\\` become one character each. Outside quotes, a backslash keeps the next character. The broker doesn't run shell syntax, so it refuses a command with an unquoted shell character, one of ``| & ; < > ( ) $ ` * ? [ ] { } # ~ !``. It also refuses a `$` or a backquote inside double quotes, and a line break. The refusal gives the character and its position. Put text with those characters in single quotes.

A command is covered when one command in `allow` has exactly its words, so `'a b'` and `a\ b` match, and `a b` does not. A card whose command isn't covered gets 400 when the agent posts it, and the runner checks again before it starts `ssh`. The message says the sudoers rule doesn't cover the command and lists the `allow` entries. It ends with the `your-attention machines sudoers` command. The broker refuses on its own, rather than leave `sudo` to refuse.

#### The connection

The broker starts one process on the inbox's machine, `ssh`, with these arguments:

```
ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o ForwardAgent=no -o ForwardX11=no -o ClearAllForwardings=yes -o PermitLocalCommand=no -l deploy -- web1.lan '<line>'
```

`BatchMode` means `ssh` never prompts, so nothing reads the password meant for `sudo`. `StrictHostKeyChecking` refuses a host whose key isn't in `known_hosts`. The login shell on the far side, which must read POSIX `sh` syntax, runs this line:

```
h=$(uname -n); h=${h%%.*}; if [ "$h" != 'web1' ]; then echo "your-attention: this machine is $h, not "'web1'", so nothing ran" >&2; exit 97; fi; logger -t your-attention -p authpriv.notice -- 'audit <id>: <approvedBy> approved card <card> field <field> to run on web1: <command>' || { echo 'your-attention: the system log took no audit line, so nothing ran' >&2; exit 98; }; echo 'your-attention: audit <id> is in the system log of web1, and sudo starts now' >&2; exec sudo -k -S -p '' -- '/usr/bin/systemctl' 'restart' 'nginx'
```

Each word of the command is in single quotes, so the far shell gets the same words that the broker read. `sudo` then runs those words without a shell. For a machine that takes an approval, the line ends with `exec sudo -k -n --` and the broker writes nothing to standard input. `-k` makes `sudo` ignore a cached credential, so it reads the password each time, and `-n` makes it fail rather than ask.

#### The path of the password

The password goes from the page, sealed, to the inbox's memory. The broker holds it until the far side prints its mark, which it does only after it checked its own name and wrote the audit line. Then the broker writes it to the standard input of `ssh`. A far side that is another machine exits before the mark, so it doesn't receive any of the password. `ssh` sends it through its encrypted channel to the far `sshd`, which hands it to the login shell's standard input. By then the shell has only `exec sudo` left to run, so `sudo` reads the password through `-S`. No argument list, environment variable or file on either machine holds it. While the command runs, `ps` shows these processes:

- On the inbox's machine, `ssh` with the arguments above. The line contains the command, the audit id, the card and the approver, but not the password.
- On the far machine, `sshd: deploy@notty` and the shell that runs the line. Then `exec` turns the shell into `sudo -k -S -p '' -- /usr/bin/systemctl restart nginx`, and its child is the command, running as root.

`sudo -S` reads the password only when the sudoers rule requires one. When a broader rule on a `password` machine, such as `NOPASSWD: ALL`, also covers the command, `sudo` skips the read, and the password stays on the command's standard input. The broker masks it in what the command prints. List such a machine as `approval`.

#### Refusals

In each of these cases, the command doesn't run on either machine, and the broker doesn't fall back to its own machine. The runner of another machine starts only `ssh`, never a shell or the command. The run's `exitCode` is null, and `ended` starts with `nothing ran on web1 or on this machine, because`:

- The connection fails. `ssh` exits with 255 before the far side printed its mark, and `ended` gives the last line `ssh` printed, such as `Connection refused`.
- The far side is another machine. Its short `uname -n` differs from `hostname`, and it exits with 97 before it writes or runs anything.
- The far system log takes no audit line. `logger` fails, and the far side exits with 98.

The broker refuses a command that the rule doesn't cover before `ssh` starts. A connection that drops after the mark is not a refusal: `ended` says the command may have run in part, and that the far system log holds the audit id.

#### The audit on the far machine

Before `sudo` starts, the far side writes the audit line to its system log with `logger`, at `authpriv.notice`, tagged `your-attention`. The line contains the same audit id as the answer and the inbox's audit. A failed write stops the run. `sudo` then writes its own line, as root, with the user and the command. The agent's user on the inbox's machine can't change either line. The far user can add a line with `logger`, but can't remove one.

#### The sudoers rule

`your-attention machines sudoers web1` prints the rule for `/etc/sudoers.d/your-attention` on that machine. Install it with `sudo visudo -f /etc/sudoers.d/your-attention`, which checks it first:

```
Cmnd_Alias YOUR_ATTENTION_WEB1 = /usr/bin/systemctl restart nginx
deploy ALL=(root) YOUR_ATTENTION_WEB1
```

An `approval` machine's rule reads `NOPASSWD: YOUR_ATTENTION_NAS`. The rule escapes each character that sudoers reads as syntax or as a wildcard. `sudo` compares the arguments as one string joined by spaces, so `'a b'` and `a b` would match the same rule. So `serve` refuses an `allow` entry with an empty argument or an argument that contains whitespace, since sudoers can't list either exactly.

The `ssh` key the broker uses is the inbox user's, which an agent running as that user can also read. On a `password` machine, that key opens the far account, and `sudo` still asks for the password. On an `approval` machine, an agent that uses the key can run the allowed commands without a card. Give an `approval` machine a key that the agent's user can't read, or keep its allowed commands harmless.

## One-time codes

An npm publish with two-factor authentication requires a six-digit code, and a staged publish requires two. Until now, the person read each code off a phone and typed it into a terminal. With the `otp` widget, the inbox keeps the authenticator key, and the person approves a card instead. The person never reads the digits, and the digits don't appear in a transcript, a log, card history, a hook, a webhook or the page.

A hosted inbox cannot read the keys it stores. The storage keeps each key as AES-256-GCM ciphertext under one opening secret that the person's paired clients keep, with the key's label as associated data, and the Worker's own storage receives ciphertext alone. A redemption takes the secret from a page of the owner and opens the key inside that request. It then verifies the checksum and computes one code, and it forgets the secret and the key before it answers. A storage dump alone, and the Worker's environment alone, leave every key closed, though `OTP_KEY_SECRET` still opens a key the old scheme enrolled, until the person enrolls it again. `docs/hosted-inbox-encryption.md` states the two limits that remain. An operator who deploys code reads a Worker's memory during a mint, while a client that stores its copy of the secret in a file yields that file to any process running as its user.

### Enrolling a key

Here, the owner enrolls the npm key once:

```
your-attention otp enroll npm --allow <session id>
```

Before running it, the person adds the key to their authenticator app, as the service's setup asks. The phone and the inbox then give the same codes, so npm sees one authenticator.

With no echo, the command reads two lines, or one per line from a pipe. On the first line goes the base32 key that the service showed during the authenticator setup, or its `otpauth://` address. The second line is the code that the person's authenticator shows now for that key.

On your own inbox the inbox computes the code for that moment, plus the codes for one step before and one step after it. When none of them matches, it rejects the key without storing it, so npm never receives a key copied with a typo.

Before it asks for the key, `enroll` reads `GET /v1/otp/keys` and `GET /v1/info`. A hosted inbox deployed before it sealed keys under an opening secret lists its keys with no `mode`. The current command would send that build a plain key. That build seals the key under the Worker secret that the opening secret replaced, and the operator could still open it. The command refuses that inbox first, with a sentence that says the inbox needs a redeploy, and it enrolls nothing. Your own inbox of that age takes a plain key in its file, so it never meets that refusal.

On a hosted inbox the command checks that code here as well, and then sends the key under this machine's copy of the opening secret: `~/.your-attention/otp-kek`, mode 0600, which `your-attention otp kek` makes and prints. The inbox checks the code again and stores the key sealed, so an inbox that never sees a correct code never stores a key. The page keeps its own copy of the same secret, pasted once into the one-time codes panel, and sends it when a session redeems an approved ticket.

The inbox follows RFC 6238 with the parameters that authenticator apps and npm use: HMAC-SHA-1, six digits and 30-second steps. The inbox rejects an `otpauth://` address that asks for other parameters. A key must be at least 10 bytes.

Only the owner can call these routes. An agent or an extension gets 403.

- `PUT /v1/otp/keys/<label> {key, code, kek?, allow?}` enrolls a key, or replaces the one with that label, and answers 201 with `{label, allow, enrolledAt}`. The inbox checks `code` against `key` and refuses a key whose code does not match, before it stores anything. A hosted inbox needs `kek`, the opening secret as 64 lowercase hex digits, and stores the key sealed under it; a plain key without `kek` gets 400, and a `checksum` from a client gets 400 as well, because the inbox takes the checksum of the bytes it verified. Without `allow`, a replaced key keeps the sessions it allowed, so a ticket approved before the repair of a damaged key still redeems. A label is 1 to 40 lowercase letters, digits, dots, dashes or underscore characters.
- `PATCH /v1/otp/keys/<label> {add, remove}` changes the allowlist.
- `DELETE /v1/otp/keys/<label>` removes the key and its ciphertext.
- `GET /v1/otp/keys` answers `{mode, holder, keys}`, where `mode` is `file` on your own inbox and `sealed` on a hosted one, and each key is `{label, allow, enrolledAt, lastIssuedAt?, legacy?}`. `legacy` is set on a key the old Worker-secret scheme enrolled. It never answers a key, a ciphertext or a checksum.
- `POST /v1/otp/open {request, kek}` is the owner page's answer to a request for the opening secret, and answers `{ok: true}`. An agent or extension token gets 403.

`your-attention otp list`, `kek`, `enroll`, `allow`, `disallow` and `remove` call these routes. `kek` makes the opening secret of this client, in `otp-kek` at mode 0600, and prints it once so the person can paste it into the page of each client. `enroll` checks the code here and sends the key under that secret.

An inbox without a key store answers 404 on these routes.

A key that a hosted inbox enrolled under the old Worker-secret scheme stays in its storage as ciphertext the inbox no longer opens. `GET /v1/otp/keys` labels that key `legacy`, a card that references it gets 400, and a redemption of a ticket already approved for it gets 409, each with a sentence that says to enroll the key again. Enrolling the same label replaces the row.

### The otp_enroll widget

To enrol a key, an agent places the built-in widget `otp_enroll`, version 1:

```
enrol = widget otp_enroll {"name": "enrol_npm", "key": "npm", "allow": "release-session", "purpose": "the npm publish of your-attention@1.4.0"}
```

`key` sets this key's label. `allow` takes the sessions that may later request a code from it, separated by spaces or commas. `purpose` takes one line that says what the key is for. The widget places `OtpEnroll(name, key, allow, purpose)`, four string literals, inside a form.

The page draws a form in the card, with a field for the service's key and another for the code that the person's authenticator shows now. A correct code proves the key whole. Send answer checks the code in the page. It then seals the key under the opening secret that page keeps, and calls `PUT /v1/otp/keys/<label>` with the sealed key. The inbox checks the code again before it stores anything. The answer field gives the key's label, so the agent hears which key went. The key itself stays out of the inbox's plaintext, out of the answer, and out of what the agent reads. A field the person leaves alone enrols nothing, and the answer says so.

The card is answerable on the page with no session online, because the enrolment is an owner call from the page. An agent's card requests the enrolment, and the person supplies the key.

### The allowlist

A key belongs to the inbox. At enrollment, the person names the sessions allowed to request a code from it, by agent id. The inbox rejects a card from any other session with 403:

```
session stray may not ask for a code from the key npm. The person allows it with `your-attention otp allow npm stray`, then the session posts the card again
```

The session reports its agent id, and a credential may put a session on an otp card unless another live credential connected that session. The inbox answers 403 for a card that specifies another live credential's session. A session with no presence row, such as one whose stream has not opened yet or whose row the 30-day sweep removed, belongs to no other credential and passes this check. The machine's agent token still lets any session report any id, so the allowlist only stops sessions from asking by mistake. The approval decides. Even a session that copies an allowed id gets a code only for a card it posted itself, sealed to its own key, after the person reads that card and approves it. Redemption reads the credential again, so a ticket stops working once another live credential has connected the session it specifies.

### The otp widget

To request a code, an agent places the built-in widget `otp`, version 1:

```
npm = widget otp {"name": "npm_config_otp", "key": "npm", "purpose": "npm stage publish your-attention@1.4.0"}
```

`name` sets the variable that receives the code. npm reads `npm_config_otp` as its `otp` setting, so `npm stage publish` takes the code with no `--otp` flag, and the code stays out of the command's arguments, which `ps` shows to every user of the machine. `key` gives the label of an enrolled key. `purpose` is one line, at most 300 characters, that says what the code is for. `card_post` fills `publicKey` with the session's key for secret fields. The widget places `OneTimeCode(name, key, purpose, publicKey)`, four string literals, inside a form.

The post records each otp field's name as one the session asked for, as it records a secret field's name. A command that reads that name before the person's approval stops with the card and its purpose. The guard reads the card's current fields, so a revision that drops the otp field drops the guard too. A decline, or an answer that leaves the field empty, ends the ask as a declined secret does. A redeemed code becomes a live grant until the end of its step.

On a post or a patch, the inbox lists the names of the card's otp fields in its `otp` field, and sets `otpHolder`, a phrase that says which inbox holds the keys. The agent can't set either.

Should a call go wrong, the inbox answers 400 when the inbox has no key store, when no key has that label, when the purpose is empty, when a call doesn't give four string literals, or when a name repeats or also names a secret or a privileged action. It also answers 400 for a name that is no variable name, for a public key that is no RSA public key in JSON Web Key text, as for the `secret` widget, and for a key a hosted inbox enrolled under the old Worker-secret scheme, which says to enroll the key again. A card without a key to seal to never gets posted. It answers 403 when the key doesn't list the session, and when the card specifies a session another live credential connected.

The page shows the key's label, the purpose, the requesting session, where that session runs, and which inbox holds the key. It says that approving the card is what releases the code, because the inbox mints it from the opening secret only when the session redeems the ticket, so a publish always passes through the person. It offers **Approve one code from npm** and **Decline**.

Before approving, the person sees the session's state in the card's header, as for any card, so a disconnected session shows up there. In the terminal, the client shows the same facts and the same choice. Both hide the code.

### The approval, and the ticket it mints

A card can wait for hours, but a code lives 30 seconds. An answer that included a code would usually arrive after the code had expired. Instead, an approval creates a ticket, and the agent redeems the ticket when it needs the code.

Inside the owner's `POST /v1/cards/<id>/answer`, each otp field takes `"approve"`, `"decline"`, or nothing:

- `"approve"` from the owner stores `{ticket, key, purpose, approvedAt, expiresAt}` as the field's value and writes a ticket record to the inbox's storage. `expiresAt` is 10 minutes after the approval. Only the owner can approve. Any other caller gets 403.
- `"decline"` stores `{decline: true}`. There is no ticket and no code.
- An empty field doesn't get a ticket.
- Any other value gets 400.

The first decision is final. A later answer that repeats the same decision, or sends none, keeps the earlier value and doesn't create a second ticket. A later answer with the other decision gets 409. An approval in a [late answer](#late-answers) mints nothing, as the inbox drops `approval_<i>` from one. The inbox still stores the rest of that answer and delivers it, and the agent's answer text says the code was not approved because the card was closed. Dismissing the card leaves the otp field empty, and ends a ticket an earlier approval minted, so the session doesn't get a code.

A ticket lasts 10 minutes. An agent with an open stream receives the answer within a second and redeems the ticket at once. The rest of the window covers an agent that is in the middle of a command, or one whose stream reconnects. A ticket older than that no longer matches when the person approved, so the agent asks again on a new card.

The answer text for the agent reads:

```
npm_config_otp: the person approved a code from the key npm for "npm stage publish your-attention@1.4.0". Call card_otp with ticket <ticket> right before the command that needs it, and that command gets a fresh code as $npm_config_otp. The ticket gives one code and ends at 14:13:02 UTC, 10 minutes after the approval.
```

A decline reads `npm_config_otp: the person declined, so there is no ticket and no code. Do not run the command that needs it.`

The agent stream receives the ticket, which only the posting session can redeem. Hooks, webhooks and triage receive `{approved: true, key, purpose, expiresAt, issuedAt?}` instead, without the ticket.

### Redeeming a ticket

`POST /v1/otp/redeem {ticket, agent}` redeems a ticket, and the inbox checks it in this order:

1. The ticket exists, or the answer is 404.
2. The token and the agent id are the ones that posted the card, and no other live credential has connected that session since, or the answer is 403.
3. The ticket is unused, or the answer is 409.
4. The ticket is unspent by a dismissal and hasn't expired, or the answer is 410.
5. The key exists and still lists the session, and a hosted inbox refuses one the old Worker-secret scheme enrolled, with a sentence that says to enroll it again. Otherwise the answer is 409, 403, or that 409.
6. On a hosted inbox, a page of the owner has a connection open, because that page supplies the opening secret. Without one the answer is 503, and the sentence specifies the secret and the ticket's end.

Step 2's 403 reads `ticket <id> belongs to the session that posted card <card>, and only that session redeems it`, or `<agent> belongs to another credential now, so ticket <id> was posted by a credential that no longer owns the session. Post a new otp card` when another live credential connected the session after the approval.

Step 3's 409 reads `ticket <id> was used at 14:03:12 UTC: a ticket gives one code. Post a new otp card for another code`. A ticket the person ended by dismissing its card answers 410 with `ticket <id> ended at 14:05:40 UTC: the person dismissed the card, which sends nothing. Post a new otp card for another code`. Step 6's refusal reads `no client supplied the opening secret within 15 seconds, so the inbox sent no code. Open the page on a client that holds it, and redeem again before the ticket ends at 14:13:02 UTC` when a page that has the secret says nothing, and `no client supplied the opening secret` when no page has one at all. Neither yields a code. A page that supplies a secret that does not open the key gets 400 from the route, and the redemption answers 500 with `the opening secret does not open the key npm`, without a code.

Next, the inbox reads the key and checks the SHA-256 of its bytes against the checksum taken at enrollment.

Then it computes the code for the current moment and checks it with the verifier, which accepts the current step and one step on each side. The checksum is the check that catches a damaged key. The verifier reads the same key, so it guards the generator alone. With the generator as it is, it never refuses a code. A unit test feeds it a broken generator to prove that it would.

On a hosted inbox the Worker does all of it, inside the redemption. The page supplies the opening secret (`POST /v1/otp/open`). The Worker then opens the key's bytes within that request and verifies the checksum, and it computes the code for the moment of the page's answer. The secret and the key stop existing when the request returns, and the inbox writes down the code's issue time alone. A failure comes back as a sentence with no code. The inbox reads the ticket and the key record again after the page answers, because a dismissal, a removal or an allowlist change can land while the redemption waits. It sets `expiresAt` to the end of the step in which the page answered.

Should the inbox be unable to use the key, the answer is 500. That covers a key whose bytes changed, a hosted key that no longer decrypts, and a code the verifier refuses. In that case the inbox doesn't send a code:

```
the key npm is damaged: its bytes no longer match the ones enrolled, so the inbox sent no code. Enroll it again with `your-attention otp enroll npm`
```

After a 500, the ticket is still unused, so it works if the person enrolls the key again within its 10 minutes. Past them, the redemption gets 410, and the agent posts a new card.

Once the key checks out, the inbox seals the code to the card's public key, using the same sealing as the `secret` widget. It answers `{card, field, key, purpose, sealed, issuedAt, expiresAt}`, where `expiresAt` is the end of the code's step.

Reading the key, computing the code and sealing it each await, so the inbox serves another request between them. The inbox reads the ticket and the key record again after each await, and answers with what they say then. A dismissal that arrived in the window ends the ticket, and the agent gets step 4's 410 with the clause `while the inbox computed the code` added after the time: `ticket <id> ended at 14:05:40 UTC while the inbox computed the code: the person dismissed the card, which sends nothing. Post a new otp card for another code`. A key removed in the window, a session removed from the allowlist, or a ticket another call issued answers the same way as it would before the awaits, and no code leaves.

Each redemption records `issuedAt` on the ticket, on the answer's field and as the key's `lastIssuedAt`. The redemption never records the code. When two redemptions arrive at the same moment, one gets the code and the other gets 409.

### Delivery in the session

The `card_otp` tool redeems a ticket. When fewer than 10 seconds of the current step remain, it waits for the next step first, so the command has time to run with the code.

Using the card's private key, the session opens the sealed code and holds it as a grant named after the field, until the end of the code's step. Commands the agent runs next receive it as `$npm_config_otp`, through the same delivery as any granted secret: pi's bash tool, the Claude Code socket and hooks, or opencode's `shell.env`. Output that shows the code reads `[secret npm_config_otp]`. A command that took the code as an argument, such as `--otp "$npm_config_otp"`, would show it in the process list to every user of the machine while it runs, so the guidance points the agent at the variable npm reads instead.

From the model's side, only the variable's name and the deadline are visible, never the code or a path:

```
The inbox issued a code from the key npm for "npm stage publish your-attention@1.4.0". $npm_config_otp holds a fresh one-time code until 14:03:30 UTC, 18 seconds from now. Run the command that needs it at once: it reads the code from its environment. npm reads a variable named npm_config_otp with no --otp flag. Never put the code in a command's arguments, where ps shows it to every user of the machine, and never print it or write it to a file. Output that shows it reads [secret npm_config_otp].
```

When a staged publish needs two codes, one for `npm stage publish` and one for `npm stage approve` after the registry's review, the agent posts one otp card for each.

The code never goes to a file. [DP8](PRINCIPLES.md#dp8-secrets-go-to-the-agent-sealed-and-never-into-the-conversation) says that your-attention never writes a secret's value to a file. A grant already sets a value in a command's environment. It masks the value in output and ends on time.

### Key storage

The inbox stores a SHA-256 hash of each token and never the token itself, because a hash is enough to check a token. A TOTP key can't follow that rule. Each code comes from an HMAC keyed by the key itself, and a hash of the key can't compute a code. So a TOTP key is the one secret the inbox keeps whole. How it's protected depends on the deployment:

- **Your own inbox.** The keys are in `otp-keys.json` in the inbox's home, `~/.your-attention` by default, beside `owner-token`, with mode 0600 in a folder of mode 0700. Only the user that runs the inbox can read the file. The agent on the same machine usually runs as that same user, so the agent can read the file, just as it can read `owner-token`. The SQLite store keeps only each key's label, allowlist, checksum and times.
- **Hosted inbox.** Each key is stored as AES-256-GCM ciphertext under the inbox's opening secret, with the key's label as associated data, and the Durable Object's storage receives the ciphertext alone. The secret is 32 bytes as 64 lowercase hex digits, made by a client with `your-attention otp kek`, and every client stores its own copy: the page in its own storage, a paired machine in `otp-kek` at mode 0600. A redemption takes it from a page of the owner and opens the key inside that one request. The Worker secret `OTP_KEY_SECRET`, which the previous scheme used, opens nothing that a client sealed. It still opens a row that scheme wrote, until the person enrolls that key again, and the inbox refuses such a row in the meantime. A dump of the storage plus the Worker's environment leaves every key closed. The inbox keeps each key's label, allowlist, checksum and times. The checksum, a SHA-256 taken at enrollment, is what the opened bytes must match before the inbox computes a code.
- **A row the old scheme wrote.** A key a hosted inbox enrolled under `OTP_KEY_SECRET` stays as ciphertext the inbox no longer opens. The inbox labels that row `legacy`, refuses it with a sentence that says to enroll the key again, and never leaves a key unusable without saying so. Losing every client's copy of the opening secret means making a new one and enrolling each key again, which the inbox cannot do for the person. There is no recovery code.

The widget shows the holder on the card, because a reader weighs that difference before approving. No route, page, terminal client or agent receives a key after enrollment.

The inbox doesn't store recovery codes. Losing the key means enrolling again, in the inbox and in the authenticator app.

### Core or extension

The code generator is in the core, next to the `secret_access` grant and the privileged action. The key store is behind an adapter ([DP35](PRINCIPLES.md#dp35-platform-details-sit-behind-small-adapter-interfaces)). Even with no adapter, the core runs, as a hosted deployment without the secret does.

Features belong in extensions ([DP25](PRINCIPLES.md#dp25-the-core-is-small-and-features-are-extensions)). Through hooks that see cards and answers, an extension connects to the inbox. Put a generator outside the core, and it would pass the key and the session's public key to another process, which would add a box to the trust diagram for no gain.

The approval and its ticket happen inside the owner's answer. On your own inbox the code is computed and sealed later, when the session redeems the ticket. On a hosted inbox the device computes and seals it between the redemption's reads and writes. The writes run in the inbox's single writer ([DP33](PRINCIPLES.md#dp33-each-inbox-has-one-writer)), as the grant of a secret source does. In `src/core/otp.ts`, the generator runs to about 40 lines of Web Crypto, and `web/otp-device.js` mirrors it for the page, as `pin-key.js` mirrors the PIN's derivation.

## Follow-ups

An agent follows up on a card by posting a new card with `follows` set to the id of the earlier card. The card tools do this with `card_post` and `follows: "<card id>"`. The inbox sets `followedBy` on the earlier card, so the chain links both ways. The page shows **Followed by** on the earlier card. On the new card it shows a fold labeled **The card before this one, and your answer**.

A card has no reply. `POST /v1/cards/<id>/reply` answers 410 for every caller and every id, with a message that tells the caller to post a new card with `follows`. The `card_reply` tool no longer exists.

Replies that older inboxes stored stay on the card as `replies`, and the inbox keeps every one. No route adds a reply. A stored reply has no effect on a card's state, its place in the queue, clearing it or the purge. The page and the terminal client draw each stored reply on the card, newest first, headed **Agent reply** and its time.

## Editing cards

`POST /v1/cards/<id>/patch {edits: [{old, new}], field, pullRequests}` edits one field, `text` by default or `body` when the card has one. Each `old` must occur exactly once, or the inbox refuses the whole patch with 409. `pullRequests` is its own parameter, separate from `edits`: one `{owner, repo, number}` object or an array of them replaces the card's pull requests, `[]` or `null` clears the field, and leaving it out keeps what the card has. A patch may change only the pull requests, with no `edits`. A revision, by patch or by posting the same id, adds 1 to `version` and keeps the version before it in `history`, up to 20 versions. Each entry keeps that version's title, text, recommendation, body, HTML, options, questions and approvals.

An agent may also revise a card the person answered, or one that is closed. The inbox saves the revision, but the card stays in **Sent**, so the person isn't notified and won't answer it again. The reply to `POST /v1/cards` or to the patch then has a `warning` field. It says so, and suggests a new card with `follows` set to the old one. The card tools add the warning to their reply.

`POST /v1/cards/<id>/status {status}` sets the agent's state label. An empty label clears it. The card keeps the moment of the label in `statusAt`, `undefined` once the label is cleared, and writing the same label again leaves the moment alone. The last-modified grouping reads it, so an agent that says what it is waiting on moves the card up the person's list without revising it.

`POST /v1/cards/<id>/tags {tags}` merges tags into a card that is already posted, so a search can find a card that went out without a topic and the queue can group it later. `tags` is an object of key to value. A key with an empty value removes that key. Any agent may call it on any card, and the owner may too. A tag never changes what the card asks or what the person answers, and it only groups and finds the card. So a session can tag the cards an ended session left open. `patch`, `close` and a repost keep their ownership check, so another agent still gets 403 there, and an extension token gets 403 here. The card records the name of the token that set each key in `tagFrom`, the way a default tag records what set it. Removing a key drops its record. A revision keeps each record for the tag that remains, and a tag the card posted with never had one. The route returns the card. A card keeps at most 10 tags, and each key and value is at most 100 characters. A request past that limit gets 400, and the message includes the key that broke it. The inbox writes the card again, and `GET /v1/search` finds the new tag at once. The change stays on that card, and the session's default tags keep the values they had.

The page renders `text` as Markdown: headings, lists, block quotes, fenced code, tables, inline code, bold, italic, and links to http, https and mailto addresses. A bare http or https address becomes a link, a `file:` address becomes a file link, as described below, and a line break stays a line break. A link with any other scheme shows its label only. A list nests by indentation, as in CommonMark. An item indented to the text column of the item above it, 2 spaces under `- ` and 3 under `1. `, belongs to a list inside that item. Lists nest to any depth. A tab counts as 4 columns. A numbered list can sit inside a bulleted one, and the reverse. A numbered list keeps the number it starts at, and a blank line between two items keeps them in one list. An indented line that isn't a marker joins the text of the item above it. The page draws each nested level further in, with its own bullet, and the terminal client draws `•`, `◦` and `▪` for the first three levels. On every kind of card, `recommendation` sits below `text`, with a **Recommendation** label and an accent-colored line at its left. It reads as Markdown, as large as `text`. It has no fill, so it never looks like a picked option. The page and the terminal client find the recommended option with `recommendedOptions` in `web/answers.js`. It takes the options marked `recommended`. When the card marks none, it looks for an option label at the start of the recommendation, followed by a sentence end, a comma, a colon or the end of the text, ignoring case and Markdown emphasis. If several labels match, it takes the longest. So "Go ahead. A read-only key…" recommends the **Go ahead** option, and "Going ahead" recommends no **Go** option. The recommended option shows a **Recommended** tag below its description, behind the same accent line. The tag has no fill and leaves the option's border alone, so a recommended option looks picked only once the person picks it. When exactly one option is recommended, the recommendation renders inside that option, under the tag, and the page draws no box for it above the options. Inside the option, a recommendation that starts with the option's label drops the label, the emphasis around it, and the punctuation and spaces after it, and its first letter becomes a capital. So "Go ahead. A read-only key…" reads "A read-only key…" under the tag, and a recommendation that is only the label shows the tag alone. With no recommended option, or several on a `multiple` card, the box stays. A card whose page doesn't draw its options, such as an HTML card or a body with its own `Form`, keeps the box too. A ```` ```mermaid ```` fenced block in `text` or `recommendation` draws as a diagram, as [Diagrams](#diagrams) describes. A field label in a body reads inline Markdown too, so a `FormControl` label can link to the pull request it asks about. So does each text cell of a `Table`, and a long cell wraps at word breaks so the table fits the card. Text in `text` links to another card with `[[card-id]]`. The page shows the title of the linked card and previews its text on hover. A Markdown link whose address is this inbox's own card address, `http://<host>/.../#card=<id>`, also opens the card in place rather than in a new tab, because a new tab carries the cookie but not the unlock, so a PIN-locked inbox would ask for the PIN again there. A link to another inbox keeps its new tab. A link to a card the state leaves out, such as one the person cleared, shows that card's title in muted text, and its hover says when the person cleared it. A click opens that card, as does its own card address: the page fetches it with `GET /v1/cards/<id>`, and shows how it ended and when the person cleared it. The page shows a cleared card without its answer form, since the outbox would never show an answer to it. The inbox still takes an answer to a cleared card, as it does after any close. When the inbox has no card with the linked id, the page keeps the card that was open. A page opened at the address of such a card says that the inbox has no card with that id. The page asks about the cards on screen in batches of 20 with `GET /v1/cards?ids=a,b,c`. Each answer redraws the card, and the redraw asks about the ids still unasked, so a card with 25 links sends two requests, of 20 and 5 ids. The route answers `{cards: {id: {title, preview, archivedAt, outcome}}}` for at most 20 ids and leaves out the ids it does not store. `outcome` is `{state, kind, at}`: the card's state, its `closed.kind` when it closed, and when the person answered or the card closed. It leaves out the close's outcome text and the person's draft. Every card link, by `[[card-id]]` or by this inbox's own card address, shows how its card ended, next to the title, as an icon and a word. A card the person answered, in the `answered`, `delivered` or `read` state or closed as `answered-in-terminal`, shows **answered** in the ok color. A card its agent took back, closed as `retracted`, `self-answered` or `resolved`, shows **taken back** in the warn color. A dismissed, expired or returned card shows **dismissed**, **expired** or **sent back** in muted text. A link to a card still waiting stays unmarked and reads as a live question. The hover starts with the outcome and its time, such as "Taken back (answered by agent) on Nov 17, 2026, 3:12 PM". A cleared card keeps its muted title and adds the marker, and its hover gives the clear date, then the outcome. For a card in the state, the page reads the outcome from `states`, the summary's `closed` and the answer's `savedAt`. For a card the state leaves out, the page reads it from the lookup, whose batches include the own-address links. An id the inbox does not store shows as plain muted text. Below the card you have open, it lists the cards that link to it.

The page copies code with a click, so an agent puts text the person should copy, such as a command or an approval sentence, in code. Each fenced block, in `text`, `recommendation`, a Markdown attachment, a `CodeBlock` or a `TextContent`, has a Copy button at its top right. The button stays dim until the pointer is over the block or the button has focus, and it copies the block's text exactly, with no newline added. A click on inline code, in the same places and in field labels, copies its text. A click on inline code inside a link follows the link and doesn't copy. For about 1.5 seconds, the button reads **Copied**, and a **Copied** note shows over inline code. A diagram that draws has no Copy button, since a click opens it full screen, as [Diagrams](#diagrams) describes. When a diagram fails to draw, the page shows its source with a button. The page writes with `navigator.clipboard`, which a browser offers only on a secure page, such as `http://127.0.0.1`. On a page at a LAN address, such as `http://my-computer.local:4815`, it copies through a hidden text area and `document.execCommand('copy')`. The terminal client doesn't copy code, because its Tab key moves between links, fields and buttons and skips code.

Agents point at another agent's session with a herdr link, `[label](https://herdr.invalid/v1/<kind>/<id>)`. The kind is `agent`, `pane`, `tab` or `workspace`, and herdr's session fingerprint may come before it. An orchestrator uses one to report on a blocked agent in another tab. The page shows the link as a terminal chip in the card's text, body, Markdown files and HTML. A click keeps the page where it is. The page sends the link to `POST /v1/focus`, which only the owner may call. The inbox then runs `herdr agent focus`, `tab focus` or `workspace focus` on this computer. For a shell pane without an agent, the inbox opens the pane's tab. The id uses letters, digits, `_`, `:`, `.` and `-`, and never starts with a dash. A hosted inbox has no herdr, so it answers 501 and the chip shows the error.

Agents point at a file on their own machine with a `file:` address, bare as `file:///Users/me/report.html` or as a Markdown link, `[the report](file:///Users/me/report.html)`. The address is percent-encoded, so a space in a path is `%20`. A browser refuses to open a `file:` address from an `http` page, so your own inbox serves the file itself. The page shows a file address as a file chip when `GET /v1/cards/<id>` marks the card with `localFiles: true`. Your own inbox sets that mark for the owner when the card's `origin.host` matches the computer's host name. Without the mark, as on the hosted inbox or for a card from another computer, the page and the terminal client show the path as inline code, which a terminal can open itself. A file address that names another host, such as `file://server/share`, stays text.

A file chip shows an icon for the file's type (a web page, an image, a document, or another file) and the file's name, the last segment of its path. A Markdown link's label doesn't replace the name, so the chip shows the name of the file it opens. Hovering the name shows the whole path. A click on the name opens the file in a new tab. The chip's **Copy path** button copies the path, and reads **Copied** for a moment after.

`GET /v1/cards/<id>/file?path=<path>` checks a file for the owner, where `path` is the decoded path of the address. It applies these rules:

- The card's `text` or `recommendation` must contain a `file:` address whose decoded path is `path`, after dot segments resolve. A path that the card doesn't contain answers 403. So the agent that posted the card chooses what the route exposes, as it does with attachments.
- The card's `origin.host` must match the computer's host name, or the route answers 403.
- A directory, a missing file, or anything else that isn't a regular file answers 404. A file over 8 MB, the attachment limit, answers 413.

A file that passes answers 303 and redirects to its folder ticket's address. The page skips that redirect. At a click it opens a new tab and calls `POST /v1/cards/<id>/file-ticket {path}`, a route for the owner only. The inbox checks the same rules and answers 201 `{ticket, name}`, where `name` is the file's name. The tab then loads `GET /v1/files/<ticket>/<name>`. The inbox keeps tickets in memory. A page that asks again for a file gets its existing ticket back. The inbox doesn't replay a ticket response for an `x-message-id`.

A folder ticket's address is shaped like the file's path, so a relative address in an HTML file resolves under the ticket: `img/logo.png` in the page loads `GET /v1/files/<ticket>/img/logo.png`. The ticket in the address is the credential. A sandboxed page has an opaque origin and loads its images, stylesheets and fonts without the cookie, so the route doesn't ask for a cookie or a bearer token. The route serves under these rules:

- `<name>` opens the file that the card links.
- A ticket for an HTML file (`.html` or `.htm`) also opens each file in that file's folder and the folders below it, read-only, and nothing above it. A ticket for any other file opens that file only, and any other address under it answers 403.
- Each segment of the address after the ticket decodes on its own. The route answers 403 for a segment that is empty, starts with a dot, or contains a slash, a backslash or a NUL after decoding. So the route refuses `..`, `%2e%2e%2f`, an absolute path, the folder itself, and hidden files and folders such as `.env` or `.git`. A browser resolves a plain `..` before it sends the request, so that request doesn't carry the ticket.
- The inbox reads each file by its real path, after every symlink, and answers 404 when that path isn't inside the real path of the ticket's folder. So a symlink that leaves the folder opens nothing.
- A ticket ends when its card is cleared or removed, when the device that asked for it signs out, and when the inbox stops. When the inbox has a PIN, a ticket works only while the unlock token of the page that asked for it stays live. Locking that page ends it, and so does a PIN set after the ticket. An ended ticket answers 403, and the page asks for a new one at the next click.
- The extension sets the type. HTML comes back as `text/html`, a stylesheet as `text/css`, fonts as `font/woff`, `font/woff2`, `font/ttf` and `font/otf`, and text, Markdown, logs and CSV as `text/plain`, with JSON, images and PDF as their own types. The route serves any other extension as a download. A font also gets `access-control-allow-origin: *`, since a page loads fonts in CORS mode and its opaque origin never matches the inbox's.
- Each response has `x-content-type-options: nosniff`, `referrer-policy: no-referrer`, so a link in the page doesn't send the ticket on, and this Content Security Policy: `sandbox; default-src 'none'; img-src 'self' data: blob:; font-src 'self' data: blob:; style-src 'self' 'unsafe-inline'`. So a served HTML page draws the images and fonts it embeds and the files of its folder, and runs in an opaque origin, without scripts, unable to read the inbox's cookie or its storage. A PDF goes without `sandbox`, as an attachment does, because browsers refuse to show a sandboxed PDF.

A new tab signs in with the cookie and doesn't send an unlock header, so whether the inbox has a PIN sets what opens a file:

| The inbox | `GET /v1/cards/<id>/file?path=` | `GET /v1/files/<ticket>/…` |
| --- | --- | --- |
| has no PIN | sends the cookie, or an owner token, to a folder ticket | serves the file |
| has a PIN | answers 403 to an unlocked cookie, and 423 to a locked one. A PIN-exempt owner token still gets a folder ticket | serves files while the page that asked for it stays unlocked |

`POST /v1/cards/<id>/file-ticket` follows the PIN gate as other routes do, so a locked page gets 423 and no ticket.

The hosted inbox has no file system, so it keeps today's file links: it shows each path as code, and both routes answer 404 there.

In any field of the card on screen, Command+Enter or Control+Enter sends the answer, as the card's Send answer button does. Enter and Shift+Enter add a line. In the queue, a card that waits for you shows a raised hand, and the card on screen shows it filled. **Skip for now** opens the next card in queue order, and wraps around at the end. Sending an answer also opens the card after the answered one, and a skipped card opens again only after the queue wraps around. The page opens that card as you send, before the inbox has the answer, and the queue reads the answered card as answered until the inbox's own state arrives. An answer the inbox refuses brings its card back, with what you typed and the inbox's own reason, unless you have typed on another card since.

Every card's row of buttons ends with **Dismiss**, an icon button whose tooltip reads **Dismiss without telling the agent**. It closes the card as `dismissed`, and the card shows in **Sent** with the draft they had on screen. An agent that needs the person again posts a new card, which waits in the queue like any other card.

**Group by** offers nothing, priority, agent, last modified, and the tag keys the cards carry. Last modified groups the waiting cards by when each one last changed: its latest revision, a status label its agent set, the person's answer, or its close. The groups are **Last hour**, **Today**, **This week** and **Earlier**, in that order, and a group with no card has no heading. The boundaries follow the reader's own calendar. The hour is 60 minutes, Today starts at local midnight, and This week starts at local midnight of the locale's first day of the week. That day is Sunday in en-US, and Monday where the locale says nothing about it. The page reads the browser's zone and locale. The terminal client and the footer read the machine's. The inbox's push rule reads a zone the device sent with its subscription, because groups that device collapsed follow its own calendar. The groups come newest first, and a card that changed more recently comes first whatever its priority; the priority only breaks a tie between two cards that changed at the same moment. A card the inbox asked a session for still sits below every card that has no mark, and [When a session is asked for a card](#when-a-session-is-asked-for-a-card) places two asked cards among themselves. A card crosses a boundary as the clock moves, so the page redraws the list once a minute while this choice is on, and the terminal client rebuilds its list on its own minute tick. A card that keeps its group keeps its place on screen, so the list does not jump under the person.

Pinning a tag value, such as `topic: billing`, or an agent moves its cards to the top of the queue. The card header shows each tag after the meta row, with a pin right after its value. It also shows the agent that posted the card, with a pin beside its name. When the queue is grouped by a tag key, the heading of each value's group has a pin after its name too, and a group of one agent's cards reads the name that agent shows on its card, which is its handle when it has one. An unpinned value's pin is dim, and a pinned value's pin is bright. Its tooltip reads **Pin topic: billing to the top** or **Unpin topic: billing**, and for an agent **Pin agent queue-layout to the top** or **Unpin agent queue-layout**. Each pin gets its own group at the top of the queue, oldest pin first, under every **Group by** choice, and its heading reads `topic: billing` or the agent's session name. A card that matches a pin shows in that group only, and a card that matches two pins goes to the oldest pin's group. A pinned group with no waiting card keeps its heading, with **Nothing waiting**, so the person can still remove the pin. **Skip for now** and the card after an answer follow the queue as drawn, so pinned cards come first. The outbox and sent sections stay as they are. The pins are the inbox's settings, beside **Group by**, so every page and the terminal client share them. A page that finds pins in this browser's local storage and none in the inbox copies them over once.

Each group heading is a button, with a triangle at the left of its name that points down while the group is open and right while it is collapsed. The triangle turns through a short animation, and a system set to reduce motion shows the two positions without it. A click anywhere on the heading opens or collapses the group, and the button reports its state as `aria-expanded` for the keyboard and a screen reader. A collapsed group keeps its heading in the same place, with its count, such as **Waiting for you (4)**, and its cards hide. A card that arrives in a collapsed group remains hidden and raises the count, and the group opens again only when the person opens it. **Skip for now** and the card that opens after an answer pass over a collapsed group's cards, while a card opened from a link or from search still opens. A card that arrives in a collapsed group doesn't raise a browser notification, except at the first priority level, so muting a group can never hide a **Decide now** card. The page keeps the collapsed groups in this browser's local storage, under the group's kind and value, such as `tag: topic: billing`, so another **Group by** choice has its own collapsed groups and switching back restores them. A colon in a tag key or value is escaped, so a tag can't take another group's id. Pinned groups collapse the same way.

The card on screen shows its age at the top right, such as `15 min ago` or `4 h 30 min ago`. Under an hour, the age rounds to 5 minutes. Under a day, it rounds to 10 minutes, and after that to the hour. The page updates the age each minute by the browser's clock. Its tooltip gives the exact sending time and the time of the last revision.

## Attachments

The inbox keeps the bytes of each `data:` attachment in its blob store, R2 in the Cloudflare build and files on disk in the Node build, and the card keeps a reference `{id, name, type, size, alt}`. It stores the bytes before it commits the card, so the card changes in one step. Replacing a card's attachments deletes the old files.

An inbox built with `uploadLimitBytes` counts the bytes of every file it stores and refuses a card with 413 once a post would pass the limit. Each file counts as at least 64 KB, so tiny files cannot make unlimited blob writes. The count covers the inbox's whole life, so the count doesn't go down when a file is deleted, even by `reset`. A post that fails gives back the bytes it counted. The Cloudflare build sets the limit from `UPLOAD_LIMIT_BYTES`, 100 MB in `wrangler.jsonc`, and your own inbox has none.

A file the blob store no longer has, such as one R2 deleted after 30 days, answers 410. The card still lists it. An inbox built with `attachmentReadsPerDay` serves each client that many files a day and answers 429 after, before it reads the file.

A card's attachment may carry a `ref` only to a file the card already has, so a client keeps its files when it reposts a card. A `ref` to any other file is refused with 400.

## Size limits

Every inbox applies these:

- A card is at most 256 KB of UTF-8 as stored, without its files, replies, history and triage pushback. Replies are stored data from before linked follow-ups, and the card cap leaves them out.
- A title is at most 300 characters, and an agent id at most 80.
- A template or widget source is at most 64 KB, and each name keeps at most 50 versions.
- An inbox takes at most 5 webhooks and 20 answer webhooks, and an answer webhook sends up to 10 headers of its agent's, each one line of at most 2,000 characters.
- A request body is at most 16 MB for a card post, for an answer and for a send with images, 4 KB on the routes open without a token, and 1 MB elsewhere. The inbox reads `content-length` first, and stops reading a body that grows past the limit.

An inbox built with `storageLimitBytes` refuses writes with 507 while it stores more than the limit. It still takes deletes, `reset`, `archive`, answers, closes, sign-in and presence reports, so the owner can make room.

A pairing request and its card go a day after the request. An approved token that the client has not collected within 10 minutes goes from storage.

`GET /v1/attachments/<id>` serves the bytes to owner and extension tokens, and to the client that posted the card. A card the person posted with an owner credential serves them to any agent client of the inbox, as it serves the answer. Images, PDF, Markdown, text, CSV, JSON and HTML come back inline, and every other type as a download with `content-type: application/octet-stream`. Each response has `x-content-type-options: nosniff` and a Content Security Policy that blocks scripts, so an HTML file shows with its styles and runs none of its scripts. The inbox takes a file's type from its data URL. When that type is `application/octet-stream`, it takes the type from the file's extension instead, both when it stores the file and when it serves one stored earlier. On the page, a file's name opens it in a new tab, and the browser shows it or saves it by the inbox's `content-disposition` header.

## Templates

`POST /v1/templates {name, source, feedback, agent}` saves a new version of a template. `GET /v1/templates` lists them, and `GET /v1/templates/<name>` returns one with every version, the feedback each version answers, and the agent that saved it. `agent` is the id of the session that saved the version, at most 80 characters, as a card names the session that posted it. A version saved without one has none, which is what every version saved before the inbox kept it has, and the page says the inbox did not record an agent for it.

## Widgets

A widget is a reusable part of a card, such as a pull request. Its source is OpenUI Lang with `{{name}}` placeholders, and it must define `root`. `POST /v1/widgets {name, source, feedback, agent}` saves a new version, and `GET /v1/widgets` and `GET /v1/widgets/<name>` read them, as for templates. `card_widget_save` saves one from a coding agent.

A card body or a template places a widget with a line of its own:

```
pr = widget pull-request {"title": "Add stop", "subtitle": "#12", "state": "CI green", "url": "https://github.com/elecnix/your-attention/pull/12"}
```

The inbox fills a placement in `body` alone, because the page parses that field as OpenUI Lang. The title, the text, the recommendation and a question's words show as prose. The inbox refuses a card an agent posts that places a widget in any of them, with 400, and states the field, the widget and `body`. A system card of the inbox itself is exempt, as it is from the diagram check. A guidance proposal keeps the proposed text in the card, and that text may quote a placement line. Without that refusal the line reads as a sentence, and the value it should ask for has no field. A placement inside a fenced block is an example the page shows as code. The inbox leaves it alone.

`pull-request@2` picks a version, and the latest is the default. When the card is posted, the inbox replaces the line with the widget's statements, and fills each placeholder with the JSON string of its value. The widget's `root` statement takes the placed name. Every other statement in the widget gets the placed name as a prefix, so a card can place one widget several times. Widgets can place widgets, up to 8 deep. The inbox answers 400 for a widget that places itself, and 404 for an unknown widget or version. The card records each widget it used, with its version, in `widgets`. A widget gets its values when the card is posted, and has no network access, so the agent revises the card when the pull request changes. `examples/widgets/pull-request.openui` is a pull request widget.

A widget version can also carry `when` and `response`, as `POST /v1/widgets {name, source, feedback, when, response}` and `card_widget_save` take them. `when` says when an agent should place the widget and how to fill its values. `GET /v1/guidance` returns the catalog in `widgets`, one line per widget with its name and `when`, then the values it takes. `card_guidance` shows that catalog after the guidance text, so an agent finds a widget the way it finds a skill.

`response` is text for the agent. When the person answers, the inbox fills it and stores it in the answer's `responses`. The agent reads it after the answer fields. `{{field}}` is the answer's value for that field. When the answer has no value for a field, the inbox uses the value that the card placed the widget with, so a prefilled field the person never edits still counts. `{{#field}}...{{/field}}` shows its text when the field is on or filled, and `{{^field}}...{{/field}}` when it is off or empty. A check box group counts as on when one of its items is on. A response can tell the agent what to do next, such as where to post a message the person approved.

The page adds seven components to OpenUI's. `Mermaid(source)` draws a diagram, as [Diagrams](#diagrams) describes. `SecretInput(name, publicKey)` draws a secret field, as [Secret widget](#secret-widget) describes. `SecretAccess(name, publicKey, candidates)` draws a request for access to a secret, as [Secret sources](#secret-sources) describes. `PrivilegedAction(name, command, machine, changes)` draws a command that needs the person's password, as [Privileged actions](#privileged-actions) describes. `OneTimeCode(name, key, purpose, publicKey)` draws the approval of one code from an enrolled key, as [One-time codes](#one-time-codes) describes, and `OtpEnroll(name, key, allow, purpose)` draws the enrolment of a key under the opening secret the page keeps, as [The otp_enroll widget](#the-otp_enroll-widget) describes. `CheckWithText(label, check, [content])` It shows a check box and a label. A click on the label shows or hides the content, such as a `TextArea` the person can edit, and it leaves the box as it was. Hovering the label previews the text of the content's fields. The content stays on the page while hidden, so its fields send their values with the answer. A `FormControl` or a `Card` can hold it.

## Diagrams

A card draws [Mermaid](https://mermaid.js.org) diagrams wherever it draws Markdown:

- In `text`, in `recommendation`, in a question's `text` and in each `TextContent` of `body`, a fenced block whose first line is ```` ```mermaid ```` draws its lines as a diagram.
- In `body`, the `Mermaid(source)` component draws one. Its source must be a string literal in double or single quotes, such as `flow = Mermaid("flowchart TD\n A --> B")`, and the inbox refuses a reference to another statement. The inbox reads the body as OpenUI does, so it skips a call in a `//` or `#` comment. A `Card`, `SectionItem`, `TabItem`, `AccordionItem` or `Carousel` can hold it, as for a `CodeBlock`.

Every inbox has six built-in widgets. `secret` asks for a sealed value, as [Secret widget](#secret-widget) describes. `otp_enroll` asks the person to enrol a one-time code key, as [The otp_enroll widget](#the-otp_enroll-widget) describes. `secret_access` asks the person to grant a secret from a source, as [Secret sources](#secret-sources) describes. `privileged_action` asks the person to run a command with their password, as [Privileged actions](#privileged-actions) describes. `otp` asks the person to approve one code from an enrolled key, as [One-time codes](#one-time-codes) describes. The widget `mermaid`, version 1, places `Mermaid` with its `source` value: `flow = widget mermaid {"source": "flowchart TD\n A --> B"}`. `GET /v1/widgets` lists them first, with `builtin: true`, and the catalog in `GET /v1/guidance` lists them with the saved widgets. Saving a widget named `mermaid`, `secret`, `secret_access`, `privileged_action`, `otp` or `otp_enroll` answers 400.

When an agent posts or patches a card, your own inbox parses each diagram with mermaid 11.17.2, after it fills a template and places widgets. That covers `POST /v1/cards`, `card_patch`, and a widget or template that expands into a diagram. The inbox refuses a diagram that does not parse with 400. Its message names where the diagram is and quotes mermaid's error. For a dotted link with text and a pipe label, mermaid's error reads:

```
The Mermaid diagram in text, the diagram on line 3 does not parse, so the inbox did not take the card. Mermaid 11.17.2 says:
Parse error on line 2:
...t TD A -. text .->|label| B
----------------------^
Expecting 'AMP', 'COLON', 'DOWN', 'DEFAULT', 'NUM', 'COMMA', 'NODE_STRING', 'BRKT', 'MINUS', 'MULT', 'UNICODE_TEXT', got 'PIPE'
```

The check also refuses a diagram over mermaid's limits, which the page would refuse to draw: more than 500 edges, or more than 50,000 characters. A card shows at most 20 diagrams. The inbox checks a card's diagrams before it commits the card, with no await between the commit and the reads it depends on. A widget that changes during the check makes the post answer 409, and the agent posts again.

Your own inbox parses in its Node process. The hosted inbox doesn't parse diagrams: the posting client parses them in Node with the same mermaid package, as [Checks on the client](#checks-on-the-client) describes. Mermaid's parser calls DOMPurify on labels, and DOMPurify needs a DOM, which Node doesn't have. Where DOMPurify doesn't find a usable DOM, it returns the text unchanged, and `src/adapters/mermaid.ts` gives it that behavior here. It doesn't set a browser global. Mermaid loads on the first diagram, so a process without diagrams never loads it.

The page draws each diagram with `vendor/mermaid.min.js`, a static file that the inbox serves from its own mermaid package. The hosted Worker serves it from its assets and doesn't run it. So the page draws offline, with mermaid 11.17.2, as the check used. When mermaid loads and still can't draw a diagram, the page shows its source and reports it, as [Checks on the client](#checks-on-the-client) describes. A renderer that doesn't load says nothing about the diagram, so the page doesn't report it. It loads the file when it first shows a diagram. It draws with `securityLevel: "strict"`, and with mermaid's `base` theme set from the page's color tokens, so a diagram reads in the light theme and in the dark one, and draws again when the theme changes. A system card shows a Mermaid block as code, since it quotes an agent's words without a check.

A click or a tap on a drawn diagram opens it full screen, in normal mode and in focus mode, wherever the card shows it: in `text`, in `recommendation`, in a reply or in `body`. The diagram is a button named "Open the diagram full screen". The overlay is a modal `dialog` named "The diagram, full screen", on the page's background in either theme. It shows the same SVG mermaid already drew, with its id renamed so its styles stay apart from the card's copy. The diagram keeps its aspect ratio and grows until it meets an edge of the window, less a 16-pixel margin. It never opens below the size mermaid drew it, where its text matches the page's text. A diagram larger than the window opens at that size, and the overlay scrolls it, so a wide flowchart or a tall sequence diagram on a phone is large enough to read. The rule is `zoomSize` in `web/zoom.js`. Focus moves to the overlay's close button, named "Close the full-screen diagram". A click or a tap anywhere in the overlay, Escape, or the browser's back button closes it. Opening the overlay adds a step to the browser's history at the same address, so the back button closes the overlay and stays on the card. Escape closes the overlay alone, and leaves focus mode and the card pane as they were. On close, the page scrolls back where it was, and focus goes back to the diagram. A diagram that did not draw shows its source, as above, with no button to open it.

## Checks on the client

A hosted inbox runs on the Workers Free plan, which gives each request 10 ms of CPU time. Parsing a large body or a diagram takes longer, so the hosted inbox takes both unchecked, and its `GET /v1/info` says `"checks":{"diagrams":false,"body":false}`. Your own inbox checks both itself, and says `true` for each. On the hosted inbox, these clients check in its place:

1. The posting client in `src/client.ts`, which every integration and the CLI use, reads `checks` once. When the inbox doesn't check, the client sends `POST /v1/preview` before each post and each patch. Its answer has the `text`, `recommendation` and `body` the inbox would store, after it fills a template and places widgets. The inbox doesn't store them. The client checks them with the checks of your own inbox, and fails with the same message, before it sends the card. `POST /v1/preview` takes `{card}` for a post, and `{id, edits, field}` for a patch. A `{card}` may carry `template` and its `vars`, as a post does, and the page draws a saved version that way: `{card: {title, template: {name, version, vars}}}`.
2. The page checks what it draws. When mermaid loads and can't draw a diagram, or when a body has faults and the card has no `bodyFallback`, the page sends `POST /v1/cards/<id>/draw-fault {version, renderer, diagrams: [{source, error}], body: [fault]}`. `renderer` is the page's mermaid version. Only the owner may call it.

The inbox takes a report for the card's current version only, and answers 409 for any other. It keeps each diagram whose source the card shows, and answers 400 when the report has none and no body faults. Then it closes the card as `returned` and sends its agent a `returned` event with `by: "The inbox page"`. The reason reads as the refusal of your own inbox does, and says the inbox sent the card back:

```text
The Mermaid diagram in text, the diagram on line 3 does not parse, so the page could not draw it, and the inbox sent the card back. Mermaid 11.17.2 says:
Parse error on line 2:
```

The inbox ignores a report on a closed or answered card, so a second page that draws the same card doesn't send it back twice. A system card shows its diagrams as source, and the inbox refuses a report on one with 400. A raw HTTP post that skips the client check still gets its error this way, once the page shows the card.

`npm run cpu-budget` measures the CPU time of the hosted request paths, on the largest inputs the inbox takes, against the 10 ms.

## Priority levels

`GET /v1/priorities` returns the levels as `{id, label, definition, rule, color}`. A `color` is `#rrggbb`, and a waiting card raises its hand in its level's color. Decide now is red (`#e5484d`) and Decide soon is dark yellow (`#c9a100`) by default. A default level saved without a color keeps its default color. Agents and the owner replace them with `PUT /v1/priorities`. A `rule` is an expression over the card: `kind`, `agent`, `priority`, `status`, `rating`, `tags`, `blocked`, `answered`, `waitMinutes` and `harness`. The grammar has comparisons, `&&`, `||`, `!`, arithmetic and `in`, and `src/core/expr.ts` parses it without `eval`. A card shows the first level whose rule matches it. Without a match, it shows the level that the agent gave. `GET /v1/state` returns that level per card in `priorities`.

## Card guidance

`GET /v1/guidance` returns `{text, version, widgets, tags}`. `text` is the guidance alone, the one field a proposal changes. `widgets` is the widget catalog, and the inbox builds it and `tags` beside the text on every read, so neither is ever stored in `text`. `tags` lists the tag keys in use, each with its values and a count of the cards that use each one, as `[{key, values: [{value, count}]}]`. The inbox counts the cards still on show, whatever their state, and the cards cleared in the last 30 days. A card that closed more than 30 days before drops off, so a value nobody uses anymore leaves the list. Keys sort by their total count, then by key, and values by count, then by value. The list keeps at most 20 keys and 15 values per key, so a busy inbox doesn't flood the agent's context. `card_guidance` prints the list after the guidance text, one line per key. An inbox with no tagged card doesn't print that line. `POST /v1/guidance {edits, message, agent, origin}` proposes a change to the guidance: the inbox posts a system card. `edits` is a list of `{old, new}`, applied one after another the way `card_patch` edits a card: each `old` must occur exactly once in the guidance, and `new` takes its place. A missing or repeated `old` answers 409 and names the edit, such as `edit 2: the old text occurs 0 times in guidance version 7, and it must occur once`, with the closest lines when one shares a word with it. An empty `old`, an `old` equal to its `new`, and edits that leave the guidance empty answer 400. `POST /v1/guidance {replace_all_with, message, agent, origin}` proposes a whole new text instead, which replaces every rule. `text` is the older name of `replace_all_with`, and a body with both `edits` and a whole text answers 400. `card_guidance` takes the same choice as `edits` or `replace_all_with`, and takes `propose` for one release as a deprecated name of `replace_all_with`. Its description says that a whole text replaces every rule, and its answer to `propose` says the field is deprecated. `message` is required, and the inbox answers 400 for a proposal without one. The proposal's text is read the way `GET /v1/guidance` reads a stored one: the widget catalog and the tag lines that `card_guidance` adds beside the guidance are dropped from it, so an agent that pastes the whole answer proposes the words it wrote. A text that is only those added lines is empty, and the inbox answers 400 for it. An inbox from an older version repairs its stored text on the first read, so no later read gives a different answer and no diff shows those lines. `card_guidance` marks where the text ends, and says the catalog and the tag lines below are added to that answer. It says in one or two sentences what this changes and why, for the person who approves the proposal. The card stores it in `broadcast.message`, and each client draws it above the diff, as plain text with its line breaks kept. The inbox doesn't store a list of agents for it. An older card may have one in `broadcast.agents`, which nothing reads. That card keeps the proposal in `broadcast`, with the proposing agent in `broadcast.from` and the guidance it starts from in `broadcast.base`, as `{version, text}`. A proposal of edits keeps them in `broadcast.edits` and no text. On each read, `GET /v1/cards/<id>` fills `broadcast.text` with what those edits make of the guidance stored at that moment, and sets `broadcast.base` to that guidance. So two proposals made from one version each show their own change against the current guidance. When an edit no longer applies, the read sets `broadcast.stale` to the reason and `broadcast.text` to the current guidance, and both clients say that approving leaves the guidance as it is. `GET /v1/state` returns summaries without `broadcast`. An approval of another proposal gives each open proposal of edits a new `rev`, so the page and the terminal client fetch it again. Until the new copy arrives, a copy derived from an older version than the state's guidance shows a warning and no diff, and Approve and send waits until the diff shows. A stale proposal shows its warning and no diff. A whole-text proposal keeps its text in `broadcast.text`. Each guidance card stores the proposal twice: in its text, as the whole text or as each edit quoted, and in `broadcast`, as `text` or as `edits`, beside the guidance it starts from. The inbox never stores a derived text for a proposal of edits. When that makes the card larger than the limit for one card, the proposal fails with 413. An owner client approves with `choice: approve` and the `agents` to reach, or rejects with `choice: reject`, and either answer may carry a comment. An approval makes the inbox store the new version and send `guidance` events to the picked agents that are still online. An answer without `agents` picks every connected agent. A rejection leaves the guidance as it was. The inbox doesn't store a list of the offline agents. The `hello` event carries the current guidance version, and on a reconnect the client compares it with the version it last saw: when the inbox has a newer one, the client fetches it and hands it to the agent as a `guidance` event. `card_guidance` returns the current version at any time. `card_guidance` with a proposal sends the session's agent name as `agent`, and where the session runs as `origin`.

Each row of the list shows the session it sends the guidance to. On the page, the name is the handle its connection reported on its presence row, or the name that already starts with that handle, then the same of the newest card that agent has in the state, and only then the agent id. So an agent that never posted a card, because it never had one or because the person cleared them all, reads as its session name rather than as `claude:7235bb8b-643f-4cb7-949f-9c2f0a2bc45f`. The terminal client reads the same order. On the page, a row whose presence carries a `herdrPane` also shows the session chip that card text uses, `https://herdr.invalid/v1/pane/<pane>`, beside its box and outside the label, so a click opens that session in herdr and leaves the tick alone.

Both the page and the terminal client show the proposal as a diff against the current guidance, comparing the two texts alone. A proposal that adds a paragraph shows that paragraph added, and nothing removed. A removed line starts with `−`, an added line with `+`, and a changed line marks the words that changed, as **What changed** does for a revised card. Unchanged lines collapse, and a control shows the full text. A note says whether the agent proposes edits, which approving applies to the guidance as it is then, or a whole new text, which replaces every rule. When the guidance changed after the agent proposed a whole text, the card says so, and it marks each line that approving removes because the proposal never saw it. The page and the terminal client read live presence and list the agents that are online now, under a heading such as "Send to 73 online agents". Each one starts ticked. An agent that comes online while the card is open joins the list, and one that leaves drops off it. On the page, an **All agents** box above the list ticks or unticks them all, and shows a partial mark when only some are ticked. On the page, after the person unticks them all, with the box or one by one, an agent that comes online joins unticked. The terminal client always adds a newcomer ticked. One line says that offline agents get the new guidance when they reconnect, or when they call `card_guidance`. Like other cards, it has a comment box and **Skip for now**.

An answer closes the card, and the inbox delivers it with the comment to the agent in `broadcast.from` as an `answer` event, as for a card the agent posted itself. An approval of edits applies them to the guidance stored at that moment, in the same step that stores the new version. When an `old` is gone by then, the inbox doesn't change the guidance, and the card closes with an outcome that starts `Not applied:` and names the edit, which the agent reads on the card in its `answer` event. That agent can then revise the text and propose again. It may acknowledge the answer, and closing the card retracts the proposal. An edit to the card answers 403. A proposal without `agent` delivers its answer to nobody.

The card stays a system card, `agent: system`, that the owner answers, and it records the agent that asked in `proposedBy`. Its `origin` is where that agent ran: the `origin` that the request carried, which `card_guidance` fills the way `card_post` does, or else the origin that the agent's connection reported. A connection's origin has the harness, session, name, handle, host and pane, without the folder or the herdr labels, so a card with that origin shows those fields alone. The page names that agent on the card's agent chip, shows the handle, the session, the host, the folder and the herdr workspace and tab that the origin has, and offers **Open session** for its pane, as on the agent's own card. The terminal client shows the same lines ([Who asks](#who-asks)). The other system cards an agent causes record the same two fields: the proposal of the card rule for every agent, and the request for an answer webhook, whose `your-attention subscribe` sends the shell's host, folder and herdr pane. A queue row labels an agent with the handle of its newest card, or the session name when that card has none, and a system card counts for the agent in `proposedBy`, never for `system`.

## Settings

`GET /v1/settings` returns `{allowHtml, groupBy, pins, requireCard}`. Only the owner changes `allowHtml`, `groupBy` and `pins`, with `PUT /v1/settings`, which takes any of those fields and leaves the others as they are. A change to `pins` may send the whole list, or one pin in `pinAdd` or `pinRemove`, so two devices that pin at the same moment both keep their value. A `requireCard` written there is the one way to name a list of agents, with `mode: agents` and the agents in `agents`. Under `mode: all` no session changes the rule for itself, and `scope: self` with `on: false` answers 400, because a rule that names every agent belongs to the person. `scope: self` refuses `delays` and `reminders` too, because the schedule applies to every agent.

- `allowHtml` lets a card carry its own HTML and scripts, in a sandboxed frame.
- `groupBy` is the queue's grouping: `none`, `priority`, `agent`, `recency` for last modified, or `tag:<key>` for any tag key a card has. It starts unset, and the queue groups by nothing.
- `pins` lists the pins, oldest first, at most 20. A tag pin is a `[key, value]` pair, the pair an inbox stored before a person could pin an agent, and an agent pin is `{"agent": "<id>"}`. A stored pair keeps its meaning, so an inbox that pinned values before agent pins shows the same groups. The heading reads the handle that agent's newest card shows, or its session name when it has none, and the agent id otherwise. A pin puts each matching card in its own group at the top of the queue. It starts unset, so the queue doesn't show a pinned group. A system card, such as a guidance or priority proposal, sits above every pinned group under the heading **Needs your approval**, and it stays out of the pinned groups even when its tags match a pin.

The inbox answers 400 for a value it cannot use, such as a `groupBy` of `week`, or for a pin that is neither a tag key with its value nor an agent id.

`requireCard` is the rule that a session must hold an open card, as `{mode, agents?, delays, reminders}`. `mode` is `off`, `all` or `agents`: `all` applies the rule to every agent, `agents` applies it to the agents in `agents`, and `off` applies it to none. `delays` is the schedule: the minutes of inactivity at which a session with no open card is asked for one. It starts as `[2, 5, 10]`, holds at most 10 whole minutes from 1 to 1440, each later than the one before, and an empty list never asks. The inbox answers 400 for a mode it does not know, for a schedule outside those bounds, and for `agents` with no agent named.

`reminders` is the count that the rule took before the schedule, and the inbox reads it for one release. A request that sends `reminders` and no `delays` gets the first n default delays, so 1 is `[2]`, 3 or more is `[2, 5, 10]`, and 0 never asks. A request that sends both takes `delays`, so a client that writes back the rule it read keeps its schedule. A rule stored as a count reads the same way, and so does a proposal card stored before the schedule. Every read of the rule carries `reminders` as the length of `delays`, so a harness from before the schedule still reads a count. The count goes away in the release after this one.

`GET /v1/settings/require-card?agent=<id>` returns `{on, delays, reminders, rule}`, the rule beside the answer for one session, so a harness reads one value rather than resolving the rule itself. `POST /v1/settings/require-card {scope, on, delays?, agent}` changes it, and takes `reminders` in place of `delays` for one release. `scope: self` turns it on or off for that one agent at once, and the inbox takes the change without a card, because how a session conducts itself is its own. The agent id a stream reports is the one the client declares, as it is for presence and for a card's `agent`, so a self change needs an open stream reporting that id and nothing more: the rule decides whether a session is asked for a card, and that is all it touches: it never reads a card, and access stays with the token. `scope: all` posts a system card that proposes the rule for every agent, and nothing changes until the owner approves that card; an answer to it from any other client gets 403, because a rule over every agent is not one agent's decision to make. Approving stores the rule and sends a `settings` event carrying `{requireCard}` to every connected agent stream, which is what spares a running session a restart; rejecting leaves the rule as it was. An answer that arrives after the card closed leaves the rule as it was.

`YOUR_ATTENTION_REQUIRE_CARD` in a session's environment decides instead for as long as the session runs, and it is a decision made when the process starts rather than an exemption the inbox grants, so it stays outside the rule and does not alter it: `1` asks that session for a card and any other value holds it back, and the inbox's rule, its schedule included, is not read at all. `1` asks on the default schedule, at 2, 5 and 10 minutes. A session started without the value takes the inbox's rule again, so the override lasts as long as the process that carries it, and no startup file can put it there for the sessions a launcher starts. A background agent is started without it. The terminal client reads the same two settings from `GET /v1/state`. It saves its **Group by** choice with `PUT /v1/settings`, and pressing `p` pins or unpins the open card's value of the queue's grouping: the tag value under a tag grouping, and the agent that posted the card under an agent grouping.

### When a session is asked for a card

A session is asked for a card only after it goes inactive with no open card. `asked` marks the card this session posts because the inbox asked it for one. Within its group, the queue puts that card below every card that has no mark, whichever session sent it. Asked cards in one group follow the Group by choice among themselves. Last modified puts the card that changed more recently first, and every other choice puts the higher level first, then the card that arrived earlier. A pin still puts its group above the others, asked cards included, because a pin is the person's own choice about the queue. A card the session chose to send has no mark ([DP12](PRINCIPLES.md#dp12-cards-show-a-priority-and-come-one-at-a-time)). Inactive means its turn ended and nothing happened since: no message from the person, no answer, no card the person sent, no tool call and no new turn. The inbox asks at each minute of `delays`, counted from when the session went inactive, so the default schedule asks at 2, 5 and 10 minutes, not at 2, 7 and 17. After the last one, nothing more is asked until activity starts a new stretch. Any activity, or a card of its own that is open, in triage or held when an ask comes due, cancels the asks still to come. A card that a triage hook holds is still the session's question, so asking again would make it post the question twice. The session's next turn end starts a fresh stretch.

An ask starts a turn of the session's own, which is not activity. A tool call in that turn, or its end, keeps the stretch and its start, so the next ask still lands at its minute. A card the session posts in that turn ends the stretch, and so does a message from the person.

```mermaid
stateDiagram-v2
 direction LR
 state "Working" as W
 state "Inactive, no ask yet" as I0
 state "Asked once" as I1
 state "Asked twice" as I2
 state "Asked three times" as I3
 W --> I0: "turn ends"
 I0 --> I1: "2 minutes after the turn ended"
 I1 --> I2: "5 minutes after the turn ended"
 I2 --> I3: "10 minutes after the turn ended"
 I0 --> W: "person, answer, tool call or card"
 I1 --> W: "person, answer, tool call or card"
 I2 --> W: "person, answer, tool call or card"
 I3 --> W: "person, answer, tool call or card"
```

The long-lived process beside the session asks, on a timer, so no ask holds a turn open:

- **Claude Code.** The Stop hook writes `<session>.card-ask` in the `claude` folder of the home directory, as `{since, asks, ours?}`, and exits 0 at once: it never blocks the stop. `since` is when the turn ended, `asks` counts the delays already asked for, and `ours` marks the turn an ask started, whose end keeps `since` and `asks`. The prompt hook and the session-end hook delete the file. The channel watches the file, reads the rule from the inbox when an ask comes due, checks for an open card of the session's, and pushes the request as a channel event, which wakes the session. The channel ends the stretch for each event it pushes and for each card tool the session calls outside the turn an ask started, and for `card_post` in any turn. The stretch is stored in that file rather than in the channel, because the hooks write it from their own processes, and so a channel that restarts finds a stretch under way and keeps its minutes. A channel that missed several delays while it was down asks once for all of them.
- **pi.** The extension starts the stretch when a run settles with pi idle, and sends the request as a user message. A run that starts for any reason but an ask ends the stretch. The extension lives as long as the session, so the stretch lives in its memory.

Both harnesses read the rule again when a `settings` event arrives, so a new schedule moves the next ask of a stretch under way.

`YOUR_ATTENTION_CARD_ASK_MINUTE_MS` sets how long a minute of the schedule lasts, which the tests shorten. It defaults to 60000.

A page that finds **Group by** or the pins in this browser's local storage and none in the inbox copies them into the inbox once, then reads the inbox. A value the inbox already has is never overwritten, and each device copies once.

## Usage counts

Each inbox counts how much it was used per UTC day, and sends one report for each finished day. The counts live in the inbox's own storage, under the `telemetry` key of `meta`. The keys of the distinct counts, such as agent names and token ids, stay there too. The report gives how many there were. The report has fixed fields, and every value is a number, a fixed word, a UUID, a version, a day or a 16-digit hex id:

```json
{
 "schema": 1,
 "source": "laptop",
 "installId": "0b5e8c1e-6f0a-4d43-9a7e-3f1d2c4b5a69",
 "invite": "",
 "version": "0.1.0",
 "day": "2026-10-28",
 "counts": { "cards": 3, "answers": 2, "pairings": 0, "pages": 1, "agents": 2, "instances": 2, "tokens": 1 }
}
```

- `cards` counts new cards from agents. A revision of a card doesn't count.
- `answers` counts answers saved, and `pairings` counts pairing requests.
- `pages`, `agents`, `instances` and `tokens` count distinct page ids, agent names, agent processes and tokens seen that day, up to 1,000 each.
- `installId` is a random UUID per inbox. `invite` is empty on your own inbox. `source` keeps the value `laptop` for your own inbox, so reports stay comparable across versions. A hosted inbox reports the first 16 hex digits of the SHA-256 of the invite code that created it.

Your own inbox and a hosted inbox treat the counts differently:

- **Your own inbox** starts with the counts off, and doesn't count or send until the person turns them on. Its report has a random install id and an empty `invite`. No field says who the person is or which machine sent it. `your-attention serve` and `your-attention start`, run in a terminal, show the offer once and ask `Send anonymous usage counts? [y/N]`. Any answer but yes keeps them off. Without a terminal, such as under launchd or systemd, the inbox page shows the offer until the person picks "Turn usage counts on" or "Keep them off". `your-attention telemetry status` shows it too.
- **A hosted inbox** always counts and sends, with its invite id, and has no off switch. The landing page says so above the button that creates the inbox, and the inbox page says so once, until the person picks "OK". `PUT /v1/telemetry {enabled: false}` answers 400. A single-mode deployment doesn't count or send.

Turning the counts off on your own inbox deletes the counts of today and every day not yet sent, and the inbox doesn't count while they are off. An inbox keeps unsent days for a week at most, and a day without activity doesn't produce a report.

`GET /v1/telemetry` returns `{enabled, notified, alwaysOn, notice, blocked, source, destination, installId, invite, next}` to the owner, where `next` is the report for today so far. `notice` is true while the page must show the offer or the always-on notice. `alwaysOn` is true on the hosted service. `blocked` is null, or says why this build doesn't send. `PUT /v1/telemetry {enabled?, notified?, resetId?}` changes the setting, and setting `enabled` also records that the person read the notice. `resetId: true` picks a new install id. Other tokens get 403, and a build without usage counts answers 404.

The Node build tries to send the finished days 30 seconds after it starts and then every hour. It posts each report to `https://telemetry.your-attention.workers.dev/v1/report`, or to `YOUR_ATTENTION_TELEMETRY_URL`. It keeps a day the collector didn't take because of a network error, a 5xx or a 429, and forgets it after any other answer. With `DO_NOT_TRACK=1` or `YOUR_ATTENTION_TELEMETRY=off`, the Node build doesn't send, whatever the inbox says. `YOUR_ATTENTION_TELEMETRY_DEBUG=1` prints each report to stderr in place of sending it.

The collector is `src/cloudflare/collector.ts`, a Worker apart from the inbox Worker, configured in `wrangler.telemetry.jsonc`. `POST /v1/report` takes a body of at most 2 KB and checks it against the fields above. A good report gets 204. A report that doesn't match gets 400, and so does a report with an `invite`, since only your own inbox posts there. A larger body gets 413, and an address past 10 reports a minute gets 429. It uses the address as the rate limiter's key and never stores it.

A hosted inbox writes its own reports to the `TELEMETRY` binding at its next request or alarm after the day ends, whether or not the page has shown the notice yet. A single-mode deployment doesn't write any. Hosted inboxes and the collector write one data point per report to the `your_attention_usage` Analytics Engine dataset:

| Column | Value |
| --- | --- |
| `index1` | the invite id, or `laptop` for your own inbox, the same wire value that `source` keeps |
| `blob1` to `blob5` | source, version, day, install id, invite id |
| `double1` to `double7` | cards, answers, pairings, pages, agents, instances, tokens |

`your-attention telemetry report [--days 30] [--invites FILE]` reads the dataset with the Analytics Engine SQL API, with `CLOUDFLARE_ACCOUNT_ID` and a `CLOUDFLARE_API_TOKEN` that has Account Analytics Read. It prints one line per invite id with the inboxes, active days, sums and the peak distinct counts in one inbox and day. It flags an invite with more than 30 agent processes, 10 tokens or 20 pairing requests in one inbox and day, which suggests a shared or leaked invite code or token. Each line of the invites file is a code, then an optional label. The command hashes each code the same way, and prints the label in place of the id.

## Card states

| State | Meaning |
| -- | -- |
| `open` | Waits for the person. |
| `answered` | The inbox stored the answer. Its agent is offline or has not received it yet. |
| `delivered` | The harness received the answer. |
| `read` | The model has the answer in its context: the agent called `POST /v1/cards/<id>/ack`. |
| `closed` | The agent retracted the card or answered it itself, with `POST /v1/cards/<id>/close {kind, outcome}`, the person dismissed it with `POST /v1/cards/<id>/dismiss`, or the card expired. The inbox also closes its own system cards, a pairing request, a priority proposal or a guidance proposal, once it applies the person's answer. |
| `in-triage` | An extension on the `card.created` hook is checking the card. |
| `held` | A fail-closed hook timed out, or an extension stopped the card. The card shows which extension and why. |
| `orphaned` | The card is open, and its agent has been offline for more than an hour. Another session can claim it. The card shows this as **Not connected**, in the one notice that also says no session is coming back for it, so the answer is kept for whichever session takes the card. A card whose agent retired with no living ancestor is `orphaned` at once, and its notice says **No agent left** with the reason, as [A card whose agent retired](#a-card-whose-agent-retired) describes. |

An answer saved after a close moves the card out of `closed` and goes to the agent, marked late as [Late answers](#late-answers) describes. The card keeps its `closed`. A close with `ifUnanswered: true` fails with 409 when the person already answered. A guidance card reads `closed` as soon as the inbox applies the answer, and its answer still goes to the agent in `broadcast.from`, so the receipt on the card shows when that agent received and read it.

## Blocked agents in herdr

`your-attention herdr-blocked` posts a `blocked` card for each agent herdr reports as blocked, and closes the card once the agent moves on. The card shows the agent's screen. When the screen shows numbered choices, such as a permission prompt or a question, the card's `text` is the question and its `options` are the choices. A choice that opens a text box is left out.

You pick a choice and press **Press it in the session**. The sidecar receives the answer on the card's stream, then checks three things before it sends a key to that pane:

1. The agent is still blocked.
2. The answer is for the card's current version. The sidecar posts a new version when the dialog changes, and keeps the version while only the rest of the screen changes, such as a clock.
3. The dialog on the screen still matches the card. The choices match the card. The sidecar also reads the lines above the choices, up to the dialog's top border, and requires them to equal the lines on the card's screen. The same choices for another command are another question.

If all three hold, the sidecar sends the choice's number with `herdr agent send-keys`. If the screen then still shows the same dialog, the number only moved the selection, so it sends Enter. If a check fails, no key goes out, and the card closes with the reason. The sidecar sends keys only to the card's own pane.

## A prompt a pi session waits on

A pi extension that asks the person something in the terminal draws that prompt itself, and the session waits until it is answered. A pane that shows no new output looks the same whether the session waits or thinks, so the pi extension reads pi's own lifecycle. `ui_prompt_start` reports a prompt that opened, with the widget that waits and its title, and `ui_prompt_end` reports that the session stopped waiting. pi coalesces nested or overlapping prompts into one span, so one card covers them.

The extension posts one `blocked` card for a span, and closes it when the span ends. A span that ends while its card is still being posted closes that card as soon as the post returns, so no prompt leaves a card open. The card states the session, the prompt's kind and its title, and links the pane when the session has one. It shows the prompt rather than its choices, because those labels stay in the terminal. A prompt that flickers and comes back keeps its card, which gains a version instead of arriving twice. The handler for either event resolves, and a card that could not be posted or closed says why in `pi-prompt.log`: pi ignores whatever the handler returns, so a rejection would end the process with nobody to read it.

An answer on that card goes into the session's own herdr pane with `herdr agent send-keys`, and only after the extension reads the pane again and finds the same prompt still waiting. A prompt whose title the screen lost counts as changed. A prompt with no title, such as a custom screen, is recognised by the frame it draws, which closes the screen while that prompt waits: an agent that resumed writes its output below the frame it left behind, so a frame with anything under it is no prompt this extension types into. Every row of that frame has to match the one on the card, corners and height included, because pi folds a nested prompt into the same span and the inner frame can otherwise pass for the outer one. A second answer that arrives while the extension types the first is refused before it touches the pane, so the pane gets the words once and the card reports the answer it received. A session with no pane gets a card that says so, and an answer on that card closes it with the reason, while nothing is typed. The card closes as `answered-in-terminal` when the terminal answered the prompt, and as `resolved` when the extension typed the answer, with an Enter only while the prompt still shows on the screen. That close belongs to the span that the answer was typed for: when the span ended during the settle and a later prompt waits on the same card, that card stays open and takes no Enter.

The extension keeps the id of every card it posted for a prompt, so an answer on an older prompt card is refused with the reason rather than read as a message for the model.

A blocked card keeps the default delivery, `stream`, so the extension that types the answer gets it. The extension keeps that answer away from the model, which is what `deliver: none` meant in the proposal of this card: the field sets where an answer goes, and `none` would keep it from the one integration that can act on it.

A masked prompt reads the terminal itself, so a message sent through the protocol can't fill it. That case still needs `herdr` alone, as the sidecar does for a harness that never reports a prompt.

## Clearing the inbox

`POST /v1/archive` clears the cards you dealt with: answered, retracted, self-answered, `answered-in-terminal`, resolved, dismissed or expired. A cleared card leaves `/v1/state`, and `card_search` still finds it with its answer for 30 days, or until the inbox deletes the card to stay under its storage limit, so agents can check past answers before they ask again. A revision from its agent brings the card back. The page shows a **Clear answered or closed cards** button when there are any, and `your-attention clear` does the same from the command line. Only the owner can clear.

`POST /v1/reset {"confirm": "reset"}` removes every card, answer and attached file, and it cannot be undone. Tokens, templates, widgets, settings and guidance stay. Only the owner can reset, and `your-attention reset --yes` calls it.

The inbox also deletes old cards by itself. `purge()` removes the same card, answer, search entry, files and answer images that `reset` removes for a card:

- A cleared card goes 30 days after the person cleared it.
- A card without an answer goes 30 days after its agent last revised it. This includes an open card that still waits on the person, a `held` card the owner never released, and a closed card nobody answered.
- An answered card that the person hasn't cleared stays.
- An inbox built with `storageLimitBytes` deletes those cards sooner, oldest first, while it stores more than 80% of its limit.

Each pass deletes at most 100 cards, oldest first, so no alarm does unbounded work. The pass deletes the records first, then waits for every file delete. A file delete that fails leaves the file: your own inbox retries it on the next purge pass, and R2 deletes it 30 days after its upload. A pass reads the summaries and the first 100 `cleared` rows, then only the cards it deletes, so its time follows the cards on show, whatever the number of cleared cards. `npm run cpu-budget` measures one pass over 20 MB of cleared cards. `nextDeadline()` includes the earliest purge time, and returns the current time while more cards are due, so the alarm runs again as soon as its floor allows. A pass that fills its batch keeps its moment in `meta` under `purge-continue`, so the rest is due at once, even after a hibernation, and a pass that frees nothing leaves that moment, so the alarm retries on its slow clock instead of waking every 50 ms. Your own inbox runs `purge()` after `sweep()` every second, and doesn't start a purge while the last one still deletes files.

## Delivery

An agent opens `GET /v1/stream?agent=<id>`, and the inbox reports the agent online until the last such stream closes. The inbox sends each undelivered answer for that agent and that token as an `answer` event:

```json
{ "type": "answer", "id": "5f2a9c01d3e4", "card": { "id": "c1", "title": "Use SQLite?" }, "answer": { "values": { "choice": "o1" }, "comment": "yes" } }
```

A card the person posted with an owner credential goes to the agent id whatever token the stream uses, as [Pairing](#pairing) describes. An answer whose agent has a connection it does not go to stays undelivered, with `undelivered` saying why, and the page shows that reason under the answer. It is also in `GET /v1/dead-letters`, with that same reason on the answer.

The event above is trimmed to the fields an agent reads. It also carries `openCards`, the agent's other open cards as [Open cards in a reply](#open-cards-in-a-reply) describes, so the agent sees what remains after each answer. The `id` is a receipt: the Claude Code channel watches the session transcript for it before it sends the acknowledgment.

The inbox also sends a `settings` event to every open agent stream when the require-a-card rule changes, whoever changed it, which is what spares a running session a restart:

```json
{ "type": "settings", "id": "8a1c40e2f9b3", "requireCard": { "mode": "all", "delays": [2, 5, 10], "reminders": 3 } }
```

The event carries the whole rule rather than the field that moved, so a session that missed an earlier one still reads the rule in force.

The agent addresses take an optional `&channel=off`, which says that the session drops every channel notification, so an answer pushed to it never arrives. The inbox records it on the agent's presence as `channelOff: true`, `GET /v1/state` sends it with the rest of the presence, and the card shows **Channel off** until a connection reports otherwise. The Claude Code channel reads the channels options off its parent's command line, and a session whose command line carries neither `--channels` nor `--dangerously-load-development-channels` with an entry for this plugin sends that parameter. Either option counts, in the joined `=` form or with its values as the following words, and an entry reads `server:your-attention` or `plugin:your-attention@<marketplace>`.

The inbox keeps, on each agent's presence row, the id of the token its last connection used, and never sends it to a client. A card that changes hands takes it, so the card follows the agent rather than the client that posted it ([A card whose agent retired](#a-card-whose-agent-retired)).

The agent addresses also take an optional `&origin=<json>`, which says where the session runs, in the fields that identify it: `harness`, `session`, `name`, `handle`, `host` and `herdrPane`, as a card's `origin` records them. Each transport sends an address, and a browser socket cannot set a header, so the address is where the origin goes. The inbox stores it on the agent's presence row as `origin`, and `GET /v1/state` sends it with the rest of the presence. A connection that sends none leaves the one the row already has, as it does for the channel. A value that is not JSON is no origin, and the connection still opens. Of the fields of a card's origin, the row keeps those six, so the working directory and the herdr labels do not come with it. The row goes when the sweep prunes it, and with the same row goes the name. A session that has posted no card still has a name, because the connection brought it.

A session can change its name while it runs, as `/rename` does in Claude Code and `/name` does in pi. The client reads the origin again every 20 seconds and sends it only when it changed. Over the socket it sends `{type: "origin", origin}`, and the inbox replaces the row's origin and sends the pages a `presence` event. When the five fields it keeps are the same, the inbox doesn't write the row or send an event. Only a connection of the same token for the same agent may send one, and any other gets `{type: "error"}`. The long-poll carries the new origin in the address of its next request. The event stream has no frame from the client, so the client opens a new stream that carries it. The Cloudflare build keeps the new origin in the socket's attachment, so a connection it rebuilds after hibernation keeps the new name.

A channel that starts while its inbox is stopped completes the MCP handshake anyway and waits for one: a card tool called before then answers that the inbox is not running, and the channel connects when an inbox starts, with no restart of the session, because Claude Code never reopens a channel it saw close. The pi extension, the OpenCode plugin and the herdr sidecar wait the same way. The Claude Code channel sends nothing until the client has finished connecting. It waits for a request that follows the client's `notifications/initialized` notification, which is where Claude Code registers the channel's notification handler. An answer that arrives before that moment waits, so a resumed session keeps the answers that queued up for it. A client that never asks for a tool gets its answers after 30 seconds anyway.

The channel keeps watching the transcript for the receipt. When the receipt has not appeared within 60 seconds, and the transcript has not changed in that time, the channel pushes the answer once more. When the second push misses too, and the session runs in a herdr pane, the channel types the answer into that pane with `herdr agent prompt`. It follows the rule of an approval: it sends only to the session's own pane. It never types over text the person put in that pane's input box, and it puts a space before a text that opens with a dash, which herdr would read as an option. A successful send acknowledges the answer, because the session now has it as its own message. Outside herdr, in a pane with a draft, or in a pane with no input box, the answer stays `delivered`, and the card's status reads **Not seen by the agent** with the reason.

The OpenCode plugin follows one stream per session, as agent `opencode:<session id>`: each session that calls a card tool, and each session from before a restart that still has an open card. It sends each answer into its session with OpenCode's `promptAsync`. OpenCode starts a new turn when the session is idle, and queues the message behind a turn that runs. The plugin acknowledges the answer when OpenCode's `chat.message` hook shows the receipt in the conversation, and does the same for a card the person sent and for the notice of a card reassigned to the session.

The pi extension reads the answer to a blocked prompt on the session's own stream, before the generic answer path, and types it into the session's pane. The model doesn't receive a message for it, since the prompt already asked the question. The herdr sidecar does the same for the cards it posts, on a stream of its own.

Every other note the pi extension hands its session is an announcement from a tool, not something the person typed: a guidance, an advice, a returned card, a revocation, a secret that ended. It goes as a custom message of type `your-attention` with `display: true`, which pi records as `role: "custom"`, under the kind of type Bellwether sends its own messages with. An idle session is not started for one, so the model reads it at its next turn, and a session inside a turn reads it when that turn ends. A guidance, an advice and a returned card tag `details` with `guidance` or `card_id`. An answer and a card the person sent stay user messages, because the person wrote them.

A client adds `instance=<id>` to the stream, `/v1/ws` or `/v1/poll` address, with one id per process that stays the same across its reconnects. The inbox records the instance that received each answer. When a different instance of the agent connects, such as a session restarted before it read an answer, the inbox sends it every answer that was delivered but never read. A reconnect from the same instance gets nothing twice.

Answers that no open connection can carry wait: the agent is offline, or its connections use another credential than the card's. `GET /v1/dead-letters` lists them, and `POST /v1/cards/<id>/claim {agent}` hands one to a successor session. A guidance answer waits for the agent in `broadcast.from`, and a claim of that card sets `broadcast.from` to the successor. `GET /v1/unread` counts every answer this caller has not acknowledged, and names up to 20 cards to acknowledge. `?agent=<id>` narrows it to one agent, which is what a watcher asks when it starts or ends: an answer that arrived while nothing was listening is in that count and in no event. A guidance answer counts for the agent in `broadcast.from` until that agent acknowledges it.

An answer to a card that no session will come back for, one `orphaned` because its agent has not connected for an hour or retired with no living ancestor, is held by the inbox owner instead of waiting on a stream that never opens. The answer records `held: {at, why}`, the page and the terminal client show `why` beside the receipt, and the card moves to the outbox as any answer does. It stays in `GET /v1/dead-letters`, and a claim, a reassignment, or the agent's own later connection takes it and clears `held`. The inbox cannot know for the first hour, so the answer waits as any answer to an offline agent does.

`your-attention watch` follows that stream for a script: it prints each event as one line of JSON, the inbox's own event with `receivedAt` added and nothing else changed. A `beat` is not one of those events. It reports that the stream answers, rather than a card, so the watcher drops it as the client already drops it on the event stream and the long-poll. An inbox with nothing to say prints the `hello` line when a stream opens, and then only the events that arrive, which are `answer`, `card`, `guidance`, `returned`, `advice`, `revoke`, `secret`, `reassigned` and `forwarded`. `--agent` names the agent, `--no-card` leaves the card out, `--select` keeps the card fields it names, and `--ack` acknowledges each answer after printing it. Without `--ack` the watcher acknowledges nothing, so it never marks read what the agent waiting for that answer has not seen. A script that takes an answer out of band marks it read with `your-attention ack <card>`, which is the `POST /v1/cards/<id>/ack` route.

`your-attention watch --role owner` follows the page events. It signs in with the owner token of the inbox this machine runs, or else with the owner pairing in `owner.json`, as `login-url` does. It opens the page socket, `/v1/ws?page=1`, with the token in the `Authorization` header and no `viewer`. So the inbox counts no page for it, and `GET /v1/person` never reports a script as the person. When the socket never opens, the watcher reads `GET /v1/events` the same way. It tries the socket again when that stream ends or answers 410, as the hosted inbox does.

A page event gives a card's id only, so for each `change` the watcher reads `GET /v1/cards/<id>` and prints `{type: "change", id, card, answer, state, rev, receivedAt}`. On these lines `id` is the card's id. The watcher skips a change whose `rev` matches the line it printed last for that card. For a card that is gone, it prints `{type: "change", id, receivedAt}`. An empty `id` means many cards changed at once, as after `clear`. `presence` and `code` pass through as the inbox writes them. The page socket doesn't send `hello`, so the watcher writes `{type: "hello", role: "owner"}` each time the socket or the stream opens.

`--agent` keeps the cards and presence of that agent, and the `hello` lines. `--no-card` and `--select` cut the card after that filter reads it. `--type` keeps the event types it lists, with either role: `hello`, `answer`, `card`, `guidance`, `returned`, `advice`, `revoke`, `secret`, `reassigned` and `forwarded` for an agent, and `hello`, `change`, `presence` and `code` for the owner. `--ack` with `--role owner` exits with an error, since only a credential that may take the card can acknowledge its answer. Before it opens the socket, the watcher calls `GET /v1/pin`, which only an owner may call. A 403 there, or a machine with no owner pairing, makes it exit with the advice to run `your-attention pair <url> --role owner`.

An owner watcher sees every card and every answer, and the agents' presence, as a page does. It uses an owner token: the `owner-token` file, or the paired token in `owner.json`. `writePrivate` writes both with mode 0600. To end a paired watcher's access, sign that machine out from the devices list on the page, which sends `DELETE /v1/tokens/<id>`.

## Answer webhooks

An agent that only runs when something calls it, such as a hosted bot or a CI job, can have the inbox send each answer to its cards to a webhook, and then it doesn't need a `watch` process. The agent posts a `system` card:

```json
{
 "kind": "system",
 "agent": "cli:deploy",
 "title": "Send the answers for cli:deploy to a webhook",
 "system": {
  "type": "subscribe",
  "webhook": { "url": "https://example.com/hooks/abc", "headers": { "Authorization": "Bearer <token>" } },
  "events": ["answer"]
 }
}
```

1. The inbox answers 201 `{subscription, card, secret}`. `subscription` has `status: "pending"`. `secret` keys the signature of each call, and the inbox returns it only this once. The message store never keeps this reply, so a retry with the same `x-message-id` makes a new subscription, which replaces the first.
2. The inbox posts its own system card, `subscribe-<id>`, with the agent, the webhook address and the header names, and leaves out every header value.
3. The person picks `approve` or `deny` in the `choice` field. The inbox calls the webhook only after an approve.
4. From then on, each answer to a card of that agent id goes to the webhook of a credential that may take the card. A card a client posted has one such webhook, the one that token asked for. A card the person posted belongs to no client, so every approved webhook of that agent may take it, and the one approved first receives the call. A retry calls the same address as the first answer.

A webhook belongs to one agent id and the token that asked for it, and a new request from them replaces the one before. `url` must be https. A header's name must be a valid header name, and the inbox refuses `content-type`, `content-length`, `host`, `transfer-encoding`, `connection` and any `x-your-attention-` name, since it sets those itself. A name given twice in two cases is refused too. `events` takes `answer` only. The card shows the agent id, the address and each header name in code spans, so none of them adds links or text to the card, and the inbox writes a backtick in the address as `%60`. Header values go to the webhook alone: the inbox keeps them in its storage and never sends them to a client or a page.

Each call is a POST with the body `{type: "answer", id, card, answer}`, as on the agent stream, and these headers, after the agent's own:

| Header | Value |
| -- | -- |
| `content-type` | `application/json` |
| `x-your-attention-event` | `answer` |
| `x-your-attention-delivery` | the answer id, the same as `id` in the body |
| `x-your-attention-signature` | `sha256=<HMAC-SHA256 of the body>`, keyed with the secret |

The answer id is `<card id>@<savedAt>`. It stays the same on every try of one answer, and a changed answer gets a new one, so a receiver can drop a copy it has seen. A 2xx marks the answer read, as `POST /v1/cards/<id>/ack` does. Any other status, or no answer in 10 seconds, counts as a failure. The inbox tries again after 5 seconds, then doubles the wait each time, up to an hour, so it delivers each answer at least once. After 24 hours it gives up on that answer and records why on the subscription. The answer still waits for the agent stream. The platform alarm runs each retry, and storage keeps the waiting calls, so a restart or a hibernation loses none. A force-send of the answer tries again at once, unless a call for it is still running. An answer the agent read on its stream first goes to no webhook. The webhook gets the answer without its sealed values, since they open only with the key in the session's memory. The agent stream is the one reader that gets them, as [Secret widget](#secret-widget) says.

To stop, the agent posts `system: {type: "unsubscribe"}` with its agent id and gets 200 `{removed}`. The person stops it by changing the answer on the card to `deny`, or with `DELETE /v1/subscriptions/<id>`. Revoking a token removes every webhook it asked for. The card closes with what happened in each case. `GET /v1/subscriptions` lists every webhook for the owner, and its own for an agent token, as `{id, agent, url, headers, events, status, createdAt, approvedAt, delivered, waiting, lastError}`, where `headers` lists the header names without their values.

`your-attention subscribe --agent cli:deploy --webhook URL --header-file FILE` posts the request and prints `{id, status, card, secret}`. `--webhook-file FILE` reads the address from a file instead, for an address with a secret in its path. Each line of the file, or of stdin with `--header-file -`, is one `NAME: VALUE` header, and `--header 'NAME: VALUE'` adds one from the command line. A secret belongs in the file, since `ps` shows the arguments to every user of the machine. `your-attention unsubscribe --agent cli:deploy` stops it. `your-attention status` lists each webhook with its agent, its host, whether the person approved it, and its last failure. It prints the host and the header names without their values, because the address and the header values can contain a secret.

## Web Push

The inbox pushes each new card to the owner's devices, so a phone gets a notification while the page is closed. It follows RFC 8030 (the protocol), RFC 8291 (message encryption, `aes128gcm`) and RFC 8292 (VAPID). `src/core/webpush.ts` encrypts and signs with Web Crypto, so one file runs on Node 22 and in Workers. The other choice was a library, but `web-push` needs `node:crypto`, which Workers lack, and the two RFCs take about 150 lines.

**Key.** An inbox makes one VAPID key pair, P-256, on the first `GET /v1/push`. It stores the pair in `meta` under `vapid`, beside its tokens. The private half stays in storage. It never appears in a route reply or a log, and the repository contains none. A browser ties its subscription to the public key. A subscription made for another key, such as one from before a reset, stops working, and the page subscribes again.

**Routes.** The owner calls all five. An agent token or an extension gets 403.

- `GET /v1/push` returns `{publicKey}`, the 65-byte public point in base64url. The page passes it to `pushManager.subscribe` as `applicationServerKey`.
- `GET /v1/push/devices` returns `{devices}`: one row for each device that gets a push, as `{endpoint, host, savedAt, closable, silentPush, sweep}`. `host` is the push service's host, so a reader names the device without the rest of the address. `savedAt` is when a page last sent the subscription, which is every open while push is on. `sweep` is the last notice sweep the device reported, as `{at, via, before, after, closed, outcome}`, or `null` when no page reported one. A page that opens with nothing to close reports that sweep, so `null` names a page that never ran the sweep, or one that saved its subscription and had its browser drop it before a reload. A report kept by a build before the inbox counted `closed` has no such field. The route never returns the subscription's keys. Only the owner reads it, because a sweep names how many notices a device held.
- `PUT /v1/push` saves a device. The body is the browser's `PushSubscription.toJSON()`, plus the group ids from its collapsed groups: `{endpoint, keys: {p256dh, auth}, collapsed?, timeZone?, firstDay?}`. `timeZone` is a zone the device's own runtime reports, such as `Europe/Paris`, and `firstDay` is the first day of its week, 0 for Sunday through 6 for Saturday. A zone the runtime cannot read gets 400, and so does a `firstDay` that is not one of those days. A later save that leaves either out keeps what that device gave before. A device with neither field falls back to the calendar of the runtime that runs the inbox. Your own inbox takes the zone and locale of its machine, and the hosted one, which runs in a Worker, takes UTC and a week that starts on Sunday. Each of the two falls back on its own. A page sends both on every open while push is on, so a device without them heals at its next open. The `endpoint` is an https address of at most 2048 characters. The `p256dh` key is 65 bytes and `auth` is 16 bytes, both in base64url. `collapsed` lists at most 100 group ids. The endpoint identifies the device, so a second `PUT` with the same endpoint replaces the first. An inbox keeps at most 20 devices, and a new one past that gets 400. The answer is `{ok: true}`.
- `DELETE /v1/push` with `{endpoint}` removes the device. Removing a device that is already gone is not an error.
- `POST /v1/push/report` takes what one sweep of a device's notices saw: `{via, endpoint?, before, after, closed, outcome, silent?}`. `via` is `page` or `worker`, and `before` and `after` count the notices `getNotifications()` listed before the sweep and after its `close()` calls. `closed` counts the notices a sweep asked `close()` to remove. When a sweep finds nothing stale, it reports `idle` and leaves the device's mark as it was, because it never asked and says nothing about `close()`. A worker that could not read its subscription leaves `endpoint` out, and the inbox only logs the line. With a PIN set, a worker's report gets 423, since the route needs the tab's PIN proof and a worker cannot present it. The page sends the same sweep when it next opens, and the inbox takes the marks from that report. With an `endpoint`, the inbox keeps the line on the device and marks it as one a closing push may wake when the sweep asked for at least one close, `after < before`, and the page said `silent: true`. A browser that cannot list its notices, or refuses to, marks the device as one a closing push may not wake. The answer is `{ok: true, closable, silentPush}`, and a body that is not an object gets 400.

The `pushes` collection stores each device with the id of the owner token that saved it. Revoking that token removes its devices, so a signed-out phone stops getting titles.

**Which cards push.** A card pushes to every device once, when it first reaches the person. A card posted while no triage hook is connected reaches the person at once. A card a `card.created` hook screens reaches the person when the hook passes it, when the owner releases it, or when the hook runs out of time and the card goes through. A card the hook sends back or holds does not push before that. Since a card pushes once, a revision never pushes it again. The one exception is a card that triage sent back before the person had it: it pushes when a revision first passes. The rule matches the open page's rule for the Notification API. A card in a collapsed group of the device does not push, except at the highest priority level, so muting a group never hides an urgent card. The rule is `notifies` in `web/queue.js`, shared by the page and both servers, and it reads the inbox's Group by and pins. Under a last-modified grouping it also reads the device's `timeZone` and `firstDay`, because groups that device collapsed follow its own calendar, not the machine's. A device with neither falls back to the inbox's own calendar, which [Web Push](#web-push) names. Each device sends its collapsed group ids with `PUT /v1/push` when they change. A device with none collapsed skips the rule, and a revision of a card that already pushed never pushes again. The inbox's own cards, such as a pairing request, push like any other. Their priority is the highest level. Focus mode belongs to one tab, which the inbox cannot see, so pushes keep coming while a tab focuses.

**Closing a notice.** A notice for a card the person already answered stays in Notification Center, and Web Push cannot recall it. The page closes it where the browser can.

On every state, after each answer, and when the tab becomes visible, `sweepNotices` in `web/push.js` lists `registration.getNotifications()` and closes every notice tagged `card:<id>` for a card that no longer waits, so every state but `open`, `orphaned` and `held` counts. That runs on the device, so it goes without a push, and it works even when the phone had no connection as he answered the card.

The filters and the tag live in `web/notices.js`. The worker parses the same tag itself, and a test on each holds the two together.

The inbox also covers the time when no page runs. An answer or a close adds the card to the pending closes in `meta` under `notice-closes`, with the time for the next alarm to send them. The alarm then sends one push for the whole burst. Its payload is `{close: [ids]}`, naming the cards he answered within 1200 ms of the first, up to 50 of them.

`web/sw.js` recognises that message. It closes the notices it names, and it reports what `close()` did. The close leaves the screen as it was, and one burst costs one request per device.

A page sends its subscription again on every open, so `PUT /v1/push` keeps the marks and the last sweep a device gave rather than starting them over. Only a sweep that asked `close()` to remove something spends the page's measuring report, which the inbox needs before it sends a push that shows nothing. A page that opens with nothing to close sends that sweep in its place, once per page, so the owner route shows a device that looked even when it had nothing to close, and `sweep: null` means the page never ran the sweep. An inbox with nothing stale on the first open still keeps its measuring report for a sweep that can measure.

That push is silent, and two engines punish it. WebKit counts it against the subscription and removes the subscription after three, so an iPhone would quietly stop receiving cards ([bug 236863](https://bugs.webkit.org/show_bug.cgi?id=236863)). Chromium lets a few through and then posts its own notice, which would add a notice rather than remove one.

The inbox wakes only a device that reported both facts from its own page: that `close()` removed a notice there, and that its browser tolerates a silent push. `silentPushAllowed` in `web/push.js` says yes for Gecko, which documents neither penalty, and no for WebKit, Chromium and any engine it does not recognise. No close wakes an iPhone, and its subscription stays.

The first sweep that saw a notice prints one line and sends it to the inbox, which logs it and keeps it on the device, where `GET /v1/push/devices` shows the owner its counts and the moment it came. A sweep with nothing to close sends the line `your-attention: no notice was waiting to be closed`, or `no notice had outlived its card` when every notice belonged to a card still waiting, and the route shows that sweep too: a device with a sweep that found nothing is a page that ran the code. `your-attention: closed 2 of 2 notices` says `close()` works there. `your-attention: close() left all 2 notices in place` and `your-attention: this browser cannot list its notices, so an answered card keeps its notice` say it does not, and name which of the two failed.

**Message.** The plaintext is JSON with two fields, `{id, title}`: the card id, and the title cut to 100 characters with `…`. The text, the options, the agent and the tags stay in the inbox. The inbox encrypts the message to the device's `p256dh` and `auth` secret, with a fresh salt and one-time key each time. The push service cannot read it. The request is `POST <endpoint>` with `Content-Encoding: aes128gcm`, `TTL: 86400`, `Urgency: high` and `Authorization: vapid t=<ES256 token>, k=<public key>`. The token's `aud` is the endpoint's origin, `exp` is 12 hours away, and `sub` is the project's public address, which says nothing about the owner.

**Delivery.** The post answers at once, and the push runs on in the background. A failed push never changes, delays or fails a card.

- A 201 ends the try.
- A 404 or 410 says the push service forgot the device, and the inbox deletes it.
- A 429, a 5xx or a network error gets a retry after 0.5 seconds and another after 1.5 seconds, three tries in all, each limited to 8 seconds.
- Any other status ends the try and leaves the device saved.

The inbox records nothing about a failed push, so the next card tries again. Your own inbox lets the push run as a plain promise. The Durable Object hands it to `ctx.waitUntil` through the set of deliveries that webhooks use.

**Page.** The page serves these files from its own path, so the worker's scope is the inbox's address: `/` on your own inbox, and `/i/<inbox id>/` on a hosted inbox or behind a relay.

- `sw.js` is the service worker. On `push` it shows a notification titled "A card is waiting for you", with the card's title as its text and the tag `card:<id>`. A push it cannot read still shows the title alone, since a browser requires a notification for each push. The one exception is a push whose message is `{close: [ids]}`. The worker closes the notices of those cards and reports once for each outcome what `close()` did. On a click it closes the notification, then focuses an open page of the inbox and moves it to `#card=<id>`, or else opens a window at that address. It does not cache anything or answer any request.
- `notices.js` holds the tag each notice has, plus the notices a sweep closes and the line it reports.
- The page's own notification, while push is off, tags itself with the card's id. `getNotifications()` lists only the notices a worker raised, so a sweep cannot close that one.
- `manifest.webmanifest` sets `display: standalone`, a `start_url` and `scope` of `./`, and the icons `icon-192.png` and `icon-512.png`. `apple-touch-icon.png` is the iPhone's Home Screen icon, and `icon.svg` is the source of all three. An iPhone delivers push only to a page on its Home Screen, from iOS 16.4.

The **Notify me** switch stays on the page and picks its state in this order:

1. A page that is not a secure context, which means plain http other than a loopback address such as `localhost`, `127.0.0.1` or `[::1]`, shows the switch greyed out with "needs an https address".
2. An iPhone or iPad page outside an installed app shows "add this page to your Home Screen first".
3. A browser with neither push nor the Notification API shows "this browser cannot show notifications".
4. A denied permission shows "the browser blocks notifications".

A switch that is already on stays usable in each of these states, so the person can turn it off. Where push is missing but the Notification API works, the switch keeps its older job, and the page notifies while it is open. Everywhere else, the first tap on the switch requests permission, registers the worker and subscribes the browser. The page then sends `PUT /v1/push`. Turning it off sends `DELETE /v1/push` and unsubscribes. A page that opens with push already on sends `PUT /v1/push` again with the groups it collapsed, so an inbox that dropped the device learns it back. A page that had the older switch on keeps its older notifications until the person flips the switch, so an upgrade never starts sending titles to a push service on its own. While a device gets pushes, the page does not raise a notification of its own, so a card notifies once. That includes the notification that ends focus mode, which the push already replaced.

Your own inbox serves its page over plain http, so a phone on the local network cannot turn push on. Over an https relay, or at a loopback address, it can. The inbox sends each push from the computer that runs it, which must reach the push service.

## Pages

`GET /v1/state` returns `{cards, answers, presence, presenceHidden, states, priorities, levels, settings, guidance}`. `cards` has one summary for each card except the cleared ones, enough for the queue, the levels, presence and the answer states:

- `id`, `agent`, `kind`, `title`, `priority`, `asked`, `status`, `statusAt`, `rating`, `proposedBy`, `from`, `follows`, `followedBy`, `deliver`, `version`, `createdAt`, `updatedAt` and `expiresAt`, as on the card. The queue labels a system card that has `proposedBy` with that agent's handle, or its session name when it has none, and groups by last modified from `updatedAt`, `statusAt`, the answer's `savedAt` and `closed.at`.
- `tags`, at most 10, with each key and value cut to 100 characters. `origin` keeps `name`, `handle`, `harness` and `cwd`: the queue groups by the handle or the name, priority rules read the harness, and the section that sends an agent a card searches the working directory.
- `closed`, with its outcome cut to 300 characters, and `triage` with its `state` only.
- `links`, the ids that the text links with `[[card-id]]`, at most 20, and `preview`, the first 300 characters of the text.
- `rev`, which changes with every change to the card or its answer.

`presence` sends the rows a client reads, never every row the inbox keeps, and `presenceHidden` counts the rows it leaves out. A connection keeps one while it is open, and the inbox counts it online through the short grace after it closes. The row of an agent that left stays for an hour, because Bellwether counts an ancestor alive that long ([A card whose agent retired](#a-card-whose-agent-retired)). A row of an agent that a shown card or a pin names stays as well, because the card's presence pill, the pin, the guidance form, the queue and both ends of a change of hands read its name. Any other row belongs to a session gone days ago, and the state leaves it out. The inbox keeps those rows for 30 days, and `GET /v1/agents?q=` searches them. An inbox that kept 3,000 rows of sessions gone for days answered 5.6 KiB instead of 775 KiB, and sent 6 rows instead of 3,006.

`GET /v1/agents?q=<text>` answers the owner with `{agents, more}`: the presence rows whose agent id, session name, handle or herdr pane carries the text, anywhere in it and whatever the case, the rows of a connection now first and then the most recently seen, at most 50 of them, each without the token. `more` says when the inbox had more rows to give than the 50 it sent. An empty `q` answers no row, since the section lists the online ones from the state itself. An agent token gets 403.

`answers` has `{version, savedAt, deliveredAt, readAt, forcedAt}` for each answered card, and `undelivered` or `held` while the answer has not gone. The values and the comment come with the card. `GET /v1/cards/<id>` returns `{card, answer, state, rev}`, where `card` is the whole card and `rev` is its summary's. The page and the terminal client fetch it when a card opens, and fetch the card after it in queue order, and the card it follows, ahead of time. So moving to the next card draws at once. A copy whose `rev` differs from the summary's is out of date, and the client fetches it again, while it keeps the old copy on screen.

The inbox writes each summary into a collection of its own, each time the card or its answer changes, and deletes it when the card is cleared. So `GET /v1/state` reads small rows of the shown cards only. A cleared card gets a `cleared` row `{id, archivedAt}` instead, which the inbox writes when the person clears the card, so the oldest clearing comes first. An inbox stored before summaries or cleared rows writes them once when it starts. Both builds send summaries, so the page and the terminal client use one protocol.

An inbox built with `shownCardLimit` shows at most that many cards. A new card past the limit answers 507 until the person clears answered or closed cards, and so does a pairing request, whose card would pass it. A revision of a shown card still goes in. The Cloudflare build sets the limit from `SHOWN_CARDS_LIMIT`, 500 in `wrangler.jsonc`, so its state fits 10 ms of CPU time. Your own inbox has no CPU limit and shows every card. `GET /v1/events` sends `change {card}`, `presence {agent, online}`, and `code` when the page source changed. A page refetches the state once for a burst of `change` events rather than once per event: it waits a moment after the first change, and every change that arrives in that moment joins the same read. One answer sends two changes, so it costs the page one read. The page also folds the answer that the reply returns into its own state, so the outbox shows the answer before that read arrives. On `code`, a hidden page reloads at once. A page someone looks at reloads once nothing has happened on it for 3 seconds and no field has focus, so it never takes a field away while the person types. Drafts and the scroll position come back after the reload. When the agent revises a card while the person answers it, the form stays in place with its text and focus, and shows the new version. A pick records the option's id and label, so a revision that drops or relabels the picked option drops that pick.

The tab icon is the ✋ emoji, `web/favicon.svg`. While a card waits for you, the page switches it to `web/favicon-waiting.svg`, which adds a red dot.

`your-attention open`, `open --link` and `login-url` get a sign-in code from `POST /v1/sign-in-codes` with the owner token of the inbox this machine runs. On a machine that runs none, they use the inbox it paired with as owner. `your-attention pair --role owner` saves that pairing in `owner.json`, and an agent pairing stays in `client.json`, so an owner pairing never replaces the agents' token. An owner pairing that an older version saved in `client.json` still works. On a machine paired only as an agent, the inbox answers 403. The command, and `your-attention tui`, then say to pair as owner with `your-attention pair <url> --role owner`. The command says no inbox runs on the machine only when it runs none and paired with none. A cloud inbox's sign-in page says that its address doesn't sign a browser in by itself, and names the commands that do.

The phone button, left of the GitHub mark, opens a QR code that opens the inbox on a phone, signed in. The page gets a sign-in code from `POST /v1/sign-in-codes`, which only the owner may call, and the QR code encodes the page's own address with `#signin=<code>`. The phone sends the code to `POST /v1/login {code}`, which gives it its own owner token, named for the time it signed in, so you can revoke the phone alone. A code works once, for five minutes, and an owner may hold five at a time. The dialog gets a fresh code 30 seconds before the current one expires. The owner token never goes in the QR code.

Under the QR code, the dialog shows the sign-in link that the QR code encodes, and a **Copy the sign-in link** button that copies that exact text. A phone whose camera opens the wrong browser gets the link pasted into the right one. When a new code replaces the old one, the link, the QR code and the button follow it, and a copy of the old link stops showing as copied. **Copy the address only** copies the address without a code. When the inbox refuses a code, the dialog shows its reason, and the QR code and the button give the plain address.

The terminal draws the same one-time code, so a person at the computer scans it with a phone camera instead of retyping a long address. `your-attention login-url --qr` prints it above the link, and `your-attention qr` prints it alone. The code is a credential, the same one the dialog shows, so a command prints it only to a terminal; a pipe, a log or a file gets the link, and stderr says why the code is missing. Nothing that a reader could reuse follows the code. `--style half|blocks|ascii` chooses the drawing: `half` puts two module rows on each line, `blocks` one, and `ascii` uses `##` for a font that spaces half blocks badly. `half` and `blocks` wrap each line in reverse video, so the modules read dark on a light background whatever theme the terminal has, which is what a camera needs, and `NO_COLOR` does not undo it. The code names the inbox's first network address when the inbox runs on this machine, as the page's QR code does, so a phone on the same Wi-Fi opens it, and a hosted or paired inbox keeps its own address.

Each code also has a short form for a device with no address bar, such as an iPhone Home Screen app, which keeps its own storage apart from Safari. `POST /v1/sign-in-codes` answers `{code, short, expiresAt}`. `short` has 8 characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ`, which leaves out 0, 1, I, L and O. The dialog shows it as two groups of four, such as `K7QM-3XTP`, and `your-attention open --link` prints it under the link. The sign-in page has a field named "Sign-in code or link". It takes the short code in any case, with spaces or a dash, the long code, or a whole sign-in link, and sends the code to `POST /v1/login {code}`. A pasted `#token=` link sends `{token}`. Using either form of a code ends both.

The short code has about 39.6 bits, so the inbox counts wrong ones. After 10 wrong short codes within 15 minutes, it refuses every short code with 429, `retry-after` and the minutes to wait, until the oldest of those guesses is 15 minutes old. The count covers the whole inbox, since a guesser can change address. The inbox keeps it in `meta` under `signin-guesses`, so a restart or a hibernation leaves it intact. A guess hits one of at most five live codes with odds of 5 in 31^8. At 350,400 guesses a year, someone who never stops guessing gets in with odds of about 2 in a million a year, even with five codes alive all year. The limit leaves the long code alone, since its 128 bits need none, so the QR code and a copied link still sign a device in while typed codes wait. Text that cannot be a code at all, such as the wrong length or a letter outside the set, does not count as a guess. When the page runs on `localhost` or `127.0.0.1`, the dialog reads `GET /v1/addresses`, which only the owner may call. Its answer lists the computer's `.local` name, then its IPv6 and IPv4 addresses on the local network, such as `http://my-computer.local:4815`, when it listens on every interface. It leaves out tunnels, VPNs and container bridges. `serve` listens on `::` by default, which takes IPv4 and IPv6, and on `0.0.0.0` on a machine without IPv6. A VPN that sends the network's IPv4 into its tunnel often leaves IPv6 alone, so a phone still opens the inbox over IPv6. The QR code then encodes the first of them, and the dialog shows the next one in case the phone cannot resolve `.local` names. An inbox that listens on `127.0.0.1` only lists none, and the dialog says a phone cannot open it. `qrcode-generator` draws the code, served at `vendor/qrcode.mjs`.

The devices button, left of the phone button, lists the keys to this inbox. Each row gives a token's name, what that key does, the day it was created, and whether it skips the PIN, from `GET /v1/tokens`, which only the owner may call. Signing a device out asks first, then sends `DELETE /v1/tokens/<id>`, so a phone left behind or a browser on a shared computer ends without touching the other keys. Revoking the token that the tab uses signs that tab out, and its next request shows the sign-in steps.

The templates button, left of the devices button, opens the templates and widgets agents saved. A dialog lists every name twice over, Templates and Widgets, each newest save first, with its newest version, how many versions it keeps, the agent that saved that version, and the day it did. The inbox's own widgets, such as mermaid, are built in and stay out of the list. Opening a name shows every version as a button, the note each version answers, the `when` and `response` of a widget, and that version drawn with sample values beside its source. The drawing comes from `POST /v1/preview`, which fills the template or places the widget with each placeholder set to its own name and stores nothing. A body that does not read whole says so above its drawing, with the fault, so a bad version is visible without a card that places it. The dialog is read-only: no route retires a version, and the inbox refuses a save past 50 versions of one name, so each version it holds stays listed.

On a screen 760 pixels wide or less, the page puts the queue below the card, and a button above the card says how many cards wait and scrolls to the queue. The bar scrolls away with the page. A connected inbox shows as a dot, and a lost connection keeps its words. Fields use 16-pixel text, so iOS does not zoom into them.

### A comment on selected text

Dragging over the words of a card offers a small comment icon at the end of the selection, and a click opens a short form under those words: the selection in a muted line, a text box, **Add comment** and **Cancel**. **Add comment** takes the remark into `comments`, and it then waits under the card's text with its quote above it until **Send answer** carries it. **Add comment** closes the form and clears the selection. Escape closes the form without adding the remark, and a click outside it closes it too. Neither takes what the person typed: the text waits in local storage by the words it is about, and the next opening of the form over those words brings it back. The form keeps the quote it opened with, and what the person typed, while the field has focus, since focusing the field ends the selection. A pointer that lands on the card starts the icon over. A scroll takes the icon away, since its place moved with the text, and the form does not go with it: a field that takes focus, or a phone's keyboard, scrolls the page under a selection. The page reads the selection and cancels no pointer event, so a phone's own selection handles keep working: there the icon is 44 pixels across and sits below the handles, and the form stays within the width of the screen. A selection that is only a link doesn't offer an icon, and a release over a link after a drag follows neither the link nor its tab. The inside of an HTML card's frame belongs to the frame: only its title and text take a remark. A revision diff and an agent's reply show what the card said before, so they take no remark either.

The remarks this device keeps for a card wait in local storage as `remarks:<id>`, beside a draft, and the text of a remark the person has typed and not added waits as `remark-draft:<id>`, by the words it is about. A remark leaves that list when the person removes it, when the inbox accepts the answer that sends it, or when the person dismisses the card. An answer the inbox refuses leaves the remarks where they are, for the next try. Each one shows its quote in a muted line above the remark. Once the answer went, the card lists the remarks of that answer under the same text, as sent, and no **Remove** button remains. When the agent revised the card and the quoted words are gone from it, the remark says so and keeps its quote, because the person answered a version that still had those words. The **Your answer** line lists each quote beside its remark as the agent reads it.

### Focus mode

A button with a focus icon is at the top right of the open card, and Command+period on a Mac or Control+period elsewhere does the same. It turns focus mode on, starting with that card. The card then fills the screen, on a computer and on a phone. The page hides the bar, the queue, the border that resizes the queue, the count above the card on a phone, and the notices. The card spans the width of the window, and its content takes a column at the center, 108 characters wide or the window less 16 pixels on each side, whichever is narrower. Tables, code blocks, diagrams and fields use the whole column. Paragraphs, lists, quotes and the page's own plain text keep a line length of 72 characters, at the column's left edge, because a 108-character line is too long to read well. That plain text is the notes, the lines of a revision's changes and of a guidance proposal, a pushback's reason and comment, the summary of your answer to the card before this one, a closed card's note and your unsent draft. The page scrolls the card alone. The focus button stays at the top right corner of the window while the card scrolls, so the person can always leave.

**Skip for now** answers the skip key that `web/shortcuts.js` declares in `SKIP_KEY`, with the modifiers that key lists for each platform. The next card opens in queue order.

The button's tooltip spells the key while the pointer rests on the button or the keyboard focuses it, drawn as the page draws an icon's tooltip. It takes no room, so the button measures as it does without a key, and it stays out of the button's name, so a screen reader reads the label alone. A key pressed in a field belongs to the field. The shortcut does nothing there.

Focus mode belongs to the page, not to one card. An answer, a dismissal, Skip for now, a link to another card and the back button open the next card as they do outside focus mode, and that card fills the screen with focus still on, scrolled to its top. A link inside a card keeps focus on and opens the linked card, because the person follows it to keep reading. When no card waits, the pane says that nothing needs you, full screen, with the focus button at the top right, and the next card that arrives opens there.

While focus is on, the page doesn't raise a notification for a new card, and it plays no sound. The open card still follows the inbox, so a revision, an answer from another page and a close show in place. A card that closes while focus is on stays open under its closed line. A count on the button says how many waiting cards arrived since focus began that the person hasn't opened. A card that arrived during focus leaves the count once the person opens it, since they have read it, and the notification at the end leaves it out too. New page code waits until focus ends.

Focus ends when the person presses the button again, presses the shortcut, or presses Escape outside a field while no diagram is open full screen. The page then draws the bar and the queue again, scrolled where they were when focus began, with the same groups collapsed and the new cards marked new. It raises one notification that lists every card that arrived and that the person didn't open, unless there is none. The notification leaves out a card in a collapsed group, unless it is at the highest level, as the notification for one arrival does. A second Escape clears the card pane, as it does without focus mode.

Each tab keeps its focus mode in local storage, under its own viewer id: the cards listed when focus began and each card opened since, and where the page and the queue were scrolled. A reload keeps focus mode, and another tab of the same browser doesn't share it. The terminal client has no focus mode.

## Passkeys

A passkey is a WebAuthn credential that opens the same tab as the PIN. It works beside the PIN and never replaces it. A person can lose the device that keeps the key, and a browser may have no authenticator. A phone at a plain HTTP address has no WebAuthn either. The gesture returns the `unlock` token of `POST /v1/unlock`, and `pinGate` then checks each route, page socket and file ticket exactly as it checks a typed PIN.

A browser runs WebAuthn only in a secure context, so the page offers a passkey at `http://localhost` and at every https address, and never at an IP address or a plain HTTP LAN address, where the RP ID would be an IP literal that no authenticator accepts. The inbox reads the browser's `Origin` header, and that host name is the RP ID. The header is not the check: `clientData.origin`, which the authenticator signs, must equal it, so a copying page cannot obtain a credential bound to the inbox's own RP ID.

`POST /v1/unlock/passkey/options` gives one challenge, kept in `meta` under `passkey-challenge:<challenge>` with the owner token that asked, the origin and the minute it was made. It ends after 5 minutes, and one token has at most 4 at once, of at most 32 for the inbox. `allowCredentials` names the credential ids of this inbox's passkeys of that origin alone, so the browser cannot offer a credential another inbox of the same host enrolled, and such a credential cannot verify. `passkeys.unlock` removes the challenge from storage before the first `await`, so one assertion opens one tab, and then checks these, in this order: the document type is `webauthn.get`, `clientData.origin` is the request's origin, the credential is one this inbox stores, the origin and RP ID match the ones it was enrolled on, the `rpIdHash` is the SHA-256 of that RP ID, the user-presence and user-verification flags are set, the signature verifies over the authenticator data and the SHA-256 of the client data, and the signature counter did not go back, except that a synced passkey keeps it at zero. A refusal answers 401 with the reason, and the PIN's own state does not move. The inbox counts typed keys alone, so a wrong PIN still spends a try and starts or extends a lockout, and a passkey changes neither the count nor the lockout.

`POST /v1/passkeys` enrols one, after `POST /v1/passkeys/options` hands the page its options. Both calls need an unlocked tab, and both carry the key of the PIN it knows, while a token of the machine that runs the inbox skips both checks. A locked tab gets 423, and a tab that brings no key gets 403. So a stolen cookie or sign-in link plants nothing that keeps working once the cookie is gone. The client draws the attestation with `attestation: "none"`. The inbox takes ES256 and RS256 credentials. It reads the credential id and the COSE public key out of the authenticator data, and applies the same origin, RP ID and user-verification rules. It then stores the credential id, the public key as a JWK, the algorithm, the transports, a label, the origin, the RP ID, the signature counter it last saw and the times in `meta` under `passkey:<id>`, where `id` is the first 16 hex digits of the SHA-256 of the credential id. An inbox holds 20. The credential's private key stays in the authenticator, which the inbox never receives.

`DELETE /v1/passkeys/<id>` removes one, and it needs the same `current` as adding one: a tab with a live unlock token sends the key of the PIN it knows, and a token of the machine that runs the inbox skips it. `DELETE /v1/pin` removes every passkey with the PIN, because a passkey opens the same tab as the PIN, and a PIN set afterwards must not bring an old credential back. `your-attention pin reset` sets a new PIN and leaves the passkeys in place; a device that was lost is signed out with `DELETE /v1/tokens/<id>`, from the row that `GET /v1/tokens` lists, or its passkey is removed here. `GET /v1/pin` reports how many passkeys the inbox holds, so a locked page shows the button when there is one to try. The count names the credentials of the whole inbox, and a passkey belongs to one origin, so a tab at an address with none answers 409 on its options route: the page then removes the button, and the sentence it shows asks for the PIN.

## The terminal client

`your-attention tui` is a second front-end, for a terminal. It calls the page's routes, with an owner token in the `Authorization` header: `GET /v1/state`, `GET /v1/cards/<id>`, `POST /v1/cards/<id>/answer`, `/open` (herdr focuses the card's own pane, and a hosted inbox answers 501), `/release`, `/force`, `POST /v1/archive`, `POST /v1/focus` for herdr session links, `POST /v1/cards/<id>/dismiss`, `PUT /v1/settings` for **Group by** and the pins, and `GET /v1/attachments/<id>` for the text of Markdown, CSV, JSON and plain files. It follows `/v1/ws?page=1&viewer=<page id>`, with `GET /v1/events` when the socket never opens, and refetches the state on each `change`. Its page id starts with `tui-`, and it reports `POST /v1/person/<page id>` as a page does. The terminal's focus reports set `visible`. When the inbox answers 423 with `locked`, the client asks for the PIN in the terminal, derives its key with the salt and iterations of `GET /v1/pin`, and sends `POST /v1/unlock {key}`. A terminal holds no authenticator, so it types the PIN and never offers a passkey. It keeps the unlock token in memory for the life of the process, and sends it in `x-your-attention-unlock` and in `unlock=` on the page socket. It never stores or prints the PIN, and a socket closed with 4423 makes it ask again.

The client builds each card's OpenUI Lang with `cardSource` from `web/answers.js`, the page's own code, and parses it with `@openuidev/lang-core` and the page's component list in `src/adapters/openui-library.ts`. The inbox checks bodies against that same list. Each field keeps its value as the page's renderer stores it, in `{form: {field: {value}}}`, so `formValues` and `answerValues` from `web/answers.js` give the same answer for the same picks. Broadcast and HTML cards get forms of their own, with the page's buttons. A secret field seals its value with `web/sealed.js` in the client's process. The client queue comes from `web/queue.js`, also shared with the page, so the sections, Skip for now and the card after an answer follow the page's order. The `d` key dismisses the card on screen, as the page's **Dismiss** button does, with the draft its fields hold, and `p` pins or unpins the open card's value of the queue's grouping, a tag value or an agent. A click on a group heading, or **x** on the open card, collapses or opens that group, and its cards then leave the list and the Skip order as on the page. The client keeps the collapsed groups in `tui.json` in the home directory, by inbox, so each device has its own.

The client never runs an HTML card's scripts. For an HTML card, a chart or another component it can't draw, it shows a line with the card's address on the page, `<inbox url>/#card=<id>`. It drops escape sequences, other control characters and bidirectional overrides from every card field before it writes them to the terminal. A selection in the terminal belongs to the terminal, so the client offers no remark on selected text. It draws the remarks an answer carries in the summary of that answer, as it draws the comment.

## Search

`GET /v1/search?q=<words>` matches each word as a prefix, over card text, its tags, answer comments and the remarks on selected text. The Node build uses SQLite FTS5. The reply is `{results, nextCursor?}`, and each result is `{card, answer?, state}`: the whole card, its answer when it has one, and the card state itself, such as `open` or `orphaned`. A result shows its tags, its agent, and its posted and updated times, so a caller finds the common facts without a read per card. `answered=1` keeps only cards the person answered.

The route takes filters, which combine with the words and with each other, and which work alone. Leave `q` out, or send an asterisk alone, to list every matching card. `state` takes one card state. `tags` takes a tag key alone, `repo`, or a key and value, `priority=P1`, and a call that repeats the parameter keeps only the cards with every tag named. `agent` keeps the cards one agent posted, by its id or its session name. `since` and `before` take epoch milliseconds or an ISO date, and keep the cards posted or updated at or after, or at or before, that time. `links` takes a card id or URL, and keeps the cards whose text links it. `triage_feedback` keeps the cards with [feedback on triage pushback](#feedback-on-triage-pushback). A word search returns the best match first, and a listing with no words returns the card with the newest change first.

`limit` sets the page size, 20 by default, and no call returns more than 100 results. When more cards match, the reply carries a `nextCursor`, and the next call passes it as `cursor` to read on. The cursor records a place in the matching list, so every page says whether more follows.

`GET /v1/cards` lists the cards its caller may read, all of them for the owner and its own for an agent, in the order they were posted. It takes the same filters except `q`, and returns `{results, nextCursor?}` with `{card, state}` for each card. Without `limit` it returns every matching card. With one, it pages the same way as a search.

A client from before the paged reply maps over the plain array it used to read, so both routes keep that answer for a request that names none of the filters, the cursor or `format=page`: the search answers `{card, answer?}[]` and the listing answers `{card, state}[]`. The client of this build sends `format=page` on every search and listing, because a plain word search carries no filter to tell the two callers apart. A request with only a filter gets the paged reply as well.

### The search field in the page

The page's bar has a search field that doesn't call the inbox. It reads the card summaries from `GET /v1/state`, and the whole card and answer of every card the page fetched from `GET /v1/cards/<id>`. Typing never fetches a card. An unfetched card matches on its summary alone.

A query splits on spaces. A card matches when every word is a case-insensitive substring of one of its fields. `a.b(` matches those characters, since words have no pattern syntax. The fields are the title, the tags as `key: value`, the session name, the `from` name, the agent id, the status, the text, the recommendation, the options, the questions, the replies, the answer comment, each remark on selected text with its quote, the values, and the outcome of a closed card. Before a card's first copy arrives, its text field is the start of the text from the summary.

The queue lists the matching cards in the sections and groups it already has, and drops a section with no match. Above the list, a line counts the matches. Highlights mark a match in the title. A match elsewhere adds one line under the title, with the field's name and the text around the match. Clear still counts every answered or closed card, because it removes all of them. The open card stays on screen when the search hides it from the list, and Skip for now moves through the matching cards.

Command+K on a Mac and Control+K elsewhere focus the field and select its text, from anywhere on the page. The open card's fields keep their text. The other modifier does nothing here, because Control+K deletes to the end of the line in a Mac text field. Escape clears the field and gives focus back. The terminal client has no search field yet.

## Discovery

On a LAN the inbox advertises `_cardinbox._tcp` over mDNS, with the TXT record `v=1`, `id=<inbox id>`, `pair=/v1/pair`. `your-attention serve --no-mdns` turns the advertisement off.

## The command line

One table in `src/cli-usage.ts` lists each command of `your-attention`, its usage lines and one sentence for each option. `your-attention help` prints the list from that table, and `your-attention <command> --help`, `-h`, or `your-attention help <command>` prints one command's entry and exits 0. The command prints its help before it reads any required argument, so `your-attention pair --help` works without a url.

Every command reads its arguments through one parser. An unknown option, an option without its value, or a wrong or missing positional argument prints `your-attention <command>: <problem>` and the usage lines to stderr, and the command exits 2. An unknown command exits 2 as well. Other failures keep exit status 1, and an unexpected error keeps its stack trace.

`your-attention footer` prints one segment of a status line: the number of cards waiting for the person, then an OSC 8 link to each of the first few, so it reads `3 cards 1 2 3` with each digit opening that card at `<inbox url>/#card=<id>`. It counts the three states where a card waits for the person: `open`, `held` and `orphaned`. A card in `in-triage` is still being checked, and one in `answered` or `delivered` waits for its agent in the outbox, so neither counts ([DP23](PRINCIPLES.md#dp23-answered-cards-go-to-an-outbox-then-to-sent)). The links follow the page's queue order from `web/queue.js`, with the inbox's grouping and pins: the inbox's own system cards first, then pinned groups, then the rest by priority level and arrival, except a card the inbox asked for, which comes last. `--max` sets how many links follow the count, 5 by default, and leaves the count whole. The verb reads `GET /v1/state` with an owner token, found as the other commands find one: `YOUR_ATTENTION_URL` with `YOUR_ATTENTION_TOKEN` first, then the inbox this machine runs, then the owner pairing. It prints nothing when no inbox answers, when no card waits, or when the reply is not a state, and it exits 0, because a status line must never show an error and must never stall: the request gives up after 2 seconds. It prints the count and the digits alone, so an agent's words never enter the status line.

`your-attention login-url` prints a sign-in link that signs one browser in, once, within five minutes. `open` hands that link to the browser on this machine at the address where the inbox answers on it, which resolves even where the computer's `.local` name does not. `open --link` prints the link with the short code that a device without an address bar takes, and that link names the network address a phone opens. `login-url --qr` draws the link as a QR code above it, then prints the address it encodes and the line that names when the link stops working, and `open --link --qr` draws the code above the link it already prints. `your-attention qr` draws the code alone and prints nothing else, so a wrapper can put it wherever it belongs, and `login-url` without `--qr` prints the link alone on its line, so a script takes either. `--style half|blocks|ascii` chooses how the code is drawn. The QR code is a credential, so `--qr` and `qr` print it only when stdout is a terminal: a pipe, a log or a file gets the link instead, and stderr says why the code is missing. Nothing that a reader could reuse follows the code in either case.

A part of this project that runs for a long time writes its records to `<home>/<name>.log` rather than to the terminal of the session it runs in: `pi-extension.log` and `pi-prompt.log` for the pi extension, `triage.log` and `pr-watch.log` for those services, and `herdr-blocked.log` for the herdr sidecar. pi draws its session on the terminal behind stderr without capturing it, so a log line written there lands above the person's prompt, in the middle of a screen that is not a log. Each file keeps one older file, as `<name>.log.1`, once it reaches 256 KiB, and a file that cannot be written loses its lines alone. `YOUR_ATTENTION_DEBUG=1` copies each record to stderr as well, for a person watching a session on purpose. A failure a person has to see is a tool result or a card, never a line of log.

## Starting and stopping your own inbox

`your-attention serve` runs the inbox in the foreground. `your-attention start` runs `serve` in the background with the same options, and returns once the inbox answers. Its output goes to `serve.log`. The inbox writes its address to `server.json` and removes the file when it closes.

`your-attention stop` sends `POST /v1/shutdown` with the owner token, and waits until the inbox no longer answers. Other tokens get 403. When a launchd or systemd service runs the inbox, `stop` stops the service, because the service manager restarts an inbox that exits. The Cloudflare build has no shutdown route.

`your-attention service serve|triage|pr-watch|bellwether --write` writes a launchd agent on macOS, at `~/Library/LaunchAgents/dev.your-attention.<name>.plist`, or a systemd user unit on Linux. The unit carries the `PATH` of the shell that wrote it, and `YOUR_ATTENTION_HOME` and `HERDR_BIN_PATH` when that shell sets them, because a service manager gives a unit a short `PATH` that finds neither `herdr` nor a secret source's tools. It carries `BELLWETHER`, `BELLWETHER_HOME` and `BELLWETHER_DAEMON_SOCKET` the same way, because the watcher finds its command and its daemon from those. The launchd agent runs when it loads and restarts when it exits, and the systemd unit starts at login and restarts after 2 seconds. Loading the agent into `gui/$(id -u)` puts it in the person's desktop session, which a login at the console creates; a unit loaded from an SSH login ends with that shell.

`your-attention status` reports the machine rather than changing it. The report starts with whether the inbox this machine runs answers, and gives its address, pid, inbox id, protocol, PIN state and usage setting. The state row is the verdict and the address row is the reading. An inbox that answered reads `running`, with `reachable` beside its address. One that answered with something else, or that nothing answers at all, reads `not running`, with what the probe saw beside the address. A probe that did not finish reads `could not tell whether it is running`, with the reason beside the address, and the report suggests no `start`, because a second inbox would take the same home. `your-attention start` asks the same question, and refuses to begin when the probe did not finish. Every read the report makes carries the same two seconds and the same split between a reading and its absence: a call that does not finish keeps its row and says what stopped it, as `PIN unknown: timed out after 2 seconds`, `usage counts unknown: ...`, and `not read unknown: ...` for the answers this machine has not read and for the answer webhooks. A row that vanished would read as a section with nothing to report, which is a fact the report never learned. Next come the home directory, its database size, the token files in it, the launchd or systemd unit, and `serve.log`. Each inbox this machine paired with follows, from `client.json` and `owner.json`. A pairing's line says what its address does: `reachable` when `GET /v1/info` answers with the name `your-attention`, or what the probe saw instead, such as `no answer: timed out after 2 seconds` or `no answer: connection refused`. The line then says what the pairing's token does, from an authenticated `GET /v1/unread`: `approved`, `rejected: 401 unrecognised token`, or `unknown` and what stopped the call, so a timeout never makes an approved token look rejected and a refusal never hides inside a timeout. `YOUR_ATTENTION_URL` and `YOUR_ATTENTION_TOKEN` appear by name when they are set, since the client reads them before the files. The report prints the names of the three token files and of those two variables, and never a value from any of them, so a secret stays out of the scrollback. It exits 0 whether or not an inbox runs, and says which command starts one unless the probe did not finish, where a start could put a second inbox on the same home.

## The Cloudflare build

`src/cloudflare/worker.ts` runs the same core on Workers. It doesn't bundle mermaid or the OpenUI parser, since the clients check diagrams and bodies, as [Checks on the client](#checks-on-the-client) describes. Each inbox is one Durable Object, `InboxObject`, which keeps its state in the object's SQLite database, with FTS5 for search, and file bytes in R2 under the object's id. FTS5 finds an entry fast only by its row id, so a `search_rows` table gives each card the row id of its entry, and replacing or removing a card's entry costs the same however many cards the inbox has. The object hibernates when idle:

- Each agent WebSocket keeps its agent id and token in the socket attachment, so the object reconnects every socket to the inbox when it wakes, and presence stays as it was. The socket itself stayed open, so a wake doesn't send `hello` again: an agent gets `hello` once per socket it opens.
- While it hibernates, the object answers `{"type":"ping"}` with `{"type":"pong"}` through the runtime's auto-response, and while it runs it answers on its message path. The object also stamps each ping it answers, in the socket's attachment, and the runtime stamps each auto-response pong. A socket closes when the later of those two stamps, or its opening when it has neither, is 5 minutes old, and the close logs which stamp set the deadline. So the object notices a silent socket only when its alarm wakes it. With one socket open, the object wakes about 300 times a day for heartbeats, and an agent whose client stops sending pings shows offline 5 minutes after its last ping or pong.
- The object sets its alarm for the earliest of three times: the next moment `sweep()` or `purge()` has work, from `nextDeadline()`, 5 minutes after the oldest of the open sockets' liveness clocks, and 10 seconds after each socket that has not signed in opened. It doesn't set an alarm for any other time. The alarm awaits `purge()`, so R2 has deleted a purged card's files before the alarm returns. The floor keeps alarm runs at least a second apart, and a deadline that was already past when the last run started waits a minute before the next try. Such a deadline did not clear: a socket the platform still lists after the object closed it, or a purge that freed no room, used to bring the alarm back every 50 ms, which ran 310,000 to 538,000 alarms a day in November. A run that leaves a deadline overdue logs `alarm-overdue` with its kind and the runs in a row, and a minute that holds more than twenty runs logs `alarm-storm`, so the next storm shows up in the logs rather than in the bill.

With `MODE` set to `single`, the Worker serves one inbox, whose owner token is the `OWNER_TOKEN` secret. With `MODE` set to `hosted`, it serves many:

- `POST /new {invite, pin?, neverAsk?}` takes one use of an invite code and returns the address of a new inbox and its owner sign-in link. `pin` is `{key, salt, iterations}`, which the landing page derives with `/pin-key.js`, as for `PUT /v1/pin`. With a `pin`, the inbox starts with that PIN, and the answer adds `unlock`, which the landing page puts in the tab's `sessionStorage` before it opens the inbox. KV keeps `invite:<code>` as `<uses> <moment>`, where the operator sets both, and a registry Durable Object counts the uses taken, one request at a time. The object reads the clock, so a code past its moment is refused even if the key is still stored.
- Each inbox is at `/i/<id>/`. The person bookmarks the address and keeps it private. The address signs a browser in, and the PIN, when there is one, unlocks each tab.
- The operator manages invites with `wrangler kv key put invite:<code> "<uses> <moment>" --expiration-ttl <seconds> --binding INVITES --remote`, where the moment is when the code stops, such as `2027-01-01T00:00:00Z`. The TTL gives the key its own life in KV, and the registry refuses the code past its moment as well, so a key the store kept cannot be spent. Codes need 20 characters or more, such as the 128 random bits of `openssl rand -hex 16`, and the Worker refuses a shorter one before any lookup. A value with no moment is refused, because a code minted before codes expired would otherwise create inboxes for ever.
- An address is 20 random hex digits and 12 hex digits of an HMAC over them, keyed by the `INBOX_ID_SECRET` secret. The Worker checks the HMAC, so a guessed address costs no KV read and reaches no Durable Object. Changing the secret makes every address invalid.
- Each inbox's sign-in cookie has the path `/i/<id>/`, so signing in to one inbox leaves another one's cookie alone.
- Each inbox keeps its own VAPID key and push devices in its Durable Object, and the Worker serves the service worker, manifest and icons under `/i/<id>/` like the rest of the page. [Web Push](#web-push) says what pushes. A push runs under `ctx.waitUntil`, so a slow push service never delays the card, and it costs a request to the push service for each device.

The Worker counts each request before it reaches a Durable Object, with two Workers rate limiting bindings, and answers 429 past them. `LIMITER` counts signed-in calls per inbox and client address, 300 a minute. `ANON_LIMITER` counts calls without a token per client address, 100 a minute, including `POST /new`. So a stranger without a token can't use up the owner's budget. Both limits are approximate, since Cloudflare counts per location. The hard limits are the budgets each inbox applies itself:

- 100 MB of files over the inbox's life, from `UPLOAD_LIMIT_BYTES`.
- 20 MB of database storage, from `STORAGE_LIMIT_BYTES`. The Durable Object adds up its rows once, then adds or subtracts the size of each write. A post reserves its card's room from its first await, so two posts that arrive together cannot both fit under the same room.
- 2,000 file downloads a day for each client, from `ATTACHMENT_READS_PER_DAY`. A download of a file the lifecycle rule deleted costs nothing.
- 500 cards on show, from `SHOWN_CARDS_LIMIT`.

R2 deletes each file 30 days after its upload, by the lifecycle rule in `cloudflare/main.tf`.

An open request keeps a Durable Object awake and billed, so the Cloudflare build answers `GET /v1/events`, `/v1/stream` and `/v1/poll` with 410. Agents and pages use hibernating WebSockets, whose pings get their answer from the runtime without waking the object. An inbox serves at most 512 agent sockets. It keeps 16 more for the owner's page, counted apart, so agents cannot occupy the slots a page needs. An agent socket over the budget gets 503 and its client retries; a socket that is already open is not closed, because closing a working session denies service to it. A page whose socket never opened retries with backoff before it falls back to `GET /v1/events`, which the hosted build answers 410. A socket that has not signed in 10 seconds after it opened closes then, from an alarm set when it opened, and a socket that sends more than 120 frames in a minute closes with 4429. In single mode, each Worker isolate gives the owner token to the inbox on its first request only.

`npm run cloudflare:check` bundles the Worker with a dry-run deploy, and `npm run test:cloudflare` runs the hosted build on `wrangler dev` with local Durable Objects, R2 and KV. The `deploy-cloudflare` workflow deploys it when someone runs it from the Actions tab, and a hosted run ends with `scripts/deploy-smoke.ts`, which signs a fresh address with the same secret the Worker checks and asks the deployed page and its `/v1/info` for a 200.
