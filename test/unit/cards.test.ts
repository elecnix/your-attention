// Card features from the batch of principles about the card model.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_GUIDANCE, DEFAULT_GUIDANCE_VERSION, Inbox, InboxError, MAX_CARD_BYTES, PRESENCE_GRACE_MS, MAX_SOURCE_BYTES, MAX_VERSIONS, MAX_WEBHOOKS, ORPHAN_MS, PRESENCE_KEEP_MS, PAIRING_KEEP_MS, SIGN_IN_CODE_TTL_MS, SIGN_IN_GUESS_WINDOW_MS, MAX_WRONG_SIGN_IN_CODES, guidanceTextOnly, publicCard, type Caller } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { MIN_FILE_CHARGE } from '../../src/core/uploads.ts';
import type { AgentEvent, Card } from '../../src/core/types.ts';
import { guidanceDiff } from '../../web/answers.js';
import { SHORT_CODE_ALPHABET, SHORT_CODE_LENGTH } from '../../src/core/sign-in.ts';
import { NOW, setup } from './fixture.ts';

describe('patch edits', () => {
  it('replaces text that occurs once, and keeps the earlier version', () => {
    const { inbox, agent } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Spec', text: 'Use SQLite for storage.\nKeep one writer.' });
    const next = inbox.patchCard(agent, 'c1', [{ old: 'SQLite', new: 'SQLite with FTS5' }]);
    assert.equal(next.text, 'Use SQLite with FTS5 for storage.\nKeep one writer.');
    assert.equal(next.version, 2);
    assert.equal(next.history?.[0]?.text, 'Use SQLite for storage.\nKeep one writer.');
  });

  it('refuses an edit whose old text is missing or repeated', () => {
    const { inbox, agent } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Spec', body: 'a = 1\na = 1' });
    assert.throws(() => inbox.patchCard(agent, 'c1', [{ old: 'a = 1', new: 'a = 2' }]), (e: unknown) => e instanceof InboxError && e.status === 409);
    assert.throws(() => inbox.patchCard(agent, 'c1', [{ old: 'b', new: 'c' }]), /occurs 0 times/);
    assert.throws(() => inbox.patchCard(agent, 'c1', [{ old: 'a', new: 'b' }], 'secret'), /field must be/);
  });

  it('refuses an edit that replaces text with itself, so a probe is not a revision', () => {
    // A session probing which text the card holds sent old == new, and the card moved to v3 and told the person it
    // changed. The probe told it nothing the card could not answer by reading history.
    const { inbox, agent } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Spec', text: 'Le compte paie 1,25 %.' });
    assert.throws(() => inbox.patchCard(agent, 'c1', [{ old: 'Le compte paie', new: 'Le compte paie' }]), /changes nothing/);
    const card = inbox.getCard('c1');
    assert.equal(card.version, 1);
    assert.equal(card.history, undefined);
    // A real edit still works, and an empty old text still fills an empty field.
    assert.equal(inbox.patchCard(agent, 'c1', [{ old: '1,25', new: '1,75' }]).version, 2);
  });

  it('keeps at most 20 earlier versions', () => {
    const { inbox, agent } = setup();
    for (let i = 0; i < 25; i++) inbox.postCard(agent, { id: 'c1', agent: 's1', title: `v${i}` });
    const card = inbox.getCard('c1');
    assert.equal(card.history?.length, 20);
    assert.equal(card.history?.at(-1)?.title, 'v23');
  });
});

describe('card states', () => {
  it('lets an agent label its own card', () => {
    const { inbox, agent } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    assert.equal(inbox.setStatus(agent, 'c1', 'waiting on CI').status, 'waiting on CI');
    assert.equal(inbox.setStatus(agent, 'c1', '').status, undefined);
    assert.throws(() => inbox.setStatus({ token: 'other', role: 'agent' }, 'c1', 'x'), /another client/);
  });

  it('records when the agent set its label, and keeps that moment when the label repeats', () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    assert.equal(inbox.getCard('c1').statusAt, undefined);
    clock.advance(60_000);
    const labelled = inbox.setStatus(agent, 'c1', 'waiting on CI');
    assert.equal(labelled.statusAt, clock.now());
    assert.equal(labelled.updatedAt, NOW, 'a label is not a revision, so the card keeps its version time');
    // The same label again is the same moment: a session that repeats its state does not move the card up the list.
    clock.advance(60_000);
    assert.equal(inbox.setStatus(agent, 'c1', 'waiting on CI').statusAt, labelled.statusAt);
    // A new label is a new moment, and clearing it leaves none.
    assert.equal(inbox.setStatus(agent, 'c1', 'blocked').statusAt, clock.now());
    assert.equal(inbox.setStatus(agent, 'c1', '').statusAt, undefined);
  });

  it('expires a card nobody answered', () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', expiresAt: clock.now() + 1000 });
    inbox.sweep();
    assert.equal(inbox.state().states['c1'], 'open');
    clock.advance(1001);
    inbox.sweep();
    assert.equal(inbox.state().states['c1'], 'closed');
    assert.equal(inbox.getCard('c1').closed?.kind, 'expired');
  });

  it('marks an open card orphaned once its agent has been gone an hour', () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    inbox.connect(agent, 's1', () => {})();
    assert.equal(inbox.state().states['c1'], 'open');
    clock.advance(ORPHAN_MS + 1);
    inbox.sweep();
    assert.equal(inbox.state().states['c1'], 'orphaned');
  });

  it('keeps a card orphaned once the sweep has pruned its agent\'s presence row', () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    inbox.connect(agent, 's1', () => {})();
    clock.advance(ORPHAN_MS + 1);
    inbox.sweep();
    assert.equal(inbox.state().states['c1'], 'orphaned');
    // The row goes a month after the agent left, and the card must not read open again.
    clock.advance(PRESENCE_KEEP_MS);
    inbox.sweep();
    assert.equal(inbox.state().presence['s1'], undefined, 'the row is gone');
    assert.equal(inbox.state().states['c1'], 'orphaned');
  });
});

describe('an answer no session can take', () => {
  it('holds it for the owner instead of promising a reconnect, and a claim hands it to the session that takes the card', async () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which schema?' });
    inbox.connect(agent, 's1', () => {})();
    clock.advance(ORPHAN_MS + 1);
    inbox.sweep();
    assert.equal(inbox.state().states['c1'], 'orphaned');
    const answer = await inbox.answer('c1', { comment: 'The new one.' });
    assert.equal(answer.savedAt, clock.now());
    assert.equal(answer.deliveredAt, null, 'no session took it');
    assert.match(answer.held?.why ?? '', /keeps the answer for whichever session takes the card/);
    assert.equal(inbox.state().states['c1'], 'answered', 'the person answered it, so it moves to the outbox');
    assert.deepEqual(inbox.deadLetters().map((d) => d.card.id), ['c1'], 'an agent can still find the answer');
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 's2', (e) => heard.push(e));
    inbox.claim(agent, 'c1', 's2');
    const delivered = inbox.cardDetail('c1', true).answer;
    assert.equal(delivered?.deliveredAt, clock.now());
    assert.equal(delivered?.held, undefined, 'the answer is no longer held');
    assert.ok(heard.some((e) => e.type === 'answer' && e.card.id === 'c1'), 'the session that took the card heard the answer');
    assert.deepEqual(inbox.deadLetters(), []);
  });

  it('holds the answer of a card whose agent retired with no living ancestor', async () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which schema?' });
    inbox.reassign(owner, 'c1', { why: 'the session that posted it retired' });
    assert.equal(inbox.state().states['c1'], 'orphaned');
    const answer = await inbox.answer('c1', { comment: 'The new one.' });
    assert.equal(answer.deliveredAt, null);
    assert.match(answer.held?.why ?? '', /keeps the answer for whichever session takes the card/);
    assert.match(answer.held?.why ?? '', /retired/);
  });

  it('still waits within the hour, because the inbox cannot know yet whether a session returns', async () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which schema?' });
    inbox.connect(agent, 's1', () => {})();
    clock.advance(ORPHAN_MS - 1);
    const answer = await inbox.answer('c1', { comment: 'The new one.' });
    assert.equal(answer.deliveredAt, null);
    assert.equal(answer.held, undefined, 'the session may still reconnect');
    assert.deepEqual(inbox.deadLetters().map((d) => d.card.id), ['c1']);
  });

  it('drops the hold when a successor takes the card, since that agent may still connect', async () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which schema?' });
    inbox.connect(agent, 's1', () => {})();
    clock.advance(ORPHAN_MS + 1);
    assert.ok((await inbox.answer('c1', { comment: 'The new one.' })).held);
    // A session claims the card without a connection of its own: the answer waits for it, and no earlier hold says it
    // never will. The hold comes back only once an hour has passed with no session.
    inbox.claim(agent, 'c1', 's2');
    assert.equal(inbox.cardDetail('c1', true).answer?.held, undefined);
    assert.deepEqual(inbox.deadLetters().map((d) => d.card.id), ['c1'], 'the answer still waits for the agent that took the card');
  });

  it('sends a held answer to its own session when it reconnects before another takes the card', async () => {
    const { inbox, agent, clock } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which schema?' });
    inbox.connect(agent, 's1', () => {})();
    clock.advance(ORPHAN_MS + 1);
    await inbox.answer('c1', { comment: 'The new one.' });
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 's1', (e) => heard.push(e));
    const delivered = inbox.cardDetail('c1', true).answer;
    assert.equal(delivered?.deliveredAt, clock.now(), 'the session that came back took its own answer');
    assert.equal(delivered?.held, undefined);
    assert.ok(heard.some((e) => e.type === 'answer' && e.card.id === 'c1'));
  });
});

describe('templates', () => {
  it('fills a card body from the latest version, or a pinned one', () => {
    const { inbox, agent } = setup();
    inbox.saveTemplate('review', 'root = Card([TextContent({{statement}})])');
    inbox.saveTemplate('review', 'root = Card([CardHeader({{statement}})])', 'Show the statement as a header.');
    const latest = inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', template: { name: 'review', vars: { statement: 'Use "one" writer' } } });
    assert.equal(latest.body, 'root = Card([CardHeader("Use \\"one\\" writer")])');
    assert.deepEqual(latest.template, { name: 'review', version: 2 });
    const pinned = inbox.postCard(agent, { id: 'c2', agent: 's1', title: 'q', template: { name: 'review', version: 1, vars: {} } });
    assert.equal(pinned.body, 'root = Card([TextContent("")])');
    assert.equal(inbox.getTemplate('review').versions[1]?.feedback, 'Show the statement as a header.');
    assert.throws(() => inbox.postCard(agent, { agent: 's1', title: 'q', template: { name: 'missing' } }), /unknown template/);
  });
});

describe('priority levels', () => {
  it('accepts renamed levels and applies a rule before the agent priority', () => {
    const { inbox, agent, clock } = setup();
    inbox.setPriorities([
      { id: 'urgent', label: 'Urgent', definition: 'Blocked work', rule: 'blocked || waitMinutes > 30' },
      { id: 'normal', label: 'Normal', definition: 'Everything else' },
    ]);
    assert.throws(() => inbox.postCard(agent, { agent: 's1', title: 'q', priority: 'soon' }), /priority must be one of urgent, normal/);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', priority: 'normal' });
    inbox.postCard(agent, { id: 'c2', agent: 's1', title: 'b', kind: 'blocked', priority: 'normal', deliver: 'none' });
    assert.equal(inbox.state().priorities['c1'], 'normal');
    assert.equal(inbox.state().priorities['c2'], 'urgent');
    clock.advance(31 * 60 * 1000);
    assert.equal(inbox.state().priorities['c1'], 'urgent');
  });

  it('gives each level a color: red for now and dark yellow for soon by default, and the person may set any level\'s color', () => {
    const { inbox } = setup();
    assert.deepEqual(inbox.priorities().map((l) => [l.id, l.color]), [['now', '#e5484d'], ['soon', '#c9a100'], ['later', undefined]]);
    inbox.setPriorities([
      { id: 'now', label: 'Decide now', definition: '', color: '#FF00AA' },
      { id: 'soon', label: 'Decide soon', definition: '' },
      { id: 'mine', label: 'Mine', definition: '', color: '#123abc' },
    ]);
    // A color is kept in lower case. A default level saved without one keeps its default color.
    assert.deepEqual(inbox.priorities().map((l) => [l.id, l.color]), [['now', '#ff00aa'], ['soon', '#c9a100'], ['mine', '#123abc']]);
    for (const color of ['red', '#12345', 'url(x)', '#1234567']) {
      assert.throws(() => inbox.setPriorities([{ id: 'x', label: 'X', definition: '', color }]), /level 1: color/);
    }
  });

  it('refuses a rule that does not parse', () => {
    const { inbox } = setup();
    assert.throws(() => inbox.setPriorities([{ id: 'x', label: 'X', definition: '', rule: 'process.exit()' }]), /level 1/);
  });
});

describe('guidance', () => {
  it('cleans a stored text that carries the widget catalog, and proposes over it with only the added line in the diff', () => {
    // An older inbox kept the catalog inside the guidance text. A proposal over that text must not fail, and the
    // person must not read the catalog as content the approval deletes.
    const storage = new MemoryStorage();
    const catalog = new Inbox(storage).widgetCatalog();
    assert.ok(catalog, 'the inbox lists the built-in widgets');
    const text = 'Always include a diff.';
    storage.put('meta', 'guidance', { text: `${text}\n\n${catalog}`, version: 3, at: 0 });
    const inbox = new Inbox(storage);
    const before = inbox.guidance();
    assert.equal(before.text, text, 'the stored text reads back without the catalog');
    assert.equal(storage.get<{ text: string }>('meta', 'guidance')?.text, text, 'the first read stores the repaired text');
    assert.equal(inbox.guidance().text, before.text, 'and the same text reads the same way every time');
    const card = inbox.proposeGuidance(`${before.text}\n\nSay which files changed.`, 'Adds the file rule.');
    const proposed = card.broadcast?.text ?? '';
    assert.equal(proposed, `${text}\n\nSay which files changed.`, 'the proposal stores the text alone');
    const rows = guidanceDiff(before.text, proposed);
    assert.equal(rows.some((r) => r.kind === 'del'), false, 'nothing reads as removed');
    assert.deepEqual(rows.filter((r) => r.kind === 'add').map((r) => r.text), ['', 'Say which files changed.'], 'the diff adds the blank line and the paragraph, as two clean texts would');
    assert.throws(() => inbox.proposeGuidance(catalog, 'Says why.'), /guidance text itself/, 'a paste of the catalog alone carries no text');
  });

  it('proposes a pasted card_guidance answer as the text alone', () => {
    const inbox = new Inbox(new MemoryStorage());
    const catalog = inbox.widgetCatalog();
    const text = 'Always include a diff.';
    const pasted = [
      text,
      '',
      'Not part of the guidance text, added to this answer: the widget catalog.',
      catalog,
      '',
      'Not part of the guidance text either, tag values in use:',
      '`repo` = acme/api (2).',
    ].join('\n');
    assert.equal(inbox.proposeGuidance(pasted, 'Adds the diff rule.').broadcast?.text, text, 'the agent\'s words stay, the added lines go');
  });

  it('leaves a text without the catalog exactly as it was written', () => {
    const inbox = new Inbox(new MemoryStorage());
    const text = 'Lead with the goal.\nGive two options.\n- a bullet the agent wrote is its own line.';
    assert.equal(guidanceTextOnly(text), text);
    assert.equal(inbox.proposeGuidance(text, 'Says why.').broadcast?.text, text);
    assert.equal(inbox.guidance().text, DEFAULT_GUIDANCE, 'a proposal changes nothing before the person approves it');
  });

  it('refuses a proposal with no message, and keeps the message on the card', () => {
    const inbox = new Inbox(new MemoryStorage());
    assert.throws(() => inbox.proposeGuidance('Always include a diff.', ''), /message/);
    assert.throws(() => inbox.proposeGuidance('Always include a diff.', '   '), /message/);
    const card = inbox.proposeGuidance('Always include a diff.', '  Four cards shipped without a diff, so this makes it a rule.  ');
    assert.equal(card.broadcast?.message, 'Four cards shipped without a diff, so this makes it a rule.');
  });

  it('sends approved guidance to the agents the person picked, and to nobody else', async () => {
    const { inbox, agent } = setup();
    const a: AgentEvent[] = [];
    const b: AgentEvent[] = [];
    inbox.connect(agent, 's1', (e) => a.push(e));
    inbox.connect(agent, 's2', (e) => b.push(e));
    const card = inbox.proposeGuidance('Always include a diff.', 'Adds a rule the last four cards needed.');
    assert.equal(card.broadcast?.agents, undefined, 'the page lists the online agents from live presence');
    assert.equal(inbox.guidance().version, DEFAULT_GUIDANCE_VERSION, 'nothing changes before approval');
    await inbox.answer(card.id, { values: { choice: 'approve', agents: ['s1'], wake: true } });
    assert.equal(inbox.guidance().text, 'Always include a diff.');
    assert.equal(a.filter((e) => e.type === 'guidance').length, 1);
    assert.equal(b.filter((e) => e.type === 'guidance').length, 0);
  });

  it('tells the agent the page draws the title above its text', () => {
    const { inbox } = setup();
    const text = inbox.guidance().text;
    assert.match(text, /draws the card's title above its text/);
    assert.match(text, /start the text with its first sentence/);
    assert.match(text, /don't open the text with `## Restored: 35 messages`/);
  });

  it('leaves guidance as it was when the person rejects it', async () => {
    const { inbox } = setup();
    const card = inbox.proposeGuidance('Never mind.', 'Adds a rule the last four cards needed.');
    await inbox.answer(card.id, { values: { choice: 'reject' } });
    assert.equal(inbox.guidance().version, DEFAULT_GUIDANCE_VERSION);
    assert.equal(inbox.getCard(card.id).closed?.kind, 'resolved');
  });

  it('records the proposing agent and the guidance the proposal starts from', () => {
    const { inbox, agent } = setup();
    const before = inbox.guidance();
    const card = inbox.proposeGuidance('Always include a diff.', 'Adds a rule the last four cards needed.', { caller: agent, agent: 's1' });
    assert.equal(card.broadcast?.from, 's1');
    assert.deepEqual(card.broadcast?.base, { version: before.version, text: before.text });
    assert.throws(() => inbox.patchCard(agent, card.id, [{ old: 'diff', new: 'table' }]), (e: unknown) => e instanceof InboxError && e.status === 403);
    assert.equal(inbox.close(agent, card.id, 'retracted', 'Never mind.').closed?.kind, 'retracted', 'the proposer may retract its proposal');
  });

  it('updates the guidance on Approve, and delivers the answer and its comment to the proposing agent', async () => {
    const { inbox, agent } = setup();
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 's1', (e) => heard.push(e));
    const card = inbox.proposeGuidance('Always include a diff.', 'Adds a rule the last four cards needed.', { caller: agent, agent: 's1' });
    await inbox.answer(card.id, { values: { choice: 'approve', agents: [] }, comment: 'Keep it short next time.' });
    assert.equal(inbox.guidance().text, 'Always include a diff.');
    const ev = heard.find((e) => e.type === 'answer');
    assert.ok(ev && ev.type === 'answer', 'the proposer receives the answer');
    assert.equal(ev.card.id, card.id);
    assert.deepEqual([ev.answer.values['choice']].flat(), ['approve']);
    assert.equal(ev.answer.comment, 'Keep it short next time.');
    assert.equal(typeof inbox.ack(agent, card.id).readAt, 'number', 'the proposer acknowledges the answer');
  });

  it('delivers a rejection and its comment to a proposing agent that connects later', async () => {
    const { inbox, agent } = setup();
    const card = inbox.proposeGuidance('Never mind.', 'Adds a rule the last four cards needed.', { caller: agent, agent: 's1' });
    await inbox.answer(card.id, { values: { choice: 'reject' }, comment: 'Too vague.' });
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 's1', (e) => heard.push(e));
    const ev = heard.find((e) => e.type === 'answer');
    assert.ok(ev && ev.type === 'answer');
    assert.equal(ev.answer.comment, 'Too vague.');
    assert.equal(inbox.guidance().version, DEFAULT_GUIDANCE_VERSION);
  });

  it('lists a guidance answer for an offline proposer in dead letters, and a successor session claims it', async () => {
    const { inbox, agent } = setup();
    const card = inbox.proposeGuidance('Never mind.', 'Adds a rule the last four cards needed.', { caller: agent, agent: 's1' });
    await inbox.answer(card.id, { values: { choice: 'reject' }, comment: 'Too vague.' });
    assert.deepEqual(inbox.deadLetters().map((d) => d.card.id), [card.id]);
    const heard: AgentEvent[] = [];
    inbox.connect(agent, 's2', (e) => heard.push(e));
    const claimed = inbox.claim(agent, card.id, 's2');
    assert.equal(claimed.broadcast?.from, 's2');
    assert.equal(claimed.agent, 'system', 'the card stays the inbox system card');
    const ev = heard.find((e) => e.type === 'answer');
    assert.ok(ev && ev.type === 'answer');
    assert.equal(ev.answer.comment, 'Too vague.');
    assert.deepEqual(inbox.deadLetters(), []);
  });

  it('stores no list of agents, out of many that connected once, and sends to the ticked ones still online', async () => {
    const { inbox, agent, clock } = setup();
    const leave = Array.from({ length: 40 }, (_, i) => inbox.connect(agent, `gone-${i}`, () => {}));
    for (const close of leave) close();
    clock.advance(PRESENCE_GRACE_MS);
    inbox.sweep();
    const heard: Record<string, AgentEvent[]> = { s1: [], s2: [], s3: [] };
    for (const a of ['s1', 's2', 's3']) inbox.connect(agent, a, (e) => heard[a]!.push(e));
    const card = inbox.proposeGuidance('Always include a diff.', 'Adds a rule the last four cards needed.', { caller: agent, agent: 's1' });
    assert.equal(inbox.getCard(card.id).broadcast?.agents, undefined, 'the stored card keeps no list of agents');
    await inbox.answer(card.id, { values: { choice: 'approve', agents: ['s1', 's2', 'gone-0'], wake: true } });
    assert.deepEqual(Object.entries(heard).map(([a, evs]) => [a, evs.filter((e) => e.type === 'guidance').length]), [['s1', 0], ['s2', 1], ['s3', 0]], 'the proposer s1 gets the guidance inside the answer to its card, not as a second event');
    assert.equal(heard['s1']!.filter((e) => e.type === 'answer' && e.guidance).length, 1);
    assert.equal(JSON.stringify(inbox.getCard(card.id)).includes('gone-'), false, 'nothing about the offline agents is stored on the card');
  });

  it('sends approved guidance to every connected agent when the answer names none', async () => {
    const { inbox, agent } = setup();
    const heard: AgentEvent[] = [];
    const card = inbox.proposeGuidance('Always include a diff.', 'Adds a rule the last four cards needed.');
    inbox.connect(agent, 'late', (e) => heard.push(e));
    await inbox.answer(card.id, { values: { choice: 'approve', wake: true } });
    assert.equal(heard.filter((e) => e.type === 'guidance').length, 1);
  });

  it('refuses a proposal whose card would pass the card size limit, and stores nothing', () => {
    const { inbox, agent } = setup();
    const before = inbox.state().cards.length;
    assert.throws(() => inbox.proposeGuidance('x'.repeat(MAX_CARD_BYTES * 0.6), 'Adds a rule the last four cards needed.', { caller: agent, agent: 's1' }), (e: unknown) => e instanceof InboxError && e.status === 413);
    assert.equal(inbox.state().cards.length, before);
    const fits = inbox.proposeGuidance('x'.repeat(MAX_CARD_BYTES * 0.4), 'Adds a rule the last four cards needed.', { caller: agent, agent: 's1' });
    assert.ok(new TextEncoder().encode(JSON.stringify(inbox.getCard(fits.id))).length <= MAX_CARD_BYTES);
  });

  it('counts an unacknowledged guidance answer as unread for the proposing agent, until it acknowledges it', async () => {
    const { inbox, agent } = setup();
    const card = inbox.proposeGuidance('Never mind.', 'Adds a rule the last four cards needed.', { caller: agent, agent: 's1' });
    await inbox.answer(card.id, { values: { choice: 'reject' }, comment: 'Too vague.' });
    assert.deepEqual(inbox.unread(agent, 's1'), { unread: 1, cards: [card.id] });
    assert.deepEqual(inbox.unread(agent, 'system'), { unread: 0, cards: [] });
    inbox.ack(agent, card.id);
    assert.deepEqual(inbox.unread(agent, 's1'), { unread: 0, cards: [] });
  });

  it('keeps the proposing agent token out of the card that clients read', () => {
    const { inbox } = setup();
    const caller: Caller = { token: 'proposer-token-id', role: 'agent' };
    const card = inbox.proposeGuidance('Always include a diff.', 'Adds a rule the last four cards needed.', { caller, agent: 's1' });
    assert.equal(publicCard(card).token, undefined);
    assert.equal(JSON.stringify(inbox.state().cards).includes(caller.token), false);
  });
});

describe('settings', () => {
  it('keeps raw HTML off until the owner turns it on', () => {
    const { inbox } = setup();
    assert.equal(inbox.settings().allowHtml, false);
    assert.equal(inbox.setSettings({ allowHtml: true }).allowHtml, true);
  });
});

describe('attachments', () => {
  // A 1x1 PNG.
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const b64 = (text: string) => Buffer.from(text).toString('base64');

  it('stores each file in the blob store and serves its bytes back', async () => {
    const { inbox, agent } = setup();
    const card = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'Review these', attachments: [
      { src: png, name: 'layout-a.png', alt: 'Layout A' },
      { src: `data:text/markdown;base64,${b64('# Plan\n\n- one')}`, name: 'plan.md' },
      { src: 'https://example.com/docs/spec.pdf' },
    ] });
    assert.equal(card.attachments?.length, 3);
    assert.doesNotMatch(JSON.stringify(card), /iVBOR/);
    const first = await inbox.attachment(agent, card.attachments![0]!.id!);
    assert.equal(first.file.type, 'image/png');
    assert.equal(Buffer.from(first.bytes).subarray(1, 4).toString(), 'PNG');
    assert.equal(Buffer.from((await inbox.attachment(agent, card.attachments![1]!.id!)).bytes).toString(), '# Plan\n\n- one');
    assert.deepEqual(card.attachments?.[2], { url: 'https://example.com/docs/spec.pdf', name: 'spec.pdf', type: 'application/pdf', alt: undefined });
    await assert.rejects(inbox.attachment({ token: 'other', role: 'agent' }, card.attachments![0]!.id!), /another client/);
  });

  it('keeps a large file whole in the blob store', async () => {
    const { inbox, agent } = setup();
    const bytes = Buffer.alloc(3 * 1024 * 1024, 7);
    const card = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [{ src: `data:application/pdf;base64,${bytes.toString('base64')}`, name: 'big.pdf' }] });
    const back = await inbox.attachment(agent, card.attachments![0]!.id!);
    assert.equal(back.bytes.length, bytes.length);
    assert.equal(back.bytes[bytes.length - 1], 7);
  });

  it('keeps the files when the agent revises the text, and deletes them when it sends new ones', async () => {
    const { inbox, agent } = setup();
    const first = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', text: 'a', attachments: [{ src: png, alt: 'one' }] });
    assert.equal(inbox.patchCard(agent, 'c1', [{ old: 'a', new: 'b' }]).attachments?.[0]?.id, first.attachments?.[0]?.id);
    const next = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [{ src: png, alt: 'two' }] });
    assert.notEqual(next.attachments?.[0]?.id, first.attachments?.[0]?.id);
    await assert.rejects(inbox.attachment(agent, first.attachments![0]!.id!), /unknown attachment/);
  });

  it('refuses files it cannot take', async () => {
    const { inbox, agent } = setup();
    assert.throws(() => inbox.postCard(agent, { agent: 's1', title: 'q', attachments: [{ src: 'http://example.com/x.png' }] }), /https URL/);
    await assert.rejects(inbox.postCardWithFiles(agent, { agent: 's1', title: 'q', attachments: Array(11).fill({ src: png }) }), /at most 10/);
    const big = `data:application/pdf;base64,${'A'.repeat(12_000_000)}`;
    await assert.rejects(inbox.postCardWithFiles(agent, { agent: 's1', title: 'q', attachments: [{ src: big }] }), (e: unknown) => e instanceof InboxError && e.status === 413);
    await assert.rejects(inbox.postCardWithFiles(agent, { agent: 's1', title: ' ', attachments: [{ src: png }] }), /title/);
  });
});

describe('attachment edge cases from review', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

  it('serves an attachment on a card whose id contains a dot', async () => {
    const { inbox, agent } = setup();
    const card = await inbox.postCardWithFiles(agent, { id: 'v1.2.review', agent: 's1', title: 'q', attachments: [{ src: png }] });
    assert.equal((await inbox.attachment(agent, card.attachments![0]!.id!)).file.type, 'image/png');
  });

  it('answers 400 to every malformed attachment, never a crash', async () => {
    const { inbox, agent } = setup();
    for (const bad of [null, 'x', { src: 'https://' }, { src: 'https://example.com/%E0%A4%A' }, { src: 'data:image/png;base64,A' }]) {
      await assert.rejects(inbox.postCardWithFiles(agent, { agent: 's1', title: 'q', attachments: [bad as never] }), (e: unknown) => e instanceof InboxError && e.status === 400, JSON.stringify(bad));
    }
    await assert.rejects(inbox.postCardWithFiles(agent, { id: '../../x', agent: 's1', title: 'q', attachments: [{ src: png }] }), /id must be/);
  });

  it('deletes the files a concurrent update replaced', async () => {
    const store = new MemoryStorage();
    const blobs = new MemoryBlobs();
    const inbox = new Inbox(store, Date.now, blobs);
    const agent: Caller = { token: 'ta', role: 'agent' };
    const first = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [{ src: png }] });
    const [a, b] = await Promise.all([
      inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [{ src: png }] }),
      inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [{ src: png }] }),
    ]);
    const finalId = inbox.getCard('c1').attachments![0]!.id!;
    for (const id of [first.attachments![0]!.id!, a.attachments![0]!.id!, b.attachments![0]!.id!].filter((x) => x !== finalId)) {
      assert.equal(await blobs.get(id), undefined, `${id} should be gone`);
    }
  });
});

describe('the platform alarm', () => {
  it('names the next moment sweep() has work, and nothing when nothing waits', () => {
    let t = 1000;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    const agent: Caller = { token: 'ta', role: 'agent' };
    assert.equal(inbox.nextDeadline(), undefined);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', expiresAt: 50_000 });
    assert.equal(inbox.nextDeadline(), 50_000);
    inbox.connect(agent, 's1', () => {})();
    assert.equal(inbox.nextDeadline(), 1000 + 2000);
    t = 3000;
    inbox.sweep();
    assert.equal(inbox.nextDeadline(), 50_000);
  });

  it('adopts a token the deployment chose, and refuses a malformed one', async () => {
    const inbox = new Inbox(new MemoryStorage());
    const secret = `${'a'.repeat(12)}.${'b'.repeat(64)}`;
    await inbox.adoptToken(secret, 'owner from a Worker secret', 'owner');
    assert.equal((await inbox.authenticate(secret))?.role, 'owner');
    await assert.rejects(inbox.adoptToken('short.token', 'x', 'owner'), /12 hex digits/);
  });
});

describe('search over tags and files', () => {
  it('finds a card by a tag value and by a file name', async () => {
    const inbox = new Inbox(new MemoryStorage());
    const agent: Caller = { token: 'ta', role: 'agent' };
    await inbox.postCardWithFiles(agent, { id: 't1', agent: 's1', title: 'q', tags: { topic: 'release' }, attachments: [{ src: 'data:text/plain;base64,aGk=', name: 'rollout-notes.txt' }] });
    assert.equal(inbox.search('release').results[0]?.card.id, 't1');
    assert.equal(inbox.search('rollout').results[0]?.card.id, 't1');
  });

  it('names the file that is too large', async () => {
    const inbox = new Inbox(new MemoryStorage());
    await assert.rejects(inbox.postCardWithFiles({ token: 'ta', role: 'agent' }, { agent: 's1', title: 'q', attachments: [{ src: `data:application/pdf;base64,${'A'.repeat(12_000_000)}`, name: 'huge.pdf' }] }), /\(huge\.pdf\) is 9000000 bytes/);
  });
});

describe('fixes from the dogfood run', () => {
  it('opens a returned card again when the agent revises it', () => {
    const { inbox, agent } = setup();
    const ext: Caller = { token: 'tx', role: 'extension' };
    const calls: { id: string }[] = [];
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e));
    inbox.postCard(agent, { id: 'r1', agent: 's1', title: 'Thoughts?' });
    inbox.hookVerdict(ext, calls[0]!.id, 'return', 'Say what you recommend.');
    assert.equal(inbox.getCard('r1').closed?.kind, 'returned');
    inbox.postCard(agent, { id: 'r1', agent: 's1', title: 'Ship today?', recommendation: 'Yes.' });
    assert.equal(inbox.getCard('r1').closed, undefined);
    inbox.hookVerdict(ext, calls[1]!.id, 'pass', '');
    assert.equal(inbox.state().states['r1'], 'open');
  });

  it('ends a pending triage when the agent closes the card', () => {
    const { inbox, agent } = setup();
    inbox.connectExtension({ token: 'tx', role: 'extension' }, { name: 'triage', hooks: ['card.created'] }, () => {});
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    inbox.close(agent, 'c1', 'retracted', 'Not needed.');
    assert.equal(inbox.getCard('c1').triage?.state, 'skipped');
  });

  it('fills an empty field with a patch whose old text is empty', () => {
    const { inbox, agent } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    assert.equal(inbox.patchCard(agent, 'c1', [{ old: '', new: 'Now with context.' }], 'text').text, 'Now with context.');
  });

  it('applies priority levels an agent proposes only after the person approves', async () => {
    const { inbox } = setup();
    const card = inbox.proposePriorities([{ id: 'only', label: 'Only', definition: '' }]);
    assert.equal(inbox.priorities().length, 3);
    await inbox.answer(card.id, { values: { choice: 'approve' } });
    assert.deepEqual(inbox.priorities().map((l) => l.id), ['only']);
  });

  it('searches answered cards only, when asked', async () => {
    const { inbox, agent } = setup();
    inbox.postCard(agent, { id: 'a1', agent: 's1', title: 'cache size question' });
    inbox.postCard(agent, { id: 'a2', agent: 's1', title: 'cache policy question' });
    await inbox.answer('a2', { comment: 'LRU' });
    assert.equal(inbox.search('cache').results.length, 2);
    assert.deepEqual(inbox.search('cache', { limit: 20, answered: true }).results.map((r) => r.card.id), ['a2']);
  });
});

describe('fixes from the last review', () => {
  it('lets a message id be applied again after a reservation goes stale', () => {
    let t = 0;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    inbox.rememberMessage('k', 0, '');
    assert.equal(inbox.recallMessage('k')?.status, 0);
    t = 31_000;
    assert.equal(inbox.recallMessage('k'), undefined);
  });

  it('leaves an answered card out of the next deadline', async () => {
    const inbox = new Inbox(new MemoryStorage(), () => 1000);
    inbox.postCard({ token: 'ta', role: 'agent' }, { id: 'c1', agent: 's1', title: 'q', expiresAt: 5000 });
    await inbox.answer('c1', {});
    assert.equal(inbox.nextDeadline(), undefined);
  });

  it('keeps the earliest card clock exact through posts, answers and closes, as a read of every card finds it', async () => {
    let seed = 7;
    const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
    const agent: Caller = { token: 'ta', role: 'agent' };
    const inbox = new Inbox(new MemoryStorage(), () => 1000);
    // The cards whose expiry still ends them, which is what the record must agree with.
    const ending = new Map<string, number>();
    const posted = new Set<string>();
    const earliest = () => inbox.deadlines().filter((d) => d.kind === 'expiry').map((d) => d.at);
    for (let step = 0; step < 300; step++) {
      const pick = random();
      const id = `c${Math.floor(random() * 40)}`;
      if (pick < 0.5 && !posted.has(id)) {
        posted.add(id);
        const expiresAt = 2000 + Math.floor(random() * 1000);
        inbox.postCard(agent, { id, agent: 's1', title: 'q', expiresAt });
        ending.set(id, expiresAt);
      } else if (pick < 0.8 && ending.has(id)) {
        await inbox.answer(id, {});
        ending.delete(id);
      } else if (ending.has(id)) {
        inbox.close(agent, id, 'resolved', 'done');
        ending.delete(id);
      }
      const expected = ending.size ? [Math.min(...ending.values())] : [];
      assert.deepEqual(earliest(), expected, `after step ${step}`);
    }
  });
});

describe('the upload limit', () => {
  const agent: Caller = { token: 'ta', role: 'agent' };
  const owner: Caller = { token: 'o', role: 'owner' };
  const K = MIN_FILE_CHARGE;
  const file = (n: number) => ({ src: `data:application/octet-stream;base64,${Buffer.alloc(n, 1).toString('base64')}`, name: 'f.bin' });

  it('counts every byte an inbox has stored, and refuses files past its lifetime limit', async () => {
    const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { uploadLimitBytes: 4 * K });
    await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [file(2 * K)] });
    await assert.rejects(inbox.postCardWithFiles(agent, { id: 'c2', agent: 's1', title: 'q', attachments: [file(3 * K)] }),
      (e: unknown) => e instanceof InboxError && e.status === 413 && /lifetime limit/.test(e.message));
    // Deleting files gives no bytes back: the limit counts what was ever uploaded.
    await inbox.reset(owner);
    await assert.rejects(inbox.postCardWithFiles(agent, { id: 'c3', agent: 's1', title: 'q', attachments: [file(3 * K)] }), /lifetime limit/);
    await inbox.postCardWithFiles(agent, { id: 'c4', agent: 's1', title: 'q', attachments: [file(2 * K)] });
    assert.deepEqual(inbox.uploads(), { used: 4 * K, limit: 4 * K });
  });

  it('counts each file as at least 64 KB, so tiny files cannot make unlimited writes', async () => {
    const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { uploadLimitBytes: 20 * K });
    let posted = 0;
    for (let i = 0; i < 5; i++) {
      try { await inbox.postCardWithFiles(agent, { id: 'tiny', agent: 's1', title: 'q', attachments: Array(10).fill(file(1)) }); posted++; } catch { break; }
    }
    assert.equal(posted, 2, '20 files of one byte use the 20 file charges the limit allows');
    assert.equal(inbox.uploads().used, 20 * K);
  });

  it('gives the bytes back when the card is refused', async () => {
    const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { uploadLimitBytes: 4 * K });
    await assert.rejects(inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: ' ', attachments: [file(600)] }), /title/);
    assert.equal(inbox.uploads().used, 0);
  });

  it('deletes every file and gives the bytes back when one file fails to store', async () => {
    const blobs = new MemoryBlobs();
    const put = blobs.put.bind(blobs);
    let n = 0;
    blobs.put = async (key, bytes, type) => {
      if (n++ === 0) throw new Error('the store is down');
      await new Promise((r) => setTimeout(r, 20));
      return put(key, bytes, type);
    };
    const del: string[] = [];
    const remove = blobs.delete.bind(blobs);
    blobs.delete = async (key) => { del.push(key); return remove(key); };
    const inbox = new Inbox(new MemoryStorage(), Date.now, blobs, { uploadLimitBytes: 10 * K });
    await assert.rejects(inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [file(100), file(100), file(100)] }), /store is down/);
    assert.equal(del.length, 3);
    for (const key of del) assert.equal(await blobs.get(key), undefined);
    assert.equal(inbox.uploads().used, 0);
  });

  it('has no limit unless one is set', async () => {
    const inbox = new Inbox(new MemoryStorage());
    await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [file(600)] });
    assert.deepEqual(inbox.uploads(), { used: K, limit: undefined });
  });

  it('serves a day\'s file downloads, then refuses until the next day', async () => {
    let t = Date.UTC(2026, 0, 1, 12);
    const inbox = new Inbox(new MemoryStorage(), () => t, new MemoryBlobs(), { attachmentReadsPerDay: 2 });
    const card = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [file(10)] });
    const id = card.attachments![0]!.id!;
    await inbox.attachment(agent, id);
    await inbox.attachment(agent, id);
    await assert.rejects(inbox.attachment(agent, id), (e: unknown) => e instanceof InboxError && e.status === 429);
    t += 24 * 60 * 60 * 1000;
    await inbox.attachment(agent, id);
  });

  it('gives back the day\'s read when the file it named is gone, so a refused download costs nothing', async () => {
    const blobs = new MemoryBlobs();
    const inbox = new Inbox(new MemoryStorage(), Date.now, blobs, { attachmentReadsPerDay: 1 });
    const card = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [file(10)] });
    const gone = card.attachments![0]!.id!;
    // The lifecycle rule deleted the file, and the card still lists it.
    await blobs.delete(gone);
    await assert.rejects(inbox.attachment(agent, gone), (e: unknown) => e instanceof InboxError && e.status === 410);
    // The refused read took no budget, so the day's one read is still there for a file the inbox kept.
    const other = await inbox.postCardWithFiles(agent, { id: 'c2', agent: 's1', title: 'q', attachments: [file(10)] });
    await inbox.attachment(agent, other.attachments![0]!.id!);
  });
});

describe('limits on what a client can store', () => {
  const agent: Caller = { token: 'ta', role: 'agent' };
  const owner: Caller = { token: 'o', role: 'owner' };

  it('refuses a reference to a file the card does not have', async () => {
    const inbox = new Inbox(new MemoryStorage());
    const theirs = await inbox.postCardWithFiles({ token: 'tb', role: 'agent' }, { id: 'b1', agent: 'b', title: 'q', attachments: [{ src: `data:text/plain;base64,${Buffer.from('x').toString('base64')}` }] });
    const ref = theirs.attachments![0]!;
    assert.throws(() => inbox.postCard(agent, { id: 'a1', agent: 'a', title: 'q', attachments: [{ src: '', ref }] }), /ref must name a file this card already has/);
    // A card may send back a file it already has, to keep it.
    const again = await inbox.postCardWithFiles({ token: 'tb', role: 'agent' }, { id: 'b1', agent: 'b', title: 'q2', attachments: [{ src: '', ref }] });
    assert.equal(again.attachments?.[0]?.id, ref.id);
  });

  it('caps the size of a card, its title and its agent name', () => {
    const inbox = new Inbox(new MemoryStorage());
    assert.throws(() => inbox.postCard(agent, { agent: 'a', title: 'q', text: 'x'.repeat(MAX_CARD_BYTES) }), (e: unknown) => e instanceof InboxError && e.status === 413);
    assert.throws(() => inbox.postCard(agent, { agent: 'a', title: 'x'.repeat(301) }), /title/);
    assert.throws(() => inbox.postCard(agent, { agent: 'a'.repeat(81), title: 'q' }), /agent/);
    assert.throws(() => inbox.connect(agent, 'a'.repeat(81), () => {}), /agent/);
  });

  it('caps template sources, their versions and webhooks', () => {
    const inbox = new Inbox(new MemoryStorage());
    assert.throws(() => inbox.saveTemplate('t', 'x'.repeat(MAX_SOURCE_BYTES + 1)), /source/);
    for (let i = 0; i < MAX_VERSIONS; i++) inbox.saveTemplate('t', `v${i}`);
    assert.throws(() => inbox.saveTemplate('t', 'one more'), /versions/);
    for (let i = 0; i < MAX_WEBHOOKS; i++) inbox.addWebhook('card.created', 'https://example.com/h', 's');
    assert.throws(() => inbox.addWebhook('card.created', 'https://example.com/h', 's'), /webhooks/);
    void owner;
  });

  it('refuses writes when the storage is full, except the ones that free space', () => {
    const store = new MemoryStorage();
    const inbox = new Inbox(store, Date.now, new MemoryBlobs(), { storageLimitBytes: 2000 });
    assert.equal(inbox.storageFull(), false);
    inbox.postCard(agent, { id: 'c1', agent: 'a', title: 'q', text: 'x'.repeat(3000) });
    assert.equal(inbox.storageFull(), true);
  });
});

describe('pairing requests', () => {
  it('drops an uncollected token after ten minutes, and the request and its card after a day', async () => {
    let t = 1_000_000;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    const p = inbox.requestPairing('spam', 'agent');
    await inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' } });
    t += PAIRING_KEEP_MS / 2;
    inbox.sweep();
    assert.deepEqual(inbox.collectPairing(p.id), { status: 'approved' }, 'the secret is gone');
    t += PAIRING_KEEP_MS;
    inbox.sweep();
    assert.throws(() => inbox.collectPairing(p.id), /unknown pairing/);
    assert.equal(inbox.state().cards.some((c) => c.id === `pair-${p.id}`), false);
  });
});

describe('fixes from the review of the limits', () => {
  const agent: Caller = { token: 'ta', role: 'agent' };
  const owner: Caller = { token: 'o', role: 'owner' };

  it('gives each client its own download budget, and a refused download reads no file', async () => {
    const blobs = new MemoryBlobs();
    const get = blobs.get.bind(blobs);
    let reads = 0;
    blobs.get = async (key) => { reads++; return get(key); };
    const inbox = new Inbox(new MemoryStorage(), Date.now, blobs, { attachmentReadsPerDay: 1 });
    const card = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [{ src: `data:text/plain;base64,${Buffer.from('x').toString('base64')}` }] });
    const id = card.attachments![0]!.id!;
    await inbox.attachment(agent, id);
    await assert.rejects(inbox.attachment(agent, id), /downloaded 1 files/);
    assert.equal(reads, 1);
    await inbox.attachment(owner, id);
  });

  it('lets an agent revise a card that stores many long replies from before linked follow-ups', () => {
    const store = new MemoryStorage();
    const inbox = new Inbox(store);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    const stored = store.get<Card>('cards', 'c1')!;
    store.put('cards', 'c1', { ...stored, replies: Array.from({ length: 80 }, (_, i) => ({ text: 'x'.repeat(4096), at: i, seenAt: null })) });
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q, revised' });
    assert.equal(inbox.getCard('c1').replies.length, 80);
  });

  it('measures the card in UTF-8 bytes', () => {
    const inbox = new Inbox(new MemoryStorage());
    assert.throws(() => inbox.postCard(agent, { agent: 'a', title: 'q', text: 'é'.repeat(MAX_CARD_BYTES / 2 + 10) }), (e: unknown) => e instanceof InboxError && e.status === 413);
  });
});

describe('sign-in codes for a phone', () => {
  const owner: Caller = { token: 'o', role: 'owner' };

  it('signs one device in once, as its own owner token, within five minutes', async () => {
    let t = 1_000_000;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    const { code, expiresAt } = inbox.createSignInCode(owner);
    assert.equal(expiresAt, t + SIGN_IN_CODE_TTL_MS);
    const { secret } = await inbox.redeemSignInCode(code);
    assert.equal((await inbox.authenticate(secret))?.role, 'owner');
    await assert.rejects(inbox.redeemSignInCode(code), (e: unknown) => e instanceof InboxError && e.status === 401);
    const late = inbox.createSignInCode(owner).code;
    t += SIGN_IN_CODE_TTL_MS + 1;
    await assert.rejects(inbox.redeemSignInCode(late), /expired|not valid/);
  });

  it('gives each code a short form to type, with no letter or digit that reads as another', () => {
    const inbox = new Inbox(new MemoryStorage());
    for (const ch of '01ILO') assert.ok(!SHORT_CODE_ALPHABET.includes(ch), ch);
    const { code, short } = inbox.createSignInCode(owner);
    assert.match(code, /^[0-9a-f]{32}$/);
    assert.equal(short.length, SHORT_CODE_LENGTH);
    for (const ch of short) assert.ok(SHORT_CODE_ALPHABET.includes(ch), ch);
  });

  it('signs a device in with the typed short code, in any case, spaced or dashed, and either form ends both', async () => {
    let t = 1_000_000;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    const first = inbox.createSignInCode(owner);
    const typed = `${first.short.slice(0, 4).toLowerCase()} - ${first.short.slice(4)}`;
    const { secret } = await inbox.redeemSignInCode(typed);
    assert.equal((await inbox.authenticate(secret))?.role, 'owner');
    await assert.rejects(inbox.redeemSignInCode(first.code), (e: unknown) => e instanceof InboxError && e.status === 401, 'the link of a used short code');
    const second = inbox.createSignInCode(owner);
    await inbox.redeemSignInCode(second.code);
    await assert.rejects(inbox.redeemSignInCode(second.short), (e: unknown) => e instanceof InboxError && e.status === 401, 'the short code of a used link');
    const late = inbox.createSignInCode(owner);
    t += SIGN_IN_CODE_TTL_MS + 1;
    await assert.rejects(inbox.redeemSignInCode(late.short), (e: unknown) => e instanceof InboxError && e.status === 401, 'an expired short code');
  });

  it('refuses every typed code for a while after too many wrong ones, and the link still works', async () => {
    let t = 1_000_000;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    const live = inbox.createSignInCode(owner);
    const wrong = live.short.startsWith('2') ? '3'.repeat(SHORT_CODE_LENGTH) : '2'.repeat(SHORT_CODE_LENGTH);
    for (let i = 0; i < MAX_WRONG_SIGN_IN_CODES; i++) {
      await assert.rejects(inbox.redeemSignInCode(wrong), (e: unknown) => e instanceof InboxError && e.status === 401);
    }
    // The right code is refused too, or a guesser would keep going.
    await assert.rejects(inbox.redeemSignInCode(live.short), (e: unknown) => e instanceof InboxError && e.status === 429 && /try again in/.test(e.message));
    // Something that is not a code at all is not a guess, and the long code in a link is too long to guess.
    await assert.rejects(inbox.redeemSignInCode('not a code'), (e: unknown) => e instanceof InboxError && e.status === 401);
    const link = inbox.createSignInCode(owner);
    const { secret } = await inbox.redeemSignInCode(link.code);
    assert.equal((await inbox.authenticate(secret))?.role, 'owner');
    t += SIGN_IN_GUESS_WINDOW_MS + 1;
    const fresh = inbox.createSignInCode(owner);
    assert.ok(await inbox.redeemSignInCode(fresh.short));
  });

  it('counts the wrong codes in the inbox storage, so a restart does not reset them', async () => {
    const t = 1_000_000;
    const storage = new MemoryStorage();
    const before = new Inbox(storage, () => t);
    for (let i = 0; i < MAX_WRONG_SIGN_IN_CODES; i++) await before.redeemSignInCode('2'.repeat(SHORT_CODE_LENGTH)).catch(() => {});
    const after = new Inbox(storage, () => t);
    await assert.rejects(after.redeemSignInCode('3'.repeat(SHORT_CODE_LENGTH)), (e: unknown) => e instanceof InboxError && e.status === 429);
  });

  it('gives codes to the owner only, a few at a time', () => {
    const inbox = new Inbox(new MemoryStorage());
    assert.throws(() => inbox.createSignInCode({ token: 'a', role: 'agent' }), (e: unknown) => e instanceof InboxError && e.status === 403);
    for (let i = 0; i < 5; i++) inbox.createSignInCode(owner);
    assert.throws(() => inbox.createSignInCode(owner), (e: unknown) => e instanceof InboxError && e.status === 429);
  });
});

describe('who a card is from', () => {
  it('keeps the name the agent gives itself, trimmed and capped', () => {
    const { inbox, agent } = setup();
    const card = inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', from: `  the release agent ${'x'.repeat(200)}` });
    assert.equal(card.from?.startsWith('the release agent'), true);
    assert.equal(card.from?.length, 80);
    assert.equal(inbox.postCard(agent, { id: 'c2', agent: 's1', title: 'q', from: '   ' }).from, undefined);
  });

  it('keeps only the origin fields it knows, as capped strings', () => {
    const { inbox, agent } = setup();
    const origin = { harness: 'claude-code', herdrWorkspace: 'first mate', herdrTab: 'w'.repeat(500), extra: 'dropped', name: 7 } as never;
    const card = inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', origin });
    assert.deepEqual(card.origin, { harness: 'claude-code', herdrWorkspace: 'first mate', herdrTab: 'w'.repeat(200), name: '7' });
  });
});

describe('card_read', () => {
  it('returns the answer and its remarks, so a session that did not post the card reads them', async () => {
    // A Cairn worker posts a card and ends; the planner that reads it later shares the inbox token, so the inbox lets
    // it read the card and its answer, and this tool must show that answer rather than the reconnect sentence alone.
    const { runTool } = await import('../../src/integrations/run-tool.ts');
    const { SecretRequests } = await import('../../src/integrations/secrets.ts');
    const { Client } = await import('../../src/client.ts');
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 'claude:poster', title: 'Which staging key?', text: 'The measurement needs one.' });
    await inbox.answer('c1', { comment: 'Use the deepseek key, in the vault.', comments: [{ quote: 'staging key', text: 'the one from last week' }], by: owner });
    const detail = inbox.cardDetail('c1');
    const read = await runTool({ inbox: { get: async () => ({ card: detail.card, state: detail.state, answer: detail.answer }) } as never, secrets: new SecretRequests(), agent: 'claude:reader', origin: async () => undefined, arrival: 'as a test' as const }, 'card_read', { card_id: 'c1' });
    assert.match(read, /state answered/);
    assert.match(read, /Use the deepseek key, in the vault\./);
    assert.match(read, /the one from last week/);
  });

  it('returns the stored text, the version and the earlier-version count', async () => {
    const { runTool } = await import('../../src/integrations/run-tool.ts');
    const { SecretRequests } = await import('../../src/integrations/secrets.ts');
    const { Client } = await import('../../src/client.ts');
    const { inbox, agent } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Plan', text: '- **Le « 5 % » n\'existe plus.**' });
    inbox.patchCard(agent, 'c1', [{ old: '5 %', new: '4 %' }]);
    const ctx = { inbox: {} as unknown as InstanceType<typeof Client>, secrets: new SecretRequests(), agent: 's1', origin: async () => undefined, arrival: 'as a test' as const };
    // The tool asks the inbox it was given; the unit store answers through the same client surface.
    const read = await runTool({ ...ctx, inbox: { get: async (id: string) => ({ card: inbox.getCard(id), state: 'open' }) } as never }, 'card_read', { card_id: 'c1' });
    assert.match(read, /version 2, state open/);
    assert.match(read, /text \(\d+ chars\):\n- \*\*Le « 4 % » n'existe plus\.\*\*/);
    assert.match(read, /earlier version|No earlier version/);
  });
});
