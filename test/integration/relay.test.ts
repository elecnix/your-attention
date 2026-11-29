// Two real inboxes, each on its own port and in its own home: an invite accepted over HTTP, a card relayed to the other
// person and answered there, the answer back on the posting agent's stream, and the refusals that keep a card from
// reaching someone who never accepted an invitation. SPEC.md#cards-to-another-person holds the contract.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import { runCli, serveForTest, start, type Harness } from './harness.ts';

/** Two inboxes side by side, both stopped however a test ends. */
async function two(): Promise<{ n: Harness; a: Harness; done: () => Promise<void> }> {
  const n = await start();
  try {
    const a = await start();
    return { n, a, done: async () => { await Promise.all([n.stop(), a.stop()]); } };
  } catch (e) {
    // A second inbox that fails to start leaves the first running, and the test process alive.
    await n.stop();
    throw e;
  }
}

/** Wait for a condition over the two inboxes, since each answer travels as an HTTP call they make to each other. */
async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waited 10 seconds for ${what}`);
}

const owner = (h: Harness, method: string, route: string, body?: unknown): Promise<Response> => h.owner(method, route, body);

describe('a card to another person', () => {
  it('crosses two real inboxes, is answered there, and the answer reaches the posting agent', async () => {
    const { n, a, done } = await two();
    try {
      // The person at n makes an invite naming alice, and alice's inbox accepts it over HTTP.
      const made = (await (await owner(n, 'POST', '/v1/invites', { name: 'alice', title: 'Nicolas', url: n.server.url })).json()) as { link: string; code: string };
      const accepted = await owner(a, 'POST', '/v1/invites/accept', { link: made.link, url: a.server.url, title: 'Alice' });
      assert.equal(accepted.status, 201, await accepted.clone().text());
      // Each address book holds the other, one direction each.
      const nContacts = (await (await owner(n, 'GET', '/v1/contacts')).json()) as { contacts: { name: string; title: string; url: string; canSend: boolean; canReceive: boolean }[] };
      assert.deepEqual(nContacts.contacts.map((c) => [c.name, c.title, c.url, c.canSend, c.canReceive]), [['alice', 'Alice', a.server.url, true, false]]);
      const aContacts = (await (await owner(a, 'GET', '/v1/contacts')).json()) as { contacts: { title: string; url: string; canSend: boolean; canReceive: boolean }[] };
      assert.deepEqual(aContacts.contacts.map((c) => [c.title, c.url, c.canSend, c.canReceive]), [['Nicolas', n.server.url, false, true]]);

      // An agent at n posts a card for alice, on the token this machine's harness uses.
      const events = n.listen(new Client({ url: n.server.url, token: n.agentToken }), 's1');
      try {
        const posted = await n.postAsAgent({ id: 'relay-1', agent: 's1', title: 'Ship the release?', text: 'The build is green.', to: 'alice', options: [{ id: 'o1', label: 'Ship it' }, { id: 'o2', label: 'Wait' }] });
        assert.equal(posted.status, 201, await posted.clone().text());

        // It lands in alice's inbox, where it waits for her, and leaves nicolas's queue.
        await until(async () => (await a.stored()).cards.length === 1, 'the card to reach the other inbox');
        const there = (await a.stored()).cards[0];
        assert.ok(there);
        assert.equal(there.title, 'Ship the release?');
        assert.equal(there.relayedFrom?.title, 'Nicolas');
        assert.equal(there.relayedFrom?.url, n.server.url);
        assert.equal((await n.stored()).states['relay-1'], 'relayed');

        // Alice answers, and the answer comes back to the agent that asked.
        const answered = await owner(a, 'POST', `/v1/cards/${there.id}/answer`, { values: { choice: 'o1' }, comment: 'Go ahead.' });
        assert.equal(answered.status, 200, await answered.clone().text());
        await until(async () => (await n.stored()).answers['relay-1']?.comment === 'Go ahead.', 'the answer to come back');
        const back = (await n.stored()).answers['relay-1'];
        assert.equal(back?.fromPerson, 'Alice');
        assert.equal(back?.values['choice'], 'o1');
        await until(() => events.events.some((e) => e.type === 'answer'), 'the answer on the stream');

        // The agent reads it, and alice's inbox shows her answer read.
        await new Client({ url: n.server.url, token: n.agentToken }).ack('relay-1');
        await until(async () => (await a.stored()).states[there.id] === 'read', 'the acknowledgement to reach the other inbox');
      } finally {
        events.stop();
      }
    } finally {
      await done();
    }
  });

  it('refuses a card for a name nobody accepted, and one that carries a secret', async () => {
    const { n, a, done } = await two();
    try {
      const made = (await (await owner(n, 'POST', '/v1/invites', { name: 'alice', title: 'Nicolas', url: n.server.url })).json()) as { link: string };
      assert.equal((await owner(a, 'POST', '/v1/invites/accept', { link: made.link, url: a.server.url, title: 'Alice' })).status, 201);
      const unknown = await n.postAsAgent({ id: 'x1', agent: 's1', title: 'For bob', text: 'A card.', to: 'bob' });
      assert.equal(unknown.status, 400, await unknown.clone().text());
      assert.match(((await unknown.json()) as { error: string }).error, /bob/);
      const secret = await n.postAsAgent({ id: 'x2', agent: 's1', title: 'A key', text: 'A card.', to: 'alice', body: 'root = Card([k])\nk = widget secret {"name": "API_KEY"}' });
      assert.equal(secret.status, 400, await secret.clone().text());
      assert.match(((await secret.json()) as { error: string }).error, /secret/);
      assert.equal((await a.stored()).cards.length, 0);
      // The token alice's inbox presents at nicolas's reaches the relay routes there and nothing else: no state, no
      // cards, no search, no address book.
      const peer = a.server.inbox as unknown as { store: { list(c: string): { token: string }[] } };
      const present = peer.store.list('contacts')[0];
      assert.ok(present);
      for (const route of ['/v1/state', '/v1/cards', '/v1/search?q=a', '/v1/contacts']) {
        const res: Response = await fetch(`${n.server.url}${route}`, { headers: { authorization: `Bearer ${present.token}` } });
        assert.equal(res.status, 403, route);
      }
    } finally {
      await done();
    }
  });

  it('stops at a person who removed the sender, and says so on the card', async () => {
    const { n, a, done } = await two();
    try {
      const made = (await (await owner(n, 'POST', '/v1/invites', { name: 'alice', title: 'Nicolas', url: n.server.url })).json()) as { link: string };
      assert.equal((await owner(a, 'POST', '/v1/invites/accept', { link: made.link, url: a.server.url, title: 'Alice' })).status, 201);
      const nicolas = ((await (await owner(a, 'GET', '/v1/contacts')).json()) as { contacts: { id: string }[] }).contacts[0];
      assert.ok(nicolas);
      assert.equal((await owner(a, 'DELETE', `/v1/contacts/${nicolas.id}`)).status, 200);
      const posted = await n.postAsAgent({ id: 'gone-1', agent: 's1', title: 'Ship it?', text: 'A card.', to: 'alice' });
      assert.equal(posted.status, 201, await posted.clone().text());
      await until(async () => (await n.stored()).cards.find((c) => c.id === 'gone-1')?.relayError !== undefined, 'the refusal to reach the card');
      assert.match((await n.stored()).cards.find((c) => c.id === 'gone-1')?.relayError?.reason ?? '', /Alice no longer accepts/);
      assert.equal((await a.stored()).cards.length, 0);
    } finally {
      await done();
    }
  });

  it('makes a link at the command line, accepts it from another home, and removes the person', async () => {
    const n = await serveForTest('ya-relay-cli-');
    let a: Awaited<ReturnType<typeof serveForTest>>;
    try {
      a = await serveForTest('ya-relay-cli-');
    } catch (e) {
      // The first home and its process stop when the second one cannot start, or the test process stays alive.
      await n.close();
      throw e;
    }
    try {
      const made = await runCli(n.env, 'invite', 'alice', '--from', 'Nicolas');
      assert.equal(made.code, 0, made.stderr);
      const link = /http\S+#invite=\S+/.exec(made.stdout)?.[0];
      assert.ok(link, made.stdout);
      const accepted = await runCli(a.env, 'invite', 'accept', link, '--as', 'Alice');
      assert.equal(accepted.code, 0, accepted.stderr);
      const listed = await runCli(n.env, 'contact', 'list');
      assert.match(listed.stdout, /alice\s+Alice/);
      const gone = await runCli(n.env, 'contact', 'remove', 'alice');
      assert.equal(gone.code, 0, gone.stderr);
      assert.match((await runCli(n.env, 'contact', 'list')).stdout, /address book is empty/);
    } finally {
      await Promise.all([n.close(), a.close()]);
    }
  });
});
