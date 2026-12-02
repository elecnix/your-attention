// The notice that a card changed hands, between a real inbox and the client: the inbox sends it to each connection
// until the session acknowledges it, and the client lets a copy through when it could not get the notice acknowledged.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { start, until, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h.stop(); });

/** The events of one type a stream received about one card. The caller says how an event of that type names the card: a
 * notice names it in `card.id`, and a forwarded copy names it in the text it carries, since its own id is the copy's. */
const received = <T extends AgentEvent['type']>(events: AgentEvent[], type: T, named: (e: Extract<AgentEvent, { type: T }>) => boolean) =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type && named(e as Extract<AgentEvent, { type: T }>));
const notices = (events: AgentEvent[], card: string) => received(events, 'reassigned', (e) => e.card.id === card);
const departures = (events: AgentEvent[], card: string) => received(events, 'handed-over', (e) => e.card.id === card);
const copies = (events: AgentEvent[], card: string) => received(events, 'card', (e) => e.card.text?.includes(`[[${card}]]`) === true);

describe('the notice of a card that changed hands', () => {
  it('reaches the handler again on the next connection when its acknowledgment failed', async () => {
    const client = new Client({ url: h.server.url, token: h.agentToken });
    await client.post({ id: 'rn-1', agent: 'claude:child', title: 'Which schema?' });
    assert.equal((await h.owner('POST', '/v1/cards/rn-1/reassign', { to: 'claude:parent', why: 'child retired' })).status, 200);
    const first = h.listen(client, 'claude:parent');
    const [notice] = await until(() => { const n = notices(first.events, 'rn-1'); return n.length ? n : undefined; });
    first.stop();
    await first.ended;
    // The acknowledgment fails, as when the inbox is out of reach for that one request.
    const call = (client as unknown as { call: unknown }).call;
    (client as unknown as { call: () => Promise<never> }).call = () => Promise.reject(new Error('the inbox is out of reach'));
    await assert.rejects(client.ackNotice(notice!), /out of reach/);
    (client as unknown as { call: unknown }).call = call;
    // The inbox still waits for the acknowledgment, so the next connection brings the notice, and the client lets it through.
    const second = h.listen(client, 'claude:parent');
    const [again] = await until(() => { const n = notices(second.events, 'rn-1'); return n.length ? n : undefined; });
    await client.ackNotice(again!);
    second.stop();
    await second.ended;
    // Once acknowledged, a connection hears nothing more of it.
    const third = h.listen(new Client({ url: h.server.url, token: h.agentToken }), 'claude:parent');
    await until(() => third.events.find((e) => e.type === 'hello'));
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(notices(third.events, 'rn-1').length, 0);
    third.stop();
  });

  it('reaches an ancestor paired on another machine, whose credential the card did not have (#204)', async () => {
    // The card belongs to this machine's agent token, and its ancestor runs on a machine paired separately.
    const other = await h.server.inbox.createToken('another laptop', 'agent');
    assert.equal((await h.postAsAgent({ id: 'rn-remote', agent: 'claude:child', title: 'Which schema?' })).status, 201);
    assert.equal((await h.owner('POST', '/v1/cards/rn-remote/answer', { comment: 'The second one.' })).status, 200);
    const far = new Client({ url: h.server.url, token: other.secret });
    const listener = h.listen(far, 'claude:far-parent');
    try {
      await until(async () => (await h.stored()).presence['claude:far-parent']?.online);
      assert.equal((await h.owner('POST', '/v1/cards/rn-remote/reassign', { to: 'claude:far-parent', why: 'child retired' })).status, 200);
      const notice = await until(() => notices(listener.events, 'rn-remote')[0]);
      assert.equal(notice.why, 'child retired');
      const answer = await until(() => listener.events.find((e) => e.type === 'answer' && e.card.id === 'rn-remote'));
      assert.ok(answer.type === 'answer');
      assert.equal(answer.answer.comment, 'The second one.', 'the answer the retired agent never received follows the card');
      // The state a page reads never carries the connection credential the move recorded.
      assert.equal((await h.stored()).presence['claude:far-parent']?.token, undefined);
    } finally { listener.stop(); }
  });

  it('tells both agents when the person hands a card over: the one that took it, and the one that lost it', async () => {
    const child = new Client({ url: h.server.url, token: h.agentToken });
    const parent = new Client({ url: h.server.url, token: h.agentToken });
    assert.equal((await h.postAsAgent({ id: 'rn-hand-over', agent: 'claude:child', title: 'Which schema?' })).status, 201);
    const lost = h.listen(child, 'claude:child');
    const took = h.listen(parent, 'claude:parent');
    try {
      await until(async () => (await h.stored()).presence['claude:parent']?.online);
      const moved = await h.owner('POST', '/v1/cards/rn-hand-over/hand-over', { to: 'claude:parent' });
      assert.equal(moved.status, 200);
      const arrival = await until(() => notices(took.events, 'rn-hand-over')[0]);
      assert.equal(arrival.by, 'person', 'the agent that took the card reads the move as the person\'s');
      assert.equal(arrival.from, 'claude:child');
      const departure = await until(() => departures(lost.events, 'rn-hand-over')[0]);
      assert.equal(departure.from, 'claude:child');
      assert.equal(departure.to, 'claude:parent');
      // Each agent acknowledges its own notice, and the card's state stays waiting on the person.
      await parent.ackNotice(arrival);
      await child.ackDeparture(departure);
      assert.equal((await h.card('rn-hand-over'))?.agent, 'claude:parent');
      // The answer goes to the agent that took the card, and the agent that lost it hears no answer.
      assert.equal((await h.owner('POST', '/v1/cards/rn-hand-over/answer', { comment: 'The second one.' })).status, 200);
      const answer = await until(() => took.events.find((e) => e.type === 'answer' && e.card.id === 'rn-hand-over'));
      assert.ok(answer.type === 'answer');
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(lost.events.filter((e) => e.type === 'answer' && e.card.id === 'rn-hand-over').length, 0);
      // An acknowledged departure notice does not come again on the next connection.
      lost.stop();
      await lost.ended;
      const again = h.listen(child, 'claude:child');
      await until(() => again.events.find((e) => e.type === 'hello'));
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(departures(again.events, 'rn-hand-over').length, 0);
      again.stop();
    } finally {
      lost.stop();
      took.stop();
    }
  });

  it('sends a forwarded copy to the agent the person picks, and leaves the card and its agent alone', async () => {
    const child = new Client({ url: h.server.url, token: h.agentToken });
    const other = new Client({ url: h.server.url, token: h.agentToken });
    assert.equal((await h.postAsAgent({ id: 'rn-copy', agent: 'claude:child', title: 'Which schema?', text: 'Two migrations are ready.' })).status, 201);
    const holder = h.listen(child, 'claude:child');
    const recipient = h.listen(other, 'claude:copy-taker');
    try {
      await until(async () => (await h.stored()).presence['claude:copy-taker']?.online);
      const forward = await h.owner('POST', '/v1/cards/rn-copy/forward', { to: 'claude:copy-taker', note: 'For your review.' });
      assert.equal(forward.status, 201);
      const copy = await until(() => copies(recipient.events, 'rn-copy')[0]);
      assert.equal(copy.card.title, 'Forwarded: Which schema?');
      assert.ok(copy.card.text?.includes('Two migrations are ready.'));
      assert.ok(copy.card.text?.includes('For your review.'));
      assert.deepEqual(copy.forwardOf, { id: 'rn-copy', agent: 'claude:child', title: 'Which schema?' });
      // The card stayed with its agent, and nothing reached the session that holds it: no arrival, no departure.
      await new Promise((r) => setTimeout(r, 200));
      assert.equal((await h.card('rn-copy'))?.agent, 'claude:child');
      assert.equal(holder.events.filter((e) => e.type === 'reassigned' || e.type === 'handed-over').length, 0);
      // The recipient acknowledges the copy as it acknowledges a card the person sent, and hears it no more.
      await other.ackSent(copy);
      assert.equal((await h.owner('GET', '/v1/cards/rn-copy')).status, 200);
    } finally {
      holder.stop();
      recipient.stop();
    }
  });

  it('drops a second copy of a notice the handler already has, while its acknowledgment is still to come', async () => {
    const client = new Client({ url: h.server.url, token: h.agentToken });
    await client.post({ id: 'rn-2', agent: 'claude:child', title: 'Which port?' });
    await h.owner('POST', '/v1/cards/rn-2/reassign', { to: 'claude:parent2', why: 'child retired' });
    const first = h.listen(client, 'claude:parent2');
    await until(() => notices(first.events, 'rn-2')[0]);
    first.stop();
    await first.ended;
    const second = h.listen(client, 'claude:parent2');
    await until(() => second.events.find((e) => e.type === 'hello'));
    // The inbox sends a waiting notice right after the hello, so a short wait lets a copy arrive if the client kept it.
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(notices(second.events, 'rn-2').length, 0, 'the inbox sent the copy, and the client dropped it');
    second.stop();
  });
});
