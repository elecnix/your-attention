import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { InboxError } from '../../src/core/errors.ts';
import { draftAttachments, draftBody, draftCard, draftHistory, draftTags, type BodyContent, type Catalog, type TagRules } from '../../src/core/intake.ts';
import { cleanOrigin, connectionOrigin } from '../../src/core/origin.ts';
import type { Attachment, Card, NewAttachment } from '../../src/core/types.ts';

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

describe('the tags of a card an agent sends', () => {
  const rules: TagRules = { defaults: { repo: 'acme/api', topic: 'billing' }, limit: 16, level: 'soon' };
  const long = 'x'.repeat(17);

  it('puts the agent\'s defaults under the tags a post names, and an empty value drops a default', () => {
    assert.deepEqual(draftTags({ kind: 'post', tags: { topic: 'ops' } }, undefined, rules), { tags: { repo: 'acme/api', topic: 'ops' }, tagFrom: undefined });
    assert.deepEqual(draftTags({ kind: 'post', tags: { topic: '', repo: '' } }, undefined, rules), { tags: undefined, tagFrom: undefined });
  });

  it('refuses the priority key and a side past the limit on a post, and never a default past it', () => {
    assert.throws(() => draftTags({ kind: 'post', tags: { priority: 'P4' } }, undefined, rules), (e: InboxError) => e.status === 400 && /priority=soon on this card$/.test(e.message));
    assert.throws(() => draftTags({ kind: 'post', tags: { topic: long } }, undefined, rules), { message: "tag topic is 17 characters, past this inbox's maxTagChars setting of 16" });
    assert.throws(() => draftTags({ kind: 'post', tags: { [long]: 'v' } }, undefined, rules), /tag key x{17}… is 17 characters/);
    assert.deepEqual(draftTags({ kind: 'post', tags: undefined }, undefined, { ...rules, defaults: { note: long } }).tags, { note: long });
  });

  it('takes the tags of a patch, and of a card outside the tag rules, as they are', () => {
    const tags = { topic: long, priority: 'P4' };
    assert.deepEqual(draftTags({ kind: 'patch', tags }, undefined, rules), { tags, tagFrom: undefined });
    assert.deepEqual(draftTags({ kind: 'post', tags }, undefined, undefined), { tags, tagFrom: undefined });
    assert.deepEqual(draftTags({ kind: 'patch', tags: undefined }, undefined, rules), { tags: undefined, tagFrom: undefined });
  });

  it('keeps who set a tag for the keys the card still has, on a post and on a patch', () => {
    const before = { tagFrom: { repo: 'page', area: 'agent b' } };
    for (const kind of ['post', 'patch'] as const) assert.deepEqual(draftTags({ kind, tags: { repo: 'acme/web' } }, before, { ...rules, defaults: {} }).tagFrom, { repo: 'page' });
    assert.equal(draftTags({ kind: 'post', tags: undefined }, before, undefined).tagFrom, undefined);
  });
});

describe('the history of a card', () => {
  const shown = { title: 'q', text: 't', recommendation: 'r', body: 'b', html: 'h', options: [{ id: 'a', label: 'A' }], multiple: true, questions: [], approvals: [] };
  const card = { id: 'c1', agent: 's1', token: 'ta', kind: 'ask', priority: 'soon', deliver: 'stream', replies: [], createdAt: 1, updatedAt: 7, version: 3, ...shown } as unknown as Card;

  it('is empty for a new card, and a revision adds what the card said, at the time it said it', () => {
    assert.equal(draftHistory(undefined), undefined);
    assert.deepEqual(draftHistory(card), [{ version: 3, ...shown, at: 7 }]);
  });

  it('keeps the newest 20 versions, and leaves the stored list as it was', () => {
    const history = Array.from({ length: 20 }, (_, i) => ({ version: i + 1, title: `v${i + 1}`, at: i }));
    const next = draftHistory({ ...card, version: 21, history });
    assert.deepEqual(next?.map((v) => v.version), Array.from({ length: 20 }, (_, i) => i + 2));
    assert.equal(history.length, 20);
  });
});

describe('the attachments of a card an agent sends', () => {
  const file: Attachment = { id: 'c1.0.aa', name: 'one.txt', type: 'text/plain', size: 3 };
  const linked: Attachment = { url: 'https://example.com/a.png', name: 'a.png', type: 'image/png' };
  const ref = (id?: string): NewAttachment => ({ src: '', ref: { ...(id === undefined ? {} : { id }), name: 'n', type: 't' } });
  const refusal = (sent: unknown, message: RegExp) => assert.throws(() => draftAttachments(sent as NewAttachment[], [file, linked], new Set(['c1.1.bb'])), (e: InboxError) => e.status === 400 && message.test(e.message));

  it('are the stored ones when the request names none, and none after an empty list', () => {
    assert.deepEqual(draftAttachments(undefined, [file], undefined), [file]);
    assert.equal(draftAttachments(undefined, undefined, undefined), undefined);
    assert.equal(draftAttachments(undefined, [], undefined), undefined);
    assert.equal(draftAttachments([], [file], undefined), undefined);
  });

  it('are at most ten, in a list', () => {
    const ten = Array.from({ length: 10 }, () => ({ src: 'https://example.com/a.png' }));
    assert.equal(draftAttachments(ten, undefined, undefined)?.length, 10);
    for (const bad of [[...ten, ...ten.slice(0, 1)], null, { src: 'https://example.com/a.png' }]) refusal(bad, /^a card takes at most 10 attachments$/);
  });

  it('take a ref to a file the card has as the card stores it, and to a file this post stored as given', () => {
    const uploaded = ref('c1.1.bb');
    assert.deepEqual(draftAttachments([ref(file.id), uploaded], [file], new Set(['c1.1.bb'])), [file, uploaded.ref]);
  });

  it('refuse a ref to any other file, one without an id among them', () => {
    for (const other of [ref('c2.0.cc'), ref(''), ref()]) refusal([other], /^attachment 1: ref must name a file this card already has$/);
  });

  it('take an https address, named by the agent or by the address, and typed by the agent or by the name', () => {
    assert.deepEqual(draftAttachments([
      { src: 'https://example.com/a%20b.png', alt: 'y'.repeat(301) },
      { src: 'https://example.com/a', name: 'x/y\\z\n.md' },
      { src: 'https://example.com/b.md', type: 'image/PNG' },
    ], [linked], undefined), [
      { url: 'https://example.com/a%20b.png', name: 'a b.png', type: 'image/png', alt: 'y'.repeat(300) },
      { url: 'https://example.com/a', name: 'x_y_z_.md', type: 'text/markdown', alt: undefined },
      { url: 'https://example.com/b.md', name: 'b.md', type: 'image/png', alt: undefined },
    ]);
  });

  it('refuse an entry that is no object, an address that is not https, a type and an address it cannot read, in that order', () => {
    const good = { src: 'https://example.com/a.png' };
    for (const bad of [null, 'https://example.com/a.png']) refusal([good, bad], /^attachment 2: must be an object with src$/);
    refusal([{ src: 'HTTPS://example.com/a.png' }], /^attachment 1: src must be an https URL/);
    refusal([{ src: 'http://', type: 'text/html' }], /^attachment 1: src must be an https URL, or a data: URL posted through postCardWithFiles$/);
    refusal([{ src: 'https://', type: 'text/html' }], /^attachment 1: type must be image\/png, image\/jpeg, image\/gif, image\/webp, application\/pdf, and the name/);
    refusal([{ src: 'https://', name: 'a.png' }], /^attachment 1: src is not a valid URL$/);
  });
});

describe('the parts and facts the inbox hands over for a card', () => {
  it('put the holder of the code keys on a card with a one-time code, whoever held them before', () => {
    const facts = { id: 'c1', token: 'ta', now: 1, priority: 'soon', answered: false, otpHolder: 'now' };
    const parts = { body: undefined, template: undefined, widgets: undefined, responses: undefined, attachments: undefined, tags: undefined, tagFrom: undefined, secrets: [], privileged: [] };
    const stored = { ...draftCard({ agent: 's1', title: 'q' }, undefined, facts, { ...parts, otp: [] }), otpHolder: 'before' };
    assert.equal(draftCard({ agent: 's1', title: 'q' }, stored, facts, { ...parts, otp: ['code'] }).otpHolder, 'now');
  });

  it('take the short name of a host, from a card and from a connection', () => {
    assert.deepEqual([cleanOrigin({ host: 'mini.local' }), connectionOrigin({ host: 'mini.local' })], [{ host: 'mini' }, { host: 'mini' }]);
  });
});
