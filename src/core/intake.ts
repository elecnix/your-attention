// Intake turns what an agent sends for a card into the card the inbox stores. It is pure, so a caller reads the stored
// card, the catalog and the tag rules, and stores the result itself. Its calls go in this order: the heading, the
// fields, the body, the attachments, the tags, then the card made of them. Each is a call of its own, because the inbox
// makes its own checks between them, and a post with two faults hears of the first.
import { ATTACHMENT_TYPES, statedAttachmentType } from './attachment-type.ts';
import { attachmentName, checkAttachmentCount, cleanName, refAttachment, typeFromName } from './attachments.ts';
import { InboxError } from './errors.ts';
import { hadReached } from './card-state.ts';
import { cleanOrigin } from './origin.ts';
import { checkPullRequests } from './pull-requests.ts';
import { GRANT_MAX_MS } from './secret-sources.ts';
import { seriesOf } from './series.ts';
import { checkTagSide, keptTagFrom, mergeDefaultTags, PRIORITY_TAG, priorityTagMessage, tagObject } from './tags.ts';
import { MAX_AGENT_CHARS, MAX_FROM_CHARS, MAX_TITLE_CHARS, type AskQuestion, type Attachment, type Card, type CardKind, type CardVersion, type NewAttachment, type NewCard, type Option, type Template } from './types.ts';
import { distinctWidgets, expandWidgets, fill, placementMessage, placementsIn, type WidgetSource } from './widgets.ts';

/** The saved parts a body may name. `template` throws for an unknown name, and `widget` for an unknown name or version. */
export interface Catalog {
  template(name: string): Template;
  widget(name: string, version?: number): WidgetSource;
}

/** A `post` gives the whole card, whether it is new or posted again under its own id. A `patch` gives the stored card
 * with an edit to one field, to its pull requests, or to both. */
export type RequestKind = 'post' | 'patch';

/** The title and the agent of the card a request names, trimmed. A card has both, each within its length. */
export function cardHeading(input: NewCard): { title: string; agent: string } {
  const title = String(input.title ?? '').trim();
  if (!title) throw new InboxError(400, 'title is required');
  const agent = String(input.agent ?? '').trim();
  if (!agent) throw new InboxError(400, 'agent is required');
  if (agent.length > MAX_AGENT_CHARS) throw new InboxError(400, `agent must be at most ${MAX_AGENT_CHARS} characters`);
  if (title.length > MAX_TITLE_CHARS) throw new InboxError(400, `title must be at most ${MAX_TITLE_CHARS} characters`);
  return { title, agent };
}

/** Refuse a field that is wrong whatever the inbox holds, and return the pull requests the card names, in the shape the
 * request gave them: one object or a list. */
export function checkFields(input: NewCard): Card['pullRequests'] {
  if (input.rating !== undefined && !(Number.isInteger(input.rating) && input.rating >= 1 && input.rating <= 5)) throw new InboxError(400, 'rating must be 1 to 5');
  if (input.secretMaxAge !== undefined && !(Number.isInteger(input.secretMaxAge) && input.secretMaxAge > 0)) throw new InboxError(400, 'secretMaxAge must be a whole number of milliseconds above 0');
  if (!input.multiple && Array.isArray(input.options) && input.options.filter((o) => o?.recommended === true).length > 1) throw new InboxError(400, 'a card without multiple takes at most one recommended option');
  checkKind(input.kind);
  checkOptions(input.options);
  checkString('text', input.text);
  checkString('status', input.status);
  checkQuestions(input.questions);
  checkPlacements(input, input.kind ?? 'ask');
  return input.pullRequests === undefined ? undefined : checkPullRequests(input.pullRequests);
}

/** The kinds a post names. `secret` is left to the refusal that says where the secret card went. */
const KINDS: readonly string[] = ['ask', 'blocked', 'system'] satisfies CardKind[];

function checkKind(kind: unknown): void {
  if (kind !== undefined && kind !== null && kind !== 'secret' && !KINDS.includes(kind as string)) throw new InboxError(400, `kind must be one of ${KINDS.join(', ')}`);
}

function checkString(field: string, value: unknown): void {
  if (value !== undefined && value !== null && typeof value !== 'string') throw new InboxError(400, `${field} must be a string`);
}

/** A stored card's text or status, or none where an inbox that checked less stored something else. */
export const storedString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** The page draws each option by its label. `null` is taken as no options, as a missing field is. */
function checkOptions(options: unknown): void {
  if (options === undefined || options === null) return;
  if (!Array.isArray(options)) throw new InboxError(400, 'options must be a list of {label, description, recommended}');
  options.forEach((o: Partial<Option> | null, i) => {
    if (typeof o?.label !== 'string') throw new InboxError(400, `option ${i + 1}: each option needs a label`);
  });
}

/** A state label as the status route and a post both keep it: trimmed, at most 60 characters, and none when nothing is
 * left. Cleaning a clean label changes nothing. */
export const stateLabel = (value: unknown): string | undefined => storedString(value)?.trim().slice(0, 60).trim() || undefined;

/** The entries of a stored card's options that have a label, or none where an inbox that checked less stored no such entry. */
export function drawableOptions(options: unknown): Option[] | undefined {
  if (!Array.isArray(options)) return undefined;
  const labelled = options.filter((o): o is Option => typeof o?.label === 'string');
  return labelled.length || !options.length ? labelled : undefined;
}

/** The page draws each question from these fields, and the answer picks an option by its label, so two options with one label could not be told apart. */
function checkQuestions(questions: unknown): void {
  if (questions === undefined) return;
  if (!Array.isArray(questions)) throw new InboxError(400, 'questions must be a list of {question, text, options, multiSelect}');
  questions.forEach((q: Partial<AskQuestion> | null, i) => {
    const at = `question ${i + 1}`;
    if (!q || typeof q !== 'object' || typeof q.question !== 'string' || !q.question.trim()) throw new InboxError(400, `${at}: question must be a non-empty string`);
    if (q.text !== undefined && typeof q.text !== 'string') throw new InboxError(400, `${at}: text must be a string`);
    if (q.options === undefined) return;
    if (!Array.isArray(q.options)) throw new InboxError(400, `${at}: options must be a list of {label, description, recommended}`);
    const labels = new Set<string>();
    for (const o of q.options) {
      if (!o || typeof o !== 'object' || typeof o.label !== 'string') throw new InboxError(400, `${at}: each option needs a label`);
      if (labels.has(o.label)) throw new InboxError(400, `${at}: two options have the label ${o.label}`);
      labels.add(o.label);
    }
    if (!q.multiSelect && q.options.filter((o) => o.recommended === true).length > 1) throw new InboxError(400, `${at}: a question without multiSelect takes at most one recommended option`);
  });
}

/** The page draws the title, the text, the recommendation and a question's words as prose, and fills a widget only
 * where it draws OpenUI Lang, which is the body. So a card that places a widget in one of them is refused here, since
 * the line would show as text and the person would see no field for it, as a secret asked for this way gets. The rule
 * covers what an agent posts, as the diagram check does: the inbox's own system cards quote an agent's words, such as a
 * guidance proposal that keeps the proposed text in the card, and the person decides on that quote. */
function checkPlacements(input: NewCard, kind: CardKind): void {
  if (kind === 'system') return;
  const fields: [string, unknown][] = [['title', input.title], ['text', input.text], ['recommendation', input.recommendation]];
  for (const [i, q] of (Array.isArray(input.questions) ? input.questions : []).entries()) {
    if (!q || typeof q !== 'object') continue;
    fields.push([`question ${i + 1}`, q.question], [`question ${i + 1}'s text`, q.text]);
  }
  for (const [field, value] of fields) {
    const placements = placementsIn(value);
    if (placements.length) throw new InboxError(400, placementMessage(field, placements));
  }
}

/** What the agent sent for the body. */
export interface BodyRequest extends Pick<NewCard, 'body' | 'template'> {
  kind: RequestKind;
}

/** The fields of a card that its body decides, as the card stores them. */
export type BodyContent = Pick<Card, 'body' | 'template' | 'widgets' | 'responses'>;

/** The body a card shows, and the record of what it placed. `stored` is the card this request revises, if there is one.
 *
 * A stored body no longer holds its placement lines, since each widget's statements replaced them. So a patch, and a
 * post that sends the stored body back unchanged, keep the card's record and add what they place. Any other body is a
 * new one, and the record names only what that body placed. A request without a body leaves the record as it is.
 * `body` itself depends on neither `kind` nor `stored`, so a caller that only shows it can leave `stored` out. */
export function draftBody(request: BodyRequest, stored: BodyContent | undefined, catalog: Catalog): BodyContent {
  const filled = request.template ? fillTemplate(request.template, catalog) : undefined;
  const template = filled?.template ?? stored?.template;
  const source = filled ? filled.body : request.body;
  // An empty body is no body: a client that fills a missing field with "", or an agent that sends body: "", means a
  // card without widgets, and the body checks would otherwise refuse it for a root statement it has no reason to have.
  if (source === undefined || String(source).trim() === '') return { body: undefined, template, widgets: stored?.widgets, responses: stored?.responses };
  const placed = expandWidgets(String(source), (name, version) => catalog.widget(name, version));
  const kept = request.kind === 'patch' || (!filled && String(source) === stored?.body) ? stored : undefined;
  const widgets = distinctWidgets([...(kept?.widgets ?? []), ...placed.used]);
  const responses = [...(kept?.responses ?? []), ...placed.responses];
  return { body: placed.body, template, widgets: widgets.length ? widgets : undefined, responses: responses.length ? responses : undefined };
}

function fillTemplate(asked: NonNullable<NewCard['template']>, catalog: Catalog): { body: string; template: Card['template'] } {
  const t = catalog.template(String(asked.name));
  const v = asked.version === undefined ? t.versions.at(-1) : t.versions.find((x) => x.version === asked.version);
  if (!v) throw new InboxError(404, 'unknown template version');
  return { body: fill(v.source, asked.vars ?? {}), template: { name: t.name, version: v.version } };
}

/** The attachments a card stores. A request without a list keeps the ones the card has. `uploaded` holds the ids of the
 * files this request just stored.
 *
 * An entry is an https address, or a `ref` to a file. A ref may name only a file the card has now, which comes back as
 * the card stores it, or one of `uploaded`. */
export function draftAttachments(sent: NewCard['attachments'], stored: Attachment[] | undefined, uploaded: ReadonlySet<string> | undefined): Attachment[] | undefined {
  if (sent !== undefined) checkAttachmentCount(sent);
  const next = sent?.map((f, i) => draftAttachment(f, `attachment ${i + 1}`, stored, uploaded)) ?? stored;
  return next?.length ? next : undefined;
}

function draftAttachment(f: NewAttachment, at: string, stored: Attachment[] | undefined, uploaded: ReadonlySet<string> | undefined): Attachment {
  if (!f || typeof f !== 'object') throw new InboxError(400, `${at}: must be an object with src`);
  if (f.ref) return refAttachment(f.ref, at, stored, uploaded);
  const src = String(f.src ?? '');
  if (!/^https:\/\//.test(src)) throw new InboxError(400, `${at}: src must be an https URL, or a data: URL posted through postCardWithFiles`);
  // A stated type is what the person will see the file as, so it is one the page draws: a picture, or a PDF.
  const stated = f.type === undefined ? undefined : statedAttachmentType(f.type);
  if (f.type !== undefined && !stated) throw new InboxError(400, `${at}: type must be ${[...ATTACHMENT_TYPES].join(', ')}, and the name or the address decides any other type`);
  let last: string;
  try { last = attachmentName(src); } catch { throw new InboxError(400, `${at}: src is not a valid URL`); }
  const name = cleanName(f.name) || last;
  // A type the agent stated wins over the name, and a name with a known extension decides any other type.
  return { url: src, name, type: stated ?? typeFromName(name), alt: f.alt ? String(f.alt).slice(0, 300) : undefined };
}

/** What the inbox holds an agent's post to: the agent's default tags, by value, the most characters a tag key or value
 * may have, and the card's level, which the refusal of a priority tag names. */
export interface TagRules {
  defaults: Record<string, string>;
  limit: number;
  level: string;
}

/** The tags a card stores, and who set each one. `rules` is absent for a card outside the tag rules, such as the
 * inbox's own.
 *
 * A post's own tags are held to the rules, and go over the agent's defaults, which were held when they were written. The
 * priority key is refused rather than dropped, so a caller that reads it back learns the level is the one place a card
 * says how soon it needs an answer. A patch, and a card outside the rules, keep the tags they send. Any revision keeps
 * the record of who set a tag for the keys the card still has. */
export function draftTags(request: { kind: RequestKind; tags: NewCard['tags'] }, stored: Pick<Card, 'tagFrom'> | undefined, rules: TagRules | undefined): Pick<Card, 'tags' | 'tagFrom'> {
  const tags = request.kind === 'patch' || !rules ? request.tags : underRules(request.tags === undefined || request.tags === null ? undefined : tagObject(request.tags), rules);
  return { tags, tagFrom: keptTagFrom(stored?.tagFrom, tags) };
}

function underRules(own: Record<string, string> | undefined, { defaults, limit, level }: TagRules): Card['tags'] {
  for (const [k, v] of Object.entries(own ?? {})) {
    if (k === PRIORITY_TAG) throw new InboxError(400, priorityTagMessage(level));
    checkTagSide(k, `tag key ${k.slice(0, 20)}…`, limit);
    checkTagSide(String(v ?? ''), `tag ${k}`, limit);
  }
  return mergeDefaultTags(defaults, own).tags;
}

const HISTORY_LIMIT = 20;

/** The earlier versions a card keeps once a request revises `stored`: those it had, then what it says now. */
export function draftHistory(stored: Card | undefined): CardVersion[] | undefined {
  if (!stored) return undefined;
  const { version, title, text, recommendation, body, html, options, multiple, questions, approvals, updatedAt: at } = stored;
  return [...(stored.history ?? []), { version, title, text, recommendation, body, html, options, multiple, questions, approvals, at }].slice(-HISTORY_LIMIT);
}

/** What only the inbox knows about the card a request makes. */
export interface CardFacts {
  /** The card's id: the one the request names, or a new one. */
  id: string;
  /** The id of the token the caller holds. A stored card keeps its own. */
  token: string;
  /** The moment of this request, read once. */
  now: number;
  /** One of the inbox's levels: the one the request names, or the default. */
  priority: string;
  /** Whether the inbox holds an answer to the card. */
  answered: boolean;
  /** Which inbox holds the one-time code keys, and how. A card with no such field leaves it out. */
  otpHolder: string | undefined;
}

/** The parts of a card that are settled before the card is: what `draftBody`, `draftAttachments` and `draftTags` returned
 * for this request and this stored card, and the names of the body's fields of each sealed kind. The inbox has checked
 * them against its sources, its broker and its keys, and `draftCard` stores them without another check. */
export interface CardParts extends BodyContent, Pick<Card, 'attachments' | 'tags' | 'tagFrom'> {
  secrets: string[];
  privileged: string[];
  otp: string[];
}

/** The card a request makes: a new one, or the next version of `stored`. This is the place that says what a revision
 * does to each field, with the parts `draftBody`, `draftAttachments` and `draftTags` settled. A field read from `request`
 * alone is cleared by a post that leaves it out, or takes its default, as `kind`, `priority` and `deliver` do. One that
 * falls back to `stored` is kept, and one the literal does not name is dropped. A patch goes through the same rules, with
 * the request `patchRequest` makes. The capabilities then put their own fields in the form the inbox stores.
 *
 * `request` has passed `cardHeading` and `checkFields`, and holds the title, the agent and the pull requests they
 * returned. The one refusal left here is of a series. */
export function draftCard(request: NewCard, stored: Card | undefined, facts: CardFacts, parts: CardParts): Card {
  const { id, token, now, priority, answered, otpHolder } = facts;
  const { body, template, widgets, responses, attachments, tags, tagFrom, secrets, privileged, otp } = parts;
  const kind = request.kind ?? 'ask';
  // As on the status route: an empty label clears it, and an unchanged label keeps the moment it had.
  const status = stateLabel(request.status ?? stored?.status);
  const statusAt = status === stateLabel(stored?.status) ? stored?.statusAt : status ? now : undefined;
  return {
    id,
    agent: request.agent,
    token: stored?.token ?? token,
    kind,
    title: request.title,
    text: request.text,
    recommendation: request.recommendation,
    body,
    // An answer or a draft already names an option by its label, so an option gets back only an id the card had, and none
    // is derived.
    options: answered || stored?.closed?.draft ? withKeptOptionIds(request.options, stored) : withOptionIds(request.options),
    multiple: request.multiple,
    questions: request.questions,
    approvals: request.approvals,
    dialog: request.dialog === true ? true : undefined,
    screen: request.screen,
    secret: kind === 'secret' ? stored?.secret : undefined,
    secrets: secrets.length ? secrets : undefined,
    privileged: privileged.length ? privileged : undefined,
    otp: otp.length ? otp : undefined,
    otpHolder: otp.length ? otpHolder : undefined,
    html: request.html,
    attachments,
    template,
    widgets,
    responses,
    priority,
    // The card that answers the inbox's ask is marked as it is stored, like its priority, and a later patch keeps it.
    asked: request.asked === true ? true : undefined,
    status,
    statusAt,
    expiresAt: request.expiresAt,
    rating: request.rating,
    // The inbox holds a typed value's record to the same 24 hours it holds any grant to. A revision that leaves it out
    // keeps the card's, since the session that holds the key set it.
    secretMaxAge: request.secretMaxAge === undefined ? stored?.secretMaxAge : Math.min(request.secretMaxAge, GRANT_MAX_MS),
    triage: stored?.triage,
    pushback: stored?.pushback,
    history: draftHistory(stored),
    broadcast: stored?.broadcast,
    pushed: stored ? hadReached(stored) || undefined : undefined,
    origin: cleanOrigin(request.origin),
    from: request.from === undefined || request.from === null ? undefined : String(request.from).trim().slice(0, MAX_FROM_CHARS) || undefined,
    // A revision that names no series keeps the one the card was posted under, so the next run still finds it.
    ...(seriesOf(request.series) ?? stored?.series ? { series: seriesOf(request.series) ?? stored?.series } : {}),
    tags,
    tagFrom,
    pullRequests: request.pullRequests,
    follows: request.follows ?? stored?.follows,
    followedBy: stored?.followedBy,
    deliver: request.deliver ?? 'stream',
    version: (stored?.version ?? 0) + 1,
    createdAt: stored?.createdAt ?? now,
    updatedAt: now,
    // A card triage sent back opens again when the agent revises it.
    closed: stored?.closed?.kind === 'returned' ? undefined : stored?.closed,
    replies: stored?.replies ?? [],
    // A revision changes what the card asks, never who holds it: the record of each change of hands stays, with the
    // notice an agent that lost the card has not acknowledged.
    ...(stored?.reassignedFrom ? { reassignedFrom: stored.reassignedFrom } : {}),
    // A revision reopens a returned card, and the verdicts still belong to their returns: the notices go with it, so each
    // session hears its own and can clear it, whatever the new body says. A notice a session already read stays where it
    // is too, with its `readAt`, which is what keeps `sendReturns` from sending it again after a revision and keeps a
    // retried acknowledgment from finding no notice at all.
    ...(stored?.returnNotices?.length ? { returnNotices: stored.returnNotices } : {}),
  };
}

/** The request a patch makes of the card it edits: the card's own fields, so the ones a post would clear are kept. It
 * leaves out the attachments, the template and its record, which a request without them keeps, and most of what the inbox
 * writes. `draftCard` reads none of the rest from a request. */
export function patchRequest(stored: Card): NewCard {
  const { token: _t, version: _v, createdAt: _c, updatedAt: _u, closed: _cl, replies: _r, history: _h, triage: _tr, followedBy: _fb, broadcast: _b, template: _tp, attachments: _a, widgets: _w, responses: _rs, ...rest } = stored;
  // A patch keeps what it does not edit, so it leaves out options the post would now refuse.
  // A kind the post would refuse goes too, so the card becomes an ask. A `secret` card keeps its kind, and its own refusal.
  const kind = KINDS.includes(rest.kind) || rest.kind === 'secret' ? rest.kind : undefined;
  return { ...rest, kind, options: drawableOptions(rest.options), text: storedString(rest.text), status: storedString(rest.status) } as NewCard;
}

/**
 * Each option with an id, as a stored card always carries one. `card_post` documents an option as `{label, description,
 * recommended}` and an agent may also post a plain label, so the inbox derives an id from the label when the post has
 * none: the label in lowercase, each run of other characters as one dash, and a number when two options share a label.
 * An id the agent gave stays as it is, and a derived id steps around every id the card already carries, so the ids
 * are unique. A card that carries an answer or a draft gets none: its pick names a label.
 */
function withOptionIds(options: Option[] | undefined): Option[] | undefined {
  if (!Array.isArray(options)) return options;
  const taken = new Set<string>();
  for (const o of options) if (o && typeof o === 'object' && typeof o.id === 'string' && o.id) taken.add(o.id);
  return options.map((o, i) => {
    if (!o || typeof o !== 'object' || (typeof o.id === 'string' && o.id)) return o;
    const label = typeof o.label === 'string' ? o.label : '';
    const base = (label.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join('-').slice(0, 60) || `option-${i + 1}`;
    let id = base;
    for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
    taken.add(id);
    return { ...o, id };
  });
}

/**
 * The same options for a card that carries an answer or a draft, which keeps the identity its pick names. No id is
 * derived here, and an option whose label a stored option had keeps that option's id, so a re-post that resends the
 * labels keeps the pick resolving.
 */
function withKeptOptionIds(options: Option[] | undefined, before: Card | undefined): Option[] | undefined {
  if (!Array.isArray(options) || !Array.isArray(before?.options)) return options;
  const byLabel = new Map(before.options.filter((o) => o && typeof o.id === 'string' && o.id).map((o) => [o.label, o.id!]));
  return options.map((o) => {
    if (!o || typeof o !== 'object' || (typeof o.id === 'string' && o.id)) return o;
    const id = byLabel.get(o.label);
    return id ? { ...o, id } : o;
  });
}
