import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MemoryStorage } from '../../src/core/storage.ts';
import { Inbox, InboxError } from '../../src/core/inbox.ts';
import { expandWidgets } from '../../src/core/widgets.ts';

const PR = [
  'root = Card([head, state], "sunk")',
  'head = CardHeader({{title}}, {{repo}})',
  'state = Tag({{ci}}, null, "sm", "success")',
].join('\n');

const find = (sources: Record<string, string>) => (name: string, version?: number) => {
  if (!(name in sources)) throw new InboxError(404, `unknown widget ${name}`);
  return { name, version: version ?? 1, source: sources[name]! };
};

describe('widgets', () => {
  it('replace a placing line with the widget, its names prefixed and its root bound to the placed name', () => {
    const body = 'root = Card([intro, pr])\nintro = TextContent("Review this.")\npr = widget pull-request {"title": "Add stop", "repo": "your-attention", "ci": "green"}';
    const { body: out, used } = expandWidgets(body, find({ 'pull-request': PR }));
    assert.equal(out, [
      'root = Card([intro, pr])',
      'intro = TextContent("Review this.")',
      'pr = Card([pr_head, pr_state], "sunk")',
      'pr_head = CardHeader("Add stop", "your-attention")',
      'pr_state = Tag("green", null, "sm", "success")',
    ].join('\n'));
    assert.deepEqual(used, [{ name: 'pull-request', version: 1 }]);
  });

  it('place one widget twice without the two clashing, and leave names inside strings alone', () => {
    const body = 'root = Card([a, b])\na = widget pull-request {"title": "head and state", "repo": "r", "ci": "red"}\nb = widget pull-request {"title": "Two", "repo": "r", "ci": "green"}';
    const out = expandWidgets(body, find({ 'pull-request': PR })).body;
    assert.match(out, /^a_head = CardHeader\("head and state", "r"\)$/m);
    assert.match(out, /^b_head = CardHeader\("Two", "r"\)$/m);
    assert.match(out, /^b = Card\(\[b_head, b_state\], "sunk"\)$/m);
    const inbox = new Inbox(new MemoryStorage());
    inbox.saveWidget('pull-request', PR);
    assert.deepEqual(inbox.postCard({ token: 'ta', role: 'agent' }, { agent: 's1', title: 'Two', body }).widgets, [{ name: 'pull-request', version: 1 }]);
  });

  it('place widgets inside widgets, and refuse a widget that places itself', () => {
    const sources = { list: 'root = Card([one])\none = widget pull-request {"title": "Inner", "repo": "r", "ci": "green"}', 'pull-request': PR, loop: 'root = Card([me])\nme = widget loop {}' };
    assert.match(expandWidgets('root = Card([l])\nl = widget list {}', find(sources)).body, /^l_one_head = CardHeader\("Inner", "r"\)$/m);
    assert.throws(() => expandWidgets('root = Card([x])\nx = widget loop {}', find(sources)), /widget loop places itself/);
  });

  it('refuse values that are not a JSON object, and widgets nobody saved', () => {
    assert.throws(() => expandWidgets('x = widget pull-request {title}', find({ 'pull-request': PR })), (e: InboxError) => e.status === 400 && /JSON object/.test(e.message));
    assert.throws(() => expandWidgets('x = widget nope {}', find({})), (e: InboxError) => e.status === 404);
  });

  it('are saved with versions, filled into card bodies and templates, and recorded on the card', () => {
    const inbox = new Inbox(new MemoryStorage());
    const agent = { token: 'ta', role: 'agent' as const };
    assert.throws(() => inbox.saveWidget('pull-request', 'head = CardHeader("x")'), /must define root/);
    inbox.saveWidget('pull-request', PR);
    inbox.saveWidget('pull-request', PR.replace('"success"', '"info"'), 'Blue while CI runs.');
    assert.equal(inbox.getWidget('pull-request').versions.length, 2);
    const card = inbox.postCard(agent, { agent: 's1', title: 'Merge?', body: 'root = Card([pr])\npr = widget pull-request@1 {"title": "Add stop", "repo": "r", "ci": "green"}' });
    assert.match(card.body ?? '', /pr_state = Tag\("green", null, "sm", "success"\)/);
    assert.deepEqual(card.widgets, [{ name: 'pull-request', version: 1 }]);
    inbox.saveTemplate('merge', 'root = Card([q, pr])\nq = TextContent({{question}})\npr = widget pull-request {"title": "T", "repo": "r", "ci": "running"}');
    const fromTemplate = inbox.postCard(agent, { agent: 's1', title: 'Merge?', template: { name: 'merge', vars: { question: 'Merge it?' } } });
    assert.match(fromTemplate.body ?? '', /pr_state = Tag\("running", null, "sm", "info"\)/);
    assert.throws(() => inbox.postCard(agent, { agent: 's1', title: 'x', body: 'root = Card([p])\np = widget missing {}' }), (e: InboxError) => e.status === 404);
  });
});

describe('a patched card with widgets', () => {
  it('keeps the record of the widgets its body placed', () => {
    const inbox = new Inbox(new MemoryStorage());
    const agent = { token: 'ta', role: 'agent' as const };
    inbox.saveWidget('pull-request', PR);
    inbox.postCard(agent, { id: 'p1', agent: 's1', title: 'Merge?', body: 'root = Card([pr])\npr = widget pull-request {"title": "T", "repo": "r", "ci": "running"}' });
    const patched = inbox.patchCard(agent, 'p1', [{ old: 'Tag("running"', new: 'Tag("green"' }], 'body');
    assert.match(patched.body ?? '', /pr_state = Tag\("green"/);
    assert.deepEqual(inbox.getCard('p1').widgets, [{ name: 'pull-request', version: 1 }]);
  });
});

describe('a patched card with widgets, as the card.created hook receives it', () => {
  it('carries the widgets its body placed, since triage reads that record to find them', () => {
    const inbox = new Inbox(new MemoryStorage());
    const agent = { token: 'ta', role: 'agent' as const };
    const heard: { version: number; widgets: unknown }[] = [];
    inbox.connectExtension({ token: 'tx', role: 'extension' }, { name: 'triage', hooks: ['card.created'] }, (e) => {
      if (e.type === 'hook' && e.hook === 'card.created') heard.push({ version: e.card.version, widgets: e.card.widgets });
    });
    inbox.saveWidget('review-request', 'root = Card([head])\nhead = CardHeader({{message}}, "review")');
    inbox.postCard(agent, { id: 'r1', agent: 's1', title: 'Review', text: 'first text', body: 'root = Card([req])\nreq = widget review-request {"message": "Adds a dashboard."}' });
    inbox.patchCard(agent, 'r1', [{ old: 'first text', new: 'second text' }], 'text');
    const record = [{ name: 'review-request', version: 1 }];
    assert.deepEqual(heard.map((h) => h.version), [1, 2], 'the post and the patch each call the hook');
    assert.deepEqual(heard[0]?.widgets, record, 'the post names its widget');
    assert.deepEqual(heard[1]?.widgets, record, 'the patch keeps the record the hook receives, as it does the stored card');
    assert.deepEqual(inbox.getCard('r1').widgets, record);
  });

  it('keeps the widgets and responses of a card posted again with its stored body, in the hook and in the store', () => {
    const inbox = new Inbox(new MemoryStorage());
    const agent = { token: 'ta', role: 'agent' as const };
    const heard: { version: number; widgets: unknown; responses: unknown }[] = [];
    inbox.connectExtension({ token: 'tx', role: 'extension' }, { name: 'triage', hooks: ['card.created'] }, (e) => {
      if (e.type === 'hook' && e.hook === 'card.created') heard.push({ version: e.card.version, widgets: e.card.widgets, responses: e.card.responses });
    });
    inbox.saveWidget('review-request', 'root = Card([head])\nhead = CardHeader({{message}}, "review")', undefined, { response: 'Reviewed: {{message}}' });
    inbox.postCard(agent, { id: 'r1', agent: 's1', title: 'Review', body: 'root = Card([req])\nreq = widget review-request {"message": "Adds a dashboard."}' });
    const stored = inbox.getCard('r1');
    inbox.postCard(agent, { id: 'r1', agent: 's1', title: 'Review, again', body: stored.body });
    const record = {
      widgets: [{ name: 'review-request', version: 1 }],
      responses: [{ widget: 'review-request', version: 1, template: 'Reviewed: {{message}}', values: { message: 'Adds a dashboard.' } }],
    };
    assert.deepEqual(heard, [{ version: 1, ...record }, { version: 2, ...record }], 'the hook receives the record with the post and with the repost');
    const { widgets, responses } = inbox.getCard('r1');
    assert.deepEqual({ widgets, responses }, record, 'the stored card keeps it too');
  });

  it('records only what a new body places when a card is posted again, in the hook and in the store', () => {
    const inbox = new Inbox(new MemoryStorage());
    const agent = { token: 'ta', role: 'agent' as const };
    const heard: { widgets: unknown; responses: unknown }[] = [];
    inbox.connectExtension({ token: 'tx', role: 'extension' }, { name: 'triage', hooks: ['card.created'] }, (e) => {
      if (e.type === 'hook' && e.hook === 'card.created') heard.push({ widgets: e.card.widgets, responses: e.card.responses });
    });
    inbox.saveWidget('note', 'root = TextContent({{text}})', undefined, { response: 'Read: {{text}}' });
    inbox.saveWidget('tag', 'root = Tag({{label}})');
    inbox.postCard(agent, { id: 'r1', agent: 's1', title: 'Review', body: 'root = Card([n])\nn = widget note {"text": "Ready."}' });
    inbox.postCard(agent, { id: 'r1', agent: 's1', title: 'Review', body: 'root = Card([t])\nt = widget tag {"label": "new"}' });
    const record = { widgets: [{ name: 'tag', version: 1 }], responses: undefined };
    assert.deepEqual(heard[1], record, 'the hook hears of no widget the new body dropped');
    const { widgets, responses } = inbox.getCard('r1');
    assert.deepEqual({ widgets, responses }, record);
  });
});

describe('widget limits and records', () => {
  it('refuse a card whose widgets fan out past 100 placements', () => {
    const fan = (next: string) => `root = Card([${Array.from({ length: 10 }, (_, i) => `p${i}`).join(', ')}])\n${Array.from({ length: 10 }, (_, i) => `p${i} = widget ${next} {}`).join('\n')}`;
    const sources = { a: fan('b'), b: fan('c'), c: fan('d'), d: 'root = TextContent("leaf")' };
    assert.throws(() => expandWidgets('root = Card([x])\nx = widget a {}', find(sources)), (e: InboxError) => e.status === 400 && /at most 100 widgets/.test(e.message));
    assert.doesNotThrow(() => expandWidgets('root = Card([x])\nx = widget c {}', find(sources)));
  });

  it('keep the earlier widgets on record when a patch places another one', () => {
    const inbox = new Inbox(new MemoryStorage());
    const agent = { token: 'ta', role: 'agent' as const };
    inbox.saveWidget('pull-request', PR);
    inbox.saveWidget('note', 'root = TextContent({{text}})');
    inbox.postCard(agent, { id: 'p2', agent: 's1', title: 'Merge?', body: 'root = Card([pr])\npr = widget pull-request {"title": "T", "repo": "r", "ci": "green"}' });
    inbox.patchCard(agent, 'p2', [{ old: 'root = Card([pr])', new: 'root = Card([pr, n])\nn = widget note {"text": "Ready."}' }], 'body');
    assert.deepEqual(inbox.getCard('p2').widgets, [{ name: 'pull-request', version: 1 }, { name: 'note', version: 1 }]);
  });
});

// A placement the inbox never fills reads as prose. The person then sees the line and no field, and the agent that
// asked for a secret hears nothing: the card was accepted. So a placement outside the body is refused, named with
// the field it belongs in.
describe('a placement outside the body', () => {
  const secret = 'key = widget secret {"name": "API_KEY", "purpose": "the deploy"}';
  const place = (inbox: Inbox, text: string, extra: Record<string, unknown> = {}) => inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'w1', agent: 's1', title: 'The deploy key?', text, ...extra });

  it('is refused in text, naming the field and the widget', () => {
    const inbox = new Inbox(new MemoryStorage());
    assert.throws(() => place(inbox, `The deploy needs a key.\n\n${secret}`), (e: InboxError) => e.status === 400 && /the text places the widget secret/.test(e.message) && /goes in body/.test(e.message) && /no field/.test(e.message));
    assert.throws(() => inbox.getCard('w1'), /unknown card/);
  });

  it('is refused in a question, in the recommendation and in the title', () => {
    const inbox = new Inbox(new MemoryStorage());
    assert.throws(() => place(inbox, 'Pick one.', { questions: [{ question: 'Which?', text: secret, options: [{ label: 'A' }, { label: 'B' }] }] }), /question 1's text places the widget secret/);
    assert.throws(() => place(inbox, 'Pick one.', { recommendation: secret }), /the recommendation places the widget secret/);
    assert.throws(() => place(inbox, 'Pick one.', { title: secret }), /the title places the widget secret/);
  });

  it('is refused when a patch lands it in the text, and taken in the body', () => {
    const inbox = new Inbox(new MemoryStorage());
    inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'w2', agent: 's1', title: 'The deploy key?', text: 'The deploy needs a key.' });
    assert.throws(() => inbox.patchCard({ token: 'ta', role: 'agent' }, 'w2', [{ old: 'The deploy needs a key.', new: `The deploy needs a key.\n\n${secret}` }], 'text'), /the text places the widget secret/);
    // The same request in the body draws the field, so the placement is what the refusal is about.
    const body = `root = Card([intro, key])\nintro = TextContent("The deploy needs a key.")\nkey = widget secret {"name": "API_KEY", "publicKey": "{\\"kty\\":\\"RSA\\",\\"n\\":\\"AQAB\\",\\"e\\":\\"AQAB\\"}"}`;
    const posted = inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'w3', agent: 's1', title: 'The deploy key?', body });
    assert.match(posted.body ?? '', /SecretInput\("API_KEY", "\{/);
  });

  it('draws a placement inside a fenced block as the example it is', () => {
    const inbox = new Inbox(new MemoryStorage());
    const text = ['To ask for a secret, write this line in the body:', '', '```', secret, '```'].join('\n');
    assert.doesNotThrow(() => place(inbox, text));
  });
});

// A Windows client, or an agent whose JSON carries `\r\n`, ends each line with a carriage return. A line ending that
// way is still a placement, and a fenced example still an example.
describe('a placement whose line ends with a carriage return', () => {
  const secret = 'key = widget secret {"name": "API_KEY", "purpose": "the deploy"}';
  const place = (inbox: Inbox, text: string, extra: Record<string, unknown> = {}) => inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'w1', agent: 's1', title: 'The deploy key?', text, ...extra });

  it('is refused in the text, the title and a question', () => {
    const inbox = new Inbox(new MemoryStorage());
    assert.throws(() => place(inbox, `The deploy needs a key.\r\n\r\n${secret}\r\n`), /the text places the widget secret/);
    assert.throws(() => place(inbox, 'Pick one.\r\n', { title: `The key?\r\n${secret}\r\n` }), /the title places the widget secret/);
    assert.throws(() => place(inbox, 'Pick one.', { questions: [{ question: 'Which?', text: `One:\r\n${secret}`, options: [{ label: 'A' }, { label: 'B' }] }] }), /question 1's text places the widget secret/);
  });

  it('is still an example inside a fenced block', () => {
    const inbox = new Inbox(new MemoryStorage());
    assert.doesNotThrow(() => place(inbox, ['To ask for a secret, write this line in the body:', '', '```', secret, '```'].join('\r\n')));
  });

  it('is placed in the body, so the card asks for the secret', () => {
    const inbox = new Inbox(new MemoryStorage());
    const put = JSON.stringify({ name: 'API_KEY', publicKey: JSON.stringify({ kty: 'RSA', n: 'AQAB', e: 'AQAB' }) });
    const body = ['root = Card([intro, key])', 'intro = TextContent("The deploy needs a key.")', `key = widget secret ${put}`].join('\r\n');
    const card = inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'w5', agent: 's1', title: 'The deploy key?', body });
    assert.match(card.body ?? '', /SecretInput\("API_KEY", "\{/);
    assert.doesNotMatch(card.body ?? '', /widget secret/);
  });
});

// The refusal is about what an agent posts, as the diagram check is. The inbox's own system cards quote an agent's
// words, and a guidance proposal keeps the proposed text in the card's `text`, so a quoted placement line must post.
describe('a system card that quotes a placement line', () => {
  const secret = 'key = widget secret {"name": "API_KEY", "purpose": "the deploy"}';

  it('is taken as a guidance proposal, and refused on an agent card with the same text', () => {
    const inbox = new Inbox(new MemoryStorage());
    const proposal = `Place a widget in the body, never in the text:\n\n${secret}`;
    const card = inbox.proposeGuidance(proposal, 'State where a widget placement goes, so the next agent puts it in the body.');
    assert.equal(card.kind, 'system');
    assert.match(card.text ?? '', /widget secret/);
    const other = new Inbox(new MemoryStorage());
    assert.throws(() => other.postCard({ token: 'ta', role: 'agent' }, { id: 'w6', agent: 's1', title: 'The deploy key?', text: proposal }), /the text places the widget secret/);
  });
});
