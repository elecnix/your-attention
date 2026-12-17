// The card pane: each widget draws, Tab walks the fields in order, and the answer has the values the page sends for
// the same card and the same clicks. The expected values come from the page's own browser tests.
import { summarize } from '../../src/core/summary.ts';
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { describe as describeAnswer } from '../../web/answers.js';
import { buildQueue, type InboxState } from '../../web/queue.js';
import { editKey } from '../../src/tui/edit.ts';
import type { Card } from '../../src/core/types.ts';
import { newSealKeys, openSealed } from '../../src/core/sealed.ts';
import { loadParser } from '../../src/tui/body.ts';
import { plain, setup, theme } from './tui-pane.ts';
import { CardView, listedAgents, onlineAgents, type CardViewHost } from '../../src/tui/cardview.ts';
import type { KeyEvent } from '../../src/tui/input.ts';

function card(c: Partial<Card> & { id: string; title: string }): Card {
  return { agent: 'a1', kind: 'ask', priority: 'now', deliver: 'stream', version: 1, createdAt: 0, updatedAt: 0, replies: [], ...c };
}

before(async () => { await loadParser(); });

const FORMS = `root = Card([intro, tbl, pr12, mid, pr13])
intro = TextContent("Two pull requests wait. Decide each one where it is described.")
tbl = Table([Col("PR", ["#12", "#13"]), Col("Risk", ["low", "high"])])
pr12 = Form("pr12", none, [c1, c2])
none = Buttons([])
c1 = FormControl("Merge #12?", r1)
r1 = RadioGroup("merge12", [RadioItem("Merge it", "", "yes"), RadioItem("Wait", "", "no")])
c2 = FormControl("Checks for #12", k1)
k1 = CheckBoxGroup("checks12", [CheckBoxItem("Rerun CI", "", "ci"), CheckBoxItem("Ask a reviewer", "", "review")])
mid = TextContent("#13 changes the deploy script.")
pr13 = Form("pr13", none, [c3, flags, note])
c3 = FormControl("Merge #13?", s1)
s1 = Select("merge13", [SelectItem("yes", "Merge it"), SelectItem("no", "Wait")])
flags = SwitchGroup("flags13", [SwitchItem("Deploy after merge", "", "deploy")])
note = Input("ticket", "Ticket")`;

// The same shape as FORMS, with prose on both sides of every widget and a link and a diagram in the middle prose.
const SEQUENCE = [
  'root = Card([intro, risks, mid, pick, outro])',
  'intro = TextContent("The intro names [[linked]].")',
  'risks = Table([Col("Risk", ["Duplicate uploads"]), Col("Likelihood", ["low"])])',
  'mid = TextContent("The middle prose.\\n\\n```mermaid\\nflowchart LR\\n  A --> B\\n```")',
  'pick = Form("pick", none, [merge])',
  'none = Buttons([])',
  'merge = FormControl("Merge #12?", RadioGroup("merge12", [RadioItem("Merge it", "", "yes"), RadioItem("Wait", "", "no")]))',
  'outro = TextContent("The last prose, after the form.")',
].join('\n');

describe('the card pane of a card whose agent has no connection', () => {
  it('shows one notice, worded as the connection the inbox knows, and what an orphaned card does with the answer', () => {
    const c = card({ id: 'orph', title: 'Ship it?', text: 'A card.' });
    const { text } = setup(c, { states: { orph: 'orphaned' } });
    const drawn = text();
    assert.equal(drawn.match(/Not connected/g)?.length, 1, drawn);
    assert.match(drawn, /Not connected: no session is coming back for this card, so the answer\s+is kept for whichever session takes the card/);
    assert.doesNotMatch(drawn, /its agent is gone|Agent offline/);
  });

  it('draws a held answer as held for the next session, with the reason the inbox keeps it', () => {
    const c = card({ id: 'held', title: 'Ship it?', text: 'A card.' });
    const view = new CardView(c, { theme, address: () => '', act: () => {}, fileText: () => undefined, now: () => 600_000 });
    view.saved = { card: 'held', version: 1, values: {}, comment: 'Yes.', delivery: 'default', savedAt: 500_000, deliveredAt: null, readAt: null, forcedAt: null, previous: [], held: { at: 500_001, why: 'No session will take this answer: its session has not been connected for an hour, so the inbox keeps the answer for whichever session takes the card.' } };
    const s: InboxState = { cards: [summarize(c, undefined)], answers: {}, presence: {}, states: { held: 'answered' } };
    const drawn = plain(view.build(70, s, buildQueue(s, 'none')));
    assert.match(drawn, /Held for the next session/);
    assert.match(drawn, /No session will take this answer/);
    assert.doesNotMatch(drawn, /Not delivered yet/);
  });
});

describe("the inbox's own parts of a card pane", () => {
  const earlier = { version: 1, title: 'Ship it?', text: 'The old export fails.', at: 0 };
  const pushback = [{ id: 'p1', kind: 'returned' as const, by: 'triage', reason: 'The card states no goal.', version: 1, at: 1, feedback: { verdict: 'partly' as const, comment: 'It is in the title.', agent: 'a1', at: 2 } }];
  const withParts = (c: Partial<Card>) => card({ id: 'parts', title: 'Ship it?', text: 'Goal: an export by 6:00.', version: 2, history: [earlier], pushback, ...c });
  const attachments = [{ name: 'plan.md', type: 'text/plain', size: 4, url: 'data:text/plain;base64,cGxhbg==' }];
  const order = (drawn: string, ...words: string[]) => {
    const at = words.map((w) => drawn.indexOf(w));
    assert.ok(at.every((i) => i >= 0), `${words.filter((_, i) => at[i]! < 0).join(', ')} missing:\n${drawn}`);
    assert.deepEqual(at, [...at].sort((x, y) => x - y), `${words.join(' then ')}:\n${drawn}`);
  };

  it('draws them after the body an agent wrote, and before the answer form', () => {
    const body = 'root = Card([why])\nwhy = TextContent("The body explains the two ways.")';
    const { text } = setup(withParts({ body, attachments }));
    order(text(), 'Goal: an export', 'plan.md', 'The body explains', 'What changed in the last edit', 'Triage pushback (1), agent feedback on 1', 'Comment', 'Send answer');
  });

  it('draws them after the content of a card with options, and before its form', () => {
    const { text } = setup(withParts({ attachments, options: [{ id: 'a', label: 'Ship today' }] }));
    order(text(), 'Goal: an export', 'plan.md', 'What changed in the last edit', 'Triage pushback (1)', 'Ship today', 'Send answer');
  });

  it('opens each pushback with the reason and what the agent said', () => {
    const t = setup(withParts({}));
    assert.doesNotMatch(t.text(), /The card states no goal/);
    t.focus('meta:pushback');
    t.key('enter');
    order(t.text(), 'Triage pushback (1)', 'Version 1: triage sent it back', 'The card states no goal.', 'The agent partly agrees', 'It is in the title.', 'Send answer');
  });
});

describe('the card pane', () => {
  it('draws a closed card as closed while the state has no summary of it yet', () => {
    const c = card({ id: 'gone', title: 'Closed meanwhile', closed: { kind: 'resolved', outcome: 'Fixed upstream.', at: 1 } });
    const view = new CardView(c, { theme, address: () => '', act: () => {}, fileText: () => undefined, now: () => 600_000 });
    const s: InboxState = { cards: [], answers: {}, presence: {}, states: {} };
    const text = view.build(70, s, buildQueue(s, 'none')).lines.map((l) => l.spans.map((x) => x.text).join('')).join('\n');
    assert.match(text, /No longer waiting\] Fixed upstream\./);
  });

  it('draws a body with its text, table and fields in place, and sends what the page sends for the same picks', () => {
    const t = setup(card({ id: 'forms', title: 'Two pull requests', body: FORMS }));
    const screen = t.text();
    for (const words of ['Two pull requests wait.', 'PR', '#12', 'Merge #12?', '( ) Merge it', '[ ] Rerun CI', '[off] Deploy after merge', 'Ticket', '[ Send answer ]', '[ Skip for now ]']) assert.ok(screen.includes(words), `missing ${words}\n${screen}`);
    assert.ok(screen.indexOf('Merge #12?') < screen.indexOf('#13 changes the deploy script.'), 'the forms keep their places between the text');
    t.focus('field:pr12/merge12'); t.key('space');
    t.focus('field:pr12/checks12'); t.key('space');
    t.focus('field:pr13/flags13'); t.key('enter');
    t.focus('field:pr13/ticket'); t.type('T-7');
    t.focus('field:yaAnswer/comment'); t.type('Merge #12 first.');
    assert.deepEqual(t.view.answer(), { values: { merge12: 'yes', checks12: { ci: true, review: false }, flags13: { deploy: true }, ticket: 'T-7' }, comment: 'Merge #12 first.' });
    assert.ok(t.text().includes('(•) Merge it'));
  });

  it('draws a body as a sequence of prose and widgets, and reads a body link and diagram as the card text does', () => {
    const linked = card({ id: 'linked', title: 'Pick the database', text: 'SQLite or Postgres.' });
    const seq = card({ id: 'seq', title: 'Prose and widgets together', body: SEQUENCE });
    const drawn = setup(seq, { cards: [summarize(seq, undefined), summarize(linked, undefined)] }).text();
    const at = (needle: string) => { const i = drawn.indexOf(needle); assert.ok(i >= 0, `missing ${needle}\n${drawn}`); return i; };
    // The order is the one the body places: prose, a table, prose with a diagram, a form, prose.
    assert.ok(at('The intro names Pick the database.') < at('Duplicate uploads'), drawn);
    assert.ok(at('Duplicate uploads') < at('The middle prose.'), drawn);
    assert.ok(at('The middle prose.') < at('Merge #12?'), drawn);
    assert.ok(at('Merge #12?') < at('The last prose, after the form.'), drawn);
    assert.match(drawn, /A diagram, drawn on the page in the browser/);
  });

  it('joins a body comment field and the page comment box, the body first', () => {
    const t = setup(card({ id: 'own', title: 'Own comment field', body: 'root = Card([f])\nf = Form("f", b, [fc])\nfc = FormControl("Why?", TextArea("comment", "Say why", 2))\nb = Buttons([])' }));
    t.focus('field:f/comment'); t.type('Because of the outage.');
    t.focus('field:yaAnswer/comment'); t.type('Ship it after lunch.');
    assert.equal(t.view.answer().comment, 'Because of the outage.\nShip it after lunch.');
  });

  it('answers an options card with the option id, and questions by their labels', () => {
    const t = setup(card({ id: 'o', title: 'Pick', options: [{ id: 'o1', label: 'SQLite', description: 'One file' }, { id: 'o2', label: 'Postgres' }], questions: [{ question: 'Which test runner?', options: [{ label: 'node:test' }, { label: 'vitest' }] }] }));
    assert.ok(t.text().includes('One file'));
    t.focus('field:o:q0/q0'); t.key('down'); t.key('enter');
    t.focus('field:o/choice'); t.key('2');
    assert.deepEqual(t.view.answer().values, { q0: 'vitest', choice: 'o2' });
    // A click on an option picks it too.
    const target = t.view.stops().find((x) => x === 'field:o/choice')!;
    t.view.click(`${target}#0`, 0, 0);
    assert.deepEqual(t.view.answer().values['choice'], 'o1');
  });

  it('draws the card text, then each question as a section with its heading, text, options and comment field, and answers each one', () => {
    const t = setup(card({ id: 'qs', title: 'Release choices', text: 'This agent prepares the release.', questions: [
      { question: 'Which database?', text: 'One table of jobs.', options: [{ label: 'SQLite', recommended: true }, { label: 'Postgres' }] },
      { question: 'Which regions?', text: 'Each region adds a deploy step.', multiSelect: true, options: [{ label: 'us-east' }, { label: 'eu-west' }] },
      { question: 'What must the note say?' },
    ] }));
    const text = t.text();
    const order = ['This agent prepares the release.', 'Which database?', 'One table of jobs.', 'SQLite', 'Recommended', 'Postgres', 'Comment on this question',
      'Which regions?', 'Each region adds a deploy step.', 'us-east', 'eu-west', 'Comment on this question', 'What must the note say?', 'Your answer', 'Anything to add?'];
    let at = -1;
    for (const s of order) { const next = text.indexOf(s, at + 1); assert.ok(next > at, `${s} after position ${at} in:\n${text}`); at = next; }
    t.focus('field:qs:q0/q0'); t.key('down'); t.key('enter');
    t.focus('field:qs:q0/q0_comment'); t.type('We run it already.');
    t.focus('field:qs:q2/q2'); t.type('Say the API is unchanged.');
    assert.deepEqual(t.view.answer().values, { q0: 'Postgres', q0_comment: 'We run it already.', q2: 'Say the API is unchanged.' });
  });

  it('keeps OptionCards defaults and toggles multiple picks, as OpenUI stores them', () => {
    const t = setup(card({ id: 'oc', title: 'Cards', body: 'root = Card([f])\nf = Form("f", b, [fc])\nb = Buttons([])\nfc = FormControl("Pick", OptionCards("pick", "multiple", [OptionCard("a", "A", "first"), OptionCard("b", "B")], {}, ["a"]))' }));
    assert.deepEqual(t.view.answer().values, { pick: ['a'] });
    t.focus('field:f/pick'); t.key('down'); t.key('space');
    assert.deepEqual(t.view.answer().values, { pick: ['a', 'b'] });
  });

  it('walks the Tab stops in the order the card draws them, and stops at each end', () => {
    const t = setup(card({ id: 'forms', title: 'Two pull requests', body: FORMS }));
    const stops = t.view.stops();
    assert.deepEqual(stops.slice(0, 5), ['field:pr12/merge12', 'field:pr12/checks12', 'field:pr13/merge13', 'field:pr13/flags13', 'field:pr13/ticket']);
    assert.deepEqual(stops.slice(-5), ['button:Send answer', 'button:Skip for now', 'button:Forward', 'button:Hand over', 'button:Dismiss without telling the agent']);
    assert.equal(stops.at(-1), 'button:Dismiss without telling the agent');
    t.view.focus = undefined;
    assert.equal(t.view.move(1), true);
    assert.equal(t.view.focus, 'field:pr12/merge12');
    t.view.focus = stops.at(-1);
    assert.equal(t.view.move(1), false);
  });

  it('sends a button press to the client, and a primary button checks its form rules first', () => {
    const t = setup(card({ id: 'r', title: 'Rules', body: 'root = Card([f])\nf = Form("f", b, [fc])\nfc = FormControl("Ticket", Input("ticket", "T-1", "text", {required: true}))\nb = Buttons([Button("Go", @ToAssistant("send answer"), "primary"), Button("Open the pull request", @OpenUrl("https://example.com/pull/1"), "secondary")])' }));
    t.focus('button:Go'); t.key('enter');
    assert.equal(t.acts.length, 0);
    assert.match(t.text(), /Error: /);
    t.focus('field:f/ticket'); t.type('T-9');
    t.focus('button:Go'); t.key('enter');
    t.focus('button:Open the pull request'); t.key('enter');
    assert.deepEqual(t.acts, [{ kind: 'assistant', message: 'send answer' }, { kind: 'url', url: 'https://example.com/pull/1' }]);
  });

  it('edits text with the keys of a terminal text box', () => {
    const t = setup(card({ id: 'e', title: 'Edit', body: 'root = Card([f])\nf = Form("f", b, [fc])\nb = Buttons([])\nfc = FormControl("Note", TextArea("note", "", 3))' }));
    t.focus('field:f/note');
    t.type('hello world'); t.key('backspace', { ctrl: true }); t.type('there'); t.key('enter'); t.type('two'); t.key('home'); t.type('> ');
    assert.equal(t.view.answer().values['note'], 'hello there\n> two');
    t.view.paste('pasted\ttext');
    assert.equal(t.view.answer().values['note'], 'hello there\n> pasted  texttwo');
  });

  it('shows a clear line with the card address for a component the terminal cannot draw', () => {
    const t = setup(card({ id: 'chart', title: 'A chart', body: 'root = Card([c])\nc = BarChart(["a", "b"], [Series("x", [1, 2])])' }));
    assert.match(t.text().replace(/\s+/g, ' '), /This card has a BarChart that the terminal cannot show\. Open the card in the browser: http:\/\/127\.0\.0\.1:4815\/#card=chart/);
  });

  it('reveals the content of a CheckWithText and keeps a prefilled value it never sends untouched', () => {
    const body = 'root = Card([f])\nf = Form("f", b, [fc])\nb = Buttons([])\nfc = FormControl("Ask for a review", ask)\nask = CheckWithText("Ask the team", check, [msg])\ncheck = CheckBoxGroup("ask_review", [yes])\nyes = CheckBoxItem("", "", "yes")\nmsg = TextArea("message", "", 6, {}, "Fixes the build.")';
    const t = setup(card({ id: 'cwt', title: 'Review', body }));
    assert.doesNotMatch(t.text(), /Fixes the build/);
    t.focus('reveal:Ask the team'); t.key('enter');
    assert.match(t.text(), /Fixes the build/);
    t.focus('field:f/ask_review'); t.key('space');
    assert.deepEqual(t.view.answer().values, { ask_review: { yes: true } });
  });

  it('draws a secret field as dots, seals it before it sends, and leaves it out of a dismissal', async () => {
    const keys = await newSealKeys();
    const body = `root = Card([key])\nkey = Form("API_KEY", kb, [kf])\nkb = Buttons([])\nkf = FormControl("API_KEY", SecretInput("API_KEY", ${JSON.stringify(JSON.stringify(keys.publicKey))}))`;
    const secret = setup(card({ id: 's', title: 'Key', body, secrets: ['API_KEY'] }));
    assert.match(secret.text(), /API_KEY[\s\S]*\[ Send answer \]/);
    secret.focus('field:API_KEY/API_KEY'); secret.type('hunter2');
    assert.doesNotMatch(secret.text(), /hunter2/);
    assert.match(secret.text(), /•••••••/);
    const sent = await secret.view.sealedAnswer();
    assert.equal(await openSealed(keys.privateKey, sent.values['API_KEY'] as never), 'hunter2');
    assert.deepEqual(secret.view.draft().values, {});
  });

  it('draws a secret card an older inbox stored as a secret field named sealed, and seals it with the stored key', async () => {
    // An older inbox stored secret.publicKey as a JWK object, so the source encodes it to JSON text once.
    const keys = await newSealKeys();
    const legacy = setup(card({ id: 'old', title: 'Key', kind: 'secret', secret: { name: 'OLD_KEY', publicKey: keys.publicKey } }));
    assert.match(legacy.text(), /OLD_KEY[\s\S]*\[ Send answer \]/);
    legacy.focus('field:secret/sealed'); legacy.type('abc');
    assert.match(legacy.text(), /•••/);
    const sent = await legacy.view.sealedAnswer();
    assert.equal(await openSealed(keys.privateKey, sent.values['sealed'] as never), 'abc');
  });

  it('neither seals nor sends a value typed in a secret field that a revision dropped or renamed', async () => {
    const keys = await newSealKeys();
    const k = JSON.stringify(JSON.stringify(keys.publicKey));
    const field = (name: string) => `root = Card([key])\nkey = Form("f", kb, [kf])\nkb = Buttons([])\nkf = FormControl("${name}", SecretInput("${name}", ${k}))`;
    const t = setup(card({ id: 'rev', title: 'Key', body: field('TOKEN'), secrets: ['TOKEN'] }));
    t.focus('field:f/TOKEN'); t.type('typed-before-revision');
    t.view.card = card({ id: 'rev', title: 'Key', version: 2, body: field('TOKEN2'), secrets: ['TOKEN2'] });
    t.build();
    const sent = await t.view.sealedAnswer();
    assert.deepEqual(Object.keys(sent.values), []);
    assert.doesNotMatch(JSON.stringify(sent), /typed-before-revision/);
    assert.doesNotMatch(JSON.stringify(t.view.draft()), /typed-before-revision/);
  });

  it('describes a stored secret card answered without a value as declined', () => {
    const legacy = card({ id: 'old', title: 'Key', kind: 'secret', secret: { name: 'OLD_KEY', publicKey: { kty: 'RSA', n: 'x', e: 'AQAB' } } });
    assert.equal(describeAnswer(legacy, { values: {}, comment: '' } as never), 'OLD_KEY: Declined');
    assert.equal(describeAnswer(legacy, { values: { sealed: { alg: 'RSA-OAEP-256+A256GCM', key: 'k', iv: 'i', data: 'd' } }, comment: '' } as never), 'OLD_KEY: Sent sealed');
  });

  it('builds broadcast and HTML cards from forms of its own, and blocked cards from the page source', () => {
    const html = setup(card({ id: 'h', title: 'HTML', html: '<b>x</b>' }));
    assert.match(html.text(), /brings its own HTML[\s\S]*#card=h[\s\S]*\[ Send answer \]/);
    const blocked = setup(card({ id: 'b', title: 'Blocked', kind: 'blocked', screen: 'Allow?\n1. Yes\n2. No', options: [{ id: '1', label: 'Yes' }, { id: '2', label: 'No' }] }));
    assert.match(blocked.text(), /Allow\?[\s\S]*\[ Press it in the session \][\s\S]*\[ Open session \]/);
  });
});

describe('a guidance card', () => {
  const current = 'Lead with the goal.\nGive two options.\nEnd with a recommendation.';
  const proposal = card({
    id: 'g', title: 'Send new card guidance to agents?', agent: 'system', kind: 'system', deliver: 'none',
    broadcast: { text: 'Lead with the goal.\nGive three options.\nEnd with a recommendation.\nAttach a screenshot.', message: 'Three cards in a row shipped without a screenshot.', from: 's1', base: { version: 1, text: current } },
  });
  it('draws the proposing agent\'s message above the diff', () => {
    const { text } = draw();
    const t = text();
    assert.match(t, /Three cards in a row shipped without a screenshot\./);
    assert.ok(t.indexOf('Three cards in a row') < t.indexOf('Give three options'), t);
  });

  const draw = (c: Card = proposal, presence: InboxState['presence'] = {}) => {
    const host: CardViewHost = { theme, address: (id) => `http://127.0.0.1:4815/#card=${id}`, act: () => {}, fileText: () => undefined, now: () => 600_000 };
    const s: InboxState = { cards: [summarize(c, undefined)], answers: {}, presence, states: { g: 'open' }, levels: [{ id: 'now', label: 'Decide now', definition: '', color: '#e5484d' }], guidance: { text: current, version: 1, at: 0 } };
    const view = new CardView(c, host);
    const text = () => plain(view.build(70, s, buildQueue(s, 'none')));
    return { view, text, s };
  };

  it('shows the proposal as a diff against the current guidance, with the unchanged lines collapsed', () => {
    const { view, text } = draw();
    const shown = text();
    assert.match(shown, /− Give two options\./);
    assert.match(shown, /\+ Give three options\./);
    assert.match(shown, /\+ Attach a screenshot\./);
    assert.doesNotMatch(shown, /Lead with the goal/);
    const stop = view.stops().find((x) => x === 'meta:guidance-full');
    assert.ok(stop, `no stop for the full text in ${view.stops().join(', ')}`);
    view.focus = stop;
    text();
    view.key({ type: 'key', name: 'enter', ctrl: false, alt: false, shift: false });
    assert.match(text(), /Lead with the goal/);
  });

  it('says when the proposal matches the current guidance', () => {
    const { text } = draw(card({ ...proposal, broadcast: { ...proposal.broadcast!, text: current } }));
    assert.match(text(), /The proposal matches the current guidance\./);
  });

  it('draws no diff for a stale edit proposal, so it never also says the proposal matches', () => {
    const edits = [{ old: 'Give four options.', new: 'Give five options.' }];
    const { text } = draw(card({ ...proposal, broadcast: { edits, text: current, base: { version: 1, text: current }, stale: 'edit 1: the old text occurs 0 times in guidance version 1, and it must occur once', from: 's1' } }));
    const shown = text();
    assert.match(shown, /this proposal no longer applies/);
    assert.doesNotMatch(shown, /matches the current guidance/);
  });

  it('draws no diff for an edit proposal derived from an older version than the state holds', () => {
    const edits = [{ old: 'Give two options.', new: 'Give three options.' }];
    const { text } = draw(card({ ...proposal, broadcast: { edits, text: 'Old.\nGive three options.', base: { version: 0, text: 'Old.\nGive two options.' }, from: 's1' } }));
    const shown = text();
    assert.match(shown, /the guidance changed to version 1\s+since\s+this\s+copy/);
    assert.doesNotMatch(shown, /− /);
  });

  const release = card({
    ...proposal,
    broadcast: { message: 'A new release changes the default guidance.', from: 'release', against: 1, release: [
      { version: 11, reason: 'Reason eleven.', edits: [{ old: 'Give two options.', new: 'Give two options.\nName the files.' }] },
      { version: 12, reason: 'Reason twelve.', edits: [{ old: 'Use a table.', new: 'Use a small table.', state: 'missing' }] },
    ] },
  });

  it('lists each changed passage of a release by version, and nothing else of the guidance', () => {
    const shown = draw(release).text();
    for (const part of [/Version 11/, /Reason eleven\./, /Name the files\./, /Version 12/, /Reason twelve\./, /Use a small table\./, /add it by hand/]) assert.match(shown, part);
    assert.doesNotMatch(shown, /Lead with the goal|End with a recommendation|unchanged line/);
    assert.ok(shown.indexOf('Version 11') < shown.indexOf('Version 12'), shown);
  });

  it('says the passages of a release are checked again when the copy is behind, and speaks of no diff', () => {
    const shown = draw(card({ ...release, broadcast: { ...release.broadcast!, against: 0 } })).text().replace(/\s+/g, ' ');
    assert.match(shown, /changed to version 1 since this copy of the card\. The passages are checked again/);
    assert.match(shown, /Name the files\./);
    assert.doesNotMatch(shown, /diff|add it by hand/);
  });

  it('lists only the agents online now, all ticked, with the count and the line about offline agents', () => {
    const presence: InboxState['presence'] = Object.fromEntries([
      ...Array.from({ length: 25 }, (_, i) => [`gone-${i}`, { agent: `gone-${i}`, online: false, lastSeen: 0 }]),
      ['s1', { agent: 's1', online: true, lastSeen: 0 }], ['s2', { agent: 's2', online: true, lastSeen: 0 }],
    ]);
    const { text, s } = draw(proposal, presence);
    const shown = text();
    assert.match(shown, /Send to 2 online agents/);
    assert.match(shown, /Offline\s+agents\s+aren't\s+listed,\s+unless\s+you\s+unticked\s+one\./);
    assert.match(shown, /Wake idle sessions to send this now/);
    assert.doesNotMatch(shown, /gone-/);
    assert.deepEqual(onlineAgents(s), ['s1', 's2'], 'the answer goes to these, less any the person unticks');
  });

  it('keeps an agent the person unticked in the list after it goes offline, marked offline', () => {
    const presence: InboxState['presence'] = {
      s1: { agent: 's1', online: true, lastSeen: 0 }, s2: { agent: 's2', online: false, lastSeen: 0 }, s3: { agent: 's3', online: false, lastSeen: 0 },
    };
    const { view, text, s } = draw(proposal, presence);
    assert.doesNotMatch(text(), /s2|s3/, 'an offline agent nobody unticked is not listed');
    view.store.set('broadcast', 'agents', { s1: true, s2: false });
    assert.deepEqual(listedAgents(s, { s1: true, s2: false }), ['s1', 's2']);
    assert.match(text(), /s2 \(offline\)/);
    assert.doesNotMatch(text(), /s3/);
  });

  it('labels each agent with its session name and its handle, as the page does', () => {
    const presence: InboxState['presence'] = {
      s1: { agent: 's1', online: true, lastSeen: 0, origin: { name: 'First Mate', handle: 'cc-rustic-lark-57' } },
      s2: { agent: 's2', online: true, lastSeen: 0, origin: { name: 'ripe-snake-11: the task', handle: 'ripe-snake-11' } },
    };
    const shown = draw(proposal, presence).text();
    assert.match(shown, /First Mate \(cc-rustic-lark-57\)/);
    assert.match(shown, /ripe-snake-11: the task/);
    assert.doesNotMatch(shown, /ripe-snake-11: the task \(/);
  });

  it('keeps a re-ticked offline agent listed and ticked at the next draw', () => {
    const presence: InboxState['presence'] = { s1: { agent: 's1', online: true, lastSeen: 0 }, s2: { agent: 's2', online: false, lastSeen: 0 } };
    const { view, text, s } = draw(proposal, presence);
    view.store.set('broadcast', 'agents', { s1: true, s2: false });
    text();
    view.store.set('broadcast', 'agents', { s1: true, s2: true });
    assert.match(text(), /s2 \(offline\)/, 's2 is still listed after it is ticked again');
    assert.deepEqual(listedAgents(s, { s1: true, s2: true }, view.unticked), ['s1', 's2']);
  });

  it('has a comment field, Skip for now, and sends the comment with the answer', () => {
    const { view, text } = draw();
    assert.match(text(), /Comment[\s\S]*\[ Approve and send \][\s\S]*\[ Reject \][\s\S]*\[ Skip for now \]/);
    assert.ok(view.stops().some((x) => x.startsWith('field:broadcast/comment')), `no comment field in ${view.stops().join(', ')}`);
  });
});

describe('focus on a card that has not drawn yet', () => {
  it('puts the focus on the first field, or the last stop, at the first draw', () => {
    const c = card({ id: 'fresh', title: 'Fresh', options: [{ id: 'y', label: 'Yes' }] });
    const first = new CardView(c, { theme, address: () => '', act: () => {}, fileText: () => undefined, now: () => 0 });
    first.focusFirstField();
    const s: InboxState = { cards: [summarize(c, undefined)], answers: {}, presence: {}, states: { fresh: 'open' }, levels: [{ id: 'now', label: 'Decide now', definition: '', color: '#e5484d' }] };
    first.build(70, s, buildQueue(s, 'none'));
    assert.equal(first.focus, first.stops().find((x) => x.startsWith('field:')));
    const last = new CardView(c, { theme, address: () => '', act: () => {}, fileText: () => undefined, now: () => 0 });
    last.focusLastStop();
    last.build(70, s, buildQueue(s, 'none'));
    assert.equal(last.focus, last.stops().at(-1));
  });
});

describe('Markdown in the card pane', () => {
  it('keeps the spaces of code, draws lists, quotes and tables, and links a session link', () => {
    const t = setup(card({ id: 'md', title: 'Markdown', text: '# Plan\n\n```\n  indented\n```\n\n- one\n- two **bold**\n\n> quoted\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nOpen [the session](https://herdr.invalid/v1/tab/w1:t2) or `code`.' }));
    const text = t.text();
    assert.match(text, /│   indented/);
    assert.match(text, /• one\n• two bold/);
    assert.match(text, /│ quoted/);
    assert.match(text, /A │ B\n─+┼─+\n1 │ 2/);
    assert.match(text, /Open ❯ the session or `code`\./);
    assert.ok(t.view.stops().includes('session:https://herdr.invalid/v1/tab/w1:t2'));
  });

  it('shows a file link as its path, which the terminal can open itself, with no Tab stop', () => {
    const t = setup(card({ id: 'fl', title: 'Files', origin: { host: 'laptop' }, localFiles: true, text: 'Read [the report](file:///tmp/My%20Report.html) and file:///tmp/notes.txt.' }));
    assert.match(t.text(), /Read `\/tmp\/My Report\.html` and `\/tmp\/notes\.txt`\./);
    assert.deepEqual(t.view.stops().filter((x) => x.startsWith('url:')), []);
  });

  it('keeps a leading blank line on Ctrl+U and Home at the start of a field, and word jumps stop between graphemes', () => {
    const k = (name: string, mods: Partial<KeyEvent> = {}): KeyEvent => ({ type: 'key', name, ctrl: false, alt: false, shift: false, ...mods });
    assert.deepEqual(editKey({ value: '\nabc', cursor: 0 }, k('u', { ctrl: true }), { multiline: true, width: 20 }), { value: '\nabc', cursor: 0 });
    assert.deepEqual(editKey({ value: '\nabc', cursor: 0 }, k('home'), { multiline: true, width: 20 }), { value: '\nabc', cursor: 0 });
    const v = 'a \u0301b';
    const left = editKey({ value: v, cursor: v.length }, k('left', { ctrl: true }), { multiline: false, width: 20 })!;
    assert.equal(left.cursor, 1);
  });

  it('describes an OptionCards answer with the labels of the picks, as the page summary shows them', () => {
    const c = card({ id: 'q', title: 'Q', questions: [{ question: 'Runner?', options: [{ label: 'node:test' }] }], body: 'root = Card([f])\nf = Form("f", b, [fc])\nb = Buttons([])\nfc = FormControl("Pick", OptionCards("pick", "single", [OptionCard("a", "Alpha")]))' });
    assert.equal(describeAnswer(c, { card: 'q', version: 1, values: { pick: 'a' }, comment: '', delivery: 'default', savedAt: 1, deliveredAt: null, readAt: null, forcedAt: null, previous: [] }), 'Pick: Alpha');
  });

  it('shows a Mermaid diagram as its source, in text and in a body, and says the page draws it', () => {
    const t = setup(card({ id: 'mm', title: 'Flow', text: '```mermaid\ngraph TD\n  A-->B\n```', body: 'root = Card([d])\nd = Mermaid("sequenceDiagram\\n  A->>B: hi")' }));
    const text = t.text();
    assert.match(text, /A diagram, drawn on the page in the browser\. Its source:\n│ graph TD\n│   A-->B/);
    assert.match(text, /Its source:\n│ sequenceDiagram\n│   A->>B: hi/);
  });

  it('shows an Image as its alt text and the name of the attachment it draws, and an address as a link', () => {
    const t = setup(card({ id: 'im', title: 'Scan', attachments: [{ name: 'repo-qr.png', type: 'image/png', id: 'f1' }], body: 'root = Card([qr, web])\nqr = Image("QR code for the repository", "repo-qr.png", 240)\nweb = Image("A chart", "https://example.com/chart.png")' }));
    const text = t.text();
    assert.match(text, /\[image\] QR code for the repository \(repo-qr\.png\)/);
    assert.match(text, /\[image\] A chart/);
    assert.doesNotMatch(text, /\(https:\/\/example\.com/, 'an address is a link, not a name');
  });

  it('drops a pick for a question a revision removed, and stores no day the calendar lacks', () => {
    const t = setup(card({ id: 'rev', title: 'Rev', questions: [{ question: 'One?', options: [{ label: 'a' }] }], body: 'root = Card([f])\nf = Form("f", b, [fc])\nb = Buttons([])\nfc = FormControl("When?", DatePicker("when"))' }));
    t.view.store.set('f', 'q1', 'gone');
    t.focus('field:f/when'); t.type('2025-02-30');
    assert.deepEqual(t.view.answer().values, {});
    t.key('backspace'); t.key('backspace'); t.type('28');
    assert.equal(t.view.answer().values['when'], new Date(2025, 1, 28).toISOString());
  });

  it('stores a year under 100 as that year', () => {
    const t = setup(card({ id: 'yr', title: 'Year', body: 'root = Card([f])\nf = Form("f", b, [fc])\nb = Buttons([])\nfc = FormControl("When?", DatePicker("when"))' }));
    t.focus('field:f/when'); t.type('0042-06-15');
    const d = new Date(String(t.view.answer().values['when']));
    assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate()], [42, 5, 15]);
  });

  it('draws the fallback the inbox sends for a body that does not draw whole, with the page warning', () => {
    const t = setup(card({ id: 'fb', title: 'Broken', body: 'root = Card([a, b])\na = TextContent("ok")\nb = Nope(', bodyFallback: { body: 'root = Card([a, src])\na = TextContent("ok")\nsrc = CodeBlock("text", "b = Nope(")', faults: ['b'] } }));
    const text = t.text();
    assert.match(text, /Warning: part of this card did not draw/);
    assert.match(text, /│ b = Nope\(/);
  });
});

describe('a reply an agent sent before linked follow-ups, in the terminal client', () => {
  const stored = () => card({ id: 'rmd', title: 'Replied', replies: [{ at: 1, seenAt: null, text: '**Deployed.** See [the run](https://example.com/run).\n\n- one\n- two' }] });

  it('draws it on the card with its Markdown, as the card text does', () => {
    const { text } = setup(stored());
    const t = text();
    assert.match(t, /Agent reply/);
    assert.match(t, /Deployed\. See the run/);
    assert.doesNotMatch(t, /\*\*Deployed/);
    assert.doesNotMatch(t, /\]\(https/);
    assert.match(t, /• one|- one/);
  });

  it('draws no reply on a card without replies', () => {
    const { text } = setup(card({ id: 'none', title: 'Plain' }));
    assert.doesNotMatch(text(), /Agent reply/);
  });
});

describe('the recommended option in the card pane', () => {
  it('tags the option the recommendation names and shows the recommendation inside it, not above the options', () => {
    const t = setup(card({ id: 'ri', title: 'Give PR CI a Datadog key?', recommendation: 'Go ahead. A **read-only** key exposes nothing.',
      options: [{ id: 'g', label: 'Go ahead', description: 'This agent adds the key.' }, { id: 'n', label: 'No Datadog key in PR CI' }] })).text();
    assert.doesNotMatch(t, /^.*Recommendation$/m);
    const lines = t.split('\n');
    const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
    assert.ok(at(/Go ahead$/) < at(/This agent adds the key/), t);
    assert.ok(at(/This agent adds the key/) < at(/Recommended/), t);
    assert.ok(at(/Recommended/) < at(/key exposes nothing/), t);
    assert.ok(at(/key exposes nothing/) < at(/No Datadog key in PR CI/), t);
    assert.equal(lines.filter((l) => /Recommended/.test(l)).length, 1);
    // The option says "Go ahead" once: the recommendation inside it drops the label and starts with a capital.
    assert.equal(lines.filter((l) => /Go ahead/.test(l)).length, 1, t);
    assert.match(t, /A read-only key exposes nothing/);
  });

  it('tags a marked option, and keeps a recommendation that names no option in its own block', () => {
    const marked = setup(card({ id: 'rm', title: 'Merge?', options: [{ id: 'm', label: 'Merge', recommended: true }, { id: 'w', label: 'Wait' }] })).text();
    assert.ok(marked.split('\n').findIndex((l) => /Recommended/.test(l)) > marked.split('\n').findIndex((l) => /Merge$/.test(l)), marked);
    const none = setup(card({ id: 'rn', title: 'Store?', recommendation: 'SQLite, one file.', options: [{ id: 's', label: 'Use SQLite' }, { id: 'p', label: 'Use Postgres' }] })).text();
    assert.match(none, /Recommendation/);
    assert.doesNotMatch(none, /Recommended/);
  });
});
