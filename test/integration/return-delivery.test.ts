// A triage return waits for the session that posted the card, as an answer does. The notice is stored on the card, goes out
// on every connection of that agent until the session acknowledges it, and an acknowledgment through the card's own route
// ends it. The failure this pins: a card posted before its stream connected lost the verdict for good.
//
// Every stream here is opened through `record`, which keeps one connection's events in an array nothing else writes. An
// assertion that means "on this connection" therefore cannot be satisfied by an event another connection carried.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import { returnEventId } from '../../src/core/inbox.ts';
import type { Card } from '../../src/core/types.ts';
import { record, start, triage, until, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h.stop(); });

const getCard = async (id: string): Promise<Card & { pushback?: { id: string }[] }> => (await h.card(id)) as Card & { pushback?: { id: string }[] };
const here = (client: Client, agent: string) => record(h, client, agent);

/** A card posted with no stream open, and returned by triage in that moment: the ordinary case, a post made before the
 * stream connects or across a reconnect. */
async function returnedWhileAway(id: string, agent: string, reason = 'Say which export, and what the command prints.'): Promise<Card & { pushback?: { id: string }[] }> {
  const client = new Client({ url: h.server.url, token: h.agentToken });
  const t = await triage(h);
  try {
    await client.post({ id, agent, title: 'Ship the export?' });
    await t.verdictOn(id, 'return', reason);
  } finally {
    t.close();
  }
  return getCard(id);
}

describe('a card triage sends back while its session is away', () => {
  it('waits for that session, reaches it on the next connection, and stops once acknowledged', async () => {
    const agent = 'return-away';
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const posted = await returnedWhileAway('away-returned', agent);
    assert.equal(posted.closed?.kind, 'returned', 'the card closed as returned');
    assert.equal(posted.closed?.outcome, 'Say which export, and what the command prints.');

    // The session connects a moment later, and the verdict is waiting for it.
    const first = here(client, agent);
    try {
      const ev = await first.waitFor('returned');
      assert.equal(ev.reason, 'Say which export, and what the command prints.');
      assert.equal(ev.card.id, 'away-returned');
      assert.equal(ev.pushback, posted.pushback![0]!.id, 'the notice names the record it carries');
      assert.equal(ev.extension, 'triage');
    } finally {
      first.stop();
    }

    // The session shows the notice to its model and acknowledges it, and no later connection hears it again. The
    // connection that checks is a fresh process, which holds no copy of the notice to drop: only the inbox clearing it
    // keeps this quiet.
    await client.ackReturn({ card: { id: 'away-returned' }, at: posted.closed!.at });
    const second = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
    try {
      await second.waitFor('hello');
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(second.events.filter((e) => e.type === 'returned'), [], 'an acknowledged notice does not go again');
    } finally {
      second.stop();
    }
  });

  it('re-sends to a reconnecting session under one id, and that session reads it once', async () => {
    const agent = 'return-reconnect';
    const posted = await returnedWhileAway('reconnect', agent);
    // One process takes the notice and drops its stream before acknowledging, as a stream that closes mid-acknowledgment.
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const first = here(client, agent);
    const firstCopy = await first.waitFor('returned');
    first.stop();
    // A second process connects: the inbox sends the notice again, under the id the first one had, so the wire carried it
    // twice and the id names the return rather than the send.
    const fresh = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
    try {
      const again = await fresh.waitFor('returned');
      assert.equal(again.id, returnEventId('reconnect', posted.closed!.at));
      assert.equal(again.id, firstCopy.id, 'both sends carry one id');
    } finally {
      fresh.stop();
    }
    // The first process reconnects. Its own copy of that event still counts as read, so this connection is told nothing;
    // a client that had forgotten would take the re-send here.
    const third = here(client, agent);
    try {
      await third.waitFor('hello');
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(third.events.filter((e) => e.type === 'returned').length, 0, 'the reconnected session is told nothing it already read');
      assert.equal(first.events.filter((e) => e.type === 'returned').length, 1, 'its first connection was told once');
    } finally {
      third.stop();
    }
    // Once the session acknowledges it, a process that holds no copy hears nothing.
    await client.ackReturn({ card: { id: 'reconnect' }, at: posted.closed!.at });
    const after = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
    try {
      await after.waitFor('hello');
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(after.events.filter((e) => e.type === 'returned'), [], 'a fresh process hears nothing once the notice is acknowledged');
    } finally {
      after.stop();
    }
  });

  it('reaches a second process that connected after the first dropped, and stops for both once acknowledged', async () => {
    const agent = 'return-half-ack';
    const posted = await returnedWhileAway('half-ack', agent);
    // A process that opens a stream, reads the notice and dies without acknowledging: the ordinary case, a stream that
    // closes between receiving the notice and posting the ack.
    const dropped = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
    await dropped.waitFor('returned');
    dropped.stop();
    // A new process connects: the inbox still holds the notice, and this session reads it and acknowledges it.
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const second = here(client, agent);
    try {
      const ev = await second.waitFor('returned');
      assert.equal(ev.reason, 'Say which export, and what the command prints.');
      await client.ackReturn({ card: { id: 'half-ack' }, at: posted.closed!.at });
      // The acknowledgment of that return ends it for every connection of the agent, and this one is a fresh process,
      // which holds no copy to drop.
      const third = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
      try {
        await third.waitFor('hello');
        await new Promise((r) => setTimeout(r, 300));
        assert.deepEqual(third.events.filter((e) => e.type === 'returned'), []);
      } finally {
        third.stop();
      }
    } finally {
      second.stop();
    }
  });

  it('keeps two connections apart, so one assertion cannot read the other one\'s events', async () => {
    const posted = await returnedWhileAway('apart', 'return-apart');
    const one = here(new Client({ url: h.server.url, token: h.agentToken }), 'return-apart');
    const other = here(new Client({ url: h.server.url, token: h.agentToken }), 'return-apart-other');
    try {
      await one.waitFor('returned');
      await other.waitFor('hello');
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(one.events.filter((e) => e.type === 'returned').length, 1);
      assert.equal(other.events.filter((e) => e.type === 'returned').length, 0, 'the other connection heard nothing');
      assert.notEqual(one.events, other.events, 'each recorder writes its own array');
      await assert.rejects(other.waitFor('returned', 300), /timed out/, 'a wait on one connection cannot be answered by the other');
    } finally {
      one.stop();
      other.stop();
    }
    void posted;
  });

  it('closes the connection when a wait never sees its event, so a failed case leaves no stream open', async () => {
    const agent = 'return-never';
    await new Client({ url: h.server.url, token: h.agentToken }).post({ id: 'never', agent, title: 'Ship the export?' });
    const before = h.openStreams();
    const waiting = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
    // The card was never returned, so this wait rejects, and the recorder closes its own connection as it reports that.
    await assert.rejects(waiting.waitFor('returned', 300), /timed out/);
    assert.equal(h.openStreams(), before, 'the failed wait left no stream open');
    assert.equal(waiting.events.filter((e) => e.type === 'returned').length, 0);
  });

  it('keeps the verdict with the session that posted the card when the person hands the card over', async () => {
    const agent = 'return-handed-over';
    const posted = await returnedWhileAway('handed-return', agent);
    // The person hands the returned card to another session before the posting session reconnects.
    const moved = await h.owner('POST', '/v1/cards/handed-return/hand-over', { to: 'return-taker' });
    assert.equal(moved.status, 200);
    assert.equal((await getCard('handed-return')).agent, 'return-taker', 'the card belongs to the new agent now');
    const store = (h.server.inbox as unknown as { store: { list: (c: string) => unknown[]; get: (c: string, id: string) => unknown } }).store;
    void posted;
    // The verdict still belongs to the session that posted the card, which hears it on its next connection.
    const poster = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
    try {
      const ev = await poster.waitFor('returned');
      assert.equal(ev.reason, 'Say which export, and what the command prints.');
      assert.equal(ev.card.id, 'handed-return');
    } finally {
      poster.stop();
    }
    // The new agent's session reads the card, and never that verdict.
    const taker = here(new Client({ url: h.server.url, token: h.agentToken }), 'return-taker');
    try {
      await taker.waitFor('reassigned');
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(taker.events.filter((e) => e.type === 'returned'), [], 'the new agent hears no verdict it never asked for');
    } finally {
      taker.stop();
    }
    // The posting session clears it, and no later connection of either agent hears it.
    const posterClient = new Client({ url: h.server.url, token: h.agentToken });
    await posterClient.ackReturn({ card: { id: 'handed-return' }, at: posted.closed!.at });
    for (const who of [agent, 'return-taker']) {
      const after = here(new Client({ url: h.server.url, token: h.agentToken }), who);
      try {
        await after.waitFor('hello');
        await new Promise((r) => setTimeout(r, 200));
        assert.deepEqual(after.events.filter((e) => e.type === 'returned'), [], `nothing more for ${who}`);
      } finally {
        after.stop();
      }
    }
  });

  it('fails with its own error when no hook call carries the card it names', async () => {
    const t = await triage(h);
    try {
      // Nothing posts a card called `absent`, so no hook call will ever carry it. The wait names its own deadline instead
      // of blocking on the stream until the runner gives up.
      await assert.rejects(t.verdictOn('absent', 'pass', 'Every check that ran passed the card.'), /timed out after \d+ ms waiting for a hook call for card absent/);
    } finally {
      t.close();
    }
  });

  it('keeps the agent credential out of a returned card, in its event and in its detail', async () => {
    const agent = 'return-no-token';
    const posted = await returnedWhileAway('no-token', agent);
    // The notice stores the credential that may acknowledge it, and no client reads it: the event carries a card built by
    // `publicCard`, and the detail route answers the same card.
    const detail = await h.owner('GET', '/v1/cards/no-token');
    const body = (await detail.json()) as { card: Card & { returnNotices?: { token?: string; at?: number }[] } };
    assert.equal(body.card.returnNotices?.[0]?.at, posted.closed?.at, 'the notice is there');
    assert.deepEqual(body.card.returnNotices?.map((n) => n.token), [undefined], 'the detail carries no notice token');
    const watcher = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
    try {
      const ev = await watcher.waitFor('returned');
      assert.deepEqual((ev.card as { returnNotices?: { token?: string }[] }).returnNotices?.map((n) => n.token), [undefined], 'the event carries no notice token');
    } finally {
      watcher.stop();
    }
  });

  it('tells each session its own verdict when a hand-over and a second return follow', async () => {
    const first = 'return-two-a';
    const second = 'return-two-b';
    const posted = await returnedWhileAway('two-returns', first, 'Say which export the person meant.');
    // The person hands the reopened card to another agent, whose session revises it. A revision goes through the hook
    // again, so that session gets a verdict of its own, and the first session's verdict has to survive beside it.
    const moved = await h.owner('POST', '/v1/cards/two-returns/hand-over', { to: second, note: 'Take this one now.' });
    assert.equal(moved.status, 200);
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const t = await triage(h);
    try {
      const patch = client.patch('two-returns', [{ old: 'Ship the export?', new: 'Ship the export to the depot?' }], 'title');
      await t.verdictOn('two-returns', 'return', 'Name the depot the export leaves from.');
      await patch;
    } finally {
      t.close();
    }
    const stored = await getCard('two-returns');
    assert.deepEqual(stored.returnNotices?.map((n) => n.agent), [first, second], 'the card keeps a notice for each return');
    // The second session reads its verdict first and acknowledges the return its event names. Both channels acknowledge
    // with the event's own `at`, never the card's newest close, which is this very return here: the order that would let a
    // close-based acknowledgment pass by accident is the other one, so this case takes the earlier session second.
    const b = here(new Client({ url: h.server.url, token: h.agentToken }), second);
    let later = 0;
    try {
      const ev = await b.waitFor('returned');
      assert.equal(ev.reason, 'Name the depot the export leaves from.');
      assert.equal(ev.at, stored.returnNotices?.[1]?.at, 'the event names its own return');
      later = ev.at!;
      await client.ackReturn({ card: { id: 'two-returns' }, at: ev.at! }, ev);
    } finally {
      b.stop();
    }
    // The first session's notice is live still, and only its own event names it: the card's newest close is the second
    // return, so an acknowledgment built from that close would clear the notice this session never read.
    const a = here(new Client({ url: h.server.url, token: h.agentToken }), first);
    try {
      const ev = await a.waitFor('returned');
      assert.equal(ev.reason, 'Say which export the person meant.');
      assert.notEqual(ev.at, later, 'the first session names the first return');
      assert.notEqual(ev.card.closed?.at, ev.at, "the card's newest close is not the return this event tells of");
      await client.ackReturn({ card: { id: 'two-returns' }, at: ev.at! }, ev);
    } finally {
      a.stop();
    }
    const cleared = await getCard('two-returns');
    assert.deepEqual(cleared.returnNotices?.map((n) => n.readAt !== undefined), [true, true], 'each session cleared its own notice');
    for (const agent of [first, second]) {
      const quiet = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
      try {
        await quiet.waitFor('hello');
        await new Promise((r) => setTimeout(r, 200));
        assert.deepEqual(quiet.events.filter((e) => e.type === 'returned'), [], `${agent} reads its verdict once`);
      } finally {
        quiet.stop();
      }
    }
  });

  it('keeps a hook frame that arrives after a deadline, for the next wait to read', async () => {
    const t = await triage(h);
    const client = new Client({ url: h.server.url, token: h.agentToken });
    try {
      // Nothing carries `late` yet, so the wait gives up. The read it started stays in flight.
      await assert.rejects(t.verdictOn('late', 'pass', 'Every check that ran passed the card.', 200), /timed out after 200 ms/);
      // The card posted now is the frame that arrives after that deadline. A reader that threw the timed-out read away
      // would lose it, and this second wait would hang.
      await client.post({ id: 'late', agent: 'return-late', title: 'A card that arrives just after the deadline' });
      await t.verdictOn('late', 'pass', 'Every check that ran passed the card.', 3000);
      assert.equal((await h.stored()).states['late'], 'open');
    } finally {
      t.close();
    }
  });

  it("leaves one card's hook call for its own wait when another card answers first", async () => {
    const t = await triage(h);
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const settle = () => new Promise((r) => setTimeout(r, 300));
    try {
      // The call for the first card reaches the stream first, and the wait for the second card runs before that first
      // card answers. No frame carries the first card again, so a wait that took its call would leave the last wait
      // with nothing to read and a five-second deadline to spend.
      await client.post({ id: 'queued-first', agent: 'return-queued-first', title: 'The first card the stream carries' });
      await settle();
      await client.post({ id: 'queued-second', agent: 'return-queued-second', title: 'The second card the stream carries' });
      await settle();
      await t.verdictOn('queued-second', 'pass', 'Every check that ran passed the card.');
      await t.verdictOn('queued-first', 'pass', 'Every check that ran passed the card.');
      const states = (await h.stored()).states;
      assert.equal(states['queued-first'], 'open');
      assert.equal(states['queued-second'], 'open');
    } finally {
      t.close();
    }
  });

  it('keeps the verdict when the agent revises the card before the session reconnects', async () => {
    const agent = 'return-revised';
    const posted = await returnedWhileAway('revised-return', agent);
    // The agent revises the returned card, which reopens it and rebuilds its fields.
    const client = new Client({ url: h.server.url, token: h.agentToken });
    await client.patch('revised-return', [{ old: 'Ship the export?', new: 'Ship the export to the warehouse?' }], 'title');
    const revised = await getCard('revised-return');
    assert.equal(revised.version, 2);
    assert.equal(revised.returnNotices?.[0]?.at, posted.closed?.at, 'the verdict survives the revision');
    // The session that posted the card still hears the verdict on its next connection, and clears it.
    const poster = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
    try {
      const ev = await poster.waitFor('returned');
      assert.equal(ev.reason, 'Say which export, and what the command prints.');
    } finally {
      poster.stop();
    }
    await client.ackReturn({ card: { id: 'revised-return' }, at: posted.closed!.at });
    const after = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
    try {
      await after.waitFor('hello');
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(after.events.filter((e) => e.type === 'returned'), [], 'the acknowledgement clears the revised card too');
    } finally {
      after.stop();
    }
    // A revision after the acknowledgment keeps the read notice, and a retried acknowledgment still finds it: the verdict
    // does not come back, and the acknowledgement that clears it stays idempotent.
    await client.patch('revised-return', [{ old: 'warehouse', new: 'depot' }], 'title');
    const reRead = await getCard('revised-return');
    assert.equal(reRead.returnNotices?.[0]?.readAt !== undefined, true, 'the read notice survives a revision');
    await client.ackReturn({ card: { id: 'revised-return' }, at: posted.closed!.at });
    const quiet = here(new Client({ url: h.server.url, token: h.agentToken }), agent);
    try {
      await quiet.waitFor('hello');
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(quiet.events.filter((e) => e.type === 'returned'), [], 'a revision never brings back a verdict the session read');
    } finally {
      quiet.stop();
    }
  });
});
