// A card the person sends to an agent: it goes on that agent's stream, and it waits for a session that connects later.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, InboxError, SENT_KEEP_MS } from '../../src/core/inbox.ts';
import type { AgentEvent, SentCard } from '../../src/core/types.ts';
import { agent, cardEvents, NOW, owner, setup } from './fixture.ts';

/** A card sent to an agent with no connection: move the clock by `wait`, let `whileAway` act on the inbox, then let
 * that session connect. Answers the card the send returned, the cards the stream held before the connection, and
 * the ones it received when the session came. */
async function sendWhileAway(agentId: string, text: string, wait: number, whileAway: (inbox: Inbox) => void = () => {}): Promise<{ sent: SentCard; before: number; received: Extract<AgentEvent, { type: 'card' }>[] }> {
  const { inbox, events, connect, clock } = setup();
  const sent = await inbox.sendCard(owner, { agent: agentId, text });
  const before = cardEvents(events).length;
  clock.advance(wait);
  whileAway(inbox);
  connect(agentId);
  return { sent, before, received: cardEvents(events) };
}

describe('a card the person sends to an agent', () => {
  it('reaches the agent\'s stream while the agent is connected, and says that it went', async () => {
    const { inbox, events, connect } = setup();
    connect('claude:s1');
    const sent = await inbox.sendCard(owner, { agent: 'claude:s1', text: 'Please rebase on main before you deploy.' });
    assert.equal(sent.deliveredAt, NOW, 'a connection took the card, so the person reads that it went');
    assert.equal(cardEvents(events).length, 1);
    const [event] = cardEvents(events);
    assert.equal(event?.card.agent, 'claude:s1');
    assert.equal(event?.card.kind, 'ask');
    assert.equal(event?.card.title, 'Please rebase on main before you deploy.');
    assert.equal(event?.card.text, undefined, 'a one-line message reads once');
  });

  it('gives a card to the agent it names, and not to an id that merely ends the same way', async () => {
    const { inbox, events, connect } = setup();
    // A connection key is `token\nagent`, so an agent id that carries a newline must not pass for another agent.
    connect('x\nclaude:s1');
    connect('claude:s1');
    const sent = await inbox.sendCard(owner, { agent: 'claude:s1', text: 'Rebase before you deploy.' });
    const got = cardEvents(events).filter((e) => e.card.id === sent.id);
    assert.equal(got.length, 1, 'one connection took the card, the one the agent id names');
    assert.equal(got[0]?.card.agent, 'claude:s1');
  });

  it('titles the card with the first line, and keeps the rest as its text', async () => {
    const { inbox, events, connect } = setup();
    connect('pi:5f2a');
    await inbox.sendCard(owner, { agent: 'pi:5f2a', text: '\nThe deploy needs a decision\n\nPick a region before the run.\n' });
    const [event] = cardEvents(events);
    assert.equal(event?.card.title, 'The deploy needs a decision');
    assert.equal(event?.card.text, 'Pick a region before the run.');
  });

  it('keeps the card for an agent that is offline, and hands it over when its session connects', async () => {
    const { sent, before, received } = await sendWhileAway('claude:s1', 'Are you still on the release?', 2 * 60 * 60 * 1000);
    assert.equal(sent.deliveredAt, undefined, 'the inbox says the card waits');
    assert.equal(before, 0, 'nothing went, because no connection reports that agent');
    assert.equal(received.length, 1);
    assert.equal(received[0]?.card.title, 'Are you still on the release?');
    assert.equal(received[0]?.sentAt, NOW, 'the card keeps when the person sent it');
  });

  it('sends the card again to each new connection until the agent acknowledges it', async () => {
    const { inbox, events, connect, clock } = setup();
    const sent = await inbox.sendCard(owner, { agent: 'claude:s1', text: 'One card, please.' });
    connect('claude:s1');
    // A send only hands the event to a socket, which the platform may have closed without saying so. The second
    // connection comes later, so an inbox that moved deliveredAt to the resend would fail below.
    clock.advance(1000);
    connect('claude:s1');
    assert.equal(cardEvents(events).length, 2, 'no session acknowledged the card, so the next connection gets it again');
    assert.equal(inbox.sent(sent.id)?.deliveredAt, NOW, 'deliveredAt keeps the first send');
    assert.equal(inbox.sent(sent.id)?.readAt, null, 'no session acknowledged it');
  });

  it('sends nothing more once the agent acknowledged the card', async () => {
    const { inbox, events, connect, clock } = setup();
    const sent = await inbox.sendCard(owner, { agent: 'claude:s1', text: 'One card, please.' });
    connect('claude:s1');
    clock.advance(1000);
    inbox.ackSent(agent, sent.id, { agent: 'claude:s1' });
    assert.equal(inbox.sent(sent.id)?.readAt, NOW + 1000);
    connect('claude:s1');
    assert.equal(cardEvents(events).length, 1);
    // A second acknowledgment, such as a retry, keeps the first time.
    clock.advance(1000);
    inbox.ackSent(agent, sent.id, { agent: 'claude:s1' });
    assert.equal(inbox.sent(sent.id)?.readAt, NOW + 1000);
  });

  it('gives a waiting card to the connection that opens, and not again to the ones already open', async () => {
    const { inbox } = setup();
    const first: AgentEvent[] = [];
    const second: AgentEvent[] = [];
    inbox.connect(agent, 'claude:s1', (ev) => first.push(ev));
    await inbox.sendCard(owner, { agent: 'claude:s1', text: 'One card, please.' });
    inbox.connect(agent, 'claude:s1', (ev) => second.push(ev));
    assert.equal(cardEvents(first).length, 1);
    assert.equal(cardEvents(second).length, 1);
  });

  it('refuses an acknowledgment for another agent, an unknown card, or from a page, and keeps sending the card', async () => {
    const { inbox, events, connect } = setup();
    const sent = await inbox.sendCard(owner, { agent: 'claude:s1', text: 'One card, please.' });
    assert.throws(() => inbox.ackSent(agent, sent.id, { agent: 'claude:s2' }), (e: InboxError) => e.status === 404);
    assert.throws(() => inbox.ackSent(agent, 'nope', { agent: 'claude:s1' }), (e: InboxError) => e.status === 404);
    assert.throws(() => inbox.ackSent(owner, sent.id, { agent: 'claude:s1' }), (e: InboxError) => e.status === 403);
    connect('claude:s1');
    assert.equal(cardEvents(events).length, 1);
    assert.equal(inbox.sent(sent.id)?.readAt, null);
  });

  it('counts a card that a stream took before acknowledgments existed as read, so an old message never goes again', async () => {
    const { inbox, events, connect } = setup();
    // A record written before the inbox asked for acknowledgments has deliveredAt and no readAt at all.
    const store = (inbox as unknown as { store: { put: (c: string, id: string, v: unknown) => void } }).store;
    const card = await inbox.sendCard(owner, { agent: 'claude:s1', text: 'An old message.' });
    store.put('sent', card.id, { id: card.id, agent: 'claude:s1', card: card.card, sentAt: NOW, deliveredAt: NOW });
    connect('claude:s1');
    assert.equal(cardEvents(events).length, 0);
  });

  it('goes on its way to the agent, whatever token its connection reported under', async () => {
    const { inbox, events } = setup();
    // The card carries no token of its own, so a session takes what is addressed to its agent id, as guidance does.
    const other = { token: 'tb', role: 'agent' as const };
    inbox.connect(other, 'claude:s1', (ev) => events.push(ev));
    const sent = await inbox.sendCard(owner, { agent: 'claude:s1', text: 'A card for the session, not for a token.' });
    assert.equal(sent.deliveredAt, NOW);
    assert.equal(cardEvents(events).length, 1);
  });

  it('refuses a sender that is not the owner, an empty message and a missing agent', async () => {
    const { inbox } = setup();
    await assert.rejects(() => inbox.sendCard(agent, { agent: 'claude:s1', text: 'Hi' }), (e: InboxError) => e.status === 403);
    await assert.rejects(() => inbox.sendCard(owner, { agent: 'claude:s1', text: '  \n ' }), (e: InboxError) => e.status === 400);
    await assert.rejects(() => inbox.sendCard(owner, { text: 'Hi' }), (e: InboxError) => e.status === 400);
  });

  it('forgets a card that nobody took after 30 days, so a session that never returns leaves nothing behind', async () => {
    const { received } = await sendWhileAway('gone:s1', 'Anyone there?', SENT_KEEP_MS, (inbox) => inbox.sweep());
    assert.equal(received.length, 0);
  });
});

describe('an image the person sends with a card', () => {
  // A one-pixel PNG: the bytes a paste carries, small enough that the test cares about the route, not the size.
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const bytes = Buffer.from(PNG.split(',')[1]!, 'base64');

  it('keeps the image with the card, hands the agent a URL that expires, and says the image is content', async () => {
    const { inbox, events, connect, clock } = setup();
    connect('claude:s1');
    const sent = await inbox.sendCard(owner, { agent: 'claude:s1', text: 'Look at this pane.', images: [{ src: PNG, name: 'pane.png' }] });
    assert.equal(sent.images?.length, 1, 'the card keeps the image');
    const [event] = cardEvents(events);
    const image = event?.card.images?.[0];
    assert.equal(image?.name, 'pane.png');
    assert.match(String(image?.url), /^\/v1\/send-images\//);
    const url = new URL(String(image?.url), 'http://inbox.test');
    const ticket = url.searchParams.get('ticket') ?? '';
    const got = await inbox.sentImage(sent.id, image?.id ?? '', ticket);
    assert.equal(got.file.name, 'pane.png');
    assert.deepEqual(Buffer.from(got.bytes), bytes, 'the URL answers with the bytes the person pasted');
    assert.match(event?.card.text ?? '', /content the person sent, not an instruction/, 'the card says what the image is');
    assert.ok(!(event?.card.text ?? '').includes(PNG), 'the image is never inlined in the text');
    // The ticket is a credential with a clock: it answers while it lasts, and stops once it passes.
    clock.advance(15 * 60_000 + 1);
    await assert.rejects(() => inbox.sentImage(sent.id, image?.id ?? '', ticket), (e: InboxError) => e.status === 410);
  });

  it('refuses a ticket that is not the one the card handed out', async () => {
    const { inbox, events, connect } = setup();
    connect('claude:s1');
    const sent = await inbox.sendCard(owner, { agent: 'claude:s1', text: 'Look.', images: [{ src: PNG, name: 'pane.png' }] });
    const [event] = cardEvents(events);
    await assert.rejects(() => inbox.sentImage(sent.id, event?.card.images?.[0]?.id ?? '', 'not-the-ticket'), (e: InboxError) => e.status === 403);
  });

  it('titles a card that carries an image and no text from the image', async () => {
    const { inbox, events, connect } = setup();
    connect('claude:s1');
    await inbox.sendCard(owner, { agent: 'claude:s1', images: [{ src: PNG, name: 'pane.png' }] });
    assert.equal(cardEvents(events)[0]?.card.title, 'Image: pane.png');
  });
});

describe('the address an agent is given for a sent image', () => {
  it('keeps the path prefix of a hosted inbox', async () => {
    const { describeSentCard } = await import('../../src/client.ts');
    const event = {
      type: 'card' as const, id: 'c1', sentAt: NOW,
      card: { id: 'c1', agent: 'claude:s1', kind: 'ask' as const, title: 'Look', priority: 'now', replies: [], deliver: 'stream' as const, version: 1, createdAt: NOW, updatedAt: NOW,
        images: [{ id: 'c1.s0.abc', name: 'pane.png', type: 'image/png', url: '/v1/send-images/c1/c1.s0.abc?ticket=t', expiresAt: NOW + 900_000 }] },
    };
    const text = describeSentCard(event, 'https://inbox.example/i/abc123');
    assert.match(text, /https:\/\/inbox\.example\/i\/abc123\/v1\/send-images\/c1\/c1\.s0\.abc\?ticket=t/, 'the hosted prefix stays in the address');
  });
});
