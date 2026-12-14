import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, InboxError, PRESENCE_GRACE_MS, PRESENCE_KEEP_MS, cardState, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { AgentEvent, PageEvent, Presence } from '../../src/core/types.ts';

function setup() {
  let t = 1000;
  const store = new MemoryStorage();
  const inbox = new Inbox(store, () => ++t);
  const agentA: Caller = { token: 'ta', role: 'agent' };
  const agentB: Caller = { token: 'tb', role: 'agent' };
  return { inbox, store, agentA, agentB };
}

describe('cards', () => {
  it('stores a card with defaults and a version', () => {
    const { inbox, agentA } = setup();
    const card = inbox.postCard(agentA, { agent: 's1', title: 'Pick a name' });
    assert.equal(card.priority, 'soon');
    assert.equal(card.version, 1);
    assert.equal(card.deliver, 'stream');
    assert.equal(cardState(card, undefined), 'open');
  });

  it('revises a card in place and keeps its creation time', () => {
    const { inbox, agentA } = setup();
    const first = inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'v1' });
    const second = inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'v2' });
    assert.equal(second.version, 2);
    assert.equal(second.createdAt, first.createdAt);
  });

  it('refuses a card without a title or an agent', () => {
    const { inbox, agentA } = setup();
    assert.throws(() => inbox.postCard(agentA, { agent: 's1', title: ' ' }), InboxError);
    assert.throws(() => inbox.postCard(agentA, { agent: '', title: 'x' }), InboxError);
  });

  it('keeps one client from changing the card of another', () => {
    const { inbox, agentA, agentB } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'mine' });
    assert.throws(() => inbox.postCard(agentB, { id: 'c1', agent: 's2', title: 'theirs' }), /another client/);
    assert.throws(() => inbox.close(agentB, 'c1', 'retracted', 'no'), /another client/);
  });

  it('links a follow-up both ways', () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'first' });
    inbox.postCard(agentA, { id: 'c2', agent: 's1', title: 'second', follows: 'c1' });
    assert.equal(inbox.getCard('c1').followedBy, 'c2');
    assert.equal(inbox.getCard('c2').follows, 'c1');
  });

  it('lets an agent list only its own cards', () => {
    const { inbox, agentA, agentB } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'a' });
    inbox.postCard(agentB, { id: 'c2', agent: 's2', title: 'b' });
    assert.deepEqual(inbox.listCards(agentA).results.map((x) => x.card.id), ['c1']);
    assert.equal(inbox.listCards({ token: 'o', role: 'owner' }).results.length, 2);
  });
});

describe('delivery', () => {
  it('delivers an answer at once to the listening agent, then marks it read on ack', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    const got: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => got.push(ev));
    const saved = await inbox.answer('c1', { values: { choice: 'o1' }, comment: ' ok ' });
    assert.equal(saved.comment, 'ok');
    assert.ok(saved.deliveredAt);
    const ev = got.find((e) => e.type === 'answer');
    assert.ok(ev && ev.type === 'answer');
    assert.equal(ev.card.token, undefined, 'the token id never leaves the inbox');
    assert.equal(cardState(inbox.getCard('c1'), saved), 'delivered');
    const read = inbox.ack(agentA, 'c1');
    assert.ok(read.readAt);
  });

  it('keeps an answer for an offline agent and delivers it when the session returns', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    const saved = await inbox.answer('c1', {});
    assert.equal(saved.deliveredAt, null);
    assert.equal(inbox.deadLetters().length, 1);
    const got: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => got.push(ev));
    assert.equal(got.filter((e) => e.type === 'answer').length, 1);
    assert.equal(inbox.deadLetters().length, 0);
  });

  it('greets a new connection with hello, and a resumed one without, while it still delivers what waited', async () => {
    const { inbox, agentA } = setup();
    const fresh: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => fresh.push(ev), 'i1');
    assert.deepEqual(fresh.map((e) => e.type), ['hello']);
    inbox.postCard(agentA, { id: 'c1', agent: 's2', title: 'q' });
    await inbox.answer('c1', {});
    const resumed: AgentEvent[] = [];
    inbox.connect(agentA, 's2', (ev) => resumed.push(ev), 'i2', { resumed: true });
    assert.deepEqual(resumed.map((e) => e.type), ['answer'], 'a socket the platform rebuilt already had its hello');
  });

  it('never sends an answer to another agent, or to another client with the same agent name', async () => {
    const { inbox, agentA, agentB } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    const other: AgentEvent[] = [];
    inbox.connect(agentA, 's2', (ev) => other.push(ev));
    inbox.connect(agentB, 's1', (ev) => other.push(ev));
    await inbox.answer('c1', {});
    assert.equal(other.filter((e) => e.type === 'answer').length, 0);
  });

  it('hands an unclaimed answer to a successor agent', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 'old', title: 'q' });
    await inbox.answer('c1', {});
    const got: AgentEvent[] = [];
    inbox.connect(agentA, 'new', (ev) => got.push(ev));
    inbox.claim(agentA, 'c1', 'new');
    assert.equal(got.filter((e) => e.type === 'answer').length, 1);
  });

  it('marks an agent offline a short grace after its last stream closes', () => {
    let t = 0;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    const agentA: Caller = { token: 'ta', role: 'agent' };
    const close1 = inbox.connect(agentA, 's1', () => {});
    const close2 = inbox.connect(agentA, 's1', () => {});
    close1();
    close2();
    t += PRESENCE_GRACE_MS - 1;
    inbox.sweep();
    assert.equal(inbox.isOnline('s1'), true, 'a reconnect inside the grace keeps the agent online');
    t += 1;
    inbox.sweep();
    assert.equal(inbox.isOnline('s1'), false);
  });

  it('keeps an agent online across a quick reconnect, such as the next long-poll', () => {
    let t = 0;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    const agentA: Caller = { token: 'ta', role: 'agent' };
    inbox.connect(agentA, 's1', () => {})();
    t += 500;
    inbox.connect(agentA, 's1', () => {});
    // Nothing else waits, so only a closing time the reconnect left behind could set a deadline, and it must not.
    assert.equal(inbox.nextDeadline(), undefined);
    t += PRESENCE_GRACE_MS * 2;
    inbox.sweep();
    assert.equal(inbox.isOnline('s1'), true);
  });

  it('keeps the origin a connection reports on the presence, across a disconnect and a reconnect', () => {
    let t = 0;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    const agentA: Caller = { token: 'ta', role: 'agent' };
    const close = inbox.connect(agentA, 's1', () => {}, undefined, { origin: { harness: 'claude-code', session: 's1', name: 'Rename the retry flag', host: 'laptop', cwd: '/src/inbox', herdrPane: 'w7:p2' } });
    // The row keeps what labels the session and opens its pane, and drops the fields only a card's origin carries.
    assert.deepEqual(inbox.state().presence['s1']?.origin, { harness: 'claude-code', session: 's1', name: 'Rename the retry flag', host: 'laptop', herdrPane: 'w7:p2' });
    close();
    t += PRESENCE_GRACE_MS * 2;
    inbox.sweep();
    assert.equal(inbox.state().presence['s1']?.origin?.name, 'Rename the retry flag');
    // A connection that says nothing about its session keeps the name the row already has.
    inbox.connect(agentA, 's1', () => {});
    assert.equal(inbox.state().presence['s1']?.origin?.name, 'Rename the retry flag');
    // A connection that reports another origin replaces it, as one from a renamed session does.
    inbox.connect(agentA, 's1', () => {}, undefined, { origin: { name: 'Ship the release' } });
    assert.deepEqual(inbox.state().presence['s1']?.origin, { name: 'Ship the release' });
  });

  it('takes no origin from a connection that sends something that is not an origin', () => {
    const { inbox, agentA } = setup();
    inbox.connect(agentA, 's1', () => {}, undefined, { origin: 'a page address' });
    assert.equal(inbox.state().presence['s1']?.origin, undefined);
    assert.equal(inbox.isOnline('s1'), true);
  });

  it('keeps Channel off on the presence across a disconnect and a reconnect', () => {
    let t = 0;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    const agentA: Caller = { token: 'ta', role: 'agent' };
    const close = inbox.connect(agentA, 's1', () => {}, undefined, { channelOff: true });
    assert.equal(inbox.state().presence['s1']?.channelOff, true);
    close();
    t += PRESENCE_GRACE_MS * 2;
    inbox.sweep();
    assert.equal(inbox.state().presence['s1']?.channelOff, true);
    inbox.connect(agentA, 's1', () => {});
    assert.equal(inbox.state().presence['s1']?.channelOff, true);
  });

  it('force-sends an unread answer again', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    const got: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => got.push(ev));
    await inbox.answer('c1', {});
    const forced = inbox.force('c1');
    assert.equal(forced.delivery, 'force');
    assert.ok(forced.forcedAt);
    assert.equal(got.filter((e) => e.type === 'answer').length, 2);
  });

  it('keeps earlier answers when the person answers again', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    await inbox.answer('c1', { comment: 'one' });
    const second = await inbox.answer('c1', { comment: 'two' });
    assert.deepEqual(second.previous.map((p) => p.comment), ['one']);
  });

  it('marks everyone offline after a restart', () => {
    const { store, agentA } = setup();
    const first = new Inbox(store);
    first.connect(agentA, 's1', () => {});
    assert.equal(new Inbox(store).isOnline('s1'), false);
  });
});

describe('closing', () => {
  it('records who closed the card and why', () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    const closed = inbox.close(agentA, 'c1', 'self-answered', 'Found it in the docs.');
    assert.equal(closed.closed?.kind, 'self-answered');
    assert.equal(cardState(closed, undefined), 'closed');
  });

  it('refuses a conditional close once the person answered', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    await inbox.answer('c1', {});
    assert.throws(() => inbox.close(agentA, 'c1', 'answered-in-terminal', 'x', true), (e: unknown) => e instanceof InboxError && e.status === 409);
  });

  it('still delivers a reply the person sends after the agent closed the card', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    inbox.close(agentA, 'c1', 'retracted', 'Not needed.');
    const got: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => got.push(ev));
    const a = await inbox.answer('c1', { comment: 'one more thing' });
    assert.equal(cardState(inbox.getCard('c1'), a), 'delivered');
    assert.equal(got.filter((e) => e.type === 'answer').length, 1);
  });
});

describe('pairing', () => {
  it('mints a token once the person approves the system card', async () => {
    const { inbox } = setup();
    const p = inbox.requestPairing('laptop', 'agent');
    assert.match(p.code, /^\d{6}$/);
    const card = inbox.getCard(`pair-${p.id}`);
    assert.equal(card.kind, 'system');
    assert.ok(card.text?.includes(p.code));
    assert.equal(inbox.collectPairing(p.id).status, 'pending');
    await inbox.answer(card.id, { values: { choice: 'approve' } });
    const got = inbox.collectPairing(p.id);
    assert.equal(got.status, 'approved');
    const token = await inbox.authenticate(got.token);
    assert.equal(token?.role, 'agent');
    assert.equal(inbox.collectPairing(p.id).token, undefined, 'the secret is handed out once');
    assert.equal(inbox.getCard(card.id).closed?.kind, 'resolved');
  });

  it('mints one token when the person approves twice at once', async () => {
    const { inbox } = setup();
    const p = inbox.requestPairing('laptop', 'agent');
    await Promise.all([
      inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' } }),
      inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' } }),
    ]);
    assert.equal(inbox.listTokens().length, 1);
  });

  it('mints nothing when the person denies', async () => {
    const { inbox } = setup();
    const p = inbox.requestPairing('phone', 'owner');
    await inbox.answer(`pair-${p.id}`, { values: { choice: 'deny' } });
    assert.deepEqual(inbox.collectPairing(p.id), { status: 'denied' });
    assert.equal(inbox.listTokens().length, 0);
  });

  it('limits how many requests can wait', () => {
    const { inbox } = setup();
    for (let i = 0; i < 5; i++) inbox.requestPairing(`c${i}`, 'agent');
    assert.throws(() => inbox.requestPairing('one too many', 'agent'), /too many/);
  });

  it('keeps agents from posting as the system', () => {
    const { inbox, agentA } = setup();
    assert.throws(() => inbox.postCard(agentA, { agent: 'system', title: 'Pair me' }), /reserved/);
  });

  it('expires a request nobody answered', () => {
    let t = 0;
    const inbox = new Inbox(new MemoryStorage(), () => t);
    const p = inbox.requestPairing('old', 'agent');
    t = 11 * 60 * 1000;
    inbox.sweep();
    assert.equal(inbox.collectPairing(p.id).status, 'denied');
  });

  it('rejects a wrong or revoked secret', async () => {
    const { inbox } = setup();
    const { token, secret } = await inbox.createToken('x', 'agent');
    assert.equal(await inbox.authenticate(`${token.id}.wrong`), undefined);
    inbox.revokeToken(token.id);
    assert.equal(await inbox.authenticate(secret), undefined);
  });
});

describe('pages', () => {
  it('tells pages about each change', async () => {
    const { inbox, agentA } = setup();
    const events: PageEvent[] = [];
    inbox.subscribePage((e) => events.push(e));
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    await inbox.answer('c1', {});
    assert.ok(events.filter((e) => e.type === 'change' && e.card === 'c1').length >= 2);
  });

  it('searches card text and answers', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'Which database?', text: 'Postgres or SQLite' });
    await inbox.answer('c1', { comment: 'SQLite for the laptop build' });
    assert.equal(inbox.search('laptop').results[0]?.card.id, 'c1');
    assert.equal(inbox.search('nothing-like-this').results.length, 0);
  });
});

describe('an answer delivered to a process that never read it', () => {
  it('goes again to the next process of the same agent, and never twice to the same process', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'r1', agent: 's1', title: 'q' });
    const old: AgentEvent[] = [];
    const closeOld = inbox.connect(agentA, 's1', (ev) => old.push(ev), 'proc-1');
    await inbox.answer('r1', { values: { choice: 'o1' } });
    assert.equal(old.filter((e) => e.type === 'answer').length, 1);
    closeOld();
    // The same process reconnects after a network drop: it already has the answer.
    const again: AgentEvent[] = [];
    const closeAgain = inbox.connect(agentA, 's1', (ev) => again.push(ev), 'proc-1');
    assert.equal(again.filter((e) => e.type === 'answer').length, 0);
    closeAgain();
    // A restarted session is a new process: it gets the unread answer.
    const fresh: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => fresh.push(ev), 'proc-2');
    const ev = fresh.find((e) => e.type === 'answer');
    assert.ok(ev && ev.type === 'answer' && ev.card.id === 'r1');
    inbox.ack(agentA, 'r1');
    const later: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (e) => later.push(e), 'proc-3');
    assert.equal(later.filter((e) => e.type === 'answer').length, 0, 'a read answer is never sent again');
  });
});

describe('clearing the inbox', () => {
  const owner: Caller = { token: 'o', role: 'owner' };
  it('archives the cards you dealt with, keeps the waiting ones, and search still finds the archived ones', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'waits', agent: 's1', title: 'Still waiting' });
    inbox.postCard(agentA, { id: 'done', agent: 's1', title: 'Answered elephant' });
    inbox.postCard(agentA, { id: 'gone', agent: 's1', title: 'Retracted' });
    await inbox.answer('done', { values: { choice: 'o1' } });
    inbox.close(agentA, 'gone', 'retracted', 'Not needed.');
    assert.deepEqual(inbox.archive(owner), { archived: 2 });
    assert.deepEqual(inbox.state().cards.map((c) => c.id).sort(), ['waits']);
    assert.equal(inbox.search('elephant').results[0]?.card.id, 'done');
    assert.equal(inbox.state().answers['done'], undefined);
    assert.throws(() => inbox.archive(agentA), (e: InboxError) => e.status === 403);
  });

  it('clears only the states its list names, and refuses a state it does not clear', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'waits', agent: 's1', title: 'Still waiting' });
    inbox.postCard(agentA, { id: 'outbox', agent: 's1', title: 'Answered, not read yet' });
    inbox.postCard(agentA, { id: 'read', agent: 's1', title: 'Answered and read' });
    inbox.postCard(agentA, { id: 'gone', agent: 's1', title: 'Retracted' });
    await inbox.answer('outbox', { values: {} });
    await inbox.answer('read', { values: {} });
    inbox.ack(agentA, 'read');
    inbox.close(agentA, 'gone', 'retracted', 'Not needed.');
    assert.deepEqual(inbox.archive(owner, ['read', 'closed']), { archived: 2 });
    assert.deepEqual(inbox.state().cards.map((c) => c.id).sort(), ['outbox', 'waits']);
    assert.throws(() => inbox.archive(owner, ['open']), (e: InboxError) => e.status === 400);
    assert.deepEqual(inbox.archive(owner, ['answered', 'delivered']), { archived: 1 }, 'the route still clears an unread answer when its body names that state');
    assert.deepEqual(inbox.state().cards.map((c) => c.id), ['waits']);
    assert.throws(() => inbox.archive(owner, []), (e: InboxError) => e.status === 400);
  });

  it("leaves a handed-over card for its new agent, and clears it once that agent reads the answer", async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'moved', agent: 's1', title: 'Handed over' });
    inbox.handOver(owner, 'moved', { to: 's2' });
    assert.deepEqual(inbox.archive(owner, ['read', 'closed']), { archived: 0 });
    await inbox.answer('moved', { values: {} });
    inbox.ack(agentA, 'moved');
    assert.deepEqual(inbox.archive(owner, ['read', 'closed']), { archived: 1 });
  });

  it('brings an archived card back when its agent revises it', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'a1', agent: 's1', title: 'v1' });
    await inbox.answer('a1', {});
    inbox.archive(owner);
    inbox.postCard(agentA, { id: 'a1', agent: 's1', title: 'v2' });
    assert.deepEqual(inbox.state().cards.map((c) => c.id), ['a1']);
  });

  it('reset removes every card and answer, and keeps tokens, templates and settings', async () => {
    const { inbox, agentA } = setup();
    inbox.saveTemplate('t', 'root = TextContent("x")');
    inbox.postCard(agentA, { id: 'r1', agent: 's1', title: 'Reset me' });
    await inbox.answer('r1', {});
    await assert.rejects(inbox.reset(agentA), (e: InboxError) => e.status === 403);
    assert.deepEqual(await inbox.reset(owner), { removed: 1 });
    assert.equal(inbox.state().cards.length, 0);
    assert.equal(Object.keys(inbox.state().answers).length, 0);
    assert.equal(inbox.search('Reset').results.length, 0);
    assert.ok(inbox.getTemplate('t'));
  });
});

describe('an answer delivered to two processes of one agent at once', () => {
  it('goes to neither of them again when they reconnect', async () => {
    const { inbox, agentA } = setup();
    inbox.postCard(agentA, { id: 'two', agent: 's1', title: 'q' });
    const closeA = inbox.connect(agentA, 's1', () => {}, 'proc-a');
    const closeB = inbox.connect(agentA, 's1', () => {}, 'proc-b');
    await inbox.answer('two', {});
    closeA(); closeB();
    for (const instance of ['proc-a', 'proc-b']) {
      const got: AgentEvent[] = [];
      inbox.connect(agentA, 's1', (e) => got.push(e), instance)();
      assert.equal(got.filter((e) => e.type === 'answer').length, 0, instance);
    }
  });
});

describe('presence pruning', () => {
  function present() {
    let t = 1_000_000_000_000;
    const store = new MemoryStorage();
    const inbox = new Inbox(store, () => t);
    const agentA: Caller = { token: 'ta', role: 'agent' };
    return { inbox, store, agentA, now: () => t };
  }

  it('prunes the row of an agent offline for 30 days, and keeps a younger one', () => {
    const { inbox, store, now } = present();
    store.put<Presence>('presence', 'old', { agent: 'old', online: false, lastSeen: now() - PRESENCE_KEEP_MS - 60_000 });
    store.put<Presence>('presence', 'young', { agent: 'young', online: false, lastSeen: now() - PRESENCE_KEEP_MS + 60_000 });
    inbox.sweep();
    assert.equal(store.get<Presence>('presence', 'old'), undefined);
    assert.equal(store.get<Presence>('presence', 'young')?.agent, 'young');
  });

  it('keeps the row of an online agent however old its lastSeen', () => {
    const { inbox, store, now } = present();
    store.put<Presence>('presence', 's1', { agent: 's1', online: true, lastSeen: now() - PRESENCE_KEEP_MS * 3 });
    inbox.sweep();
    assert.equal(store.get<Presence>('presence', 's1')?.online, true);
  });

  it('gives a reconnecting agent a fresh row, and its waiting answer', async () => {
    const { inbox, store, agentA } = present();
    inbox.postCard(agentA, { id: 'c1', agent: 's1', title: 'q' });
    store.put<Presence>('presence', 's1', { agent: 's1', online: false, lastSeen: 0 });
    const saved = await inbox.answer('c1', { values: { choice: 'o1' } });
    inbox.sweep();
    assert.equal(store.get<Presence>('presence', 's1'), undefined, 'the stale row is gone');
    const got: AgentEvent[] = [];
    inbox.connect(agentA, 's1', (ev) => got.push(ev));
    assert.equal(store.get<Presence>('presence', 's1')?.online, true, 'the connect writes a fresh row');
    assert.equal(got.filter((e) => e.type === 'answer').length, 1, 'the answer that waited still reaches the agent');
    assert.ok(saved.savedAt);
  });

  it('leaves a row no client reads out of the state, and prunes it once its 30 days are up', () => {
    const { inbox, store, now } = present();
    store.put<Presence>('presence', 'old', { agent: 'old', online: false, lastSeen: now() - PRESENCE_KEEP_MS - 60_000 });
    assert.deepEqual(Object.keys(inbox.summaryState().presence), [], 'a session gone days ago is not in the state');
    assert.equal(store.get<Presence>('presence', 'old')?.agent, 'old', 'the inbox keeps its row until the sweep');
    inbox.sweep();
    assert.equal(store.get<Presence>('presence', 'old'), undefined, 'the sweep prunes the row, and the search no longer finds it');
  });

  it('arms the next sweep for the earliest presence expiry', () => {
    const { inbox, store, now } = present();
    store.put<Presence>('presence', 'old', { agent: 'old', online: true, lastSeen: now() - 10 });
    store.put<Presence>('presence', 's1', { agent: 's1', online: false, lastSeen: now() - PRESENCE_KEEP_MS + 60_000 });
    assert.equal(inbox.nextDeadline(), now() + 60_000);
  });
});


describe('saved templates and widgets', () => {
  it('records the agent that saved each version, so the page can name it', () => {
    const { inbox } = setup();
    inbox.saveTemplate('plan', 'root = TextContent("one")', 'Make it shorter', { agent: 'claude:planner' });
    const saved = inbox.saveTemplate('plan', 'root = TextContent("two")', undefined, { agent: 'pi:planner' });
    assert.deepEqual(saved.versions.map((v) => v.agent), ['claude:planner', 'pi:planner']);
    const widget = inbox.saveWidget('pr', 'root = Card([])', undefined, { agent: 'claude:reviewer', when: 'When a card reviews a pull request.' });
    assert.equal(widget.versions[0]!.agent, 'claude:reviewer');
    assert.equal(widget.versions[0]!.when, 'When a card reviews a pull request.');
  });

  it('keeps a version no agent signed as one with no agent, as an older inbox wrote it', () => {
    const { inbox } = setup();
    assert.equal(inbox.saveTemplate('bare', 'root = TextContent("x")').versions[0]!.agent, undefined);
  });

  it('refuses an agent longer than the inbox keeps on a card', () => {
    const { inbox } = setup();
    assert.throws(() => inbox.saveTemplate('long', 'root = TextContent("x")', undefined, { agent: 'a'.repeat(81) }), InboxError);
  });
});
