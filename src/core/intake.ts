// Intake turns what an agent sends for a card into the content the inbox stores: its body, with the record of the
// template and widgets behind it, its tags, and the history of what it said before. It is pure, so a caller reads the
// stored card, the catalog and the tag rules, and stores the result itself. The body and the tags are two calls, because
// the inbox checks the drafted body and the attachments before it checks a tag.
import { InboxError } from './errors.ts';
import { checkTagSide, keptTagFrom, mergeDefaultTags, PRIORITY_TAG, priorityTagMessage, tagObject } from './tags.ts';
import type { Card, CardVersion, NewCard, Template } from './types.ts';
import { distinctWidgets, expandWidgets, fill, type WidgetSource } from './widgets.ts';

/** The saved parts a body may name. `template` throws for an unknown name, and `widget` for an unknown name or version. */
export interface Catalog {
  template(name: string): Template;
  widget(name: string, version?: number): WidgetSource;
}

/** A `post` gives the whole card, whether it is new or posted again under its own id. A `patch` gives the stored card
 * with an edit to one field, to its pull requests, or to both. */
export type RequestKind = 'post' | 'patch';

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
