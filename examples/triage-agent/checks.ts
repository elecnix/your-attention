// The checks of the example triage agent. It runs all six on every card, at the same time, and gives every finding
// in one notice, so an agent fixes everything in one more turn:
//   1. vale, on the card's prose, with the rules in ./vale;
//   2. pr-context-classifier, with the card prompt in ./card-prompt.md;
//   3. an optional PR-verdict command, named only in your local config, on a card tagged pr: owner/repo#number;
//   4. PR status, a one-off `gh monitor --once` check on the pull requests the card names, so a verdict at posting
//      time rests on the pull request as it stands now;
//   5. links, on every field the person reads, so each pull-request reference and each address renders as a link,
//      each commit hash links to its commit, each card named by its id opens, and the opening is in plain words.
//   6. layout, so a card with several questions keeps each topic beside its question.
// The local policy says which findings block the card (it goes back to its agent) and which are advice (the card goes
// to the person, and the agent gets the advice). After `maxReturns` returns of one card, the next attempt passes,
// with its findings as advice. Every return notice carries a code that lets one card of that agent skip triage once.
// Every check fails open: when a command is missing, exits with an error, runs out of time or prints something
// unreadable, that check has no findings, and the agent logs why.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ScreenMode } from '../../src/core/hooks.ts';
import type { Card } from '../../src/core/types.ts';
// The page's own Markdown renderer, so the Links check and the page cannot disagree about what draws as a link.
import { renderMarkdown } from '../../web/markdown.js';
import type { Ruling } from '../../src/extensions/card-hook.ts';
import { cardPullRequests, prAddress, prRef, readPullRequestStatus, requiredFailing, reviewRequired, runningChecks } from '../../src/extensions/pull-request-status.ts';
import { logRuling, type LoggedCheck, type RulingLine } from './log.ts';
import { limiter } from '../../src/extensions/card-hook.ts';
import type { Outage } from './outage.ts';
import { BYPASS_TAG, TriageState } from './state.ts';

export const VALE_INI = path.join(import.meta.dirname, 'vale', '.vale.ini');
export const CARD_PROMPT = path.join(import.meta.dirname, 'card-prompt.md');
export const CARD_QUESTION = 'Can the person do what this card asks of them from the card alone, without opening the agent\'s session, its code or its diff?';
/** The prompt that judges a decision card, and the question that goes with it. The card prompt knows both kinds of card
 * and finds the kind; on a decision card this prompt, which knows that kind alone, gives the verdict. */
export const DECISION_PROMPT = path.join(import.meta.dirname, 'decision-prompt.md');
/** What the prompts say of the person who reads the cards, until the config names a file that says more. Both prompts
 * place it where they write `{{reader}}`. */
export const DEFAULT_READER = 'The person works with coding agents and knows common software terms. The person knows this project only through what the card says.';
/** The longest description the agent accepts, in characters. It goes into the system message of every classifier run. */
const MAX_READER_CHARS = 2000;

/** Where this process keeps its filled prompts: a directory of its own that only its user can open, so that no other
 * user of the machine can put a prompt of their choosing there. */
let promptDir: string | undefined;

/** The prompt file to give the classifier: `template` with the description of the person in the place of `{{reader}}`.
 * The classifier reads a prompt from a file, so the agent writes the filled prompt under the temporary directory, named
 * by its content. It reads the file back before each use, and writes it again when a sweep of that directory took it or
 * when its content is no longer the prompt. */
export function promptFile(template: string, reader: string): string {
  const text = fs.readFileSync(template, 'utf8').replace('{{reader}}', () => reader);
  promptDir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'your-attention-triage-'));
  const file = path.join(promptDir, `${createHash('sha256').update(text).digest('hex').slice(0, 16)}-${path.basename(template)}`);
  let current: string | undefined;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    current = undefined;
  }
  if (current !== text) {
    fs.mkdirSync(promptDir, { recursive: true, mode: 0o700 });
    const draft = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(draft, text, { mode: 0o600 });
    fs.renameSync(draft, file);
  }
  return file;
}

export const DECISION_QUESTION = 'Can the person make the decision this card asks for from the card alone, without opening the agent\'s session, its code or its diff?';

export interface PrVerdictConfig {
  /** The command and its first arguments. The check appends the pull request's URL and --json. */
  command: string[];
  /** The verdicts that pass the card. Any other verdict blocks it or gives advice, by the policy's threshold. */
  acceptVerdicts: string[];
  timeoutMs: number;
  /** How many of these commands run at once, over every card. The others wait, and their timeout starts when they do. */
  concurrency?: number;
}

export interface PrStatusConfig {
  /** The gh command and the flags before its own, such as ["/opt/homebrew/bin/gh"]. gh monitor runs as a gh extension. */
  gh: string[];
  /** What the whole check may take, both gh calls together. A stalled gh is not worth the person's wait. */
  timeoutMs: number;
  /** The tag that says, on a card about one pull request, whether it is ready to merge, with its two values. An inbox
   * whose guidance asks agents for such a tag names it here, and the check then asks every such card for it. */
  statusTag?: { key: string; ready: string; notReady: string };
  /** The widget a merge card places in its body to ask for a review, by its name in the inbox. An inbox whose
   * guidance asks for such a widget names it here, and the check then asks GitHub whether a review is still needed. */
  reviewWidget?: string;
}

/** What a finding does: `block` sends the card back, `advise` lets it through and tells the agent, `ignore` drops it. */
export type Level = 'block' | 'advise' | 'ignore';

export interface Policy {
  valeErrors: Level;
  valeWarnings: Level;
  classifierMissingContext: Level;
  /** A pull-request reference or an address the page draws as dead text blocks the card, by default. */
  linksNotClickable: Level;
  /** A commit hash in plain text, which the person cannot open, blocks the card by default. */
  commitHashAsText: Level;
  /** A card named by its bare id blocks the card by default, since the person cannot open it. */
  cardIdAsText: Level;
  /** A first paragraph that names a ticket, a pull request, a file path or an inbox card address blocks. */
  identifiersInOpening: Level;
  /** A card that describes every topic first and asks about each one afterwards. */
  topicsApartFromQuestions: Level;
  /** A card that answers a triage finding in its own text, after triage pushed back on it. */
  answersTriageInCard: Level;
  /** A title longer than `titleMaxChars`. */
  titleTooLong: Level;
  /** A line of a fenced code block longer than `layout.jsonLine` or `layout.codeLine`. */
  codeLineTooLong: Level;
  /** A verdict the PR-verdict command does not accept blocks the card below this confidence, and is advice from it up. */
  prVerdictBlockBelow: number;
  /** A pull request that conflicts with its base, or fails a check its ruleset requires, blocks the card. */
  prStatusBroken: Level;
  /** A merge card whose pull request still runs checks blocks, by default: the card says ready before the checks do. */
  prStatusRunning: Level;
  /** A card about one pull request without the status tag the config names, or with a value that is wrong. */
  prStatusTagWrong: Level;
  /** A merge card whose pull request still needs an approving review, without the widget the config names. */
  prReviewWidgetMissing: Level;
  /** A review that asks for changes advises, by default: a reviewer may ask for something the card does not depend on. */
  prStatusChangesRequested: Level;
}

export interface ExampleConfig {
  /** Each command is a list: the program, then its arguments. The check appends its own arguments after them. */
  vale: string[];
  classifier: string[];
  valeTimeoutMs: number;
  classifierTimeoutMs: number;
  /** The most characters a title may have, as the page draws it. The person reads the title as a headline. */
  titleMaxChars: number;
  /** The most characters one line of a fenced code block may have: `jsonLine` for a line that is a JSON object or
   * array, which an author can always indent, and `codeLine` for any line. False turns a limit off. */
  layout: { jsonLine: number | false; codeLine: number | false };
  /** A second classifier, run beside the first on every card with the same arguments. The log keeps its answer, and
   * it never changes a ruling: it is how you try another classifier on your own cards before you switch to it. */
  classifierShadow?: string[];
  /** Who reads the cards, in the words the classifier prompts give the model: what the person does and what they
   * already know. The config names a file that holds it, in `readerFile`. */
  reader: string;
  prVerdict?: PrVerdictConfig;
  /** The one-off gh monitor check on the pull requests the card names, or false to turn it off. */
  prStatus: PrStatusConfig | false;
  policy: Policy;
  /** How many times one card goes back before its next attempt passes with the findings as advice. */
  maxReturns: number;
  /** Where the agent keeps the return counts and the bypass codes. */
  stateFile: string;
  /** Which cards a connection screens: `new` checks the cards that arrive while it is connected, and `open` also
   * takes the open cards that have no triage verdict yet, once, when it connects. */
  screen: ScreenMode;
  /** Where the agent appends one JSON line per ruling, for the operator to look back at. */
  logFile: string;
}

export const DEFAULTS: ExampleConfig = {
  vale: ['vale'], classifier: ['pr-context-classifier'], valeTimeoutMs: 30_000, classifierTimeoutMs: 150_000, titleMaxChars: 120, layout: { jsonLine: 120, codeLine: 200 }, reader: DEFAULT_READER,
  policy: { valeErrors: 'block', valeWarnings: 'advise', classifierMissingContext: 'block', linksNotClickable: 'block', commitHashAsText: 'block', cardIdAsText: 'block', identifiersInOpening: 'block', topicsApartFromQuestions: 'block', answersTriageInCard: 'block', titleTooLong: 'block', codeLineTooLong: 'block', prVerdictBlockBelow: 0.5, prStatusBroken: 'block', prStatusRunning: 'block', prStatusTagWrong: 'block', prReviewWidgetMissing: 'block', prStatusChangesRequested: 'advise' },
  prStatus: { gh: ['gh'], timeoutMs: 30_000 },
  maxReturns: 3,
  stateFile: path.join(os.homedir(), '.local', 'state', 'your-attention', 'triage-example.json'),
  screen: 'new',
  logFile: path.join(os.homedir(), '.local', 'state', 'your-attention', 'triage.jsonl'),
};
/** The tag an agent sets, to the code a return notice gave it, to let one urgent card skip triage. */
export { BYPASS_TAG };
const PR_VERDICT_DEFAULTS = { acceptVerdicts: ['ACCEPT'], timeoutMs: 300_000, concurrency: 4 };

export function defaultConfigPath(): string {
  return process.env['YOUR_ATTENTION_TRIAGE_EXAMPLE_CONFIG'] ?? path.join(os.homedir(), '.config', 'your-attention', 'triage-example.json');
}

/** The local config, over the defaults. A missing file gives the defaults, which have no PR-verdict command. A field
 * that an earlier version read and this one doesn't, such as knownNames, gets one line in `log`, and the config loads. */
export function loadConfig(file = defaultConfigPath(), log: (line: string) => void = (line) => console.error(line)): ExampleConfig {
  // An empty path, such as --config "$CFG" with CFG unset, would otherwise run the default policy without a word.
  if (!file) throw new Error('--config needs a file path, and it was empty');
  if (!fs.existsSync(file)) return { ...DEFAULTS, policy: { ...DEFAULTS.policy }, layout: { ...DEFAULTS.layout } };
  const bad = (what: string): never => { throw new Error(`${file}: ${what}`); };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (e) {
    return bad(`not readable JSON (${(e as Error).message})`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return bad('the config must be a JSON object, such as {"vale": ["vale"]}');
  const strings = (name: string, v: unknown): string[] =>
    Array.isArray(v) && v.length > 0 && v.every((s) => typeof s === 'string') ? v : bad(`${name} must be a list of strings, such as ["vale"]`);
  // The inbox waits at most ten minutes for a verdict, and the agent keeps ten seconds of that to answer.
  // The classifier may run twice on one card, so its limit is half of the others'.
  const ms = (name: string, v: unknown, runs = 1): number => typeof v !== 'number' || v <= 0 ? bad(`${name} must be a positive number of milliseconds`)
    : v > 590_000 / runs ? bad(`${name} must be at most ${590_000 / runs} ms, since the inbox waits at most 600000 ms for a verdict${runs > 1 ? ` and the check may run ${runs} times` : ''}`) : v;
  const level = (name: string, v: unknown): Level => v === 'block' || v === 'advise' || v === 'ignore' ? v : bad(`${name} must be block, advise or ignore`);
  const cfg: ExampleConfig = { ...DEFAULTS, policy: { ...DEFAULTS.policy }, layout: { ...DEFAULTS.layout } };
  if (raw['vale'] !== undefined) cfg.vale = strings('vale', raw['vale']);
  if (raw['classifier'] !== undefined) cfg.classifier = strings('classifier', raw['classifier']);
  if (raw['titleMaxChars'] !== undefined) cfg.titleMaxChars = typeof raw['titleMaxChars'] === 'number' && Number.isInteger(raw['titleMaxChars']) && raw['titleMaxChars'] > 0 ? raw['titleMaxChars'] : bad('titleMaxChars must be a positive whole number');
  const layout = raw['layout'];
  if (layout !== undefined) {
    if (typeof layout !== 'object' || layout === null || Array.isArray(layout)) return bad('layout must be an object such as {"jsonLine": 120, "codeLine": 200}');
    for (const k of ['jsonLine', 'codeLine'] as const) {
      const v = (layout as Record<string, unknown>)[k];
      if (v !== undefined) cfg.layout[k] = v === false || (typeof v === 'number' && Number.isInteger(v) && v > 0) ? v : bad(`layout.${k} must be a positive whole number, or false to turn it off`);
    }
  }
  if (raw['classifierShadow'] !== undefined) cfg.classifierShadow = strings('classifierShadow', raw['classifierShadow']);
  if (raw['valeTimeoutMs'] !== undefined) cfg.valeTimeoutMs = ms('valeTimeoutMs', raw['valeTimeoutMs']);
  if (raw['classifierTimeoutMs'] !== undefined) cfg.classifierTimeoutMs = ms('classifierTimeoutMs', raw['classifierTimeoutMs'], 2);
  const policy = (raw['policy'] ?? {}) as Record<string, unknown>;
  for (const k of ['valeErrors', 'valeWarnings', 'classifierMissingContext', 'linksNotClickable', 'commitHashAsText', 'cardIdAsText', 'identifiersInOpening', 'topicsApartFromQuestions', 'answersTriageInCard', 'titleTooLong', 'codeLineTooLong', 'prStatusBroken', 'prStatusRunning', 'prStatusTagWrong', 'prReviewWidgetMissing', 'prStatusChangesRequested'] as const) if (policy[k] !== undefined) cfg.policy[k] = level(`policy.${k}`, policy[k]);
  if (policy['prVerdictBlockBelow'] !== undefined) {
    const t = policy['prVerdictBlockBelow'];
    cfg.policy.prVerdictBlockBelow = typeof t === 'number' && t >= 0 && t <= 1 ? t : bad('policy.prVerdictBlockBelow must be a number from 0 to 1');
  }
  if (raw['maxReturns'] !== undefined) {
    const m = raw['maxReturns'];
    cfg.maxReturns = Number.isInteger(m) && (m as number) >= 0 ? m as number : bad('maxReturns must be a whole number, 0 or more');
  }
  if (raw['screen'] !== undefined) {
    const v = raw['screen'];
    cfg.screen = v === 'new' || v === 'open' ? v : bad('screen must be "new" or "open"');
  }
  /** A path field, with a leading `~/` expanded to the home directory, as stateFile and logFile both are. */
  const pathField = (name: string): string | undefined => {
    if (raw[name] === undefined) return undefined;
    const f = typeof raw[name] === 'string' ? raw[name] : bad(`${name} must be a path`);
    return f.startsWith('~/') ? path.join(os.homedir(), f.slice(2)) : f;
  };
  const stateFile = pathField('stateFile');
  if (stateFile !== undefined) cfg.stateFile = stateFile;
  const logFile = pathField('logFile');
  if (logFile !== undefined) cfg.logFile = logFile;
  const readerFile = pathField('readerFile');
  if (readerFile !== undefined) {
    // A relative path starts at the config file, so the two files can move together.
    const at = path.resolve(path.dirname(file), readerFile);
    let text: string;
    try {
      text = fs.readFileSync(at, 'utf8').trim();
    } catch (e) {
      return bad(`readerFile ${at} cannot be read (${(e as Error).message})`);
    }
    if (!text) return bad(`readerFile ${at} is empty: describe the person who reads the cards, or remove the field`);
    if (text.length > MAX_READER_CHARS) return bad(`readerFile ${at} is ${text.length} characters, and the most is ${MAX_READER_CHARS}`);
    // The classifier reads its prompt from a fence, which a fence in the description would close early.
    if (text.includes('```')) return bad(`readerFile ${at} must not contain a code fence`);
    cfg.reader = text;
  }
  // The card prompt had a step that asked the card to explain names, with these two fields. The step is gone, and a
  // config written for it still loads.
  const retired = [raw['knownNames'] !== undefined && 'knownNames', policy['classifierNames'] !== undefined && 'policy.classifierNames'].filter((f) => f !== false);
  if (retired.length) log(`${file}: ${retired.join(' and ')} ${retired.length > 1 ? 'are' : 'is'} no longer used, so the agent ignores ${retired.length > 1 ? 'them' : 'it'}`);
  const pr = raw['prVerdict'] as Record<string, unknown> | undefined;
  if (pr !== undefined && pr !== null) {
    cfg.prVerdict = {
      command: strings('prVerdict.command', pr['command']),
      acceptVerdicts: pr['acceptVerdicts'] === undefined ? PR_VERDICT_DEFAULTS.acceptVerdicts : strings('prVerdict.acceptVerdicts', pr['acceptVerdicts']),
      timeoutMs: pr['timeoutMs'] === undefined ? PR_VERDICT_DEFAULTS.timeoutMs : ms('prVerdict.timeoutMs', pr['timeoutMs']),
      concurrency: pr['concurrency'] === undefined ? PR_VERDICT_DEFAULTS.concurrency : typeof pr['concurrency'] === 'number' && Number.isInteger(pr['concurrency']) && pr['concurrency'] > 0 ? pr['concurrency'] : bad('prVerdict.concurrency must be a positive whole number'),
    };
  }
  // PR status is on unless the config turns it off, since it needs nothing but the gh on the machine.
  const status = raw['prStatus'];
  if (status === false) cfg.prStatus = false;
  else if (status !== undefined) {
    if (typeof status !== 'object' || status === null || Array.isArray(status)) return bad('prStatus must be false, or an object such as {"gh": ["gh"], "timeoutMs": 30000}');
    const s = status as Record<string, unknown>;
    const defaults = DEFAULTS.prStatus as PrStatusConfig;
    cfg.prStatus = {
      gh: s['gh'] === undefined ? defaults.gh : strings('prStatus.gh', s['gh']),
      timeoutMs: s['timeoutMs'] === undefined ? defaults.timeoutMs : ms('prStatus.timeoutMs', s['timeoutMs']),
    };
    const tag = s['statusTag'];
    if (tag !== undefined) {
      // Each part is trimmed, since a space copied with the key would name a tag that no card carries.
      const part = (k: string): string | undefined => {
        const v = typeof tag === 'object' && tag !== null ? (tag as Record<string, unknown>)[k] : undefined;
        return typeof v === 'string' && v.trim() ? v.trim() : undefined;
      };
      const [key, ready, notReady] = [part('key'), part('ready'), part('notReady')];
      if (!key || !ready || !notReady || ready === notReady) return bad('prStatus.statusTag must be an object such as {"key": "pr_status", "ready": "ready", "notReady": "open"}');
      cfg.prStatus.statusTag = { key, ready, notReady };
    }
    const widget = s['reviewWidget'];
    if (widget !== undefined) {
      const name = typeof widget === 'string' ? widget.trim() : '';
      if (!/^[\w.-]+$/.test(name)) return bad('prStatus.reviewWidget must be the name of a widget, such as "review-request"');
      cfg.prStatus.reviewWidget = name;
    }
  }
  return cfg;
}

/** How long the inbox waits for this agent: the slowest check at its full timeout, since they run at once, and ten
 * seconds to spare. The classifier counts twice, because a decision card gets a second run after the first. */
export function hookTimeoutMs(cfg: ExampleConfig): number {
  return Math.min(Math.max(cfg.valeTimeoutMs, 2 * cfg.classifierTimeoutMs, cfg.prVerdict?.timeoutMs ?? 0, cfg.prStatus === false ? 0 : cfg.prStatus.timeoutMs) + 10_000, 600_000);
}

type Field = { name: string; text: string; markdown: boolean };

/** The card's prose fields, in the order the page draws them: the title, the text, the recommendation, each option's
 * label and description, and each question with its options. `markdown` says whether the page reads the field as
 * Markdown, since it draws the title and an option's description as written. */
function proseFields(card: Card): Field[] {
  const fields: [string, string | undefined, boolean][] = [
    ['title', card.title, false],
    ['text', card.text, true],
    ['recommendation', card.recommendation, true],
  ];
  card.options?.forEach((o, i) => fields.push([`option ${i + 1} label`, o.label, true], [`option ${i + 1} description`, o.description, false]));
  card.questions?.forEach((q, i) => {
    fields.push([`question ${i + 1} text`, q.question, true], [`question ${i + 1} context`, q.text, true]);
    q.options?.forEach((o, j) => fields.push([`question ${i + 1} option ${j + 1} label`, o.label, true], [`question ${i + 1} option ${j + 1} description`, o.description, false]));
  });
  return fields.flatMap(([name, text, markdown]) => (text?.trim() ? [{ name, text, markdown }] : []));
}

/** The card's prose as Markdown for vale, one paragraph per field, and the field each line of it came from. */
export function cardProse(card: Card): { doc: string; fieldAt: (line: number) => string } {
  const owner: string[] = [];
  const parts: string[] = [];
  for (const { name, text } of proseFields(card)) {
    if (parts.length) { parts.push(''); owner.push(''); }
    for (const line of text.trim().split('\n')) { parts.push(line); owner.push(name); }
  }
  return { doc: `${parts.join('\n')}\n`, fieldAt: (line) => owner[line - 1] || 'card' };
}

/** A line of a body that places a widget, as the inbox reads one: `name = widget review-request {...}`. */
const PLACEMENT = /^\s*[A-Za-z_]\w*\s*=\s*widget\s+([\w.-]+)/;

/** The names of the widgets a card places, once each. The inbox stores a body with each placement replaced by what the
 * widget expands to, and records the widgets in the card's `widgets` field, so the stored body no longer names them. A
 * body that the inbox has not expanded still holds its placements, each on a line of its own. A fenced block is an
 * example, and prose that mentions a widget places none. */
export function placedWidgets(card: Card): string[] {
  const names = (card.widgets ?? []).map((w) => w.name);
  let fenced = false;
  for (const line of (card.body ?? '').split(/\r\n|\n|\r/)) {
    if (/^\s*```/.test(line)) { fenced = !fenced; continue; }
    const placed = fenced ? null : PLACEMENT.exec(line);
    if (placed) names.push(placed[1]!);
  }
  return [...new Set(names)];
}

/** The card as plain text for the classifier: every field a person reads, in the order the page draws them. */
export function cardText(card: Card): string {
  const option = (o: { label: string; description?: string; recommended?: boolean }): string =>
    `- ${o.label}${o.recommended ? ' (recommended)' : ''}${o.description ? `: ${o.description}` : ''}`;
  const lines = [`Kind: ${card.kind}`, `Title: ${card.title}`];
  if (card.text) lines.push('', 'Text:', card.text);
  if (card.options?.length) lines.push('', `Options${card.multiple ? ' (pick any)' : ''}:`, ...card.options.map(option));
  if (card.recommendation) lines.push('', `Recommendation: ${card.recommendation}`);
  card.questions?.forEach((q, i) => {
    lines.push('', `Question ${i + 1}: ${q.question}`);
    if (q.text) lines.push(q.text);
    if (q.options?.length) lines.push(...q.options.map(option));
    else lines.push('(free-text answer)');
  });
  // The page draws a comment field beside each question itself, which a classifier reading the card cannot see.
  if ((card.questions?.length ?? 0) >= 2) lines.push('', 'Comment fields: the page adds a short comment field beside each question above.');
  if (card.approvals?.length) lines.push('', 'Approvals:', ...card.approvals.map((a) => `- ${a.label ?? 'Approve'}: "${a.text}"`));
  if (card.secrets?.length) lines.push('', `Secret fields: ${card.secrets.join(', ')}`);
  if (card.body) lines.push('', 'Body (OpenUI):', card.body.slice(0, 4000));
  // The stored body shows a widget as the fields it expands to, so its name is written here for the classifier.
  const widgets = placedWidgets(card);
  if (widgets.length) lines.push('', `Widgets: ${widgets.join(', ')}`);
  if (card.html) lines.push('', 'HTML:', card.html.slice(0, 4000));
  // The page links a follow-up to the card it follows, so a classifier can tell "the earlier card" has a link.
  if (card.follows) lines.push('', `Follows: ${card.follows}`);
  const tags = Object.entries(card.tags ?? {});
  if (tags.length) lines.push('', `Tags: ${tags.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  return lines.join('\n');
}

export interface CommandResult { code: number | null; stdout: string; stderr: string }
export type RunCommand = (argv: string[], input: string, timeoutMs: number, signal?: AbortSignal) => Promise<CommandResult>;

const STOPPED = 'stopped because triage ended this check';
/** Why a signal stopped a command: the words its abort gave, or that the check ended. */
const stopReason = (signal: AbortSignal | undefined): string => typeof signal?.reason === 'string' ? signal.reason : STOPPED;
/** The most output the agent keeps from one stream of a command. A command that prints more is stopped, so a runaway
 * command can't fill the agent's memory. A classifier's or a PR-verdict command's answer is a few kilobytes. */
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** Run a command with `input` on stdin. Rejects when it cannot start, runs past `timeoutMs`, or `signal` aborts. In
 * the last two cases it stops the command's whole process group: SIGTERM, then SIGKILL two seconds later, so neither
 * a wrapper's child nor a command that ignores SIGTERM keeps running. It does the same when the command prints more
 * than MAX_OUTPUT_BYTES on stdout or stderr. Windows has no process groups, so there it ends
 * the command alone. */
export const runCommand: RunCommand = (argv, input, timeoutMs, signal) => new Promise((resolve, reject) => {
  const [program, ...args] = argv;
  if (!program) { reject(new Error('the command is empty')); return; }
  if (signal?.aborted) { reject(new Error(stopReason(signal))); return; }
  const groups = process.platform !== 'win32';
  const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: groups });
  const out = { stdout: '', stderr: '' };
  const signalAll = (sig: NodeJS.Signals): void => {
    try {
      if (groups && child.pid) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch { /* the command already ended */ }
  };
  const stop = (why: string): void => {
    signalAll('SIGTERM');
    setTimeout(() => signalAll('SIGKILL'), 2000).unref();
    child.stdout.destroy();
    child.stderr.destroy();
    done();
    reject(new Error(why));
  };
  const onAbort = (): void => stop(stopReason(signal));
  const timer = setTimeout(() => stop(`took longer than ${timeoutMs} ms`), timeoutMs);
  const done = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
  signal?.addEventListener('abort', onAbort, { once: true });
  for (const name of ['stdout', 'stderr'] as const) {
    let bytes = 0;
    child[name].on('data', (d: Buffer) => {
      bytes += d.length;
      if (bytes > MAX_OUTPUT_BYTES) stop(`printed more than ${MAX_OUTPUT_BYTES} bytes`);
      else out[name] += String(d);
    });
  }
  child.on('error', (e) => { done(); reject(new Error(`could not run (${e.message})`)); });
  child.on('close', (code) => { done(); resolve({ code, ...out }); });
  // A command that exits without reading its input closes the pipe: its exit code is the answer, not EPIPE.
  child.stdin.on('error', () => {});
  child.stdin.end(input);
});

/** The PR-verdict commands of one agent: at most `limit` at once, and one run for every check that asks for the same
 * pull request while it is queued or running. Nothing outlives the run, so a later check gets a fresh verdict. */
class SharedRuns {
  private readonly slot: ReturnType<typeof limiter>;
  private readonly runs = new Map<string, { stop: AbortController; waiting: number; result: Promise<CommandResult> }>();
  constructor(limit: number) { this.slot = limiter(limit); }

  /** The result of a command, with every check that waits for it. A check whose signal aborts stops waiting, and the
   * last one to leave stops the command. */
  run(run: RunCommand, argv: string[], timeoutMs: number, signal?: AbortSignal): Promise<CommandResult> {
    if (signal?.aborted) return Promise.reject(new Error(stopReason(signal)));
    const key = JSON.stringify([argv, timeoutMs]);
    let entry = this.runs.get(key);
    if (!entry) {
      const stop = new AbortController();
      const result = this.slot(() => stop.signal.aborted ? Promise.reject(new Error(stopReason(stop.signal))) : run(argv, '', timeoutMs, stop.signal));
      const started = entry = { stop, waiting: 0, result };
      this.runs.set(key, started);
      const forget = (): void => { if (this.runs.get(key) === started) this.runs.delete(key); };
      result.then(forget, forget);
    }
    const mine = entry;
    mine.waiting++;
    return new Promise((resolve, reject) => {
      const leave = (): void => {
        reject(new Error(stopReason(signal)));
        if (--mine.waiting > 0) return;
        if (this.runs.get(key) === mine) this.runs.delete(key);
        mine.stop.abort(signal?.reason);
      };
      signal?.addEventListener('abort', leave, { once: true });
      mine.result.then(resolve, reject).finally(() => signal?.removeEventListener('abort', leave));
    });
  }
}

/** One set of shared runs per config, which an agent loads once. */
const sharedRuns = new WeakMap<ExampleConfig, SharedRuns>();
function runsOf(cfg: ExampleConfig): SharedRuns {
  let runs = sharedRuns.get(cfg);
  if (!runs) sharedRuns.set(cfg, runs = new SharedRuns(cfg.prVerdict?.concurrency ?? PR_VERDICT_DEFAULTS.concurrency));
  return runs;
}

/** Run one command and read its output. Anything that goes wrong becomes a reason the check could not run. A command
 * whose exit code carries its verdict, as a PR-verdict tool's often does, sets `anyExit`: its output decides. */
async function ask<T>(label: string, argv: string[], input: string, timeoutMs: number, okCodes: number[] | 'any', read: (stdout: string) => T | undefined, run: RunCommand, signal?: AbortSignal): Promise<T | { skipped: string }> {
  let res: CommandResult;
  try {
    res = await run(argv, input, timeoutMs, signal);
  } catch (e) {
    return { skipped: `${label} ${(e as Error).message}` };
  }
  const exitedBadly = res.code === null || (okCodes !== 'any' && !okCodes.includes(res.code));
  let value: T | undefined;
  try {
    value = exitedBadly ? undefined : read(res.stdout);
  } catch {
    value = undefined;
  }
  if (value !== undefined) return value;
  // An exit code the command doesn't use for success explains the failure better than its unreadable output.
  if (exitedBadly || (okCodes === 'any' && res.code !== 0)) return { skipped: `${label} exited with ${res.code}: ${res.stderr.trim().slice(0, 300)}` };
  return { skipped: `${label} gave output it could not read: ${res.stdout.trim().slice(0, 200)}` };
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');

export type CheckName = 'Vale' | 'Card classifier' | 'PR verdict' | 'PR status' | 'Links' | 'Layout';

/** Findings of one check at one level, as lines of the notice. */
export interface Section { check: CheckName; level: 'block' | 'advise'; lines: string[] }

/** What one check found, or why it has nothing to say. `failed` is set when it should have run and could not, in whole or
 * for one of its pull requests: a check that is off, or that a card gives nothing to read, has only `skipped`. `detail` keeps the check's own output for the eval. */
export interface CheckReport {
  check: CheckName;
  sections: Section[];
  skipped?: string;
  failed?: string;
  detail?: {
    vale?: { rule: string; severity: string }[];
    classifier?: { verdict: string; rationale: string; questions: string[] };
    /** What the second classifier answered and how long it took, or why it gave no answer. */
    classifierShadow?: { verdict?: string; rationale?: string; questions?: string[]; ms: number; skipped?: string };
    prVerdict?: { pr: string; verdict: string; confidence?: number };
    prStatus?: { pr: string; conflict: boolean; failing: string[]; required: string[]; changesRequested: string[] }[];
  };
}

/** The most findings one section lists, so the whole notice fits what the inbox keeps. */
const MAX_LINES = 12;

/** True for a card that asks the person to merge: one of its options, or of a question's options, has the word "merge" or
 * "merged" in its label, as "Merged", "Merge it" and "Yes, merge it" do, or one of its questions has either word. */
export function asksToMerge(card: Card): boolean {
  const questions = card.questions ?? [];
  const labels = [...(card.options ?? []), ...questions.flatMap((q) => q.options ?? [])].map((o) => o.label);
  return [...labels, ...questions.map((q) => q.question)].some((text) => /\bmerged?\b/i.test(text));
}

/** The last line of a pull-request finding that only advises because the card does not ask to merge. */
/** A line of the notice that sends a merge card back for its PR verdict: when to post the card again. */
export const WAIT_FOR_CHANGE = 'The same card gets the same PR verdict until the pull request changes. Act on its items above, wait until the checks of the pull request finish, then post the card again.';

export const NOT_A_MERGE_CARD = 'This card offers no option to merge, so this is advice.';

/** The level of a pull-request finding on this card. A finding about readiness to merge blocks only a card that asks the
 * person to merge. A hold card, or a card that asks for a step, names a pull request without calling it ready, so the
 * same finding reaches its agent as advice. */
function mergeLevel(card: Card, level: Level, lines: string[]): [Level, string[]] {
  return level === 'block' && lines.length > 0 && !asksToMerge(card) ? ['advise', [...lines, NOT_A_MERGE_CARD]] : [level, lines];
}

/** One section a level, so a check that finds things at the same level in two ways prints one heading for them. */
function mergeSections(sections: Section[]): Section[] {
  const out: Section[] = [];
  for (const s of sections) {
    const same = out.find((o) => o.level === s.level);
    if (same) same.lines.push(...s.lines);
    else out.push({ ...s, lines: [...s.lines] });
  }
  return out;
}

function section(check: CheckName, level: Level, lines: string[]): Section[] {
  if (level === 'ignore' || !lines.length) return [];
  const shown = lines.length > MAX_LINES ? [...lines.slice(0, MAX_LINES), `- and ${lines.length - MAX_LINES} more`] : lines;
  return [{ check, level, lines: shown }];
}

interface ValeAlert { Line: number; Check: string; Message: string; Severity: string; Match?: string }

export async function valeCheck(card: Card, cfg: ExampleConfig, run: RunCommand = runCommand, signal?: AbortSignal): Promise<CheckReport> {
  const { doc, fieldAt } = cardProse(card);
  // Vale exits 1 when it finds an error, and still prints its JSON.
  const found = await ask('vale', [...cfg.vale, '--no-global', '--config', VALE_INI, '--output=JSON', '--ext=.md'], doc, cfg.valeTimeoutMs, [0, 1], (out) => {
    const parsed = JSON.parse(out) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    const lists = Object.values(parsed as Record<string, unknown>);
    if (!lists.every(Array.isArray)) return undefined;
    const all = (lists as unknown[][]).flat();
    const isAlert = (a: unknown): a is ValeAlert => typeof a === 'object' && a !== null
      && typeof (a as ValeAlert).Line === 'number' && typeof (a as ValeAlert).Check === 'string' && typeof (a as ValeAlert).Message === 'string' && typeof (a as ValeAlert).Severity === 'string';
    return all.every(isAlert) ? all : undefined;
  }, run, signal);
  if ('skipped' in found) return { check: 'Vale', sections: [], skipped: found.skipped, failed: found.skipped };
  // An option label is the person's answer, so it speaks in the person's voice, and "I" is right there.
  const alerts = found.filter((a) => !(a.Check === 'Cards.FirstPerson' && / label$/.test(fieldAt(a.Line))));
  const lines = doc.split('\n');
  const describe = (a: ValeAlert): string => {
    const field = fieldAt(a.Line);
    const first = lines.findIndex((_, i) => fieldAt(i + 1) === field) + 1;
    return `- ${field}, line ${a.Line - first + 1}: ${a.Check}: ${a.Message}${a.Match ? ` ("${a.Match}")` : ''}`;
  };
  return {
    check: 'Vale',
    sections: [
      ...section('Vale', cfg.policy.valeErrors, alerts.filter((a) => a.Severity === 'error').map(describe)),
      ...section('Vale', cfg.policy.valeWarnings, alerts.filter((a) => a.Severity !== 'error').map(describe)),
    ],
    detail: { vale: alerts.map((a) => ({ rule: a.Check, severity: a.Severity })) },
  };
}

interface Classification { verdict: string; rationale?: string; clarifyingQuestions?: string[] }

export async function classifierCheck(card: Card, cfg: ExampleConfig, run: RunCommand = runCommand, signal?: AbortSignal): Promise<CheckReport> {
  const classify = (prompt: string, question: string, command = cfg.classifier, label = 'classifier'): ReturnType<typeof ask<Classification>> => ask(label, [...command, '-p', prompt, '-q', question, '-'], cardText(card), cfg.classifierTimeoutMs, [0], (out) => {
    const c = JSON.parse(out) as Classification;
    if (c.verdict !== 'COMPLETE' && c.verdict !== 'MISSING_CONTEXT') return undefined;
    if (c.rationale !== undefined && typeof c.rationale !== 'string') return undefined;
    if (c.clarifyingQuestions !== undefined && !isStrings(c.clarifyingQuestions)) return undefined;
    return c;
  }, run, signal);
  // The second classifier starts with the first and gets the card prompt and its question, so a program that ignores
  // the prompt and one that reads it both work. Its answer goes to the log alone.
  const started = Date.now();
  const second = cfg.classifierShadow && classify(promptFile(CARD_PROMPT, cfg.reader), CARD_QUESTION, cfg.classifierShadow, 'second classifier').then((s) => {
    const ms = Date.now() - started;
    return 'skipped' in s ? { ms, skipped: s.skipped } : { verdict: s.verdict, rationale: s.rationale ?? '', questions: s.clarifyingQuestions ?? [], ms };
  });
  const first = await classify(promptFile(CARD_PROMPT, cfg.reader), CARD_QUESTION);
  if ('skipped' in first) {
    const classifierShadow = await second;
    return { check: 'Card classifier', sections: [], skipped: first.skipped, failed: first.skipped, ...(classifierShadow ? { detail: { classifierShadow } } : {}) };
  }
  // The card prompt begins its rationale with the kind it found. Its verdict stands for an information card. A decision
  // card goes to the decision prompt, and when that one cannot answer, the first answer is still a judgment of the card.
  // A rationale that names no kind at its start keeps the first verdict too, since the card prompt judges both kinds.
  let result = first;
  if (/^\W*decision[\s-]+card/i.test(first.rationale ?? '')) {
    const decision = await classify(promptFile(DECISION_PROMPT, cfg.reader), DECISION_QUESTION);
    if (!('skipped' in decision)) result = decision;
  }
  const questions = result.clarifyingQuestions ?? [];
  const classifierShadow = await second;
  const detail = { classifier: { verdict: result.verdict, rationale: result.rationale ?? '', questions }, ...(classifierShadow ? { classifierShadow } : {}) };
  if (result.verdict === 'COMPLETE') return { check: 'Card classifier', sections: [], detail };
  const why = `The card lacks context the person needs: ${result.rationale ?? ''}`.trim();
  return { check: 'Card classifier', sections: section('Card classifier', cfg.policy.classifierMissingContext, [why, ...questions.map((q) => `- ${q}`)]), detail };
}

interface PrVerdict { verdict: string; confidence_accept?: number; items?: { direction?: string; effect_label?: string; text?: string; action?: string | null }[] }

/** Judges each pull request the card names, in `pullRequests` or in its pr tag, a few at once. `judged` keeps each verdict,
 * so a second try of the check asks only about the pull requests that have none. A pull request the
 * command accepts adds nothing to the notice. The log keeps the verdict that weighs most against a merge. */
export async function prVerdictCheck(card: Card, cfg: ExampleConfig, run: RunCommand = runCommand, signal?: AbortSignal, known = new Map<string, PrVerdict>()): Promise<CheckReport> {
  if (!cfg.prVerdict) return { check: 'PR verdict', sections: [], skipped: 'PR verdict is off: the local config names no command' };
  const prs = cardPullRequests(card, { tag: true });
  if (!prs.length) return { check: 'PR verdict', sections: [], skipped: 'PR verdict did not run: the card names no pull request' };
  const { command, acceptVerdicts, timeoutMs } = cfg.prVerdict;
  const shared: RunCommand = (argv, _input, ms, ends) => runsOf(cfg).run(run, argv, ms, ends);
  const answers = await Promise.all(prs.map(async (pr) => {
    const ref = prRef(pr);
    const result = known.get(ref) ?? await ask('PR verdict', [...command, prAddress(pr), '--json'], '', timeoutMs, 'any', (out) => {
      const v = JSON.parse(out) as PrVerdict;
      if (typeof v.verdict !== 'string') return undefined;
      if (v.confidence_accept !== undefined && typeof v.confidence_accept !== 'number') return undefined;
      if (v.items !== undefined && !(Array.isArray(v.items) && v.items.every((i) => typeof i === 'object' && i !== null))) return undefined;
      return v;
    }, shared, signal);
    if (!('skipped' in result)) known.set(ref, result);
    return { pr: ref, result };
  }));
  const judged = answers.flatMap(({ pr, result }) => ('skipped' in result ? [] : [{ pr, result }]));
  const skipped = answers.flatMap(({ result }) => ('skipped' in result ? [result.skipped] : []));
  // A command that answered for no pull request found nothing, and the check says why.
  if (!judged.length) return { check: 'PR verdict', sections: [], skipped: skipped[0]!, failed: skipped[0]! };
  // Some pull requests got a verdict and others none: the findings count, and the report still says what is missing.
  const missing = skipped.length ? { skipped: skipped[0]!, failed: skipped[0]! } : {};
  const against = judged.filter(({ result }) => !acceptVerdicts.includes(result.verdict));
  // An unknown confidence weighs most, then the lowest one.
  const weight = (c: number | undefined): number => c ?? -1;
  const worst = [...(against.length ? against : judged)].sort((a, b) => weight(a.result.confidence_accept) - weight(b.result.confidence_accept))[0]!;
  const confidence = worst.result.confidence_accept;
  const detail = { prVerdict: { pr: worst.pr, verdict: worst.result.verdict, ...(confidence === undefined ? {} : { confidence }) } };
  if (!against.length) return { check: 'PR verdict', sections: [], detail, ...missing };
  const level: Level = against.some(({ result }) => result.confidence_accept === undefined || result.confidence_accept < cfg.policy.prVerdictBlockBelow) ? 'block' : 'advise';
  const lines = against.flatMap(({ pr, result }) => [
    `The PR-verdict command answered ${result.verdict} for ${pr}, not ${acceptVerdicts.join(' or ')}. Its confidence that the pull request merges as it stands is ${result.confidence_accept === undefined ? 'unknown' : `${Math.round(result.confidence_accept * 100)} in 100`}.`,
    ...(result.items ?? []).filter((i) => i.direction === 'toward_pushback').map((i) => `- ${i.action ?? i.text ?? ''}${i.effect_label ? ` (${i.effect_label})` : ''}`),
  ]);
  return { check: 'PR verdict', sections: section('PR verdict', ...mergeLevel(card, level, lines)), detail, ...missing };
}

/** What the status tag of a card about one pull request gets wrong. Triage sees a conflict, a failing required check, a
 * review that requests changes and, on a merge card, a running check. It cannot see every reason a pull request is not
 * ready, such as a draft, so it never faults a card that says not ready. */
function statusTagFindings(card: Card, tag: PrStatusConfig['statusTag'], refs: string[], read: boolean, notReady: boolean): string[] {
  if (!tag || refs.length !== 1) return [];
  const ref = refs[0]!;
  const value = card.tags?.[tag.key];
  const k = (v: string): string => `\`${tag.key}: ${v}\``;
  if (value === undefined || value === '') {
    if (read && notReady) return [`- tags: the card has no \`${tag.key}\` tag. Post it again with ${k(tag.notReady)}, since ${ref} is not ready to merge.`];
    return [`- tags: the card has no \`${tag.key}\` tag. Post it again with ${k(tag.ready)} when ${ref} can merge as it stands, and with ${k(tag.notReady)} in every other open state.`];
  }
  if (value !== tag.ready && value !== tag.notReady) return [`- tags: ${k(value)} is not a value this inbox reads. Use \`${tag.ready}\` or \`${tag.notReady}\`.`];
  if (value === tag.ready && read && notReady) return [`- tags: the card says ${k(tag.ready)}, but ${ref} is not ready to merge. Post it again with ${k(tag.notReady)}, or once the pull request is ready.`];
  return [];
}

export async function prStatusCheck(card: Card, cfg: ExampleConfig, run: RunCommand = runCommand, signal?: AbortSignal): Promise<CheckReport> {
  const check: CheckName = 'PR status';
  if (cfg.prStatus === false) return { check, sections: [], skipped: 'PR status is off: the local config turns it off' };
  const prs = cardPullRequests(card, { tag: true });
  if (!prs.length) return { check, sections: [], skipped: 'PR status did not run: the card names no pull request' };
  const { gh, timeoutMs } = cfg.prStatus;
  // The whole check, both calls together, answers within its budget: a pull request status is never worth the
  // person's wait, and a check that cannot answer finds nothing, as every check of this agent does.
  const ends = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  const runner = (argv: string[], s?: AbortSignal): Promise<CommandResult> => run(argv, '', timeoutMs, s ?? ends);
  const blocking: string[] = [];
  const advice: string[] = [];
  const waiting: string[] = [];
  const unasked: string[] = [];
  const unread: string[] = [];
  const detail: NonNullable<CheckReport['detail']> = {};
  const seen: { pr: string; conflict: boolean; failing: string[]; required: string[]; changesRequested: string[] }[] = [];
  for (const pr of prs) {
    let status: Awaited<ReturnType<typeof readPullRequestStatus>>;
    try {
      status = await readPullRequestStatus(pr, { gh, run: runner, signal: ends });
    } catch (e) {
      unread.push(`${prRef(pr)} could not be read (${(e as Error).message})`);
      continue;
    }
    const ref = prRef(pr);
    let required = status.failingChecks;
    let rest: string[] = [];
    if (status.failingChecks.length) {
      try {
        required = await requiredFailing(pr, status.failingChecks, { gh, run: runner, signal: ends });
        rest = status.failingChecks.filter((name) => !required.includes(name));
      } catch (e) {
        // Which checks the ruleset requires is a second read, and when it fails the failing checks still inform the agent.
        advice.push(`- ${ref} fails ${status.failingChecks.join(', ')}, and triage could not read which of them the ruleset requires (${(e as Error).message}).`);
        required = [];
      }
    }
    if (status.conflict) blocking.push(`- ${ref} has a merge conflict with its base branch. Resolve it and push, then post this card again.`);
    if (required.length) blocking.push(`- ${ref} fails a check its ruleset requires: ${required.join(', ')}. Fix it, or say why the card can merge anyway.`);
    for (const name of rest) advice.push(`- ${ref} has a failing check the ruleset does not require: ${name}.`);
    for (const message of status.changesRequested) advice.push(`- ${ref}: ${message}`);
    // Only a merge card says the pull request is ready, so only a merge card pays for this read. When gh cannot list
    // the checks the card is not held for it: a check that cannot answer finds nothing.
    if (asksToMerge(card)) {
      const running = await runningChecks(pr, { gh, run: runner, signal: ends }).catch(() => []);
      if (running.length) waiting.push(`- ${ref} still runs ${running.length} ${running.length === 1 ? 'check' : 'checks'}: ${running.join(', ')}. Post this card again when they finish, or say why the card cannot wait.`);
    }
    // A pull request that only waits for an approval can still be ready for the person, who may be the one to ask for
    // it, so this finding leaves the status tag's verdict alone.
    // A merge card for a pull request that waits for someone else's approval lets the person ask for it from the card.
    // Only an inbox that names the widget pays for this read, and when gh cannot answer the card is not held for it.
    const widget = cfg.prStatus.reviewWidget;
    if (widget && asksToMerge(card) && !placedWidgets(card).includes(widget)) {
      if (await reviewRequired(pr, { gh, run: runner, signal: ends }).catch(() => false)) unasked.push(`- body: ${ref} needs an approving review it does not have yet, and the card has no \`${widget}\` widget. Place that widget in the card's body, above the options, so the person can ask for the review from the card.`);
    }
    seen.push({ pr: ref, conflict: status.conflict, failing: status.failingChecks, required, changesRequested: status.changesRequested });
  }
  if (seen.length) detail['prStatus'] = seen;
  return {
    check,
    sections: mergeSections([...section(check, ...mergeLevel(card, cfg.policy.prStatusBroken, blocking)), ...section(check, cfg.policy.prStatusRunning, waiting), ...section(check, cfg.policy.prReviewWidgetMissing, unasked), ...section(check, cfg.policy.prStatusTagWrong, statusTagFindings(card, cfg.prStatus.statusTag, prs.map(prRef), seen.length === prs.length, blocking.length + waiting.length + seen.reduce((n, s) => n + s.changesRequested.length, 0) > 0)), ...section(check, cfg.policy.prStatusChangesRequested, advice)]),
    ...(unread.length ? { skipped: `PR status ${unread.join('; ')}`, failed: `PR status ${unread[0]}` } : {}),
    ...(seen.length ? { detail } : {}),
  };
}

/** The pull request a reference names: `owner/repo#123`. The parts are bounded because GitHub's are, so a long run
 * of text cannot make the scan backtrack over all of it. */
const PR_REF = /[\w.-]{1,100}\/[\w.-]{1,100}#\d+/g;
const PR_REF_PARTS = /^([\w.-]+)\/([\w.-]+)#(\d+)$/;
const prUrl = (ref: string): string => {
  const m = PR_REF_PARTS.exec(ref);
  return m ? `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}` : ref;
};

/** The fields the Links check reads: the card's prose, plus each approval's label, which draws as written.
 * Tags and secret field names are left out, since a person reads them as labels, not as the card's words: the `pr`
 * tag holds a pull-request reference by design, and an approval's text draws as code. */
function linkFields(card: Card): Field[] {
  const approvals = (card.approvals ?? []).map((a, i) => ({ name: `approval ${i + 1} label`, text: a.label ?? '', markdown: false }));
  return [...proseFields(card), ...approvals].filter((f) => f.text.trim() !== '');
}

/** What one field draws, as the page's renderer draws it: its plain text, its inline code spans, and each Markdown
 * link the page turns back into its label alone. A fenced block draws as code on purpose, so it is left out. */
interface Drawn { plain: string[]; code: string[]; dead: { label: string; target: string }[]; links: string[] }
type Node = { type: string; href?: string; children: unknown[] };

function drawn(text: string): Drawn {
  const out: Drawn = { plain: [], code: [], dead: [], links: [] };
  // The page's h takes a type, props and children and builds an element. The check records the tree instead.
  const h = (type: string, props: Record<string, unknown> | null, ...children: unknown[]): Node => ({ type, ...(typeof props?.['href'] === 'string' ? { href: props['href'] } : {}), children });
  const walk = (nodes: unknown[]): void => {
    let run = '';
    const flush = (): void => { if (run) out.plain.push(run); run = ''; };
    for (const node of nodes) {
      if (typeof node === 'string') { run += node; continue; }
      // An inline run arrives as its own list of children, as React flattens it.
      if (Array.isArray(node)) { flush(); walk(node); continue; }
      if (!node || typeof node !== 'object') continue;
      const { type, href, children } = node as Node;
      flush();
      if (type === 'pre') continue;
      if (type === 'code') { out.code.push(children.filter((c): c is string => typeof c === 'string').join('')); continue; }
      if (type === 'a') { if (href) out.links.push(href); continue; }
      walk(children);
    }
    flush();
  };
  walk(renderMarkdown(h, text, { unlinked: (label, target) => out.dead.push({ label, target }) }));
  return out;
}

/** A pull request or an issue named by its number alone, as GitHub writes it: a hash and two to five digits. One digit
 * is a rank, as in "the #1 cause", and six are a colour. */
const BARE_NUMBER = /#\d{2,5}(?!\w)/g;
/** Each such number in a run of plain text, once. A hash glued to a word, an address or a repository is part of
 * that: `plainRefs` reports `owner/repo#42` whole. */
function plainNumbers(text: string): string[] {
  const refs: string[] = [];
  if (!text.includes('#')) return refs;
  for (const m of text.matchAll(BARE_NUMBER)) {
    if (/[\w./&-]/.test(text[(m.index ?? 0) - 1] ?? '')) continue;
    if (!refs.includes(m[0])) refs.push(m[0]);
  }
  return refs;
}

/** Each pull-request reference in a run of plain text, once, with anything glued to it left out. */
function plainRefs(text: string): string[] {
  const refs: string[] = [];
  // A run with no `#` holds no reference, and a long one costs nothing to skip.
  if (!text.includes('#')) return refs;
  for (const m of text.matchAll(PR_REF)) {
    const at = m.index ?? 0;
    // A reference inside a longer word or address, such as a URL's path, is not one of its own.
    if (/[\w./-]/.test(text[at - 1] ?? '') || /\w/.test(text[at + m[0].length] ?? '')) continue;
    if (!refs.includes(m[0])) refs.push(m[0]);
  }
  return refs;
}

const CODE_URL = /https?:\/\/[^\s`<>]+/g;
/** A Markdown link as written, which a field that draws no Markdown shows as its source, brackets and all. */
const LITERAL_LINK = /\[([^\]]+)\]\(([^)\s]+)\)/g;
// Parentheses stay in the match, so an address that wrote one keeps it, and the sentence's closing one comes off below.
const ANY_URL = /https?:\/\/[^\s`<>\[\]]+/g;
/** An address as the card wrote it: a parenthesis it opened stays, and the punctuation around it belongs to the
 * sentence, not to the address. */
function addressIn(text: string): string {
  const strip = (u: string): string => u.replace(/[.,;:!?'"*_]+$/, '');
  let url = strip(text);
  while (url.endsWith(')') && url.split('(').length < url.split(')').length) url = strip(url.slice(0, -1));
  return url;
}
/** A card-id link, which the page draws through its own cardLink: `[[card-id]]`. */
const CARD_ID = /^\[\[[\w.:-]+\]\]$/;

/** A card's id as the inbox mints it: sixteen hexadecimal characters. Agents also name a card by the first eight. */
const CARD_REF = /(?<![\w.-])[0-9a-f]{8}(?:[0-9a-f]{8})?(?![\w-]|\.[\w])/g;
/** Each other card that a run of plain text names by its id, once. An id of sixteen characters is a card wherever it
 * stands, whatever its hex characters are, except in a paragraph about a commit, where a hash can have that length
 * and the commit hash rule reads it. One of eight could be a commit, a number or a word of letters alone, so it
 * counts only right after the word "card", and only with a letter and a digit in it. An id inside `[[ ]]` is a link. */
function plainCardRefs(text: string, commitContext: boolean): string[] {
  const refs: string[] = [];
  for (const m of text.matchAll(CARD_REF)) {
    const [id, at] = [m[0], m.index ?? 0];
    const before = text.slice(Math.max(0, at - 12), at);
    if (before.endsWith('[[')) continue;
    if (id.length === 8) {
      if (!/\d/.test(id) || !/[a-f]/.test(id) || !/\bcards?[\s:#("'*_]{1,3}$/i.test(before)) continue;
    } else if (commitContext) continue;
    if (!refs.includes(id)) refs.push(id);
  }
  return refs;
}
/** A commit hash as git prints it: seven to forty lowercase hexadecimal characters that stand as their own word and
 * hold both a digit and a letter from a to f. A run of digits alone is a number, and one of letters alone is a word. */
const COMMIT_HASH = /(?<![\w.-])[0-9a-f]{7,40}(?![\w-]|\.[\w])/g;
/** What makes a paragraph one about a commit: a github.com link, or the word commit and its inflections, head
 * or sha. A word such as "committee" or "commitment" names none of them. */
const COMMIT_CONTEXT = /github\.com|\bcommit(?:s|ted|ting)?\b|\bheads?\b|\bsha\b/i;
/** The commit hashes in a run of plain text, once each. A sixteen-character hex word in a paragraph about a
 * commit is read as a hash; outside one, the card id rule owns it. Eight are left out: that is the length of an
 * agent's session id, as in `session 25adf2d3`, and on the newest 300 cards six of the seven eight-character hex
 * words in commit context were session ids. Git writes a short hash of seven characters, or a longer one, so the
 * rule reads seven, or nine to forty. */
function commitHashes(text: string): string[] {
  const hashes: string[] = [];
  for (const m of text.matchAll(COMMIT_HASH)) {
    const hash = m[0];
    if (hash.length === 8) continue;
    if (/\d/.test(hash) && /[a-f]/.test(hash) && !hashes.includes(hash)) hashes.push(hash);
  }
  return hashes;
}
const cardLinkFix = (id: string): string => (id.length === 16 ? `Write it as [[${id}]], which the page draws as a link to that card.` : 'Write the whole id of that card as [[id]], which the page draws as a link to it.');

/** A paragraph of a field: its source, for the commit context, and the text the page draws from it as plain text.
 * Fenced code is left out, so a hash in a command is code on purpose, and a field that draws no Markdown loses its
 * addresses before the scan. */
function paragraphs(field: Field): { source: string; plain: string }[] {
  return blankFenced(field.text).split(/\n[ \t]*\n/).map((source) => {
    if (field.markdown) return { source, plain: drawn(source).plain.join('\n') };
    const written = source.replace(LITERAL_LINK, '$1');
    return { source: written, plain: written.replace(ANY_URL, ' ') };
  });
}

/** The findings of a bare card id and of a bare commit hash in a field, as lines of the notice. An id in a paragraph
 * about a commit is left to the commit hash rule, and a hash anywhere else is a word the paragraph does not name. */
function bareLines(field: Field, repo?: string): { ids: string[]; hashes: string[] } {
  const ids: string[] = [];
  const hashes: string[] = [];
  for (const { source, plain } of paragraphs(field)) {
    const commit = COMMIT_CONTEXT.test(source);
    for (const id of plainCardRefs(plain, commit)) {
      ids.push(field.markdown
        ? `${field.name}: card ${id} shows as plain text, so the person cannot open it. ${cardLinkFix(id)}`
        : `${field.name}: card ${id} shows as plain text, in a field that draws no Markdown. Write ${id.length === 16 ? `[[${id}]]` : 'the whole id of that card as [[id]]'} in the card's text.`);
    }
    if (commit) for (const hash of commitHashes(plain)) {
      const short = hash.slice(0, 7);
      const link = repo ? `[${short}](https://github.com/${repo}/commit/${short})` : undefined;
      // A field that draws no Markdown would show a link as written, so the fix puts it in the card's text.
      hashes.push(field.markdown
        ? `${field.name}: commit ${short} shows as plain text, so the person cannot open it. ${link ? `Write it as a link, such as ${link}.` : 'Write it as a link to its commit on GitHub.'}`
        : `${field.name}: commit ${short} shows as plain text, in a field that draws no Markdown. ${link ? `Write the link in the card's text as ${link}.` : "Write the link in the card's text."}`);
    }
  }
  return { ids: [...new Set(ids)], hashes: [...new Set(hashes)] };
}

/** A ticket id, as a tracker writes it: two or more capital letters, a hyphen and digits. `UTF-8`, `SHA-256` and the
 * like name a standard, a hash or a cipher, not a ticket. */
const TICKET_ID = /(?<![\w-])[A-Z]{2,}-\d+(?![\w-])/g;
const NOT_A_TICKET = /^(?:UTF|ISO|SHA|MD|AES)$/;
/** A GitHub pull request or issue address. */
const GITHUB_PR_ADDRESS = /https?:\/\/(?:www\.)?github\.com\/[\w.-]{1,100}\/[\w.-]{1,100}\/(?:pull|issues)\/\d+/;
/** An inbox card address, which names a card by its id. */
const CARD_ADDRESS = /#card=[0-9a-f]{8,}/;
/** A file path: a token that opens with `~/` or `./`, a token that opens with `/` and has a second segment or an
 * extension, or two or more segments that end in an extension. A slash word of one segment, such as `/model`, is a
 * command rather than a path. */
const FILE_PATH = /(?<![\w@/.:-])(?:~\/|\.\/)[^\s"'`<>()*]+|(?<![\w@/.:-])(?:\/[^\s"'`<>()*]+\/|\.\/[^\s"'`<>()*]+|\/[^\s"'`<>()*]+\.[A-Za-z]\w{0,9})[^\s"'`<>()*]*|(?<![\w@/.:-])[\w@~-]+(?:\/[\w.@~-]+)+\.[A-Za-z]\w{0,9}(?![\w/])/g;

/** The identifiers in the first paragraph of prose in the card's text, each kind once with the first it names. A
 * fenced block that opens the text is code, not prose, so the first paragraph after it counts. The paragraph is read
 * as the page draws it, each link by its label alone, since a target the person never sees is no word on the card; a
 * number in a link's label still counts, as the rule allows no number in the opening either way. */
function openingIdentifiers(card: Card): { what: string; named: string }[] {
  const first = blankFenced((card.text ?? '').trim()).split(/\n[ \t]*\n/).map((p) => p.trim()).find((p) => p !== '') ?? '';
  const scan = first.replace(LITERAL_LINK, '$1');
  const found: { what: string; named: string }[] = [];
  const ticket = [...scan.matchAll(TICKET_ID)].map((m) => m[0]).find((t) => !NOT_A_TICKET.test(t.split('-')[0]!));
  if (ticket) found.push({ what: 'a ticket id', named: ticket });
  const number = plainRefs(scan)[0] ?? plainNumbers(scan)[0];
  if (number) found.push({ what: 'a pull request number', named: number });
  const address = GITHUB_PR_ADDRESS.exec(scan)?.[0];
  if (address) found.push({ what: 'a pull request address', named: address });
  const path = [...scan.matchAll(FILE_PATH)].map((m) => m[0].replace(/[.,;:!?]+$/, ''))
    // A token that opens with `//` and a host is a protocol-relative address, not a path.
    .find((t) => !/^\/\/[A-Za-z0-9.-]+(?::\d+)?(?:[/?#]|$)/.test(t));
  if (path) found.push({ what: 'a file path', named: path });
  const cardAddress = CARD_ADDRESS.exec(scan)?.[0];
  if (cardAddress) found.push({ what: 'a card address', named: cardAddress });
  return found;
}

/** The finding for a first paragraph that names an identifier. */
function openingLines(card: Card): string[] {
  const found = openingIdentifiers(card);
  if (!found.length) return [];
  const list = found.map((f) => `${f.what} (${f.named})`);
  const named = list.length === 1 ? list[0] : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
  return [`text: the first paragraph names ${named}, so it is not in plain words. Move each ticket number, pull request number and file path below the first paragraph, and open with plain words that say what the card is about.`];
}

/** The findings of a field the page draws as Markdown. */
function markdownLines(field: Field, repo?: string): string[] {
  const d = drawn(field.text);
  const lines: string[] = [];
  const asLink = (ref: string): string => `[${ref}](${prUrl(ref)})`;
  for (const run of d.plain) for (const ref of plainRefs(run)) {
    lines.push(`${field.name}: ${ref} shows as plain text. Write it as ${asLink(ref)}.`);
  }
  // The page cannot tell which repository a number alone belongs to, so it draws no link from it.
  for (const ref of [...new Set(d.plain.flatMap(plainNumbers))]) {
    // Without the repository, the notice writes no address: an agent would copy a made-up one, and it would pass as a link.
    const fix = repo ? `Write it as a link, such as [${ref}](https://github.com/${repo}/pull/${ref.slice(1)}).` : 'Write it as a link to that pull request or issue on GitHub.';
    lines.push(`${field.name}: ${ref} shows as plain text, so the person cannot open it. ${fix}`);
  }
  // A reference or an address inside backticks draws as code, which is not a link either.
  for (const code of d.code) {
    for (const ref of plainRefs(code)) {
      lines.push(`${field.name}: ${ref} sits inside \`backticks\`, so it shows as code, not a link. Move it out of the code span and write it as ${asLink(ref)}.`);
    }
    for (const m of code.matchAll(CODE_URL)) {
      // The address the span holds, without the punctuation the sentence around the span put there.
      const url = addressIn(m[0]);
      lines.push(`${field.name}: ${url} sits inside \`backticks\`, so it shows as code, not a link. Move it out of the code span, or write it as [a label](${url}).`);
    }
  }
  for (const { label, target } of d.dead) {
    if (CARD_ID.test(target)) continue;
    lines.push(`${field.name}: [${label}](${target}) is not a link, since the page links only an http, https or mailto address, and shows the label alone. Point it at the address the person should open.`);
  }
  return lines;
}

/** The findings of a field that draws no Markdown, such as a title: the page shows every character, so a link there
 * is dead text written out, and the card's text is where a link belongs. */
function literalLines(field: Field): string[] {
  const lines: string[] = [];
  const asLink = (ref: string): string => `[${ref}](${prUrl(ref)})`;
  // Each Markdown link leaves its label behind, which the scans below read as the plain text the page draws.
  const written = field.text.replace(LITERAL_LINK, (source: string, label: string) => {
    lines.push(`${field.name}: ${source} shows as written, because this field draws no Markdown. Write the link in the card's text instead.`);
    return label;
  });
  for (const ref of plainRefs(written)) {
    lines.push(`${field.name}: ${ref} shows as plain text, in a field that draws no Markdown. Write the link in the card's text as ${asLink(ref)}.`);
  }
  for (const m of written.matchAll(ANY_URL)) {
    const url = addressIn(m[0]);
    lines.push(`${field.name}: ${url} shows as plain text, in a field that draws no Markdown. Write the link in the card's text as [a label](${url}).`);
  }
  return lines;
}

/** The findings of one field, as lines of the notice. */
function linkLines(field: Field, repo?: string): string[] {
  return field.markdown ? markdownLines(field, repo) : literalLines(field);
}

/** True when a link target opens the pull request at `address`, or a page under it such as its files. The scheme, a
 * leading www and the letter case are the writer's choice, and GitHub serves them all. */
function opensPullRequest(href: string, address: string): boolean {
  let link: URL;
  try { link = new URL(href); } catch { return false; }
  const want = new URL(address);
  const path = link.pathname.toLowerCase();
  const base = want.pathname.toLowerCase();
  return /^https?:$/.test(link.protocol) && link.hostname.toLowerCase().replace(/^www\./, '') === want.hostname && (path === base || path.startsWith(`${base}/`));
}

/** Every pull-request reference and every address on the card must draw as a link. Pure, with no command and no
 * config beyond the policy, because it reads the card with the same renderer the page draws it with. */
export function linksCheck(card: Card, cfg: ExampleConfig): CheckReport {
  const fields = linkFields(card);
  // The repo tag names the repository as owner/name, which gives the fix for a bare number its address.
  const repo = /^[\w.-]+\/[\w.-]+$/.test(card.tags?.['repo'] ?? '') ? card.tags?.['repo'] : undefined;
  const lines = fields.flatMap((f) => linkLines(f, repo));
  const ids: string[] = [];
  const hashes: string[] = [];
  for (const f of fields) {
    const bare = bareLines(f, repo);
    ids.push(...bare.ids);
    hashes.push(...bare.hashes);
  }
  // A card about a pull request gives the person a way to open it. The page draws no link from the pr tag, and a
  // reference that shows as plain text already has its finding above, with the same fix.
  for (const pr of cardPullRequests(card, { tag: true })) {
    const [ref, address] = [prRef(pr), prAddress(pr)];
    // Only a link the page draws opens anything: an address in a fenced block, or in a field that draws no Markdown, does not.
    const opens = fields.some((f) => f.markdown && drawn(f.text).links.some((href) => opensPullRequest(href, address)));
    if (!opens && !lines.some((l) => l.split(ref).slice(1).some((rest) => !/^\d/.test(rest)))) lines.push(`text: the card is about ${ref}, and nothing on it opens that pull request. Add [${ref}](${address}).`);
  }
  return {
    check: 'Links',
    sections: mergeSections([
      ...section('Links', cfg.policy.linksNotClickable, lines),
      ...section('Links', cfg.policy.cardIdAsText, [...new Set(ids)]),
      ...section('Links', cfg.policy.commitHashAsText, [...new Set(hashes)]),
      ...section('Links', cfg.policy.identifiersInOpening, openingLines(card)),
    ]),
  };
}

/** The most text, in characters as the page draws them, that a card may put above two or more questions. It is room
 * for an opening that every question shares, and not for the context of each one. */
export const OPENING_MAX_CHARS = 800;

/** How many characters of `text` the page draws: every string the renderer puts on the page, a link's label and a
 * fenced block included. The address of a link and the marks of the Markdown do not count. */
function shownChars(text: string): number {
  const h = (_type: string, _props: Record<string, unknown> | null, ...children: unknown[]): unknown[] => children;
  const count = (node: unknown): number => (typeof node === 'string' ? node.length : Array.isArray(node) ? node.reduce<number>((sum, n) => sum + count(n), 0) : 0);
  return count(renderMarkdown(h, text, {}));
}

/** The statements that `root = Card([...])` places, in the order the page draws them, each with the component it
 * builds and, for a TextContent, its text. */
function bodySequence(body: string): { kind: string; text: string }[] {
  const root = /^root\s*=\s*Card\(\s*\[([^\]]*)\]/m.exec(body);
  if (!root) return [];
  return root[1]!.split(',').map((n) => n.trim()).filter(Boolean).map((name) => {
    const made = new RegExp(`^${name.replace(/[^\w]/g, '\\$&')}\\s*=\\s*(\\w+)\\(\\s*("(?:[^"\\\\]|\\\\.)*")?`, 'm').exec(body);
    let text = '';
    try {
      if (made?.[1] === 'TextContent' && made[2]) text = String(JSON.parse(made[2]));
    } catch { /* A string the check cannot read counts as no text. */ }
    return { kind: made?.[1] ?? '', text };
  });
}

/** Words with which a card answers triage: what a check said or ran, what triage did to this card, or a pushback. A
 * card that only names triage or a check, such as a list of repositories or a lesson about triage, has none of them. */
/** What a check does to a card, in the words a card uses to answer it: each verb in the present and in the past. */
const CHECK_VERB = 'says|said|asks|asked|advises|advised|wants|wanted|sends|sent|returns|returned|flags|flagged|rejects|rejected';
const TRIAGE_ANSWER = new RegExp(
  [
    String.raw`\bPR[- ]verdict(?: \w+){0,2} (?:${CHECK_VERB}|still|run|ran|advice|findings?|answered|flag|pushback|accept)\b`,
    String.raw`\bcard classifier (?:${CHECK_VERB})\b`,
    String.raw`\btriage (?:sent|returned|pushed|rejects?|rejected|flag(?:s|ged))(?: back)?(?: on)? (?:it|this card|the card|the first card)\b`,
    String.raw`\b(?:this|the|that|a) pushback\b`,
  ].join('|'),
  'i',
);

/** The lines of each fenced code block in `text`, in order. A fence opens at a line of three or more backticks or
 * tildes, with or without a language after them, and closes at the next line of the same mark, at least as long. A
 * fence left open runs to the end, as the page draws it. A code span and the text outside a fence are not code blocks. */
type FenceLine = { line: string; kind: 'text' | 'open' | 'code' | 'close' };
/** Each line of `text` and what it is to a fenced block: text outside one, the fence that opens it, code inside it,
 * or the fence that closes it. */
function fenceScan(text: string): FenceLine[] {
  const out: FenceLine[] = [];
  let open: string | undefined;
  for (const line of text.split(/\r\n|\n|\r/)) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (!open) {
      if (mark) { open = mark; out.push({ line, kind: 'open' }); }
      else out.push({ line, kind: 'text' });
    } else if (mark?.startsWith(open) && line.trim() === mark) { open = undefined; out.push({ line, kind: 'close' }); }
    else out.push({ line, kind: 'code' });
  }
  return out;
}

function fencedBlocks(text: string): string[][] {
  const blocks: string[][] = [];
  let code: string[] | undefined;
  for (const { line, kind } of fenceScan(text)) {
    if (kind === 'open') blocks.push((code = []));
    else if (kind === 'close') code = undefined;
    else if (kind === 'code') code?.push(line);
  }
  return blocks;
}

/** The text with every line of a fenced block, fence marks included, made empty: a paragraph split then neither
 * cuts into code nor joins the text around a fence, and code is left out of the plain text the checks read. */
function blankFenced(text: string): string {
  return fenceScan(text).map(({ line, kind }) => (kind === 'text' ? line : '')).join('\n');
}

/** True when a line of code is a whole JSON object or array, which an author can always indent over several lines. */
function isJsonLine(line: string): boolean {
  const code = line.trim();
  if (!/^[{[]/.test(code)) return false;
  try { return typeof JSON.parse(code) === 'object'; } catch { return false; }
}

/** The findings on the code blocks of one field, one for each block at most: its first line of JSON over
 * `layout.jsonLine`, or else its first line over `layout.codeLine`. The page draws a line of code as written, so a
 * long one is a wall of characters. The notice gives the length and never the code, so it stays short. A field is
 * one text, except the body: the page draws each text a body places as its own Markdown, so a fence left open in
 * one ends there, and the blocks count on from one text to the next. */
function codeLineLines(field: string, texts: string[], { jsonLine, codeLine }: ExampleConfig['layout']): string[] {
  return texts.flatMap(fencedBlocks).flatMap((code, i) => {
    const sized = code.map((line) => ({ line, length: [...line.trimEnd()].length }));
    const at = `${field}: code block ${i + 1} has a line of`;
    const unread = 'which the person cannot read at a glance.';
    const json = jsonLine === false ? undefined : sized.find((l) => l.length > jsonLine && isJsonLine(l.line));
    if (json) return [`${at} ${json.length} characters of JSON, ${unread} Indent the JSON over several lines, with one key on each line.`];
    const long = codeLine === false ? undefined : sized.find((l) => l.length > codeLine);
    return long ? [`${at} ${long.length} characters, ${unread} Break it into lines of at most ${codeLine} characters, such as a shell command with a backslash at the end of each line.`] : [];
  });
}

/** A card with several questions keeps each topic beside its question, so the person reads it once, top down. The
 * check finds the card that describes every topic first and asks about each one afterwards: a long text above two or
 * more questions, or a body that draws all its prose before all its forms. It also finds the card that answers
 * triage, the title too long for a headline, and the code block with a line too long to read. Pure, like the Links check. */
export function layoutCheck(card: Card, cfg: ExampleConfig, pushedBack = (card.pushback?.length ?? 0) > 0): CheckReport {
  const lines: string[] = [];
  // The person never sees what triage told the agent, so a card that argues with it reads as half a conversation.
  // Only a card triage pushed back on is checked: any other card may be about triage itself.
  const answers = pushedBack ? [['text', card.text ?? ''], ['recommendation', card.recommendation ?? ''], ['body', card.body ?? '']].flatMap(([field, text]) => {
    const found = TRIAGE_ANSWER.exec(text!);
    return found ? [`${field}: the card answers a triage finding ("${found[0]}"). The person never saw that finding, so the card must stand without it. Take that passage out, and say what you think of the finding with card_triage_feedback.`] : [];
  }) : [];
  const fix = (unit: string): string => `so the person reads every topic before the first ${unit} and goes back up for each one.`;
  const questions = card.questions ?? [];
  const opening = shownChars(card.text ?? '');
  if (questions.length >= 2 && opening > OPENING_MAX_CHARS) {
    lines.push(`text: the card asks ${questions.length} questions after ${opening} characters of text, ${fix('question')} Keep the text to an opening of at most ${OPENING_MAX_CHARS} characters, and move what each question needs into that question's own text.`);
  }
  const sequence = bodySequence(card.body ?? '');
  const forms = sequence.flatMap((s, i) => (s.kind === 'Form' ? [i] : []));
  if (forms.length >= 2) {
    const first = forms[0]!;
    // Forms that follow one another with nothing between them have no text of their own.
    const together = forms.every((at, i) => i === 0 || at === forms[i - 1]! + 1);
    const before = sequence.slice(0, first).reduce((sum, s) => sum + shownChars(s.text), 0);
    if (together && before > OPENING_MAX_CHARS) {
      lines.push(`body: the card draws ${forms.length} forms after ${before} characters of text, ${fix('form')} Place each form right after the text it is about, as in root = Card([topicA, formA, topicB, formB]).`);
    }
  }
  // The page draws a title as written, so every character of it counts, the marks of Markdown included.
  const title = [...(card.title ?? '').trim()].length;
  const headline = title > cfg.titleMaxChars ? [`title: the title has ${title} characters, and the person reads it as a headline. Keep it to at most ${cfg.titleMaxChars} characters that say the topic, and move the rest into the first sentence of the text.`] : [];
  // Only a field the page draws as Markdown has code blocks, and so does each TextContent the body places.
  const code = [
    ...proseFields(card).filter((f) => f.markdown).flatMap((f) => codeLineLines(f.name, [f.text], cfg.layout)),
    ...codeLineLines('body', sequence.map((s) => s.text), cfg.layout),
  ];
  return { check: 'Layout', sections: [...section('Layout', cfg.policy.topicsApartFromQuestions, lines), ...section('Layout', cfg.policy.answersTriageInCard, answers), ...section('Layout', cfg.policy.titleTooLong, headline), ...section('Layout', cfg.policy.codeLineTooLong, code)] };
}

/** When a check that could not run may run again: the pauses between its tries, none by default, and the moment by which
 * it has to be over. `once` names the checks that get one try, because they failed on the cards before this one. */
export interface Retries { pausesMs: number[]; until: number; once: (check: CheckName) => boolean }

/** Run all six checks at once. A check that cannot run, or that throws, runs again after each pause of `retries` that
 * leaves it time, then reports why and finds nothing, and the others keep their findings. The Links and Layout checks run
 * no command, so they always have their findings: one message lists them beside what vale, the classifier, the PR-verdict
 * command and the PR status check found. */
export async function runChecks(card: Card, cfg: ExampleConfig, run: RunCommand = runCommand, signal?: AbortSignal, pushedBack?: boolean, retries?: Retries): Promise<CheckReport[]> {
  // The thunk keeps a throw inside the guard, as well as a rejection.
  const guard = async (check: CheckName, start: () => CheckReport | Promise<CheckReport>): Promise<CheckReport> => {
    const attempt = async (): Promise<CheckReport> => {
      try {
        return await start();
      } catch (e) {
        const why = `${check} failed (${(e as Error).message})`;
        return { check, sections: [], skipped: why, failed: why };
      }
    };
    let report = await attempt();
    for (const pause of retries && !retries.once(check) ? retries.pausesMs : []) {
      if (report.failed === undefined || signal?.aborted || Date.now() + pause >= retries!.until) break;
      await new Promise<void>((r) => {
        const end = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', end); r(); };
        const timer = setTimeout(end, pause);
        signal?.addEventListener('abort', end, { once: true });
      });
      if (signal?.aborted) break;
      report = await attempt();
    }
    return report;
  };
  const known = new Map<string, PrVerdict>();
  return Promise.all([
    guard('Vale', () => valeCheck(card, cfg, run, signal)),
    guard('Card classifier', () => classifierCheck(card, cfg, run, signal)),
    guard('PR verdict', () => prVerdictCheck(card, cfg, run, signal, known)),
    guard('PR status', () => prStatusCheck(card, cfg, run, signal)),
    guard('Links', () => linksCheck(card, cfg)),
    guard('Layout', () => layoutCheck(card, cfg, pushedBack)),
  ]);
}

/** The steps the classifier cited in the questions its notice printed, such as "3" for "[3] What does this agent do?". A question with
 * no step counts as one unnamed step, so two notices without steps still compare as the same finding. */
function classifierSteps(reports: CheckReport[]): string[] {
  const report = reports.find((r) => r.check === 'Card classifier');
  if (!report?.sections.length) return [];
  // Only the questions the notice printed count: a question it cut is one the agent never read.
  const shown = report.sections.flatMap((s) => s.lines).filter((l) => l.startsWith('- ') && !/^- and \d+ more$/.test(l));
  const steps = shown.map((l) => /^- \s*\[(\w+)\]/.exec(l)?.[1] ?? '?');
  return [...new Set(steps.length ? steps : ['?'])];
}

/** The text of every section, check by check, the blocking findings of a check before its advice. */
function sectionsText(sections: Section[], as?: 'advise'): string {
  return sections.map((s) => `${s.check}, ${(as ?? s.level) === 'block' ? 'must fix' : 'advice'}:\n${s.lines.join('\n')}`).join('\n\n');
}

/** Cut the middle of a notice so its head and its tail fit what the inbox keeps. */
function fit(head: string, body: string, tail: string, max = 3900): string {
  const room = max - head.length - tail.length - 8;
  const cut = body.length > room ? `${body.slice(0, Math.max(0, room - 2))}\n…` : body;
  return [head, cut, tail].filter(Boolean).join('\n\n');
}

export interface CheckOptions {
  /** Aborts when no ruling is wanted anymore: the agent stops, a newer call for the card came, or its deadline passed. */
  signal?: AbortSignal;
  run?: RunCommand;
  state?: TriageState;
  /** When the inbox stops waiting for the ruling. With it, a check that cannot run gets more tries, and a check still
   * running shortly before it gives up, so the other checks' findings reach the inbox in time. */
  deadline?: number;
  retryPausesMs?: number[];
  /** Tells the person that a check fails on card after card. */
  reportOutage?: (outage: Outage) => Promise<void>;
}

/** The pauses before a check that could not run runs again. */
const RETRY_PAUSES_MS = [2_000, 10_000, 30_000];
/** The most time the agent keeps before the deadline to send its ruling. */
const RULING_MS = 5_000;

/** The sentence a card that went through carries for the checks that did not run on it. The page and the terminal client
 * read "failed to run" in it, and show it above the card. */
function notRunMark(reports: CheckReport[]): string {
  const names = reports.filter((r) => r.failed !== undefined).map((r) => r.check);
  if (!names.length) return '';
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  return `${list} failed to run, so triage checked this card without ${names.length > 1 ? 'them' : 'it'}.`;
}

/** Check a card and decide: return it with every finding, pass it with advice, or pass it. Rejects when `signal` aborts
 * while the checks run, since commands that were cut short say nothing about the card. */
export async function checkCard(card: Card, cfg: ExampleConfig, log: (...a: unknown[]) => void, opts: CheckOptions = {}): Promise<Ruling> {
  const state = opts.state ?? new TriageState(undefined);
  // A state file it cannot write leaves the verdict alone, and the log says why the counts live in memory.
  const logWriteError = (): void => { const why = state.takeWriteError(); if (why) log(card.id, why); };
  let checks: LoggedCheck[] = [];
  let checksMs = 0;
  let bypass: RulingLine['bypass'];
  let note = '';
  // Every ruling goes out through `answer`, which appends its line first, so the line and the ruling cannot drift apart.
  const answer = (ruling: Ruling): Ruling => {
    const pr = card.tags?.['pr'];
    logRuling(cfg.logFile, {
      at: new Date().toISOString(),
      card: { id: card.id, agent: card.agent, title: card.title, tags: card.tags ?? {} },
      ...(pr !== undefined ? { pr } : {}),
      checks,
      verdict: ruling.verdict,
      reason: ruling.reason,
      ...(ruling.advice !== undefined ? { advice: ruling.advice } : {}),
      returns: { count: state.returnsOf(card), max: cfg.maxReturns },
      ...(bypass !== undefined ? { bypass } : {}),
      ms: checksMs,
    }, log);
    return ruling;
  };
  const code = card.tags?.[BYPASS_TAG];
  if (code) {
    const used = state.useBypass(code, card.agent, card.id);
    logWriteError();
    bypass = used.ok ? { used: true, issuedFor: used.issuedFor } : { used: false, why: used.why };
    if (used.ok) {
      log(card.id, `bypass used by agent ${card.agent} on card ${card.id}, with the code from card ${used.issuedFor}`);
      return answer({ verdict: 'pass', reason: 'Passed without checks: the agent used a triage bypass code for an urgent card.', bypass: true });
    }
    log(card.id, `bypass refused for agent ${card.agent} on card ${card.id}: ${used.why}`);
    note = `The ${BYPASS_TAG} code on this card is not valid: ${used.why}, so triage checked the card.`;
  }
  const checksStarted = Date.now();
  // A card posted again after a return is a new card, and the state knows the chain it continues.
  const pushedBack = (card.pushback?.length ?? 0) > 0 || state.returns(state.chainOf(card)) > 0;
  // Checks give up shortly before the deadline, for a reason the log can show.
  const near = new AbortController();
  const until = opts.deadline === undefined ? undefined : opts.deadline - Math.min(RULING_MS, Math.max(0, opts.deadline - checksStarted) / 10);
  const timer = until === undefined ? undefined : setTimeout(() => near.abort('stopped because the deadline of the card is near'), Math.max(0, until - checksStarted));
  const ends = opts.signal ? AbortSignal.any([opts.signal, near.signal]) : near.signal;
  const retries = until === undefined ? undefined : { pausesMs: opts.retryPausesMs ?? RETRY_PAUSES_MS, until, once: (check: CheckName) => state.isFailing(check) };
  const reports = await runChecks(card, cfg, opts.run ?? runCommand, ends, pushedBack, retries).finally(() => clearTimeout(timer));
  if (opts.signal?.aborted) throw new Error('the check was stopped before it could rule on the card');
  checksMs = Date.now() - checksStarted;
  checks = reports.map((r) => ({
    name: r.check,
    sections: r.sections.map((s) => ({ level: s.level, lines: s.lines })),
    ...(r.skipped !== undefined ? { skipped: r.skipped } : {}),
    ...(r.detail !== undefined ? { detail: r.detail } : {}),
  }));
  for (const r of reports) {
    if (r.skipped) log(card.id, `${r.skipped}, so ${r.failed === undefined ? 'this check found nothing' : 'this check did not run in full'}.`);
    if (r.failed === undefined) {
      // A check that is off, or that this card gives nothing to read, says nothing about whether it works.
      if (!r.skipped) state.checkWorked(r.check);
      continue;
    }
    const cards = state.checkFailed(r.check, r.failed, card.id);
    if (cards === undefined) continue;
    log(card.id, `${r.check} failed the same way on ${cards} cards in a row`);
    // The card's ruling does not wait for the report.
    void opts.reportOutage?.({ check: r.check, reason: r.failed, cards }).catch((e: Error) => {
      state.outageUnreported(r.check);
      log(card.id, `could not report that ${r.check} fails (${e.message}), so the next card reports it`);
    });
  }
  logWriteError();
  const mark = notRunMark(reports);
  const chain = state.chainOf(card);
  // The first notice asks the agent to fix everything in one revision, so it has to hold everything. The classifier
  // is a model and can raise on a second reading what it let pass on the first. Such a late finding is advice: it
  // blocks only when the last return cited one of its steps. The other checks read the card without a model, so a
  // new finding of theirs comes from a change in the card.
  const cited = classifierSteps(reports);
  const prior = state.returns(chain) > 0 ? state.lastSteps(chain) : undefined;
  const late = prior !== undefined && cited.length > 0 && !cited.some((s) => prior.includes(s));
  const sections = reports.flatMap((r) => r.sections).map((s): Section => (late && s.check === 'Card classifier' ? { ...s, level: 'advise' } : s));
  if (late) note = [note, 'The card classifier raised only findings that its last return did not have, so they are advice.'].filter(Boolean).join(' ');
  const blocking = sections.some((s) => s.level === 'block');
  if (!sections.length) return answer({ verdict: 'pass', reason: [note || 'Every check that ran passed the card.', mark].filter(Boolean).join(' ') });
  if (blocking && state.returns(chain) < cfg.maxReturns) {
    const { returns, code: next } = state.recordReturn(chain, card, cited);
    logWriteError();
    const head = [note, 'Triage sent this card back. Fix everything below in one revision, then post the card again.'].filter(Boolean).join('\n');
    // An agent that posts a returned merge card again at once spends its returns on the same verdict.
    const tail = [
      ...(sections.some((s) => s.check === 'PR verdict' && s.level === 'block') ? [WAIT_FOR_CHANGE] : []),
      `This is return ${returns} of ${cfg.maxReturns}. After that, triage lets the card through and sends these findings as advice.`,
      `If the card is urgent, post it again with the tag \`${BYPASS_TAG}: ${next}\` to skip triage once.`,
    ].join('\n');
    return answer({ verdict: 'return', reason: fit(head, sectionsText(sections), tail) });
  }
  const advice = fit('Triage let this card through to the person, with this advice for it and the next cards:', sectionsText(sections, 'advise'), '');
  const reason = blocking ? `Passed after ${state.returns(chain)} returns, the most triage makes, with its findings as advice.` : 'Passed with advice for the agent.';
  return answer({ verdict: 'pass', reason: [note, reason, mark].filter(Boolean).join(' '), advice });
}
