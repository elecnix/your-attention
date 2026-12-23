# Example triage agent

This folder is a triage extension you can copy and change. Like `your-attention triage`, it connects to the inbox on the `card.created` hook, so it checks each new card before the person sees it. It runs six checks on every card in parallel, and gives the agent every finding in one notice, so one revision can fix them all. Unlike the built-in triage, it runs commands you install yourself. You can read each check in [checks.ts](checks.ts).

```mermaid
flowchart LR
  A["agent posts a card"] --> B["vale, the card classifier, the PR-verdict command, PR status and links, at once"]
  B -- "a blocking finding, fewer than 3 returns" --> R["card returns to the agent with every finding and a bypass code"]
  B -- "advice only, or 3 returns already" --> V["card goes to the person, and the agent gets the advice"]
  B -- "no finding" --> P["card goes to the person"]
  R -- "agent revises or reposts" --> A
```

## The checks

Each finding either blocks the card or is advice, by the policy in your local config. A blocking finding sends the card back to its agent. Advice lets the card through to the person, and the inbox sends that advice to the card's agent as an `advice` event. The card keeps the advice beside any return, and the agent can say whether either was right with `card_triage_feedback`. A notice lists the findings check by check, as `Vale, must fix:` or `Card classifier, advice:`.

1. **Vale** reads the card's prose, from the title and the text through the recommendation, each option's label and description, and each question with its options. It uses the rules in [vale/Cards](vale/Cards) and nothing else: the [config](vale/.vale.ini) has no `Packages` line, so vale doesn't download a style when it runs. Each finding gives its field, its line in that field, the rule and the words it matched. By default an error blocks the card and a warning is advice. The rules:

   | Rule | Level | What it matches |
   | -- | -- | -- |
   | `Cards.FirstPerson` | error | "I", "we", "our" or "my": an agent writes about itself in the third person. The agent drops this finding in an option label, which speaks in the person's voice. |
   | `Cards.Placeholders` | error | TODO, TBD, FIXME, XXX, lorem ipsum |
   | `Cards.SessionReferences` | error | "as discussed", "see above" and other words that point into the agent's session |
   | `Cards.Repetition` | error | a doubled word, such as "the the" |
   | `Cards.Hedges` | warning | "maybe", "perhaps", "probably" |

2. **The card classifier** runs `pr-context-classifier -p card-prompt.md -q <question> -` with the card as text on its standard input. With [card-prompt.md](card-prompt.md), the classifier checks that a person could do what the card asks from the card alone. It first names the kind of card. On a decision card, the person chooses between courses of action. An information card is a lesson, a report or a slide, and its controls only move on, stop or quiz. The classifier passes an information card when the title and first paragraph say what the card reports, and when the card needs nothing from the agent's session. It never wants a goal, options, evidence or a recommendation on one. A decision card gets a second run with [decision-prompt.md](decision-prompt.md), which knows that kind alone, and the second verdict decides. On cards the person answered with no comment, the prompt for both kinds passed fewer decision cards than the decision prompt, and the decision prompt passed no lesson, so each kind goes to its own prompt. If the second run can't answer, the first verdict stands. The parts that follow are for a decision card. A form in the card's body counts: its radio groups and switches are questions and options. The card's title and first two sentences need to say what happens today and what changes, in either order. A card with several questions only needs to state its topic there, if each question states its change. The card also needs to say why the change matters, and to give the options weighed, with evidence and a recommendation. Each option says what the agent does if the person picks it. An option is marked recommended by its line in the card's text, `- <label> (recommended)`, which is what the agent's `recommended: true` flag renders to, or by a recommendation that begins with that option's label: the flag alone marks it, and the label form is another way to write it rather than a requirement. Whether a card has to explain its names, terms and acronyms depends on who reads it, which you describe in [The person who reads the cards](#the-person-who-reads-the-cards). The prompt follows the triage criteria in [SPEC.md](../../SPEC.md#the-triage-extension) and the card guidance agents read. The classifier writes one question per failed step, numbered after the step, such as `[3]` for an option that doesn't say what the agent does. Its rationale begins with the kind of card it found, so the rulings log shows how it read each card. By default `MISSING_CONTEXT` blocks the card, with the rationale and the questions. The first notice tells the writer of the card to fix everything in one revision, so that notice must be complete. When a later reading of the same card cites only steps that the last return did not cite, those findings are advice, and they don't send the card back again. A step the agent left unfixed still does. A card of either kind fails when it asks the person to type, paste or send a message in an agent's session or pane, or to press a key there: the inbox types such a message, so the card puts it in its approvals. When the card follows up on another card, the text ends with a `Follows:` line that gives the id of that card, since the page links the two. When the card asks two or more questions, the card text adds a line that tells the classifier the page adds a short comment field beside each question, so it never asks for one.
**Which card the two pull-request checks can block.** The PR-verdict check and the PR status check judge whether a pull request can merge, so each blocks only a card with a merge option. A merge option has the word "merge" or "merged" in its label, such as `Merged` or `Yes, merge it`. A question's options count too, and so does a question with either word. On any other card with a pull request, such as a hold card, the agent gets the same finding as advice.

3. **The PR-verdict check** is optional, and only your local config turns it on. It runs on a card about a pull request, given in its `pullRequests` field or in the tag `pr` set to `owner/repo#number`, such as `pr: acme/api#42`. A card with several pull requests gets one run for each. At most `prVerdict.concurrency` of them run at once, 4 by default, counted over all the cards in progress. Checks that overlap on the same pull request share one run. Each run is your command with the pull request's address and `--json` appended, as in `/path/to/your/pr-verdict-command https://github.com/acme/api/pull/42 --json`. The command prints JSON with a `verdict`, a `confidence_accept` between 0 and 1, and `items`, each with a `direction`, an `effect_label`, a `text` and an `action`. The command may exit 1 for a pushback, since the check reads its JSON whatever the exit code. A verdict in `acceptVerdicts` passes the card. Any other verdict gives the confidence as a number in 100, then the `action` of each item whose direction is `toward_pushback`, or its `text` when `action` is null, each followed by its `effect_label`. Below `policy.prVerdictBlockBelow` that blocks the card, and from it up it's advice. `acceptVerdicts` is a list so that a tool with a second passing verdict, such as a lean toward accept, doesn't need a code change. It defaults to `["ACCEPT"]`. When this check sends a merge card back, the notice tells the agent that the same card gets the same verdict until the pull request changes, so the agent waits for that before it posts again.

4. **The PR status check** asks the pull request how it stands at the moment triage decides, not when the card was written. It runs `gh monitor https://github.com/owner/repo/pull/N --once --events conflict,new-failing-checks,review-changes-requested`, which reads the pull request once and exits, and it reads the pull requests in the card's `pullRequests` field and in its `pr` tag. A merge conflict with the base branch, or a failing check that the ruleset requires, blocks the card. A failing check the ruleset does not require, and each review that requests changes, is advice. The second read, `gh pr checks --required`, tells the two kinds of failing check apart, and when it cannot answer the failing checks still reach the agent as advice. On a card with a merge option, a third read, `gh pr checks`, lists the checks that have not finished. One running check blocks the card, since a merge card says the pull request is ready before its checks do, and the finding lists each check. `policy.prStatusRunning` makes it `advise` or `ignore`, and a card with no merge option skips this read. The first read takes nothing but those three kinds of event, so a comment on the pull request never appears as a finding. It runs only when `gh`, with the [gh-monitor extension](https://github.com/elecnix/gh-monitor), is installed, and by default `gh` from your `PATH`. An inbox whose guidance asks agents to tag a card about a pull request with its state names that tag in `prStatus.statusTag`, with the value for ready and the value for not ready. The check then sends back a card about one pull request that has no such tag, a value other than those two, or the ready value while this check found a conflict, a failing required check, a running check or a requested change. It never faults the not-ready value, since a draft or a missing approval is beyond what it reads. The check skips a card about several pull requests, because one tag cannot describe them all. An inbox whose guidance gives a merge card a widget for requesting a review names that widget in `prStatus.reviewWidget`. The check counts the widget as placed when the card's `widgets` field names it, since the inbox records there each widget a stored body placed, or when a line of a body not yet expanded places it. Only a merge card without the widget pays for one more read, which is `gh pr view --json reviewDecision,mergeStateStatus,isDraft,reviewRequests,latestReviews`. The pull request needs a review when GitHub answers a review decision of `REVIEW_REQUIRED`, as it does while a code owner has yet to approve. GitHub can leave the decision empty when the review is a requirement of a repository ruleset. An empty decision still counts when the same answer shows a blocked merge, a requested review, and no review that approves or requests changes, on a pull request that is not a draft. The card then goes back with a finding that says to place the widget above the options. The card classifier reads the names of the placed widgets too, on a `Widgets:` line of the card text.

5. **The Links check** is pure: it doesn't run a command, and it reads the card with the page's own Markdown renderer, [web/markdown.js](../../web/markdown.js), so the check and the page cannot disagree about what draws as a link. It reads the card's title and text, its recommendation, each option's label and description, and each question with its options. A pull-request reference such as `acme/api#42`, inside backticks as well, is not a link, and the finding gives its field, the exact text, and the `[acme/api#42](https://github.com/acme/api/pull/42)` that links it. A number alone such as `#42`, in a field the page draws as Markdown, is not a link either, because it doesn't say which repository it is in. The fix shows the link when the card's `repo` tag gives the repository. An address inside an inline code span draws as code, so the fix moves it out of the span; the check skips fenced blocks, since a command with a URL belongs in code on purpose. A Markdown link whose target is not an `http`, `https` or `mailto` address shows only its label, so the fix is an address the person can open. The title, an option's description and an approval's label draw no Markdown, so the check reads them as written: a reference, a Markdown link or a URL there gets a finding that puts the link in the card's text. A card about a pull request, by its `pullRequests` field or its `pr` tag, needs one link that opens it, since the page draws no link from the tag. By default a finding blocks the card, and `policy.linksNotClickable` makes it `advise` or `ignore`. Another card named by its id, such as `card 7b3e9c4a1d5f8206`, is plain text too, and the finding gives `[[7b3e9c4a1d5f8206]]` to write, which the page draws as a link to that card. An id of sixteen hexadecimal characters counts wherever it stands, except in a paragraph about a commit, where the check reads it as a hash. Its first eight characters count only right after the word "card", since a commit has the same form, and the finding then says to write the whole id. `policy.cardIdAsText` sets the level of this finding, which blocks the card by default.

**A commit hash** in plain text is not a link either. In a paragraph that has a `github.com` link, or the word "commit", "head" or "sha", a hexadecimal word of seven characters, or nine to forty, that holds a digit and a letter from a to f is a hash, and the check sends the card back for a link to its commit.

The notice echoes at most the first seven characters of the hash and gives `[7f3a9c1](https://github.com/owner/repo/commit/7f3a9c1)` when the `repo` tag names the repository. A field that draws no Markdown gets a notice that puts the link in the card's text.

The check passes a hash inside a link, a card link, an address or code. A run of digits alone is a number, while a run of letters alone is a word. `policy.commitHashAsText` sets its level, which blocks the card by default.

In a paragraph about a commit the check reads a sixteen-character hex word as a hash, and outside one as a card id. The length of a session id, such as `session c4d5e6f7`, is eight characters: on the newest 300 cards six of the seven eight-character hex words in commit context were session ids. So the check reads seven characters, or nine to forty.

**The first paragraph of prose** in the card's `text` opens the card for a person who has not read the agent's session, so the check sends back a first paragraph that is not in plain words.

A fenced code block that opens the text is code, not prose, so the check reads the first paragraph after it. Such a paragraph includes a ticket id such as `ENG-12`, a pull request number such as `#12` or `owner/repo#12`, a GitHub pull request or issue address, a file path such as `src/core/types.ts` or `~/notes.md`, or an inbox card address with `#card=`.

`policy.identifiersInOpening` sets its level, which blocks the card by default. The check reads the paragraph as the page draws it, a link by its label alone, so a link whose label is plain words passes. A pull request number in the label of a link counts, since the rule sends back any number in the opening. A rank such as `#1`, a slash command such as `/model`, and a standard name such as `UTF-8` or `SHA-256` pass.

6. **The Layout check** is pure too. A card with several questions keeps each topic beside its question, so the person reads the card once, from the top down. The check sends back a card that describes every topic first and asks about each one afterwards. That is a card with two or more questions under more than 800 characters of text, counted as the page draws them. It is also a body that draws two or more forms in a row after more than 800 characters of text. A short opening that every question shares passes, and so does a card with one question. A card that answers triage in its own text goes back too, such as one with a paragraph that argues with the PR-verdict command. Triage tells the agent and not the person, so the card must stand without that notice, and the agent gives its view of a finding with `card_triage_feedback`. Triage looks for such an answer only on a card it pushed back on, so any other card may be about triage itself. A title is a headline, so the check also sends back one longer than 120 characters. Fenced code blocks have a limit as well, in every field the page draws as Markdown and in the text a body places. On the page, code keeps the line breaks its author wrote, so a long line is hard to read. When a line of more than 120 characters is a whole JSON object or array, the card goes back, and the agent has to indent the JSON with one key on each line. Any other line of more than 200 characters goes back too, and the agent has to break it, as a shell command does with a backslash at the end of each line. For each block, one line of the notice gives the field and the length, and it never repeats the code. Code spans and the text outside a fence have no limit.

## Returns, and the way out

**At most three returns.** After triage has sent one card back `maxReturns` times, 3 by default, its next attempt goes to the person, with the findings as advice. Attempts count by chain, and each chain contains the cards of one agent. Since a revision keeps its card id, it stays in its chain. Following a card in a chain with `follows` joins that chain, and so does posting a card with the same agent and the same title as a chain from the last day. Any other card starts a chain. Each notice says which return it is, such as `return 2 of 3`.

**A bypass code for an urgent card.** Each return notice ends with one sentence that gives a code: `If the card is urgent, post it again with the tag triage-bypass: <code> to skip triage once.` The code is 128 random bits, works once, and only for the agent that got it. A card with a valid code skips every check, and its triage reason tells the person so. A used, unknown or foreign code doesn't skip anything, and the notice says why. When the agent can't write its state file, it refuses the code as well, so a restart can't accept it twice. The agent logs each use and each refusal. The code skips this agent only: when the built-in triage runs too, it still checks the card.

The counts and the codes are in `stateFile`, which the agent writes with mode 0600, so a restart keeps them. Entries older than a week go.

## Failing open

Like the built-in triage, the agent passes a card when a check can't give an answer, and it logs why on standard error. That covers a command that isn't installed, a command that exits with an error, one that runs past its timeout, and output it can't read. The classifier exits with an error when it doesn't find an OpenRouter key, so on a machine without a key that check fails on every card.

A check that failed runs again after 2, 10 and 30 seconds, as long as the card's deadline leaves time for it. The others keep their findings and don't run twice. When the tries run out, the remaining findings decide, and a card that goes through has a note for the person, such as `Vale failed to run, so triage checked this card without it.` A check that is off, or that has nothing to read on a card, doesn't add one.

After a check fails the same way on three cards in a row, the agent posts one card about it. The next such card waits until the check has worked again, even across a restart. Meanwhile the check gets one try per card, so an outage doesn't hold up each of them. An extension token can't post a card, so the agent uses the agent token of its machine. Without one for that inbox, only the log reports the failure.

SIGTERM stops the running commands, and so does a newer version of the card. A stopped check doesn't answer or count as a return. The inbox sends an open call again when the agent reconnects. If the deadline passes first, the inbox lets the card through and marks it as unchecked.

## Installing the commands

- **Vale**: `brew install vale` on macOS, or a release from [vale.sh](https://vale.sh/docs/install). The example doesn't need `vale sync`.
- **pr-context-classifier**: install it from [elecnix/pr-context-classifier](https://github.com/elecnix/pr-context-classifier) and put `pr-context-classifier` on your `PATH`. The example needs its `-p` flag, which [pull request #12](https://github.com/elecnix/pr-context-classifier/pull/12) adds. An older build rejects `-p` and exits with an error, so the classifier check passes each card.
- **A PR-verdict command**: any program that takes a pull request address and `--json` and prints the JSON above. You don't need one to run the example.
- **gh and the gh-monitor extension**: the PR status check needs [gh](https://cli.github.com) with [gh-monitor](https://github.com/elecnix/gh-monitor) installed, as `gh monitor` runs. Without it the check finds nothing and the agent logs why. Turn the check off with `"prStatus": false`.

## The OpenRouter key

The classifier finds its own key, and this agent never reads it. The classifier uses `OPENROUTER_API_KEY` when the agent's environment has it. Otherwise it runs the `keyCommand` from `~/.config/pr-context-classifier/config.json` and uses what that command prints:

```json
{"keyCommand": "cat ~/.secrets/openrouter-key"}
```

## The person who reads the cards

The classifier judges a card for one reader, and what that reader already knows changes the verdict. When a card leaves a service name unexplained, it is complete for the person who runs that service and incomplete for anyone else.

Without a description, both prompts use this one: "The person works with coding agents and knows common software terms. The person knows this project only through what the card says."

Write your own in a text file and name the file in `readerFile`:

```json
{"readerFile": "reader.md"}
```

Relative paths start at the directory of the config file, and `~/` is your home directory. Write the file in the third person, as sentences that begin with "The person", because the agent puts it into the prompt as it is. Say what the person does, what they already know, and what a card never needs to explain to them. A description can be as short as this one:

```text
The person is a site reliability engineer who runs the payment services these agents work on, and who knows each service and each on-call role by name. Never ask what a service name means.
```

Keep the file under 2,000 characters, with no code fence in it. The agent reads the file once at startup, so restart it after an edit.

## The local config

You don't need a config file. With `--config FILE`, the agent reads FILE. Without the flag, it reads the file that `YOUR_ATTENTION_TRIAGE_EXAMPLE_CONFIG` gives, and then `~/.config/your-attention/triage-example.json`. Keep the file on your machine, outside the repository, because the PR-verdict command is your own tool. With none, it runs `vale` and `pr-context-classifier` from your `PATH`, and the PR-verdict check stays off. [triage-example.sample.json](triage-example.sample.json) lists every field:

| Field | Default | Meaning |
| -- | -- | -- |
| `vale` | `["vale"]` | the vale program, then any arguments of yours |
| `classifier` | `["pr-context-classifier"]` | the classifier program, then any arguments of yours. The sample sets `["pr-context-classifier", "-m", "openai/gpt-oss-120b"]`: on a day of real cards, that model gave the same verdict more often between two runs than the classifier's default, `openai/gpt-oss-20b`, and it answered every card. |
| `valeTimeoutMs` | `30000` | how long vale may run |
| `classifierTimeoutMs` | `150000` | how long one classifier run may take, at most 295000 |
| `classifierShadow` | none | a second classifier program, with its arguments, that the agent runs beside the first on every card. The agent gives it the same arguments and the same card, writes its answer and its time in the log under `classifierShadow`, and never lets it change a ruling. Use it to try another classifier on your own cards before you name it in `classifier` |
| `titleMaxChars` | `120` | the most characters a title may have, as the page draws it |
| `layout.jsonLine` | `120` | the most characters a line of JSON may have in a fenced code block, or `false` for no limit of its own |
| `layout.codeLine` | `200` | the most characters any line may have in a fenced code block, or `false` for no limit |
| `readerFile` | none | a text file that describes the person who reads the cards. See [The person who reads the cards](#the-person-who-reads-the-cards) |
| `prVerdict.command` | none, so the check is off | the PR-verdict program, then its first arguments |
| `prVerdict.acceptVerdicts` | `["ACCEPT"]` | the verdicts that pass the card |
| `prVerdict.timeoutMs` | `300000` | how long the PR-verdict command may run, since it calls GitHub. The time starts when the command does, not while it waits for its turn |
| `prVerdict.concurrency` | `4` | how many PR-verdict commands run at once, over every card |
| `prStatus` | on | the one-off gh monitor check on the pull requests the card names, or `false` to turn it off |
| `prStatus.statusTag` | off | the tag that says whether a card's pull request is ready, such as `{"key": "pr_status", "ready": "ready", "notReady": "open"}` |
| `prStatus.reviewWidget` | off | the name of the widget a merge card places to ask for a review, such as `review-request` |
| `prStatus.gh` | `["gh"]` | the gh program, then any flags before its own, such as `["/opt/homebrew/bin/gh"]` |
| `prStatus.timeoutMs` | `30000` | how long the whole check may take, every gh call together: up to two for each pull request, or three on a card with a merge option. With `prStatus.reviewWidget`, a merge card that lacks the widget costs one more |
| `policy.valeErrors` | `block` | what a vale error does: `block`, `advise` or `ignore` |
| `policy.valeWarnings` | `advise` | what a vale warning does |
| `policy.classifierMissingContext` | `block` | what a `MISSING_CONTEXT` answer does |
| `policy.linksNotClickable` | `block` | what a pull-request reference or an address the page draws as dead text does |
| `policy.commitHashAsText` | `block` | what a commit hash in plain text does, in a paragraph about a commit |
| `policy.cardIdAsText` | `block` | what a card named by its bare id does |
| `policy.identifiersInOpening` | `block` | what a first paragraph with a ticket, a pull request, a file path or a card address does |
| `policy.topicsApartFromQuestions` | `block` | what a card does that describes every topic before it asks its questions |
| `policy.answersTriageInCard` | `block` | what a card does that answers a triage finding in its own text, after triage pushed back on it |
| `policy.titleTooLong` | `block` | what a title longer than `titleMaxChars` does |
| `policy.codeLineTooLong` | `block` | what a line of a fenced code block does that is longer than `layout.jsonLine` or `layout.codeLine` |
| `policy.prVerdictBlockBelow` | `0.5` | the confidence, from 0 to 1, below which a verdict outside `acceptVerdicts` blocks the card |
| `policy.prStatusBroken` | `block` | what a merge conflict, or a failing check the ruleset requires, does |
| `policy.prStatusRunning` | `block` | what a check that has not finished does, on a card with a merge option |
| `policy.prStatusTagWrong` | `block` | what a missing or wrong status tag does, when `prStatus.statusTag` names one |
| `policy.prReviewWidgetMissing` | `block` | what a merge card without the review widget does, while its pull request still needs an approving review |
| `policy.prStatusChangesRequested` | `advise` | what a review that requests changes does |
| `maxReturns` | `3` | how many times one card goes back before its next attempt passes with advice |
| `stateFile` | `~/.local/state/your-attention/triage-example.json` | the return counts, the bypass codes and the checks that fail on card after card |
| `logFile` | `~/.local/state/your-attention/triage.jsonl` | one JSON line per ruling, so you can look back at what triage did |
| `screen` | `new` | which cards a connection checks. With `new` it checks the cards that arrive while it is connected, plus any that arrived while it was away. With `open` it also takes the open cards that have no triage verdict yet, as soon as it connects. |

**Which cards it checks.** With `screen: "new"`, a connection checks the cards that arrive from then on, plus any that arrived while it was away, so a card that waits out an outage is still checked. It leaves the older cards alone. With `screen: "open"`, the connection also takes the open cards that have no triage verdict yet, so a long-standing backlog is checked once, and it costs one run of the checks on each card. `--screen-open` asks for that on one connection without changing the file, and the next connection without the flag goes back to new cards. A card that is already pending on the agent gets its call again, however old it is, because that call stopped when the agent dropped.

An earlier version had a classifier step that asked a card to explain its names, with the fields `knownNames` and `policy.classifierNames`. A config that still has them loads, and the agent logs one line saying it ignores them.

Each command is a list, the program and then its arguments, and the agent runs it without a shell. The checks run at once, so the agent registers with the inbox for a wait of the longest timeout and ten seconds more, at most ten minutes. PR-verdict commands that queue for a turn don't extend that wait. Shortly before it ends, the agent stops the checks that still run or queue. The findings of the others decide, and a card that goes through has a note about the stopped ones. The classifier's timeout counts twice in that wait, because a decision card gets a second run. So the agent refuses a `classifierTimeoutMs` above 295000, where every other timeout may reach 590000.

## The rulings log

Every card the agent answers adds one line of JSON to `logFile`: the time, the card's id, agent, title and tags, and its `pr` tag when it has one.

Each check contributes its own sections, the reason it skipped when it did not run, and its detail. Alongside them, the agent adds the verdict, the reason it gave the inbox, any advice, the return count of the card's chain, whether it used a bypass code, and how long the checks took.

The file gets mode 0600, and its directory mode 0700, as the state file does. Disk use has a limit. Past 5 MB, the file rotates to `<logFile>.1` and replaces an earlier one.

When a write fails, the agent logs why on standard error and carries on, and the ruling goes out unchanged.

## Running it

From a checkout of this repository, with an inbox running on the same machine:

```sh
npm ci
node examples/triage-agent/triage-agent.ts
```

Like `your-attention triage`, it looks for an inbox in two places: `YOUR_ATTENTION_URL` with `YOUR_ATTENTION_TOKEN` set to an extension token, or the inbox this machine serves and its extension token. It connects as `triage-example`, and `--name` sets another name.

It can run beside `your-attention triage`. The inbox shows a card to the person only after every extension on `card.created` passes it, so a card then needs both. To run it instead of the built-in triage, stop `your-attention triage`, or unload the launchd or systemd unit that `your-attention service triage --write` installed, and start this one. `your-attention service` writes units for the built-in commands only, so for a service, point your own unit at `node examples/triage-agent/triage-agent.ts`.

To copy the example out of this repository, keep the folder together, and change the two imports from `../../src/` to your copy of `your-attention`: `loadExtensionConfig` from `src/client.ts` and `runCardHook` from `src/extensions/card-hook.ts`. `runCardHook` reads the extension stream, reconnects after a drop and sends each verdict to the inbox, so the example contains no protocol code.

## An eval of the cards in your inbox

`eval.ts` runs the six checks over the cards already in your inbox, and writes what each check would block or advise. It only reads, so the inbox and the return counts stay as they were. You need an owner login for it, with the inbox this machine runs or the one it paired with as owner. Card text appears in the report, so write it outside any repository:

```sh
node examples/triage-agent/eval.ts --out ~/triage-eval/today.md --since 2026-11-17
```

Its report counts the cards that would go back and what each check would block or advise. It lists the most common vale rules and classifier steps. For each pull request it gives the verdict and the confidence, and the spread of those confidences is what you calibrate `prVerdictBlockBelow` from. It ends with up to 15 example cards. A JSON file beside it has every finding. When the checks use the key in `OPENROUTER_API_KEY`, the report gives what the run spent on it.

## Tests

`test/unit/triage-example.test.ts` stands in a small Node script for vale, the classifier and the PR-verdict command, and a runner for gh, so no test needs gh or a network. It covers a pass, a return with the findings of every check, each policy level, the PR-verdict threshold, the PR status check of a conflict, a failing required check, a failing check the ruleset does not require and a review that asks for changes, the return limit across a restart, the bypass code, each way a command can fail, and the rulings log. `test/unit/triage-check-runs.test.ts` covers the limit on PR-verdict commands, the runs that checks share, the tries of a check that can't run and the card about it. For the log it checks the fields of a line, the modes of the file and its directory, the rotation past 5 MB, and that a write that fails leaves the ruling alone. One more test runs the vale rules in this folder with the vale on the machine. Without vale, the test runner skips it. `test/unit/triage-eval.test.ts` covers the eval's counts and report.
