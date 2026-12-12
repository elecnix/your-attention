// Forwarding and handing over a card with the answer the person filled in (issue #594): a forward's answer goes to the
// agent that wrote the card and a copy of both to the agent they pick, and a hand-over moves the card and the answer to
// that agent in one write, so the agent that wrote the card hears the move and never the answer. A field that acts for
// the posting session cannot travel.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeSentCard } from '../../src/client.ts';
import { ANSWER_STAYS, Inbox, InboxError } from '../../src/core/inbox.ts';
import { bodyFields, newSealKeys } from '../../src/core/sealed.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { agent, cardEvents, httpInbox, owner } from './fixture.ts';
import { sending } from './typing-fixture.ts';

const SEAL = await newSealKeys();

/** Card c1 from claude:child, with a stream open for it and one for claude:lead, each with its own events. */
function twoStreams(card: Record<string, unknown> = {}) {
  // The inbox has a machine that types approvals, so a card may ask for one.
  const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { typing: { ...sending(async () => {}), describe: async () => ({}) } });
  const ctx = { inbox };
  ctx.inbox.postCard(agent, { id: 'c1', agent: 'claude:child', title: 'Which schema?', options: [{ id: 'add', label: 'Add the column' }, { id: 'drop', label: 'Drop and rebuild' }], ...card });
  const writer: AgentEvent[] = [];
  const lead: AgentEvent[] = [];
  ctx.inbox.connect(agent, 'claude:child', (e) => writer.push(e));
  ctx.inbox.connect(agent, 'claude:lead', (e) => lead.push(e));
  return { ...ctx, writer, lead };
}

const answers = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'answer' }> => e.type === 'answer');
const types = (events: AgentEvent[]) => events.map((e) => e.type).filter((t) => t !== 'hello' && t !== 'guidance' && t !== 'settings');
const GIVEN = { values: { choice: 'add' }, comment: 'Keep the old rows.', comments: [{ quote: 'schema', block: 'title', start: 6, text: 'the sessions one' }], version: 1 };

describe('forwarding a card with its answer', () => {
  it('sends the answer to the agent that wrote the card, and a copy with the same answer to the one picked', async () => {
    const { inbox, writer, lead } = twoStreams();
    await inbox.forward(owner, 'c1', { to: 'claude:lead', note: 'Your turn.', answer: GIVEN });
    assert.equal(answers(writer).length, 1);
    assert.equal(answers(writer)[0]?.answer.comment, 'Keep the old rows.');
    assert.equal(inbox.getCard('c1').agent, 'claude:child', 'the card stays with its agent');
    const [copy] = cardEvents(lead);
    assert.equal(copy?.answered?.answer.comment, 'Keep the old rows.');
    assert.deepEqual(copy?.answered?.answer.values, { choice: 'add' });
    const said = describeSentCard(copy!);
    assert.match(said, /Add the column/);
    assert.match(said, /Keep the old rows\./);
    assert.match(said, /the sessions one/);
    assert.equal(answers(lead).length, 0, 'a copy is not the card, so no answer event goes to the one picked');
  });

  it('gives the one picked an address for each image of the answer, which needs no token of its own', async () => {
    const { inbox, lead } = twoStreams();
    const images = [{ src: `data:image/png;base64,${Buffer.from('pixels').toString('base64')}`, name: 'shot.png', field: 'comment' }];
    await inbox.forward(owner, 'c1', { to: 'claude:lead', answer: { comment: 'Look.', images, version: 1 } });
    assert.match(describeSentCard(cardEvents(lead)[0]!), /shot\.png: \/v1\/send-images\/\S+\?ticket=/);
  });

  it('sends a forward with no answer as before', async () => {
    const { inbox, writer, lead } = twoStreams();
    await inbox.forward(owner, 'c1', { to: 'claude:lead' });
    assert.equal(cardEvents(lead).length, 1, 'the copy arrived');
    assert.deepEqual(types(writer), []);
    assert.equal(cardEvents(lead)[0]?.answered, undefined);
    assert.equal(inbox.cardDetail('c1').answer, undefined);
  });
});

describe('handing a card over with its answer', () => {
  it('gives the answer to the agent picked alone, though the agent that wrote the card has its stream open', async () => {
    const { inbox, writer, lead } = twoStreams();
    const card = await inbox.handOverWithAnswer(owner, 'c1', { to: 'claude:lead', answer: GIVEN });
    assert.equal(card.agent, 'claude:lead');
    assert.deepEqual(types(writer), ['handed-over']);
    assert.deepEqual(types(lead), ['reassigned', 'answer']);
    assert.equal(answers(lead)[0]?.answer.comment, 'Keep the old rows.');
    // A session of the first agent that connects afterwards gets the notice again, and still no answer.
    const again: AgentEvent[] = [];
    inbox.connect(agent, 'claude:child', (e) => again.push(e));
    assert.deepEqual(types(again), ['handed-over']);
  });

  it('counts the answer to a card its agent had closed as one for the new agent, not as late', async () => {
    const { inbox, lead } = twoStreams();
    inbox.close(agent, 'c1', 'retracted', 'No longer needed.');
    await inbox.handOverWithAnswer(owner, 'c1', { to: 'claude:lead', answer: GIVEN });
    assert.equal(answers(lead).length, 1);
    assert.equal(answers(lead)[0]?.answer.late, undefined);
  });
});

describe('a field that acts for the posting session', () => {
  const acting: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ['an approval', { options: undefined, approvals: [{ text: 'I approve the deploy.', pane: 'w1:p1' }] }, { approval_0: true }],
    ['a secret', { options: undefined, body: 'root = Card([key])\nkey = widget secret {"name": "API_KEY", "publicKey": ' + JSON.stringify(JSON.stringify(SEAL.publicKey)) + '}' }, { API_KEY: { alg: 'RSA-OAEP-256+A256GCM', key: 'k', iv: 'i', data: 'd' } }],
  ];
  for (const [what, card, values] of acting) {
    for (const route of ['forward', 'handOverWithAnswer'] as const) {
      it(`refuses ${route} with ${what} filled, and changes nothing`, async () => {
        const { inbox, writer, lead } = twoStreams(card);
        await assert.rejects(inbox[route](owner, 'c1', { to: 'claude:lead', answer: { values, version: 1 } }),
          (e: unknown) => e instanceof InboxError && e.status === 400 && e.message === ANSWER_STAYS);
        assert.equal(inbox.getCard('c1').agent, 'claude:child');
        assert.equal(inbox.cardDetail('c1').answer, undefined);
        assert.deepEqual([...types(writer), ...types(lead)], []);
      });
    }
  }

  it('lets an approval the person left off travel', async () => {
    const { inbox, lead } = twoStreams({ options: undefined, approvals: [{ text: 'I approve the deploy.', pane: 'w1:p1' }] });
    await inbox.handOverWithAnswer(owner, 'c1', { to: 'claude:lead', answer: { values: { approval_0: false }, comment: 'Not yet.', version: 1 } });
    assert.equal(answers(lead)[0]?.answer.comment, 'Not yet.');
    assert.deepEqual(answers(lead)[0]?.answer.values, { approval_0: false });
  });
});

describe('a value for a field the card no longer has', () => {
  const GHOST = { ghost: 'typed before the revision' };
  const BODY = 'root = Card([region])\nregion = Input("region", "Which region?")';
  const sealed = JSON.stringify(JSON.stringify(SEAL.publicKey));
  const SECRET = `key = widget secret {"name": "API_KEY", "publicKey": ${sealed}}`;
  const taken = { alg: 'RSA-OAEP-256+A256GCM', key: 'k', iv: 'i', data: 'd' };

  for (const route of ['forward', 'handOverWithAnswer'] as const) {
    const given = (inbox: Inbox, lead: AgentEvent[]) => route === 'forward' ? cardEvents(lead)[0]?.answered?.answer : answers(lead)[0]?.answer;

    it(`stays behind on ${route}, and the ordinary fields travel`, async () => {
      const { inbox, writer, lead } = twoStreams({ options: undefined, body: BODY });
      await inbox[route](owner, 'c1', { to: 'claude:lead', answer: { values: { region: 'eu', ...GHOST }, version: 1 } });
      assert.deepEqual(given(inbox, lead)?.values, { region: 'eu' });
      assert.deepEqual(inbox.cardDetail('c1').answer?.values, { region: 'eu' });
      if (route === 'forward') assert.deepEqual(answers(writer)[0]?.answer.values, { region: 'eu' });
    });

    it(`keeps the fields the page makes for options and questions on ${route}`, async () => {
      const { inbox, lead } = twoStreams({ questions: [{ question: 'Why?' }] });
      await inbox[route](owner, 'c1', { to: 'claude:lead', answer: { values: { choice: 'add', q0: 'Because.', ...GHOST }, version: 1 } });
      assert.deepEqual(given(inbox, lead)?.values, { choice: 'add', q0: 'Because.' });
    });

    it(`keeps every value of an HTML card on ${route}, whose field names the inbox cannot list`, async () => {
      const { inbox, lead } = twoStreams({ options: undefined, html: '<form><input name="region"></form>' });
      await inbox[route](owner, 'c1', { to: 'claude:lead', answer: { values: { region: 'eu' }, version: 1 } });
      assert.deepEqual(given(inbox, lead)?.values, { region: 'eu' });
    });

    it(`drops the value of a secret a revision removed on ${route}`, async () => {
      const { inbox, lead } = twoStreams({ options: undefined, body: `root = Card([key])\n${SECRET}` });
      inbox.patchCard(agent, 'c1', [{ old: inbox.getCard('c1').body!, new: BODY }], 'body');
      await inbox[route](owner, 'c1', { to: 'claude:lead', answer: { values: { API_KEY: taken, region: 'eu' }, version: 2 } });
      assert.deepEqual(given(inbox, lead)?.values, { region: 'eu' });
    });

    it(`refuses ${route} that names the version whose secret was since removed`, async () => {
      const { inbox, writer, lead } = twoStreams({ options: undefined, body: `root = Card([key])\n${SECRET}` });
      inbox.patchCard(agent, 'c1', [{ old: inbox.getCard('c1').body!, new: BODY }], 'body');
      await assert.rejects(inbox[route](owner, 'c1', { to: 'claude:lead', answer: { values: { API_KEY: taken }, version: 1 } }),
        (e: unknown) => e instanceof InboxError && e.message === ANSWER_STAYS);
      assert.equal(inbox.cardDetail('c1').answer, undefined);
      assert.deepEqual([...types(writer), ...types(lead)], []);
    });

    it(`drops an approval a revision removed on ${route}`, async () => {
      const { inbox, lead } = twoStreams({ options: undefined, body: BODY, approvals: [{ text: 'I approve the deploy.', pane: 'w1:p1' }] });
      await inbox[route](owner, 'c1', { to: 'claude:lead', answer: { values: { approval_1: true, region: 'eu' }, version: 1 } });
      assert.deepEqual(given(inbox, lead)?.values, { region: 'eu' });
    });

    it(`still refuses ${route} with a secret the revision kept`, async () => {
      const { inbox } = twoStreams({ options: undefined, body: `root = Card([key])\n${SECRET}` });
      inbox.patchCard(agent, 'c1', [{ old: 'root = Card([key])', new: 'root = Card([key], "column")' }], 'body');
      await assert.rejects(inbox[route](owner, 'c1', { to: 'claude:lead', answer: { values: { API_KEY: taken, ...GHOST }, version: 2 } }),
        (e: unknown) => e instanceof InboxError && e.message === ANSWER_STAYS);
    });
  }
});

describe('the field names of a body', () => {
  it('are found after prose that holds an apostrophe', () => {
    const body = "Don't retry.\nIt's the users' call.\nc = Select(\"choice\", [])";
    assert.deepEqual(bodyFields(body), [{ name: 'choice', acts: false }]);
  });

  it('are not read out of a single-quoted string, and are read when written in single quotes', () => {
    const body = "t = TextContent('Call Input(\"ghost\") when it\\'s ready')\nr = Input('region', 'Which?')";
    assert.deepEqual(bodyFields(body), [{ name: 'region', acts: false }]);
  });

  it('include every component of the page that takes a value', () => {
    const ordinary = ['Input', 'TextArea', 'Select', 'DatePicker', 'Slider', 'CheckBoxGroup', 'RadioGroup', 'SwitchGroup', 'OptionCards', 'Chips', 'EditableTable'];
    const body = ordinary.map((call, i) => `f${i} = ${call}("name_${call}", [])`).join('\n');
    assert.deepEqual(bodyFields(body), ordinary.map((call) => ({ name: `name_${call}`, acts: false })));
  });
});

describe('an answer the inbox refuses', () => {
  for (const route of ['forward', 'handOverWithAnswer'] as const) {
    it(`leaves the card where it was on ${route}`, async () => {
      const { inbox, writer, lead } = twoStreams();
      await assert.rejects(inbox[route](owner, 'c1', { to: 'claude:lead', answer: { ...GIVEN, version: 7 } }), /version must be/);
      assert.equal(inbox.getCard('c1').agent, 'claude:child');
      assert.deepEqual([...types(writer), ...types(lead)], []);
    });
  }
});

describe('the routes', () => {
  it('take the answer on /forward and /hand-over', async () => {
    const { call, post, owner: page, agentA, inbox } = await httpInbox();
    await post(agentA, { id: 'c1', title: 'Which one?' });
    await post(agentA, { id: 'c2', title: 'Which other?' });
    const sent = await call('POST', '/v1/cards/c1/forward', { token: page, body: { to: 's2', answer: { comment: 'This.', version: 1 } } });
    assert.equal(sent.status, 201);
    assert.equal(inbox.cardDetail('c1').answer?.comment, 'This.');
    const moved = await call('POST', '/v1/cards/c2/hand-over', { token: page, body: { to: 's2', answer: { comment: 'That.', version: 1 } } });
    assert.equal(moved.status, 200);
    assert.equal(((await moved.json()) as { agent: string }).agent, 's2');
    assert.equal(inbox.cardDetail('c2').answer?.comment, 'That.');
  });

  // An answer may carry images, as it may on /answer, so the two routes read as large a body as that one does.
  for (const route of ['forward', 'hand-over']) {
    it(`take an answer with an image over 1 MB on /${route}, and refuse a body over the card limit with the card unmoved`, async () => {
      const { call, post, owner: page, agentA, inbox } = await httpInbox();
      await post(agentA, { id: 'c1', title: 'Which one?' });
      const image = (bytes: number) => ({ src: `data:image/png;base64,${Buffer.alloc(bytes).toString('base64')}`, name: 'shot.png', field: 'comment' });
      const over = await call('POST', `/v1/cards/c1/${route}`, { token: page, body: { to: 's2', answer: { comment: 'x'.repeat(16_000_000), version: 1 } } });
      assert.equal(over.status, 413);
      assert.equal(inbox.cardDetail('c1').answer, undefined);
      assert.equal(inbox.getCard('c1').agent, 's1');
      const sent = await call('POST', `/v1/cards/c1/${route}`, { token: page, body: { to: 's2', answer: { comment: 'Look.', images: [image(1_500_000)], version: 1 } } });
      assert.ok(sent.ok, `${sent.status} ${await sent.clone().text()}`);
      assert.equal(inbox.cardDetail('c1').answer?.images?.length, 1);
    });
  }
});
