// A triage return waits for the session that posted the card, as an answer does. The notice is stored on the card, goes out
// on every connection of that agent until the session acknowledges it, and an acknowledgment through the card's own route
// ends it. The failure this pins: a card posted before its stream connected lost the verdict for good.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import { returnEventId } from '../../src/core/inbox.ts';
import type { AgentEvent, Card } from '../../src/core/types.ts';
import { start, triage, until, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h.stop(); });

const getCard = async (id: string): Promise<Card & { pushback?: { id: string }[] }> => (await h.card(id)) as Card & { pushback?: { id: string }[] };
const returned = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'returned' }> => e.type === 'returned');

/** A card posted with no stream open, and returned by triage in that moment: the ordinary case, a post made before the
 * stream connects or across a reconnect. */
async function returnedWhileAway(id: string, agent: string, reason = 'Say which export, and what the command prints.'): Promise<Card & { pushback?: { id: string }[] }> {
  const client = new Client({ url: h.server.url, token: h.agentToken });
  const t = await triage(h);
  try {
    await client.post({ id, agent, title: 'Ship the export?' });
    await t.verdict('return', reason);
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
    const first = h.listen(client, agent);
    try {
      const ev = await until(() => first.events.find((e): e is Extract<AgentEvent, { type: 'returned' }> => e.type === 'returned'));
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
    const second = h.listen(new Client({ url: h.server.url, token: h.agentToken }), agent);
    try {
      await until(() => second.events.find((e) => e.type === 'hello'));
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(returned(second.events), [], 'an acknowledged notice does not go again');
    } finally {
      second.stop();
    }
  });

  it('re-sends to a reconnecting session under one id, and that session is told once', async () => {
    const agent = 'return-reconnect';
    const posted = await returnedWhileAway('reconnect', agent);
    // One process takes the notice and drops its stream before acknowledging, as a stream that closes mid-acknowledgment.
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const seen: AgentEvent[] = [];
    const first = new AbortController();
    void client.stream(agent, (e) => { seen.push(e); }, first.signal).catch(() => {});
    await until(() => returned(seen).length === 1);
    first.abort();
    // A second process connects: the inbox sends the notice again, under the id the first one had, so the wire carried it
    // twice and the id names the return rather than the send.
    const fresh = new Client({ url: h.server.url, token: h.agentToken });
    const wire: AgentEvent[] = [];
    const second = new AbortController();
    void fresh.stream(agent, (e) => { wire.push(e); }, second.signal).catch(() => {});
    try {
      const again = await until(() => returned(wire)[0]);
      assert.equal(again.id, returnEventId('reconnect', posted.closed!.at));
      assert.equal(again.id, returned(seen)[0]!.id, 'both sends carry one id');
    } finally {
      second.abort();
    }
    // The first process reconnects. Its own copy of that event still counts as read, so it is told once, not twice. The
    // wait reads this connection's own events: the first connection's hello says nothing about whether this one opened.
    const thirdSeen: AgentEvent[] = [];
    const third = new AbortController();
    void client.stream(agent, (e) => { thirdSeen.push(e); }, third.signal).catch(() => {});
    try {
      await until(() => thirdSeen.find((e) => e.type === 'hello'));
      await new Promise((r) => setTimeout(r, 300));
      // This connection is the same client as the first, so a duplicate the inbox sent again would land here: zero is
      // the check that the client drops the copy it already delivered.
      assert.equal(returned(thirdSeen).length, 0, 'the reconnected session is told nothing it already read');
    } finally {
      third.abort();
    }
    // Once the session acknowledges it, a process that holds no copy hears nothing.
    await client.ackReturn({ card: { id: 'reconnect' }, at: posted.closed!.at });
    const after = h.listen(new Client({ url: h.server.url, token: h.agentToken }), agent);
    try {
      await until(() => after.events.find((e) => e.type === 'hello'));
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(returned(after.events), [], 'a fresh process hears nothing once the notice is acknowledged');
    } finally {
      after.stop();
    }
  });

  it('reaches a second process that connected after the first dropped, and stops for both once acknowledged', async () => {
    const agent = 'return-half-ack';
    const posted = await returnedWhileAway('half-ack', agent);
    // A process that opens a stream, reads the notice and dies without acknowledging: the ordinary case, a stream that
    // closes between receiving the notice and posting the ack.
    const dropped = new Client({ url: h.server.url, token: h.agentToken });
    const firstSeen: AgentEvent[] = [];
    const first = new AbortController();
    void dropped.stream(agent, (e) => { firstSeen.push(e); }, first.signal).catch(() => {});
    await until(() => returned(firstSeen)[0]);
    first.abort();
    // A new process connects: the inbox still holds the notice, and this session reads it and acknowledges it.
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const secondSeen: AgentEvent[] = [];
    const second = new AbortController();
    void client.stream(agent, (e) => { secondSeen.push(e); }, second.signal).catch(() => {});
    try {
      const ev = await until(() => returned(secondSeen)[0]);
      assert.equal(ev.reason, 'Say which export, and what the command prints.');
      await client.ackReturn({ card: { id: 'half-ack' }, at: posted.closed!.at });
      // The acknowledgment of that return ends it for every connection of the agent, and this one is a fresh process,
      // which holds no copy to drop.
      const thirdSeen: AgentEvent[] = [];
      const third = new AbortController();
      void new Client({ url: h.server.url, token: h.agentToken }).stream(agent, (e) => { thirdSeen.push(e); }, third.signal).catch(() => {});
      try {
        await until(() => thirdSeen.find((e) => e.type === 'hello'));
        await new Promise((r) => setTimeout(r, 300));
        assert.deepEqual(returned(thirdSeen), []);
      } finally {
        third.abort();
      }
    } finally {
      second.abort();
    }
  });
});
