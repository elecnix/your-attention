import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InboxError } from '../../src/core/errors.ts';
import { draftBody, type BodyContent, type Catalog } from '../../src/core/intake.ts';

const WIDGETS: Record<string, { source: string; response?: string }> = {
  note: { source: 'root = TextContent({{text}})', response: 'Read: {{text}}' },
  tag: { source: 'root = Tag({{label}})' },
};
const catalog: Catalog = {
  template(name) {
    if (name !== 'review') throw new InboxError(404, 'unknown template');
    return { name, versions: [
      { version: 1, source: 'root = Card([n])\nn = widget note {"text": {{summary}}}', at: 0 },
      { version: 2, source: 'root = Card([t])\nt = widget tag {"label": {{summary}}}', at: 0 },
      { version: 3, source: '{{summary}}', at: 0 },
      { version: 4, source: ' ', at: 0 },
    ] };
  },
  widget(name, version = 1) {
    const w = WIDGETS[name];
    if (!w) throw new InboxError(404, `unknown widget ${name}`);
    return { name, version, ...w };
  },
};

const PLACES_NOTE = 'root = Card([n])\nn = widget note {"text": "Ready."}';
const NOTE_BODY = 'root = Card([n])\nn = TextContent("Ready.")';
const note = { name: 'note', version: 1 };
const tag = { name: 'tag', version: 1 };
const noteResponse = { widget: 'note', version: 1, template: 'Read: {{text}}', values: { text: 'Ready.' } };
const stored: BodyContent = { body: NOTE_BODY, template: { name: 'review', version: 1 }, widgets: [note], responses: [noteResponse] };

describe('the body of a card an agent sends', () => {
  it('records what a first post places', () => {
    assert.deepEqual(draftBody({ kind: 'post', body: PLACES_NOTE }, undefined, catalog), { body: NOTE_BODY, template: undefined, widgets: [note], responses: [noteResponse] });
  });

  it('records nothing for a first post that places nothing', () => {
    assert.deepEqual(draftBody({ kind: 'post', body: NOTE_BODY }, undefined, catalog), { body: NOTE_BODY, template: undefined, widgets: undefined, responses: undefined });
  });

  it('keeps the record on a patch that places nothing', () => {
    const body = NOTE_BODY.replace('Ready.', 'Not ready.');
    assert.deepEqual(draftBody({ kind: 'patch', body }, stored, catalog), { ...stored, body });
  });

  it('adds what a patch places to the record, each widget once and each response again', () => {
    const body = `${NOTE_BODY}\nt = widget tag {"label": "new"}\nm = widget note {"text": "More."}`;
    assert.deepEqual(draftBody({ kind: 'patch', body }, stored, catalog), {
      ...stored,
      body: `${NOTE_BODY}\nt = Tag("new")\nm = TextContent("More.")`,
      widgets: [note, tag],
      responses: [noteResponse, { ...noteResponse, values: { text: 'More.' } }],
    });
  });

  it('keeps the record on a repost of the stored body', () => {
    assert.deepEqual(draftBody({ kind: 'post', body: NOTE_BODY }, stored, catalog), stored);
  });

  it('drops the record on a repost whose body differs by one character', () => {
    assert.deepEqual(draftBody({ kind: 'post', body: `${NOTE_BODY} ` }, stored, catalog), { body: `${NOTE_BODY} `, template: stored.template, widgets: undefined, responses: undefined });
  });

  it('records only what the body of a repost places, when it is a new body', () => {
    assert.deepEqual(draftBody({ kind: 'post', body: 'root = Card([t])\nt = widget tag {"label": "new"}' }, stored, catalog), { body: 'root = Card([t])\nt = Tag("new")', template: stored.template, widgets: [tag], responses: undefined });
  });

  it('stores no body for a request without one, or with a blank one, and leaves the record as it is', () => {
    for (const kind of ['post', 'patch'] as const) {
      for (const body of [undefined, '', ' \n\t']) {
        assert.deepEqual(draftBody({ kind, body }, stored, catalog), { ...stored, body: undefined }, `${kind} ${JSON.stringify(body)}`);
        assert.deepEqual(draftBody({ kind, body }, undefined, catalog), { body: undefined, template: undefined, widgets: undefined, responses: undefined });
      }
    }
  });
});

describe('the body of a card that names a template', () => {
  it('is filled from the newest version or the one asked for, over any body sent with it', () => {
    assert.deepEqual(draftBody({ kind: 'post', body: 'root = Ignored()', template: { name: 'review', version: 1, vars: { summary: 'Ready.' } } }, undefined, catalog), stored);
    assert.deepEqual(draftBody({ kind: 'post', template: { name: 'review' } }, undefined, catalog), { body: undefined, template: { name: 'review', version: 4 }, widgets: undefined, responses: undefined });
  });

  it('records afresh what the template placed on a repost', () => {
    const next = draftBody({ kind: 'post', template: { name: 'review', version: 2, vars: { summary: 'new' } } }, stored, catalog);
    assert.deepEqual(next, { body: 'root = Card([t])\nt = Tag("new")', template: { name: 'review', version: 2 }, widgets: [tag], responses: undefined });
  });

  it('does not keep the record when the filled template happens to equal the stored body', () => {
    const same: BodyContent = { ...stored, body: '"Ready."' };
    assert.deepEqual(draftBody({ kind: 'post', template: { name: 'review', version: 3, vars: { summary: 'Ready.' } } }, same, catalog), { body: '"Ready."', template: { name: 'review', version: 3 }, widgets: undefined, responses: undefined });
  });

  it('is refused for a template or a version nobody saved', () => {
    assert.throws(() => draftBody({ kind: 'post', template: { name: 'nope' } }, undefined, catalog), (e: InboxError) => e.status === 404 && e.message === 'unknown template');
    assert.throws(() => draftBody({ kind: 'post', template: { name: 'review', version: 9 } }, undefined, catalog), (e: InboxError) => e.status === 404 && e.message === 'unknown template version');
  });
});
