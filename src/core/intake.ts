// Intake turns what an agent sends for a card into the content the inbox stores. It settles the body: the template it
// is filled from, the widgets it places, and the record of both that the card keeps. It is pure, so a caller reads the
// stored card and the catalog, and stores the result itself.
import { InboxError } from './errors.ts';
import type { Card, NewCard, Template } from './types.ts';
import { distinctWidgets, expandWidgets, fill, type WidgetSource } from './widgets.ts';

/** The saved parts a body may name. `template` throws for an unknown name, and `widget` for an unknown name or version. */
export interface Catalog {
  template(name: string): Template;
  widget(name: string, version?: number): WidgetSource;
}

/** What the agent sent for the body. A `post` gives the whole card, whether it is new or posted again under its own id.
 * A `patch` gives the stored card with an edit to one field, to its pull requests, or to both. */
export interface BodyRequest extends Pick<NewCard, 'body' | 'template'> {
  kind: 'post' | 'patch';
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
