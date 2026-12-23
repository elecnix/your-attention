// The message model, version 1. SPEC.md describes each field and rule.
import type { MachineId } from './machine-key.ts';
import type { OtpOpen } from './otp.ts';
import type { TypeFailure } from './typing.ts';

export const PROTOCOL_VERSION = 1;
/** The version of the events an agent's stream carries, which `hello` reports. Version 2 replaced the `forwarded` notice
 * of a change of hands with `handed-over`, since a forward no longer moves a card. A client from before that release
 * ignores the new notice and hears nothing of the move until its session runs a client that knows it, which is why the
 * stream reports the version. `PROTOCOL_VERSION` names the HTTP API instead. It stays 1, and one reply changed under it:
 * `POST /v1/cards/<id>/forward` answers with the sent record of the copy where it answered with the card. Nothing that
 * reads that reply as a card is current, since the page draws the copy from the inbox's state, the client hands the
 * record to callers that want one, and the CLI has no forward command, and `SPEC.md` says the same. */
export const STREAM_VERSION = 2;

/** The card tag limit: a card and an agent's default tags share it. */
export const MAX_TAGS = 10;
/** How long a tag key or value may be, until the owner changes `maxTagChars`. 64 fits a sha256 and still leaves a tag a
 * label the person scans. */
export const DEFAULT_MAX_TAG_CHARS = 64;
/** The bounds of `maxTagChars`: a key or value of 16 characters still names something, and 200 is a sentence's worth. */
export const MIN_TAG_CHARS = 16;
export const MAX_TAG_CHARS_LIMIT = 200;

/** The most characters the inbox keeps of a tag key or value: the setting, within its bounds, whatever a stored row says. */
export function tagLimit(settings: Pick<Settings, 'maxTagChars'> | undefined): number {
  const set = settings?.maxTagChars;
  return typeof set === 'number' && Number.isInteger(set) && set >= MIN_TAG_CHARS && set <= MAX_TAG_CHARS_LIMIT ? set : DEFAULT_MAX_TAG_CHARS;
}

/** The longest agent id a card or a pin carries. */
export const MAX_AGENT_CHARS = 80;
/** The longest title a card carries, and a copy of one: a copy's title holds its prefix and the card's title together. */
export const MAX_TITLE_CHARS = 300;
/** The most the inbox keeps of the name an agent gives itself. */
export const MAX_FROM_CHARS = 80;

/** A card holds at most this many pull requests, whether it stores one or an array. */
export const MAX_PULL_REQUESTS = 20;

/** The id of a priority level. The defaults are now, soon and later. */
export type Priority = string;
/** `secret` is a card an older inbox stored. The inbox refuses a new one: a body asks for a secret with the secret widget. */
export type CardKind = 'ask' | 'blocked' | 'system' | 'secret';
/** `cleared` is a card whose answer no session read, which the owner closed: the broom, or `your-attention archive --states held`. */
export type CloseKind = 'retracted' | 'self-answered' | 'answered-in-terminal' | 'resolved' | 'expired' | 'returned' | 'dismissed' | 'cleared' | 'forwarded';
export type CardState = 'in-triage' | 'held' | 'open' | 'orphaned' | 'answered' | 'delivered' | 'read' | 'closed';
export type Delivery = 'default' | 'steer' | 'followUp' | 'force';
/** `spawner` is a client that starts sessions on the hosts its pairing names, and reads no card: SPEC.md, "Spawners". */
export type Role = 'owner' | 'agent' | 'extension' | 'spawner';

export interface Option {
  /** The id a pick names in the answer. An agent may post an option with only a label, which the `card_post` tool
   * documents, so the inbox derives the id from the label at post and at patch. A card stored before that keeps none,
   * and the page and the terminal client name such an option by its label. */
  id?: string;
  label: string;
  description?: string;
  /** The option the agent recommends. The page tags it and shows the card's recommendation inside it. One at most, unless the card takes `multiple`. */
  recommended?: boolean;
}

/** One question of a card that asks several, as card_post takes it and as Claude Code's AskUserQuestion tool sends it. */
export interface AskQuestion {
  question: string;
  header?: string;
  /** Markdown context for this question alone, drawn between the question and its options. */
  text?: string;
  /** The choices, each picked by its label. A question without options takes a free-text answer. */
  options?: { label: string; description?: string; recommended?: boolean }[];
  multiSelect?: boolean;
}

/** One edit of a guidance proposal: `old` occurs exactly once in the guidance, and `new` takes its place. */
export interface GuidanceEdit {
  old: string;
  new: string;
}

/** An edit of a release's default guidance. On a card as read, `state` says why approving would not apply it:
 * `missing` when its `old` no longer occurs once, so the person adds `new` by hand, or `present` when the guidance
 * already holds `new`. */
export interface ReleaseEdit extends GuidanceEdit {
  state?: 'missing' | 'present';
}

/** The changes one version of the default guidance made, and why. */
export interface ReleaseChange {
  version: number;
  reason: string;
  edits: ReleaseEdit[];
}

/** On a system card that proposes new guidance. A proposal holds either `edits`, the default, or `text`, a whole new
 * text that replaces every rule. `from` is the agent that proposed it, which receives the answer. `base` is the
 * guidance it starts from. For a proposal of edits, each read fills `text` from the edits and the guidance as stored
 * at that moment, sets `base` to that guidance, so the diff is against the current rules, and sets `stale` when an
 * edit no longer applies. `agents` is on cards stored before the page listed the online agents from live presence,
 * and nothing reads it. */
export interface Broadcast {
  /** On the card a new release posts for its changed default guidance: each changed passage, grouped by version. Such a
   * card holds no `edits`, `text` or `base`, so it never carries the whole guidance. */
  release?: ReleaseChange[];
  /** On a release card as read: the guidance version each edit's `state` was checked against. */
  against?: number;
  text?: string;
  edits?: GuidanceEdit[];
  stale?: string;
  message?: string;
  agents?: string[];
  from?: string;
  base?: { version: number; text: string };
}

export interface Origin {
  harness?: string;
  session?: string;
  /** The id of the machine the session ran on, from its key (src/node/machine-key.ts): a card's origin keeps it so a rename never breaks spawner matching. */
  machine?: string;
  /** The name the session reports: for Claude Code, the title it derives from the working directory, such as `main-9c`. */
  name?: string;
  /** The handle the agent's identity gives it, such as `cc-keen-serval-92` or `ripe-snake-11`. It tells two sessions of
   * one folder apart, which the name cannot. */
  handle?: string;
  host?: string;
  cwd?: string;
  herdrPane?: string;
  /** The labels of the herdr workspace and tab the pane sat in when the card was posted. */
  herdrWorkspace?: string;
  herdrTab?: string;
}

/** Where a connected session runs, as its connection reports it: the fields a presence row keeps, and the page labels
 * a row with, opens from, or groups by. A card's origin carries `cwd` and the herdr tab label as well. */
export type PresenceOrigin = Pick<Origin, 'harness' | 'session' | 'name' | 'handle' | 'host' | 'machine' | 'herdrPane' | 'herdrWorkspace'>;

/** The GitHub pull request a card is about, as structured data: the repository and its number. The inbox stores only
 * this identifier, never a title, address or state, because GitHub is the source and those would go stale. */
export interface PullRequest {
  owner: string;
  repo: string;
  number: number;
}

export interface Reply {
  text: string;
  at: number;
  seenAt: number | null;
}

export interface Closure {
  kind: CloseKind;
  outcome: string;
  at: number;
  /** On a dismissal: what the person had entered on the card, recorded with the time, even when empty.
   * The owner reads it; publicCard leaves it out for agents. */
  draft?: Draft;
}

/** The form values and comment a person leaves on a card they dismiss. */
export interface Draft {
  values: Record<string, unknown>;
  comment: string;
  at: number;
}

/** A secret the page encrypted for one agent. SPEC.md describes the format. */
export interface Sealed {
  alg: string;
  key: string;
  iv: string;
  data: string;
}

/**
 * A secret the person granted to an agent, as the inbox keeps it. The record outlives the card so the person can see
 * what an agent holds, take one back, or let it run out. `sealed` never leaves the inbox except to the session that
 * received it, and is deleted as soon as the grant ends.
 */
export interface SecretRecord {
  id: string;
  agent: string;
  /** The token of the session that posted the card. Never sent to a client. */
  token: string;
  /** The shell variable the grant is used as. */
  name: string;
  card: string;
  /** The sealed answer field the grant came from. */
  field: string;
  receivedAt: number;
  /** When the grant stops being usable, in epoch milliseconds. One clock: the ceiling the person chose. */
  expiresAt: number;
  /** The later deadline an agent may never pass. A person may extend up to `MAX_RETENTION_MS` past `receivedAt`. */
  ceiling: number;
  lastOpenedAt?: number;
  opens: number;
  /** A value the person typed belongs to the session that asked; one a source released can be sealed again for any
   * live session of the agent. */
  scope: 'session' | 'agent';
  /** Where a source-backed secret can be released again, which is how an agent gets it after a restart. */
  source?: { name: string; instance: string; candidate: string };
  /** The short id the person and the agent quote. */
  case: string;
  state: 'live' | 'revoked' | 'expired' | 'forgotten';
  endedAt?: number;
  endedBy?: 'person' | 'agent' | 'clock';
  /** The ciphertext, present only while `state` is live. */
  sealed?: Sealed;
  /** The tokens that have opened this record, so a later end reaches each one that holds it. */
  openedBy?: string[];
  /** The tokens already told that the record ended. */
  told?: string[];
}

/** A secret record as a client sees it: never its ciphertext, never the token that posted it. */
export type SecretInfo = Omit<SecretRecord, 'token' | 'sealed' | 'openedBy' | 'told'>;

/** A live record a card would replace: the answer field the card asks through, and the record the person's answer takes
 * over. A card that asks for a name an agent already holds is where a value nobody meant to replace would arrive, so
 * the card says which record its answer would replace, and which card gave it. */
export interface CardReplace {
  field: string;
  secret: SecretInfo;
}

/** What a secret card that an older inbox stored asks for. */
export interface SecretRequest {
  /** The name the agent uses for the value, such as OLLAMA_API_KEY. */
  name: string;
  /** The RSA-OAEP public key the page seals the value with. */
  publicKey: JsonWebKey;
}

/** A sentence the inbox types into a herdr pane as the person's own message, once the person approves it on the card. */
export interface Approval {
  /** A herdr pane id, such as w6P:p2. */
  pane: string;
  /** The exact message to send. */
  text: string;
  label?: string;
  /** Set by the inbox from herdr when the card is posted, never by the agent. */
  place?: ApprovalPlace;
}

/** What herdr says about a pane: its agent, the session title, and the tab and workspace labels. */
export interface ApprovalPlace {
  agent?: string;
  title?: string;
  tab?: string;
  workspace?: string;
}

/** Both sentences of an approval the person edited, as data: no line an agent reads says either. */
export interface ApprovalEdit {
  edited?: true | undefined;
  /** The sentence as the person typed it. */
  text?: string | undefined;
  /** The agent's sentence on the version the person read. */
  asked?: string | undefined;
}

/** The SHA-256 of the bytes a passkey signed, for an approval that a carrier types. */
export interface ApprovalDigests {
  /** What the page signed, which the inbox checked against the sentence this answer records. */
  digest?: string | undefined;
  /** What the carrier says it verified and typed. It differs from `digest` only when the pane got something else. */
  typedDigest?: string | undefined;
}

/** What became of one approval: sent, refused with the reason, or on its way. null for an approval the person left off.
 * `version` is the card version whose sentence the result describes, since the answer that holds it may state an older
 * one. A result stored before the inbox recorded it has none, and counts under the version of the answer that holds it.
 * `claim` identifies the send a `sendingAt` waits for, since only that send may write its outcome there. `edited`
 * says the person changed the sentence, with what they typed in `text` and what the agent asked for in `asked`. */
export type ApprovalResult = (({ sentAt: number } | { error: string; reason?: TypeFailure } | { sendingAt: number; claim?: string }) & { version?: number; approvedAt?: number } & ApprovalEdit & ApprovalDigests) | null;

/** An earlier version of a card, kept when the agent revises it. */
export interface CardVersion {
  version: number;
  title: string;
  text?: string;
  recommendation?: string;
  body?: string;
  html?: string;
  /** What that version asked, so a reader derives the IDs of its forms and fields: web/field-ids.js. */
  options?: Option[];
  multiple?: boolean;
  questions?: AskQuestion[];
  approvals?: Approval[];
  at: number;
}

/** Where a card stands with the extensions on the card.created hook. */
export interface Triage {
  state: 'pending' | 'passed' | 'held' | 'returned' | 'skipped';
  /** The extension that decided, or that the inbox waited for. */
  by?: string;
  reason?: string;
  deadline?: number;
  policy?: 'fail-open' | 'fail-closed';
  /** The id of the hook call the extensions answer. */
  request?: string;
  /** The extensions that have not answered yet. */
  waiting?: string[];
  /** Advice from the extensions that passed the card, which the inbox gives the agent once every extension passed it. */
  advice?: { by: string; text: string }[];
  /** On a pass whose extension ran no checks because the agent used a bypass code. */
  bypass?: boolean;
  /** When this state began. While the inbox is still waiting, it is when the inbox called the extensions, so
   * `deadline - at` is the wait the inbox set. */
  at: number;
  /** How long the run took, from the call to the verdict that ended it, measured by the inbox's clock. A card an inbox
   * stored before this field keeps none, and the page shows no duration for it rather than one it works out itself. */
  tookMs?: number;
  /** Set when the deadline passed with no verdict, so the run measured a timeout rather than a check. */
  timedOut?: true;
  /** A card the person already had, whose revision the hook checks again. The card stays theirs while it waits. */
  again?: boolean;
}

/** What the agent that posted a card thinks of a triage pushback: right, wrong, or right in part. */
export type FeedbackVerdict = 'agree' | 'disagree' | 'partly';

/** The agent's verdict on one finding of a pushback, named by its place in the reason or by a quote from it. */
export interface FeedbackFinding {
  index?: number;
  quote?: string;
  verdict: FeedbackVerdict;
  comment?: string;
}

/** The agent's answer to one pushback. A second call on the same pushback replaces it. */
export interface TriageFeedback {
  verdict: FeedbackVerdict;
  comment?: string;
  findings?: FeedbackFinding[];
  /** The agent id that posted the card. */
  agent: string;
  at: number;
}

/** One time triage pushed back on a card: it sent the card back, or passed it with advice. The card keeps each one
 * across revisions, so the reason stays beside the feedback that answers it. */
export interface TriagePushback {
  /** The record's own id, so a notice names the judgement it carries: a copy of that notice is the same judgement even
   * when the card has moved to a newer version, and two judgements at one version stay apart. A record an inbox stored
   * before this field keeps none, and no notice is ever sent for it again: the inbox sends a pushback notice when it
   * writes the record. */
  id?: string;
  kind: 'returned' | 'advice';
  /** The extension that pushed back. */
  by: string;
  reason: string;
  /** The card version the extension checked. */
  version: number;
  at: number;
  feedback?: TriageFeedback;
}

export interface PriorityLevel {
  id: string;
  label: string;
  definition: string;
  /** A rule in the language of src/core/expr.ts. A card it matches takes this level. */
  rule?: string;
  /** The color of the raised hand of a card at this level, as #rrggbb. */
  color?: string;
}

export interface TemplateVersion {
  version: number;
  source: string;
  /** The feedback this version answers. */
  feedback?: string;
  /** The agent that saved this version, as the page names it. A version saved before the inbox kept it has none. */
  agent?: string;
  /** For a widget: when an agent should place it, as the catalog shows it. */
  when?: string;
  /** For a widget: text for the agent, filled from the person's answer. See src/core/widgets.ts respond. */
  response?: string;
  at: number;
}

export interface Template {
  name: string;
  versions: TemplateVersion[];
  /** A widget every inbox has, such as mermaid. No one can save over it. */
  builtin?: true;
}

/** The shared guidance for writing cards. `text` is the editable part: a proposal carries that field alone, and the
 * card that asks for approval draws its diff from it. The widget catalog is never stored inside it. */
export interface Guidance {
  text: string;
  version: number;
  at: number;
  /** The newest version of the default guidance this text has seen: the person answered its release card, or the text
   * started from that default. Absent on guidance stored before release cards, which counts as version 10. */
  defaultVersion?: number;
  /** The person asked to wake idle sessions to send this version now. Absent and false mean it waits for each agent's
   * next message. */
  wake?: boolean;
}

/** The newest approval that asked to wake sessions: its version, and the agents it named, absent when it named them all. */
export interface GuidanceWoken {
  version: number;
  agents?: string[];
}

/** What waits for one agent: the version the person queued for it, the version its newest message carried, and the
 * messages that carried it, which clear the record when the agent acknowledges one. */
export interface GuidanceQueued {
  agent: string;
  pending: number;
  sent?: number;
  by?: string[];
  /** The proposal card whose answer carries the update to the agent that proposed it, for an update that wakes. */
  answerCard?: string;
}

/** A tag value and how many cards carry it, as GET /v1/guidance counts them. */
export interface TagValueCount {
  value: string;
  count: number;
}

/** A tag key in use with its values, as card_guidance lists them so an agent reuses a value another card set. */
export interface TagCount {
  key: string;
  values: TagValueCount[];
}

/** The guidance as an agent reads it: the editable text in `text`, and the widget catalog and the tag values in use in
 * fields of their own, which the inbox builds on each read. `card_guidance` prints the text once, then those. */
export interface CardGuidance extends Guidance {
  /** The widgets an agent can place, one line each with when to use it, or absent when the inbox lists none. */
  widgets?: string;
  tags?: TagCount[];
  /** The most characters a tag key or value may have here, which is the inbox's `maxTagChars` setting. */
  maxTagChars?: number;
}

/** A default tag an agent keeps in the inbox: its value, and what set it, such as card_tags or YOUR_ATTENTION_TAGS. */
export interface DefaultTag {
  value: string;
  from: string;
}

/** The default tags one agent holds under one token. Every card that agent posts inherits them under its own tags. */
export interface DefaultTags {
  agent: string;
  tags: Record<string, DefaultTag>;
}

/** A default tags write, as card_tags sends it and PUT /v1/tags takes it. The inbox clears first, then merges `tags`,
 * then drops `remove`, so one call shows the result of all three. */
export interface DefaultTagsWrite {
  agent: string;
  tags?: Record<string, string>;
  remove?: string[];
  clear?: boolean;
  /** What sets these tags: card_tags by default, or YOUR_ATTENTION_TAGS from the pi launcher. */
  from?: string;
}

export interface RequireCardSettings {
  /** off: nobody is asked. all: every agent is asked. agents: only the listed ones are. */
  mode: 'off' | 'all' | 'agents';
  /** The agents the rule holds, when mode is agents. */
  agents?: string[];
  /** The minutes of inactivity at which a session with no open card is asked for one, counted from when it went
   * inactive, ascending. Empty means never. */
  delays: number[];
  /** How many asks the schedule has, the length of `delays`. Clients from before the schedule read it; it goes after
   * one release. */
  reminders: number;
}

/** A rule as a request writes it: the schedule as `delays`, or for one release as the older `reminders` count. */
export interface RequireCardInput {
  mode: RequireCardSettings['mode'];
  agents?: unknown;
  delays?: unknown;
  reminders?: unknown;
}

/** One pin at the top of the queue: a tag key with its value, or one agent's id. A tag pin keeps the [key, value] pair
 * every inbox stored before a person could pin an agent, so an older inbox and an older client keep working. */
export type Pin = [string, string] | { agent: string };

export interface Settings {
  /** Lets cards carry their own HTML and scripts, in a sandboxed frame. */
  allowHtml: boolean;
  /** How long a tag key or value may be, from MIN_TAG_CHARS to MAX_TAG_CHARS_LIMIT. Absent means DEFAULT_MAX_TAG_CHARS. */
  maxTagChars?: number;
  /** The queue's grouping: none, priority, agent or tag:<key>. Absent until the owner picks one. */
  groupBy?: string;
  /** The pins, oldest first: a tag pin as [key, value], an agent pin as {agent}. Absent until the owner pins one. */
  pins?: Pin[];
  /** The rule that a session which settles without an open card is asked for one. Absent means off. */
  requireCard?: RequireCardSettings;
  /** When the inbox asks a spawner to start a session that has no connection: `answer` at the person's answer or
   * forward, `command` only when the person presses Start this session, `off` never. Absent means `answer`. */
  resume?: ResumeMode;
}

/** The values of the `resume` setting. */
export type ResumeMode = 'answer' | 'command' | 'off';
export const RESUME_MODES: readonly ResumeMode[] = ['answer', 'command', 'off'];

/** A change the owner makes to the pins: one pin in or out, so another device's pin is never overwritten. */
export interface PinChange {
  pinAdd?: Pin[];
  pinRemove?: Pin[];
}

/** A file on a card, such as an image, a PDF or a Markdown document.
 * The bytes are at GET /v1/attachments/<id>, or at an https URL. */
export interface Attachment {
  id?: string;
  url?: string;
  name: string;
  type: string;
  size?: number;
  /** A text description, for images. */
  alt?: string;
  /** On a pasted answer image, the field it was pasted into, such as `comment` or `q0`. */
  field?: string;
}

/** An image the person sent with a card. The card the agent reads carries the relative `url` that answers with the bytes
 * while the ticket lasts, and the moment it stops; the inbox's own record keeps the ticket those bytes were sealed to. */
export interface SentImage extends Attachment {
  /** On the inbox's record of a sent card: the credential the URL carries, minted at the first delivery. */
  ticket?: string;
  /** When the URL stops answering, in epoch milliseconds. */
  expiresAt?: number;
  /** On the card an agent reads: the path that answers with the bytes, relative to the inbox. */
  url?: string;
}

/** A file as an agent sends it: a data: URL with base64 bytes, or an https URL. */
export interface NewAttachment {
  src: string;
  name?: string;
  /** The type of an attachment given by address: image/png, image/jpeg, image/gif, image/webp or application/pdf. It
   * wins over the name. Without it the name's extension decides, and an address with no extension is asked what it
   * holds. A `data:` URL states its own type. */
  type?: string;
  alt?: string;
  /** Set by the inbox once the bytes are stored. */
  ref?: Attachment;
}

export interface Card {
  id: string;
  /** The agent that receives the answer. One agent is one harness session. */
  agent: string;
  /** On a card the person sent an agent: the images they attached, each with the URL that answers while it lasts. */
  images?: SentImage[];
  /** The id of the token that posted the card. Never sent to clients. */
  token?: string;
  kind: CardKind;
  title: string;
  text?: string;
  recommendation?: string;
  /** OpenUI Lang source. Without it the page builds the card from the fields above. */
  body?: string;
  options?: Option[];
  multiple?: boolean;
  questions?: AskQuestion[];
  /** Sentences the inbox types into herdr panes when the person approves them. The answer carries approval_<i>. */
  approvals?: Approval[];
  /** The questions are also open as a dialog in the agent's terminal, as Claude Code's AskUserQuestion is. An answer on the card closes that dialog. */
  dialog?: boolean;
  /** The terminal screen of a blocked agent. */
  screen?: string;
  /** Only on a secret card that an older inbox stored. */
  secret?: SecretRequest;
  /** The answer fields that take only a sealed value: the names of the SecretInput fields in the body, which the secret widget places. */
  secrets?: string[];
  /** How long, in milliseconds, a value the person types on this card stays with the session that posted it. `card_post`
   * states the session's max age here, and the inbox gives the value's record the same deadline, at most 24 hours. */
  secretMaxAge?: number;
  /** The answer fields of the PrivilegedAction calls in the body, which the privileged_action widget places. Each takes
   * only a password sealed to the broker's key, and the stored answer holds what the command printed instead. */
  privileged?: string[];
  /** The answer fields of the OneTimeCode calls in the body, which the otp widget places. Each takes "approve" or
   * "decline" from the owner, and the stored answer holds a ticket or a decline, never a code. */
  otp?: string[];
  /** Set by the inbox on a card with a one-time code, never by the agent: which inbox holds the keys, and how. */
  otpHolder?: string;
  /** Raw HTML with scripts, shown in a sandboxed frame when the settings allow it. */
  html?: string;
  attachments?: Attachment[];
  /** The template the body came from. */
  template?: { name: string; version: number };
  /** The widgets the body placed, each at the version it used. */
  widgets?: { name: string; version: number }[];
  /** The responses of the widgets the body placed, with the values each was placed with. */
  responses?: { widget: string; version: number; template: string; values: Record<string, unknown> }[];
  /** Set by the inbox in the page's state, never stored: what the page draws for a body stored before the inbox checked
   * bodies, when the page can't draw it whole. `body` draws the statements that parse, then the source from the broken one on. */
  bodyFallback?: { body: string; faults: string[] };
  /** Set by your own inbox in GET /v1/cards/<id> for the owner, never stored: the card came from this machine, and the
   * inbox serves the files its text and recommendation name with file: addresses. */
  localFiles?: boolean;
  priority: Priority;
  /** True on the card that answers the inbox's ask that this session post one. A later patch never changes it. */
  asked?: boolean;
  /** A state label the agent sets, such as "waiting on CI". */
  status?: string;
  /** When the agent set the current state label, in epoch milliseconds. The status route leaves the card's `updatedAt`
   * alone, so a passive read such as the last-modified grouping needs its own moment for a label. */
  statusAt?: number;
  /** When the card stops waiting for an answer, in epoch milliseconds. */
  expiresAt?: number;
  /** How much the agent thinks the card matters, from 1 to 5. */
  rating?: number;
  triage?: Triage;
  /** Each triage pushback on this card, oldest first, with the agent's feedback on it. */
  pushback?: TriagePushback[];
  history?: CardVersion[];
  /** On a system card that proposes new guidance: the edits or the whole text, as `Broadcast` describes. */
  broadcast?: Broadcast;
  /** A rule proposed for every agent at once, which changes only when the person approves the card. */
  requireCard?: { mode: 'all' | 'off'; delays?: number[]; reminders: number; from?: string };
  /** On a system card that asks to send an agent's answers to a webhook: the id of that subscription. */
  subscription?: string;
  /** On a system card an agent's request made, such as a guidance proposal or a webhook request: that agent. Its
   * `origin` is where the agent ran when it asked, so the card shows the session that asked, while the owner answers
   * it as a system card. */
  proposedBy?: string;
  origin?: Origin;
  /** The stable name of the recurring job whose run posted the card, such as `friction-report`, from the session's
   * `YOUR_ATTENTION_SERIES`. The next run of the series takes the card once the run that posted it has gone. */
  series?: string;
  /** The name the agent gives itself, such as "the release agent". The page shows it as written. */
  from?: string;
  /** Other properties the agent attaches, for grouping. The inbox's own key `priority` never appears here: a card's
   * level is its `priority`, and the tag filter reads that level. */
  tags?: Record<string, string>;
  /** Which client set each tag through the tag route, by tag key: the name of its token, as a default tag records what set it. Tags the card posted with record nothing. */
  tagFrom?: Record<string, string>;
  /** The GitHub pull requests the card is about, as the caller gave them: one object when it named one, an array when it
   * named several. Only the identifier is stored; the `pr` tag keeps its own text beside this field. */
  pullRequests?: PullRequest | PullRequest[];
  /** The card this one follows, and the card that follows it. */
  follows?: string;
  followedBy?: string;
  /** "none" for a card that only shows state, such as a blocked agent. */
  deliver: 'stream' | 'none';
  version: number;
  createdAt: number;
  updatedAt: number;
  /** When the owner cleared it from the inbox. Search still finds it, and a revision brings it back. */
  archivedAt?: number;
  /** Set when the card has pushed to the owner's devices, so a revision or a later triage step never pushes it twice. Never sent to clients. */
  pushed?: boolean;
  closed?: Closure;
  /** Agent replies stored before linked follow-ups. Nothing writes one now, and the page shows the old ones in a fold. */
  replies: Reply[];
  /** Each time the card changed hands because the agent that held it retired, oldest first. The page shows each one. */
  reassignedFrom?: Reassignment[];
  /** Every verdict triage sent this card back, oldest first, with the moment it read each one. The inbox hands an unread
   * notice to every connection of the agent the card had at that return, as it hands over a change of hands, so a session
   * that was away when triage answered still hears the verdict. A later return adds a notice rather than replacing one, so
   * a card the person handed on and returned again tells each session its own verdict, and an acknowledgment names the
   * return it clears. */
  returnNotices?: ReturnNotice[];
}

/** One verdict triage sent a card back, kept on the card until the session that posted it acknowledges it. */
export interface ReturnNotice {
  /** The moment of the return, which names this notice among the card's others and the acknowledgment that clears it. */
  at: number;
  /** The record in the card's `pushback` list that this notice carries, so a client delivers one judgement once. */
  pushback?: string;
  /** The extension that sent the card back, when an extension did. */
  by?: string;
  /** The extension that answered this card on `card.changed`, when one did. */
  extension?: string;
  /** The agent the card had when triage returned it, which is the session the verdict belongs to. A hand-over moves the
   * card to another agent, so this field keeps the verdict with the session that posted it. */
  agent?: string;
  /** The credential of that agent at the return, which is the one that may acknowledge the notice. No route sends it. */
  token?: string;
  /** What triage said, kept here because a hand-over clears the card's close, and the verdict still needs its reason. */
  reason?: string;
  /** When the session that posted the card showed the notice to its model, so the inbox stops sending it. */
  readAt?: number;
}

/** One change of hands: the card left `from` because an agent retired, or because the person handed it over. `to` is the
 * agent that took it, and a retirement with no living ancestor leaves `to` out, so the card waits on the person,
 * orphaned. */
export interface Reassignment {
  /** The agent that held the card. */
  from: string;
  /** The agent that holds it now. None when no ancestor is alive. */
  to?: string;
  at: number;
  /** Why, in a few words, such as `fix-login retired`, or `the person handed it over` when they moved it themselves. */
  why: string;
  /** The note the person wrote when they handed the card over, trimmed, of at most MAX_NOTE characters. It is
   * their words about where the card goes, so it rides on the move it belongs to, reaches the agent that took the card
   * with the notice of the move, and stays on the card through later revisions. A move the inbox made has none. */
  note?: string;
  /** `person` when the person handed the card over rather than the inbox moving it on a retirement report. Absent on a
   * move the inbox made, and on a move stored before a hand-over existed. */
  by?: 'person';
  /** When the inbox first sent the notice to a stream of `to`. Until then the notice waits, as an undelivered answer does.
   * A send hands the event to a socket and proves nothing about the session, so the notice goes again to each new
   * connection until `noticeReadAt`. */
  noticeSentAt?: number;
  /** When the session of `to` acknowledged the notice, after it handed the notice to its model. */
  noticeReadAt?: number;
  /** The credential the card left, which the agent that lost it uses to acknowledge the notice of the move. It is
   * stored and never sent to a client, as the card's own token is. */
  fromToken?: string;
  /** When the inbox first sent the agent that lost the card the notice that the person handed it over, and when that
   * agent acknowledged it. Until then the inbox sends the notice again on each connection of that agent. */
  leftSentAt?: number;
  leftReadAt?: number;
}

/** The close a late answer came after. */
export interface LateAnswer {
  kind: CloseKind;
  outcome: string;
  at: number;
}

/** The block a remark's selection starts in. */
export type RemarkBlock = 'paragraph' | 'heading' | 'list' | 'table' | 'code';

/** Which part of the card a remark is about, as a structural selector that refines the quote: the quote says which words,
 * and this says where they are. It has no character offset, since each revision of the card moves one. */
export interface RemarkPlace {
  /** `title`, `text`, `recommendation`, `body`, `html` for the card's own HTML page, `attachment` with `file`, or the name of a form or a field, as its entry in
   * `fields` names it. */
  field: string;
  /** With `field: 'attachment'`: the name of the card's attachment the quote is in, such as a Markdown or CSV file the page
   * draws below the card. `under`, `kind` and `row` then read inside that file. */
  file?: string;
  /** The nearest heading above the selection, at most 120 characters. */
  under?: string;
  /** The block where the selection starts. */
  kind?: RemarkBlock;
  /** In a table: the row the selection starts in, counted from 1 below the header. */
  row?: number;
  /** In a table: the header text of the column the selection starts in, at most 120 characters. */
  column?: string;
  /** The row the selection ends in, when it covers more than one. */
  rowEnd?: number;
  /** The header text of the column the selection ends in, when it covers more than one. */
  columnEnd?: string;
}

/** A remark the person anchored to selected text on a card: the text they selected, then what they said about it. The
 * quote travels with the remark, so the agent reads which words of the card the remark is about. */
export interface AnchoredComment {
  /** The selected text as plain text: one line break where the selection crossed from one block to the next, and ` | `
   * between the cells of a table row. Whole up to 2,000 characters; past that, its first 1,000. */
  quote: string;
  /** The last 1,000 characters of a selection longer than 2,000, whose middle the inbox did not keep. */
  quoteEnd?: string;
  /** How many characters lie between `quote` and `quoteEnd`. It is set exactly when `quoteEnd` is. */
  omitted?: number;
  /** Up to 32 characters of the card's text just before the quote, as in the W3C text quote selector. */
  prefix?: string;
  /** Up to 32 characters of the card's text just after the end of the selection. */
  suffix?: string;
  /** Where on the card the selection is. An older page sends none. */
  where?: RemarkPlace;
  /** What the person said about it, as they typed it. */
  text: string;
}

export interface Answer {
  card: string;
  /** The card version the person answered. */
  version: number;
  /** Form values by field name. Every field is optional. */
  values: Record<string, unknown>;
  comment: string;
  /** The remarks the person anchored to text on the card, in card order: its own words, its HTML page, then each
   * attachment, and in the order they sent them within each. Each one keeps the quote it is
   * about, so a card the agent revised later still says which words the remark was about. */
  comments?: AnchoredComment[];
  /** Images the person pasted into the answer. The bytes are at GET /v1/attachments/<id>. */
  images?: Attachment[];
  /** For each of the card's approvals, by index, what the inbox did with it. */
  approvalResults?: ApprovalResult[];
  /** The card's widget responses, filled from this answer. */
  responses?: string[];
  /** Set when the person sent this answer after the agent closed the card: the close it answers, as the agent made it. A
   * late answer reaches the agent as any answer does, but the card keeps its close, and it fills no widget response
   * and types no approval, since both were meant for a live answer. */
  late?: LateAnswer;
  delivery: Delivery;
  savedAt: number;
  deliveredAt: number | null;
  /** Why this answer still waits: every open connection uses another credential of this inbox, or the webhook that takes
   * it answers with a redirect, which a reader adds while the call waits. The page reads it with the answer; the agent never does. */
  undelivered?: string;
  /** Set when no session can take this answer: its agent has been gone an hour, or it retired with none above it
   * alive. The inbox owner holds the answer for whichever session takes the card, and a claim hands it on. `why` is
   * the sentence the page shows. */
  held?: { at: number; why: string };
  /** The agent processes the answer went to, so a restarted process gets an answer its earlier ones never read. */
  deliveredTo?: string[];
  readAt: number | null;
  forcedAt: number | null;
  previous: Omit<Answer, 'previous'>[];
}

export interface Token {
  id: string;
  /** SHA-256 of the secret, hex. The secret itself is never stored. */
  hash: string;
  name: string;
  role: Role;
  createdAt: number;
  /** An owner token kept on a machine, such as the owner-token file of your own inbox or a paired client, which acts without the PIN. A token that can travel as a link or a cookie never has it. */
  pinExempt?: boolean;
  /** A spawner token's hosts, as the person approved them. Its hello may name fewer, never another. */
  hosts?: string[];
  /** The machines it may start sessions for, by key id, as the person approved them. A start carrying one of these ids reaches this spawner whatever the host is called today. */
  machines?: MachineId[];
  /** A carrier's public key, as the person approved it on its pairing card: the key an approved sentence is sealed to. */
  carrierKey?: JsonWebKey;
}

/** What a client asks of the inbox on a system card. */
export type SystemRequest =
  | { type: 'subscribe'; webhook: { url: string; headers?: Record<string, string> }; events?: 'answer'[] }
  | { type: 'unsubscribe' };

/** A webhook that receives the answers to one agent's cards, for the token that asked. SPEC.md, "Answer webhooks". */
export interface Subscription {
  id: string;
  agent: string;
  /** The id of the token that asked. Never sent to clients. */
  token: string;
  url: string;
  /** Sent with each call. The values are never sent to a client. */
  headers: Record<string, string>;
  events: 'answer'[];
  /** Keys the x-your-attention-signature header. Returned once, to the client that asked. */
  secret: string;
  status: 'pending' | 'approved';
  createdAt: number;
  approvedAt?: number;
  /** How many answers reached the webhook. */
  delivered: number;
  lastError?: { at: number; reason: string };
}

/** A subscription as clients read it: the header names, and no secret. */
export type PublicSubscription = Omit<Subscription, 'token' | 'headers' | 'secret'> & { headers: string[]; waiting: number };

export interface Pairing {
  id: string;
  name: string;
  role: Role;
  code: string;
  status: 'pending' | 'approved' | 'denied';
  /** The hosts a spawner asks to serve, which its pairing card shows. */
  hosts?: string[];
  /** The machine ids it asks to serve, each shown on the pairing card beside its host. */
  machines?: MachineId[];
  /** Set once when approved, removed after the client collects it. */
  secret?: string;
  /** The public key a session sends with its request, from `newSealKeys`, so the owner's client can seal the inbox key
   * to it. The pairing card shows it in GET /v1/cards/<id>. */
  publicKey?: JsonWebKey;
  /** The public key of a spawner that asks to type approved sentences. */
  carrierKey?: JsonWebKey;
  /** The inbox key, sealed to `publicKey` by the owner's client in its approval. Ciphertext only the session opens, it
   * goes to the client with its token and leaves the record with it. */
  key?: Sealed;
  createdAt: number;
}

/** Whether the person is at the inbox, from the pages they have open. Extensions read it to time their decisions. */
export interface PersonPresence {
  /** Pages connected right now. */
  pages: number;
  /** Whether a page is visible on a screen. */
  visible: boolean;
  /** The last keypress, click or scroll on any page, in epoch milliseconds. */
  activeAt: number | null;
  /** The card on the screen of the most recently active visible page. */
  focus: string | null;
  at: number;
}

export interface Presence {
  agent: string;
  online: boolean;
  lastSeen: number;
  /** When the last connection closed. The agent goes offline after a short grace, so a reconnect or the next long-poll keeps it online. */
  leftAt?: number;
  /** The agent's session discards channel notifications, because it started without a channels option that names
   * this plugin, so an answer pushed there never reaches it. Set by a connection that knows. */
  channelOff?: true;
  /** A consultation of this session is open: a harness that connected with deliver=off to answer questions about the
   * session, which never takes its answers. It leaves `online` to the connections that take work. */
  consulting?: true;
  /** Where the session runs, from the connection that serves it, so a page can label the session and open its pane
   * even when the session has no card in the inbox. A connection that reports none keeps what the row had. */
  origin?: PresenceOrigin;
  /** When the session's channel stopped for good, because the inbox kept refusing its stream. The row then reads as a
   * channel that is gone rather than an agent that is away, and a connection that opens clears it. */
  lost?: { at: number; why: string };
  /** The id of the token the agent's last connection used, kept on the server as a card's token is. A card that changes
   * hands takes it, so it follows the agent to the credential that serves it rather than staying with the client that
   * posted it. Never sent to a client. */
  token?: string;
  /** The series the agent's last connection named. A message to the agent follows it to the next run of that series, under
   * the credential in `token`. */
  series?: string;
}

/** One card its agent still waits on: the person has not answered it, or the agent has not read the answer. */
export interface OpenCard {
  id: string;
  title: string;
  state: CardState;
  /** The priority level the card shows, by id. */
  priority: string;
  createdAt: number;
}

/** The cards one agent still waits on, oldest first, at most `OPEN_CARDS_LIMIT` of them. `total` counts every one,
 * and `at` is the inbox's clock when it listed them, so a client reads each card's age without trusting its own clock. */
export interface OpenCards {
  at: number;
  total: number;
  cards: OpenCard[];
}

/** What an agent stream receives for each answer. */
export interface AnswerEvent {
  type: 'answer';
  id: string;
  card: Card;
  answer: Answer;
  /** The other cards of the same agent and token that it still waits on, so the agent sees what remains. */
  openCards?: OpenCards;
  /** The guidance version queued for this agent, which rides with the answer so a session reads one message. */
  guidance?: Guidance;
}

/** A card the person sent to an agent, kept until a connection for that agent takes it. */
export interface SentCard {
  /** The id of the card it carries. */
  id: string;
  /** The agent the card is addressed to. */
  agent: string;
  card: Card;
  sentAt: number;
  /** When the inbox first sent the card to a stream of the agent. Absent while the card still waits for one. A send hands
   * the event to a socket and proves nothing about the session, so the card goes again to each new connection until
   * `readAt`. */
  deliveredAt?: number;
  /** When a session of the agent acknowledged the card, after it handed the card to its model. `null` until then. A record
   * written before the inbox asked for acknowledgments has no `readAt`, and counts as read once `deliveredAt` is set. */
  readAt?: number | null;
  /** The images the person attached, with the ticket their URL carries and when it stops answering. */
  images?: SentImage[];
  /** On a copy the person forwarded: the card it carries, which stays with its own agent. The copy names it in its text
   * too, so a session that reads nothing else still finds the card the person meant. */
  forwardOf?: { id: string; agent: string; title: string };
  /** How the owner ended a message no session acknowledged: `forwarded` to a live agent, or `cleared` with the outcome they
   * recorded, the broom's fixed reason included. A closed message never goes to a new connection. */
  closed?: SentClose;
  /** When the owner cleared a closed message from Sent with the broom. */
  archivedAt?: number;
  /** Each move of the message to the next run of its target's series, oldest first. */
  movedFrom?: { from: string; to: string; at: number; why: string }[];
  /** On a copy the person forwarded with their answer: the card as it was answered, and that answer, so the session reads
   * both as the agent that wrote the card does. Images the person pasted are on the copy itself. */
  answered?: ForwardedAnswer;
}

/** How a message the person sent ended without an acknowledgment. */
export interface SentClose {
  kind: 'forwarded' | 'cleared';
  outcome?: string;
  at: number;
}

/** A message the person sent, as the page reads it in the state: one no session acknowledged, or one the owner closed
 * and has not cleared from Sent. `held` marks one whose target has gone, so no session will read it. */
export interface SentSummary {
  id: string;
  agent: string;
  title: string;
  sentAt: number;
  deliveredAt?: number;
  series?: string;
  held?: { at: number; why: string };
  closed?: SentClose;
  /** Each move to the next run of its series, oldest first. */
  movedFrom?: { from: string; to: string; at: number; why: string }[];
}

/** Where the target of an outbox entry stands: a stream of it is open, a live run of its series exists, or neither. */
export type OutboxLiveness = 'connected' | 'gone' | 'succeeded';

/** One entry of `GET /v1/outbox`: an answer or a message the person sent that no session has acknowledged. */
export interface OutboxEntry {
  kind: 'answer' | 'message';
  id: string;
  agent: string;
  title: string;
  series?: string;
  since: number;
  liveness: OutboxLiveness;
  /** A message's moves to the next run of its series, oldest first. */
  movedFrom?: { from: string; to: string; at: number; why: string }[];
}

/** The answer a forwarded copy carries, with the card its fields and questions are read against. */
export interface ForwardedAnswer {
  card: Card;
  answer: Answer;
}

export type AgentEvent =
  /** `guidance` is the version of the newest approval that asked to wake sessions, when it named this agent, and 0
   * otherwise. Every released client fetches when that number rises, and a fetch starts a turn, so it must never hold a
   * version that does not wake. `guidanceNewest` is the newest version, woken or not. SPEC.md says which client reads what. */
  | { type: 'hello'; agent: string; version: number; guidance: number; guidanceWake?: boolean; guidanceNewest?: number }
  | AnswerEvent
  | { type: 'guidance'; id: string; guidance: Guidance }
  /** The settings a session reads changed, with the values in force: the require-a-card rule, and how long a tag may be.
   * A session holding an environment override of the rule ignores that half. */
  | { type: 'settings'; id: string; requireCard: RequireCardSettings; maxTagChars: number }
  /** `by` names who sent the card back: triage, or the inbox page when it could not draw the card. `extension` names
   * the triage extension, and only a card it sent back takes feedback. */
  /** `at` is the moment of the return this notice tells of, which an acknowledgment names. It is the notice's own return,
   * not the card's newest close, since a card handed over and returned again has a later close than the return a session
   * is reading. */
  | { type: 'returned'; id: string; at: number; card: Card; reason: string; by?: string; extension?: string; pushback?: string; guidance?: Guidance }
  /** A triage extension passed this agent's card to the person, with advice for the agent. `by` names the extension, and
   * `pushback` is the id of the record the card keeps, which a client uses to deliver one judgement once. */
  | { type: 'advice'; id: string; card: Card; advice: string; by: string; pushback?: string; guidance?: Guidance }
  /** A card the person sent to this agent, as the panel in the page sends it. `forwardOf` is on a copy the person
   * forwarded: the card it carries, which stays with its own agent. */
  | { type: 'card'; id: string; card: Card; sentAt: number; forwardOf?: { id: string; agent: string; title: string }; answered?: ForwardedAnswer; guidance?: Guidance }
  /** The person revoked the grant of a secret_access field. `case` is the grant's case id. An inbox keeps a revoke for
   * an agent with no open stream, and sends it first when one opens. */
  | { type: 'revoke'; id: string; card: Card; field: string; case: string }
  /** A secret the agent held ended: the person took it back, a later session forgot it, or its deadline passed. The
   * session drops the grant before its next command. An inbox keeps one for a stream that was closed, and sends it
   * first when one opens. */
  | { type: 'secret'; id: string; secret: SecretInfo; reason: 'revoked' | 'forgotten' | 'expired' }
  /** The inbox gave this agent a card whose agent retired, because this agent is its nearest living ancestor, or the
   * person handed it over. `by` is `person` when the person chose this agent. */
  | { type: 'reassigned'; id: string; card: Card; from: string; why: string; at: number; by?: 'person'; guidance?: Guidance }
  /** The person handed this agent's card over to `to`, so the card and its answer are no longer this session's. */
  | { type: 'handed-over'; id: string; card: Card; from: string; to: string; at: number; guidance?: Guidance }
  /** The same notice from an inbox of an earlier release, which called the move a forward. A client treats the two as
   * one notice, and acknowledges this one under this name, so a session paired to an older inbox still hears the move. */
  | { type: 'forwarded'; id: string; card: Card; from: string; to: string; at: number; guidance?: Guidance };

/** What pages receive. They refetch state on "change". A page that holds a device's key also receives that device's
 * code requests. */
export type PageEvent =
  | { type: 'change'; card: string }
  | { type: 'presence'; agent: string; online: boolean }
  | { type: 'code' }
  | { type: 'beat'; at: number }
  | OtpOpen;

export interface NewCard {
  id?: string;
  agent: string;
  kind?: CardKind;
  title: string;
  text?: string;
  recommendation?: string;
  body?: string;
  options?: Option[];
  multiple?: boolean;
  questions?: AskQuestion[];
  approvals?: Approval[];
  /** The questions are also open as a dialog in the agent's terminal, as Claude Code's AskUserQuestion is. An answer on the card closes that dialog. */
  dialog?: boolean;
  screen?: string;
  html?: string;
  attachments?: NewAttachment[];
  /** Fill the body from a template: each {{name}} takes the value in vars. */
  template?: { name: string; version?: number; vars?: Record<string, string> };
  priority?: Priority;
  /** True when the card answers the ask: the inbox asked this session for a card. Only `true` marks it, and the harness
   * sets it, never the agent. */
  asked?: boolean;
  status?: string;
  expiresAt?: number;
  rating?: number;
  /** How long, in milliseconds, a value the person types on this card stays with the session that posted it. `card_post`
   * states the session's max age here, and the inbox gives the value's record the same deadline, at most 24 hours. */
  secretMaxAge?: number;
  origin?: Origin;
  /** The series of the run that posts the card: 1 to 64 letters, digits, `-` and `_`. */
  series?: string;
  from?: string;
  tags?: Record<string, string>;
  /** One pull request, or an array of them, that the card is about. Stored as given; the identifier alone is kept. */
  pullRequests?: PullRequest | PullRequest[];
  follows?: string;
  deliver?: 'stream' | 'none';
  /** On a card of kind `system` from a client: what it asks the inbox to do. */
  system?: SystemRequest;
}

/** A spawner's first frame on `GET /v1/ws?spawner=<id>`. `self` is the host the spawner runs on, which ranks it first
 * for that host's cards. SPEC.md, "Spawners". */
export interface SpawnerHello {
  type: 'spawner-hello';
  protocol: number;
  hosts: string[];
  /** The machine ids this spawner answers to, each with the host it belongs to; a subset of the pairing's. */
  machines?: MachineId[];
  harnesses: string[];
  capabilities: string[];
  instance?: string;
  /** The spawner's own machine, one of its hosts. */
  self: string;
  /** The credential id of the passkey a carrier pinned, which the page lists alone when it signs for that carrier. */
  passkey?: string;
}

/** The presence row of one spawner: who paired it, whether a socket of it is open, and what its last hello said. The
 * inbox keeps one row per spawner id, and the token that owns the id never changes. */
export interface SpawnerRow {
  id: string;
  /** The id of the token that owns this spawner id. Never sent to a client. */
  token: string;
  /** The name its pairing gave, which the inbox shows and never reads. */
  name: string;
  connected: boolean;
  connectedAt: number;
  /** When its last socket closed. */
  leftAt?: number;
  hosts: string[];
  machines?: MachineId[];
  harnesses: string[];
  capabilities: string[];
  self: string;
  instance?: string;
  protocol: number;
  /** The credential id of the passkey a carrier reported as pinned. It narrows what the page offers and decides nothing:
   * a carrier checks its own pin. */
  passkey?: string;
}

/** A sealed approval that waits for a carrier to type it. It holds ciphertext and the routing the inbox needs, never
 * the sentence: the page sealed it to the carrier's key. One record for each claim, deleted once the claim is settled. */
export interface DeliveryRecord {
  /** The request id, `<card>@<version>#<index>/<claim>`. */
  id: string;
  card: string;
  version: number;
  index: number;
  pane: string;
  claim: string;
  /** The spawner id of the carrier the page sealed it to. */
  spawner: string;
  sealed: Sealed;
  /** The SHA-256 of the signed bytes, which goes to the carrier with them. */
  digest: string;
  /** The card's host and machine id, which say whether the carrier's last hello announced the machine. */
  origin?: { host?: string; machine?: string };
  /** `stored` has not been put on a socket, and `sent` has been, so the carrier may have typed it. */
  state: 'stored' | 'sent';
  createdAt: number;
}

/** Why the person's act asks for a start: an answer, a forward to an offline agent, or the card's command. */
export type StartWhy = 'answer' | 'forward' | 'command';

/** The reasons a spawner gives on `start-refused` and `start-failed`. A reason outside the list is shown as given. */
export const START_REASONS = ['no such agent', 'already live', 'consulted now', 'transcript gone', 'worktree unrecoverable', 'machine busy', 'harness missing', 'not allowed', 'host offline'] as const;

/** The frame that asks one spawner to resume one session. It names the session and never carries the card's text or its
 * answer: the session reads the answer from its own stream once it connects. */
export interface StartFrame {
  type: 'start';
  id: string;
  /** The card id and a number the inbox keeps per card, which moves on only after a request ended and the person asks
   * again. A spawner that sees a key again returns its first outcome, so one key starts at most one session. */
  key: string;
  card: string;
  agent: string;
  harness: string;
  session: string;
  host: string;
  /** The machine id the card's origin carried, when it carried one: the spawner match uses it before the host. */
  machine?: string;
  origin: { name?: string; handle?: string; herdrPane?: string; cwd?: string };
  by: 'person';
  why: StartWhy;
  at: number;
}

/** A frame a spawner sends about one start request. The inbox writes it on the request before it answers `ack`. */
export type SpawnerStep =
  | { type: 'start-accepted'; id: string }
  | { type: 'start-queued'; id: string; position?: number; reason?: string }
  | { type: 'start-started'; id: string; host?: string; place?: string }
  | { type: 'start-refused'; id: string; reason: string; detail?: string }
  | { type: 'start-failed'; id: string; reason: string; detail?: string };

/** After each hello, a spawner lists the requests it has on record, so the inbox sends again the ones it forgot. */
export interface StartStateFrame {
  type: 'start-state';
  requests: { id: string; state: string }[];
}

/** Where a start request stands. `stored` and `sent` are the outbox: no frame of the spawner that holds it is stored.
 * The next five are the last step a spawner reported. The inbox ends a request with `expired` when a bound passes, and
 * with `unconnected` when its session has not connected 3 minutes after `start-started`, and with `connected` when its
 * session connected, which is the start's success. */
export type StartState = 'stored' | 'sent' | 'accepted' | 'queued' | 'started' | 'refused' | 'failed' | 'expired' | 'unconnected' | 'connected';

/** One step a spawner reported, as the request keeps it. */
export type StartStep = { type: SpawnerStep['type']; at: number; spawner: string; position?: number; reason?: string; detail?: string; host?: string; place?: string };

/** One request, from one act of the person, to resume one session for one card. */
export interface StartRequest extends Omit<StartFrame, 'type'> {
  state: StartState;
  /** The card's number in `key`. */
  seq: number;
  /** The spawner that holds it now, or none while no paired spawner serves the host. */
  spawner?: string;
  /** The spawners that answered `no such agent`, which the next pass skips. */
  tried: string[];
  sentAt?: number;
  frames: StartStep[];
  last?: StartStep;
  /** What the spawner's last `start-state` said of it. */
  reported?: { state: string; at: number };
  /** The bound the platform alarm found missed, and when. A miss of `unacknowledged` keeps the request open, `unconnected`
   * ends it as `unconnected`, and every other miss ends it as `expired`. */
  miss?: { reason: StartMiss; at: number };
  /** When a connection of the session opened while the request was open. The request ended there: the session came back. */
  connectedAt?: number;
}

/** Why the platform alarm gave up on a step of a start request: no frame within 30 seconds of the send
 * (`unacknowledged`, which keeps the request to send again), a spawner still offline or still queueing after a day
 * (`expired`), nothing for 5 minutes after the latest `start-accepted` (`stalled`), or no connection of the session within
 * 3 minutes of `start-started` (`unconnected`). docs/spawners.md, "Failure". */
export type StartMiss = 'unacknowledged' | 'expired' | 'stalled' | 'unconnected';

/** What a spawner's presence row tells a reader of a card: whether it connects, and since when. */
/** A spawner's connection as the card's line reads it. A spawner that paired and never dialed has no `connectedAt`. */
export type SpawnerSeen = Pick<SpawnerRow, 'connected' | 'leftAt'> & { connectedAt?: number };

/** On a card's detail: what the card's line under the presence pill reads (docs/spawners.md, "The line on the card").
 * `host` is the session's machine, `candidate` the spawner that would take a request now, `request` the card's latest
 * start request and `spawner` the spawner that holds it. */
export interface StartView {
  /** Whether the card's agent has a connection that takes work, for a reader without the presence rows. */
  online: boolean;
  host?: string;
  /** The session's harness. */
  harness?: string;
  /** No spawner is a candidate, while a paired spawner lists the host and its last hello left out the harness. */
  harnessMissing?: true;
  /** The card's latest start request ended in a `no such agent` refusal and every spawner that serves the host has
   * given it: no spawner can start this session, so the card offers no start. */
  resumeGone?: true;
  resume: ResumeMode;
  candidate?: SpawnerSeen;
  request?: Omit<StartRequest, 'spawner' | 'tried' | 'origin' | 'reported'>;
  spawner?: SpawnerSeen;
}
