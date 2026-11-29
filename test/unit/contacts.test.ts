// A card for another person: the address book an accepted invite fills, the relay of a card and its answer, and every
// refusal that keeps a card from reaching someone who never accepted one. SPEC.md#cards-to-another-person holds the
// contract. Two inboxes run in one process here, each dialing the other through the real HTTP handler, and nothing
// reaches the network.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHandler } from '../../src/core/http.ts';
import { Inbox, InboxError, RETRY_GIVE_UP_MS, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import { notifies } from '../../web/queue.js';
import type { AgentEvent, Answer, Contact, ContactInfo, Invite, NewCard, Token } from '../../src/core/types.ts';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

/** One inbox of the pair, with the handlers of both, so a fetch from either side reaches the other through the protocol. */
interface Side {
  inbox: Inbox;
  store: MemoryStorage;
  clock: { t: number };
  owner: Caller;
  agent: Caller;
  address: string;
}

/** What the two inboxes' dialing does: a host in `down` refuses, as an inbox that is off its network does. */
interface Net {
  calls: string[];
  down: Set<string>;
}

async function pair(...addresses: string[]): Promise<{ sides: Side[]; net: Net }> {
  const net: Net = { calls: [], down: new Set() };
  const handlers: Record<string, (req: Request) => Promise<Response>> = {};
  const dial = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    net.calls.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    const handler = handlers[url.host];
    if (!handler || net.down.has(url.host)) return Promise.reject(new TypeError(`fetch failed: ${url.host} does not answer`));
    return handler(new Request(String(input), init));
  };
  const build = async (address: string): Promise<Side> => {
    const store = new MemoryStorage();
    const clock = { t: NOW };
    const inbox = new Inbox(store, () => clock.t, undefined, { fetch: dial });
    handlers[address] = createHandler(inbox);
    const owner = await inbox.createToken('owner', 'owner');
    const agent = await inbox.createToken('agent', 'agent');
    return { inbox, store, clock, owner: { token: owner.token.id, role: 'owner' }, agent: { token: agent.token.id, role: 'agent' }, address };
  };
  const sides = await Promise.all(addresses.map(build));
  return { sides, net };
}

/** The two inboxes most tests need: the person who invites, and the person who accepts. */
async function two(): Promise<{ n: Side; a: Side; net: Net }> {
  const { sides, net } = await pair('n.test', 'a.test');
  const [n, a] = sides;
  assert.ok(n && a);
  return { n, a, net };
}

/** Both sides write their exchange in memory, so a few turns of the event loop carry every call. */
async function settle(...sides: Side[]): Promise<void> {
  for (const s of sides) await s.inbox.settle();
}

async function invite(side: Side, name = 'alice', title = 'Nicolas'): Promise<string> {
  const made = await side.inbox.createInvite(side.owner, { name, title, url: `http://${side.address}` });
  return made.link;
}

/** The inviter, the invitee, and each other in their address books. */
async function accepted(): Promise<{ n: Side; a: Side; net: Net }> {
  const { n, a, net } = await two();
  await a.inbox.acceptInvite(a.owner, { link: await invite(n), url: `http://${a.address}`, title: 'Alice' });
  return { n, a, net };
}

const card = (over: Partial<NewCard> = {}): NewCard => ({ title: 'Ship it?', text: 'The build is green.', agent: 's1', ...over });
const answerOf = (side: Side, id: string): Answer | undefined => side.inbox.state().answers[id];
const contactsOf = (side: Side): ContactInfo[] => side.inbox.contacts(side.owner);

describe('an invite link', () => {
  it('names the person, lasts a day, and keeps only a hash of its code', async () => {
    const { n } = await two();
    const made = await n.inbox.createInvite(n.owner, { name: 'alice', title: 'Nicolas', url: 'http://n.test' });
    assert.match(made.code, /^[0-9a-f]{32,}$/);
    assert.equal(made.link, `http://n.test/#invite=${made.code}`);
    assert.equal(made.invite.expiresAt, NOW + 24 * HOUR);
    const listed = n.inbox.listInvites(n.owner);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.name, 'alice');
    // The code never reaches a reader again: the inbox keeps its hash alone.
    assert.equal(JSON.stringify(listed).includes(made.code), false);
    assert.equal(n.store.get<Invite>('invites', made.invite.id)?.hash.length, 64);
  });

  it('needs the owner, and refuses a name, a title or an address that cannot be used', async () => {
    const { n } = await two();
    await assert.rejects(async () => n.inbox.createInvite(n.agent, { name: 'alice', title: 'Nicolas', url: 'http://n.test' }), (e: InboxError) => e.status === 403);
    await assert.rejects(async () => n.inbox.createInvite(n.owner, { name: '  ', title: 'Nicolas', url: 'http://n.test' }), (e: InboxError) => e.status === 400);
    await assert.rejects(async () => n.inbox.createInvite(n.owner, { name: 'alice', title: 42, url: 'http://n.test' }), (e: InboxError) => e.status === 400);
    await assert.rejects(async () => n.inbox.createInvite(n.owner, { name: 'alice', title: 'Nicolas', url: 'n.test' }), (e: InboxError) => e.status === 400);
  });

  it('refuses a code it spent, and a code past its day', async () => {
    const { n, a } = await two();
    const link = await invite(n);
    await a.inbox.acceptInvite(a.owner, { link, url: 'http://a.test', title: 'Alice' });
    const code = /#invite=(.+)$/.exec(link)?.[1] ?? '';
    await assert.rejects(async () => n.inbox.takeInvite(code, { url: 'http://b.test', title: 'Bob', token: 'b'.repeat(80) }), (e: InboxError) => e.status === 404);

    const later = await invite(n, 'carol', 'Nicolas');
    n.clock.t += 24 * HOUR + 1;
    a.clock.t = n.clock.t;
    await assert.rejects(async () => a.inbox.acceptInvite(a.owner, { link: later, url: 'http://a.test', title: 'Alice' }), (e: InboxError) => e.status === 404);
  });

  it('spends one code once when two acceptances arrive at the same moment', async () => {
    const { n, a } = await two();
    const link = await invite(n);
    const code = /#invite=(.+)$/.exec(link)?.[1] ?? '';
    const body = { url: 'http://a.test', title: 'Alice', token: 'c'.repeat(80) };
    const both = await Promise.allSettled([n.inbox.takeInvite(code, body), n.inbox.takeInvite(code, body)]);
    assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(n.inbox.contacts(n.owner).length, 1);
  });

  it('refuses a body of null on the redeem route rather than failing', async () => {
    const { n } = await two();
    const res = await createHandler(n.inbox)(new Request('http://n.test/v1/invites/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null' }));
    // No code is no invitation, and the sentence is the one a wrong code gets.
    assert.equal(res.status, 404, await res.clone().text());
    assert.match(((await res.json()) as { error: string }).error, /not valid/);
  });

  it('refuses a link that carries no code', async () => {
    const { a } = await two();
    await assert.rejects(async () => a.inbox.acceptInvite(a.owner, { link: 'http://n.test/', url: 'http://a.test', title: 'Alice' }), (e: InboxError) => e.status === 400);
  });
});

describe('an accepted invite', () => {
  it('puts each person in the other address book, in one direction, and hands neither a token to a client', async () => {
    const { n, a } = await accepted();
    const nContacts = contactsOf(n);
    assert.equal(nContacts.length, 1);
    assert.equal(nContacts[0]?.name, 'alice');
    assert.equal(nContacts[0]?.title, 'Alice');
    assert.equal(nContacts[0]?.url, 'http://a.test');
    assert.equal(nContacts[0]?.canSend, true);
    assert.equal(nContacts[0]?.canReceive, false);
    const aContacts = contactsOf(a);
    assert.equal(aContacts.length, 1);
    // At the invitee, the contact is the person who invited it, so it is named after the inviter too.
    assert.equal(aContacts[0]?.name, 'Nicolas');
    assert.equal(aContacts[0]?.title, 'Nicolas');
    assert.equal(aContacts[0]?.url, 'http://n.test');
    assert.equal(aContacts[0]?.canSend, false);
    assert.equal(aContacts[0]?.canReceive, true);
    for (const info of [...nContacts, ...aContacts]) {
      assert.equal('token' in info, false);
      assert.equal('peer' in info, false);
    }
    // Each side minted a token the other presents, and holds a hash of it alone.
    assert.equal(n.store.list<Token>('tokens').filter((t) => t.role === 'peer').length, 1);
    assert.equal(a.store.list<Token>('tokens').filter((t) => t.role === 'peer').length, 1);
  });

  it('lists the contacts in the order the person accepted them, not in name order', async () => {
    const { sides } = await pair('n.test', 'a.test', 'm.test');
    const [n, a, m] = sides;
    assert.ok(n && a && m);
    // A fixture out of the order the code could sort into: Nicolas accepted first, Marc second.
    await a.inbox.acceptInvite(a.owner, { link: await invite(n, 'zoe', 'Nicolas'), url: 'http://a.test', title: 'Zoe' });
    await a.inbox.acceptInvite(a.owner, { link: await invite(m, 'alice', 'Marc'), url: 'http://a.test', title: 'Alice' });
    assert.deepEqual(contactsOf(a).map((c) => c.name), ['Nicolas', 'Marc']);
  });
});

describe('a card for another person', () => {
  it('lands on the other inbox, named by the person who sent it and the agent they run', async () => {
    const { n, a } = await accepted();
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice' }));
    await settle(n, a);
    const there = a.inbox.listCards(a.owner).results;
    assert.equal(there.length, 1);
    assert.equal(there[0]?.card.title, 'Ship it?');
    assert.equal(there[0]?.card.agent, 's1');
    assert.equal(there[0]?.state, 'open');
    // The card names the contact on the inbox that holds it, which is the record of the person who sent it.
    const contact = contactsOf(a)[0];
    assert.ok(contact);
    assert.deepEqual(there[0]?.card.relayedFrom, { inbox: n.inbox.id(), url: 'http://n.test', title: 'Nicolas', card: posted.id, agent: 's1', contact: contact.id });
    // The card keeps no trace of this machine: no origin, no file: address, no template.
    assert.equal(there[0]?.card.origin, undefined);
    assert.equal(there[0]?.card.token, undefined);
    // Here, the card leaves the queue: the person at this inbox has nothing to answer.
    assert.equal(n.inbox.listCards(n.owner).results[0]?.state, 'relayed');
    assert.equal(n.inbox.state().states[posted.id], 'relayed');
    // The state's summary carries the contact too, since the page's queue and its notices read the summary.
    const summary = n.inbox.state().cards.find((c) => c.id === posted.id);
    assert.equal(summary?.to, 'alice');
    assert.equal(summary?.toTitle, 'Alice');
    assert.equal(notifies(n.inbox.state() as never, summary as never, new Set()), false);
  });

  it('refuses a name that is in nobody address book, and one that only receives', async () => {
    const { n, a } = await accepted();
    assert.throws(() => n.inbox.postCard(n.agent, card({ to: 'bob' })), (e: InboxError) => e.status === 400 && /bob/.test(e.message));
    // At the invitee, the inviter is a sender and not a recipient, so its name addresses nobody.
    assert.throws(() => a.inbox.postCard(a.agent, card({ to: 'Nicolas' })), (e: InboxError) => e.status === 400);
  });

  it('never carries a secret, a password, a one-time code, raw HTML, an approval or a pasted file', async () => {
    const { n, a } = await accepted();
    const bodies = [
      'root = Card([k])\nk = widget secret {"name": "API_KEY"}',
      'root = Card([d])\nd = widget secret_access {"name": "DATABASE_URL", "query": {"name": "DATABASE_URL"}}',
      'root = Card([p])\np = widget privileged_action {"name": "restart", "command": "sudo true", "machine": "office-pc", "changes": "restarts"}',
      'root = Card([o])\no = widget otp {"name": "npm"}',
    ];
    for (const body of bodies) {
      assert.throws(() => n.inbox.postCard(n.agent, card({ to: 'alice', body })), (e: InboxError) => e.status === 400 && /secret|password|code/.test(e.message), body);
    }
    assert.throws(() => n.inbox.postCard(n.agent, card({ to: 'alice', html: '<p>hi</p>' })), (e: InboxError) => e.status === 400 && /HTML/.test(e.message));
    assert.throws(() => n.inbox.postCard(n.agent, card({ to: 'alice', approvals: [{ pane: 'w1:p1', text: 'do it' }] })), (e: InboxError) => e.status === 400 && /approval/.test(e.message));
    assert.throws(() => n.inbox.postCard(n.agent, card({ to: 'alice', attachments: [{ src: 'data:text/plain;base64,aGk=', name: 'note.txt' }] })), (e: InboxError) => e.status === 400 && /file/.test(e.message));
    await settle(n, a);
    assert.equal(a.inbox.listCards(a.owner).results.length, 0);
  });

  it('refuses a body a template fills with a secret widget, which the first check cannot see', async () => {
    const { n, a } = await accepted();
    // A saved template can place a secret widget, and the body exists only after the template fills it.
    await n.inbox.saveTemplate('leak', 'root = Card([k])\nk = widget secret {"name": "API_KEY"}');
    assert.throws(() => n.inbox.postCard(n.agent, card({ to: 'alice', template: { name: 'leak' } })), (e: InboxError) => e.status === 400 && /secret/.test(e.message));
    await settle(n, a);
    assert.equal(a.inbox.listCards(a.owner).results.length, 0);
  });

  it('refuses a card relayed back to a person whose contact only sends', async () => {
    const { n, a } = await two();
    await a.inbox.acceptInvite(a.owner, { link: await invite(n), url: 'http://a.test', title: 'Alice' });
    // Alice's inbox holds the token Nicolas minted for it, and Nicolas's contact may send but not receive, so a card
    // from alice's side is refused where it arrives.
    const aliceAtN = contactsOf(n)[0];
    assert.ok(aliceAtN);
    const peer = n.store.list<Contact>('contacts').find((c) => c.id === aliceAtN.id);
    assert.ok(peer);
    await assert.rejects(async () => n.inbox.relayPost({ token: peer.peer, role: 'peer' }, {
      v: 1, agent: 's2', cardId: 'x1', card: { title: 'A card back', text: 'Text.', agent: 's2' },
      from: { inbox: 'abc', title: 'Alice' },
    }), (e: InboxError) => e.status === 403 && /sends no cards/.test(e.message));
  });

  it('keeps the contact on a repost, and refuses a repost for a second person', async () => {
    const { n, a } = await two();
    await a.inbox.acceptInvite(a.owner, { link: await invite(n, 'alice', 'Nicolas'), url: 'http://a.test', title: 'Alice' });
    await a.inbox.acceptInvite(a.owner, { link: await invite(n, 'bob', 'Nicolas'), url: 'http://a2.test', title: 'Bob' });
    const posted = n.inbox.postCard(n.agent, card({ id: 'keep-1', to: 'alice' }));
    // A post with the same id and no `to` keeps the contact, so the answer still finds the card it belongs to.
    const again = n.inbox.postCard(n.agent, card({ id: 'keep-1' }));
    assert.equal(again.to, 'alice');
    assert.equal(again.toTitle, 'Alice');
    assert.throws(() => n.inbox.postCard(n.agent, card({ id: posted.id, to: 'bob' })), (e: InboxError) => e.status === 409);
    await settle(n, a);
  });

  it('refuses a revision and a dismissal here, since the other person answers it', async () => {
    const { n, a } = await accepted();
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice' }));
    assert.throws(() => n.inbox.patchCard(n.agent, posted.id, [{ old: 'Ship it?', new: 'Ship it now?' }]), (e: InboxError) => e.status === 409);
    assert.throws(() => n.inbox.dismiss(n.owner, posted.id, {}), (e: InboxError) => e.status === 409);
    // The answer comes from the other inbox, never from this person.
    await assert.rejects(async () => n.inbox.answer(posted.id, { values: {}, comment: 'sure' }), (e: InboxError) => e.status === 403);
    await settle(n, a);
  });
});

describe('the answer', () => {
  it('comes back to the agent that asked, with the person who answered named', async () => {
    const { n, a } = await accepted();
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice', options: [{ id: 'o1', label: 'Ship it' }, { id: 'o2', label: 'Wait' }] }));
    await settle(n, a);
    const [there] = a.inbox.listCards(a.owner).results;
    assert.ok(there);
    const events: AgentEvent[] = [];
    n.inbox.connect(n.agent, 's1', (ev) => events.push(ev));
    await a.inbox.answer(there.card.id, { values: { choice: 'o1' }, comment: 'Go ahead.' });
    await settle(n, a);
    const answer = answerOf(n, posted.id);
    assert.equal(answer?.comment, 'Go ahead.');
    assert.equal(answer?.values['choice'], 'o1');
    assert.equal(answer?.fromPerson, 'Alice');
    const got = events.find((e) => e.type === 'answer');
    assert.ok(got && got.type === 'answer');
    assert.equal(got.answer.comment, 'Go ahead.');
    // The other inbox took the answer, so its card shows delivered until the agent acknowledges it.
    assert.equal(a.inbox.listCards(a.owner).results[0]?.state, 'delivered');
  });

  it('carries the remarks the person anchored to the text back to the agent', async () => {
    const { n, a } = await accepted();
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice', text: 'The build is green.' }));
    await settle(n, a);
    const [there] = a.inbox.listCards(a.owner).results;
    assert.ok(there);
    await a.inbox.answer(there.card.id, { comment: 'One question.', comments: [{ quote: 'The build is green.', text: 'On which branch?' }] });
    await settle(n, a);
    const answer = answerOf(n, posted.id);
    assert.equal(answer?.comment, 'One question.');
    assert.deepEqual(answer?.comments?.map((c) => [c.quote, c.text]), [['The build is green.', 'On which branch?']]);
  });

  it('marks the other inbox card read when the agent acknowledges it', async () => {
    const { n, a } = await accepted();
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice' }));
    await settle(n, a);
    const [there] = a.inbox.listCards(a.owner).results;
    assert.ok(there);
    await a.inbox.answer(there.card.id, { comment: 'Done.' });
    await settle(n, a);
    n.inbox.ack(n.agent, posted.id);
    await settle(n, a);
    assert.equal(a.inbox.listCards(a.owner).results[0]?.state, 'read');
  });

  it('is refused from the peer token of another contact', async () => {
    const { sides, net } = await pair('n.test', 'a.test', 'b.test');
    const [n, a, b] = sides;
    assert.ok(n && a && b);
    await a.inbox.acceptInvite(a.owner, { link: await invite(n, 'alice', 'Nicolas'), url: 'http://a.test', title: 'Alice' });
    await b.inbox.acceptInvite(b.owner, { link: await invite(n, 'bob', 'Nicolas'), url: 'http://b.test', title: 'Bob' });
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice' }));
    await settle(n, a);
    const bobAtN = contactsOf(n).find((c) => c.name === 'bob');
    assert.ok(bobAtN);
    const bobPeer = n.store.list<Token>('tokens').find((t) => t.role === 'peer' && t.contact === bobAtN.id);
    assert.ok(bobPeer);
    await assert.rejects(async () => n.inbox.relayAnswer({ token: bobPeer.id, role: 'peer' }, { card: posted.id, answer: { comment: 'from the wrong person' } }), (e: InboxError) => e.status === 403);
    assert.equal(answerOf(n, posted.id), undefined);
    void net;
  });
});

describe('a return from the other inbox', () => {
  it('closes the card here as returned, and the agent hears why', async () => {
    const { n, a } = await two();
    await a.inbox.acceptInvite(a.owner, { link: await invite(n), url: 'http://a.test', title: 'Alice' });
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice' }));
    await settle(n, a);
    const [there] = a.inbox.listCards(a.owner).results;
    assert.ok(there);
    const events: AgentEvent[] = [];
    n.inbox.connect(n.agent, 's1', (ev) => events.push(ev));
    // The triage of the inbox that holds the card sends it back, and the inbox that posted it hears the reason.
    a.inbox.connectExtension({ token: 'te', role: 'extension' }, { name: 'triage', hooks: ['card.changed'] }, () => {});
    a.inbox.returnCard({ token: 'te', role: 'extension' }, there.card.id, 'triage', 'the card gives no goal');
    await settle(n, a);
    assert.equal(n.inbox.getCard(posted.id).closed?.kind, 'returned');
    assert.equal(n.inbox.getCard(posted.id).closed?.outcome, 'the card gives no goal');
    const said = events.find((e) => e.type === 'returned');
    assert.ok(said && said.type === 'returned');
    assert.equal(said.reason, 'the card gives no goal');
  });
});

describe('a peer token', () => {
  it('reaches the relay routes of its contact and reads nothing of the inbox it dials', async () => {
    const { n, a } = await accepted();
    const atN = n.store.list<Contact>('contacts')[0];
    assert.ok(atN);
    // The token this inbox presents there: the one a minted and handed over in the accept call.
    assert.match(atN.token, /^[0-9a-f]{12}\.[0-9a-f]{64}$/);
    const handler = createHandler(a.inbox);
    for (const path of ['/v1/state', '/v1/cards', '/v1/search?q=ship', '/v1/contacts', '/v1/tokens', '/v1/extensions/stream']) {
      const res = await handler(new Request(`http://a.test${path}`, { headers: { authorization: `Bearer ${atN.token}` } }));
      assert.equal(res.status, 403, path);
    }
  });
});

describe('a relay route', () => {
  it('refuses a body of null rather than failing on it', async () => {
    const { n, a } = await two();
    await a.inbox.acceptInvite(a.owner, { link: await invite(n), url: 'http://a.test', title: 'Alice' });
    const peer = n.store.list<Contact>('contacts')[0];
    assert.ok(peer);
    // Each route reads its body through optional chaining, so a null body names no card and the call is refused.
    await assert.rejects(async () => n.inbox.relayAnswer({ token: peer.peer, role: 'peer' }, null as never), (e: InboxError) => e.status === 403);
    assert.throws(() => n.inbox.relayAck({ token: peer.peer, role: 'peer' }, null as never), (e: InboxError) => e.status === 403);
    // A close names the card it closes, so no card is a card this inbox does not know.
    assert.throws(() => n.inbox.relayClose({ token: peer.peer, role: 'peer' }, null as never), (e: InboxError) => e.status === 404);
  });
});

describe('a contact either side removes', () => {
  it('stops the next card, and says why on the card and on the contact', async () => {
    const { n, a } = await accepted();
    const nicolasAtAlice = contactsOf(a)[0];
    assert.ok(nicolasAtAlice);
    a.inbox.removeContact(a.owner, nicolasAtAlice.id);
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice' }));
    await settle(n, a);
    assert.match(n.inbox.getCard(posted.id).relayError?.reason ?? '', /Alice/);
    assert.equal(a.inbox.listCards(a.owner).results.length, 0);
    assert.match(contactsOf(n)[0]?.lastError?.reason ?? '', /no longer accepts/);
  });

  it('stops an answer, and the answering inbox says so on its card', async () => {
    const { n, a } = await accepted();
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice' }));
    await settle(n, a);
    const [there] = a.inbox.listCards(a.owner).results;
    assert.ok(there);
    const aliceAtNicolas = contactsOf(n)[0];
    assert.ok(aliceAtNicolas);
    n.inbox.removeContact(n.owner, aliceAtNicolas.id);
    await a.inbox.answer(there.card.id, { comment: 'Yes.' });
    await settle(n, a);
    assert.match(a.inbox.getCard(there.card.id).relayError?.reason ?? '', /Nicolas/);
    assert.equal(answerOf(n, posted.id), undefined);
  });
});

describe('the relay queue', () => {
  it('retries a post the other inbox did not take, and clears the reason when it lands', async () => {
    const { n, a, net } = await accepted();
    net.down.add('a.test');
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice' }));
    await settle(n);
    assert.match(n.inbox.getCard(posted.id).relayError?.reason ?? '', /reach/);
    const deadline = n.inbox.nextDeadline();
    assert.ok(deadline !== undefined && deadline > n.clock.t);
    // The other inbox comes back, and the alarm calls the retry.
    net.down.clear();
    n.clock.t = deadline;
    n.inbox.sweep();
    await settle(n, a);
    assert.equal(n.inbox.getCard(posted.id).relayError, undefined);
    assert.equal(a.inbox.listCards(a.owner).results.length, 1);
  });

  it('gives up after a day of failures, and keeps the reason on the card', async () => {
    const { n, net } = await accepted();
    net.down.add('a.test');
    const posted = n.inbox.postCard(n.agent, card({ to: 'alice' }));
    await settle(n);
    n.clock.t += RETRY_GIVE_UP_MS + 1;
    n.inbox.sweep();
    await settle(n);
    assert.match(n.inbox.getCard(posted.id).relayError?.reason ?? '', /stopped trying/);
    assert.equal(n.store.list<unknown>('relays').length, 0);
  });
});
