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

describe('a card triage sends back while its session is away', () => {
  it('waits for that session, reaches it on the next connection, and stops once acknowledged', async () => {
    const agent = 'return-away';
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const t = await triage(h);
    // The card is posted with no stream open, which is the ordinary case: a post made before the stream connects, or
    // across a reconnect. Triage answers in that moment.
    await client.post({ id: 'away-returned', agent, title: 'Ship the export?' });
    await t.verdict('return', 'Say which export, and what the command prints.');
    const posted = await getCard('away-returned');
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

    // The session shows the notice to its model and acknowledges it, and no later connection hears it again.
    await client.ackReturn({ card: { id: 'away-returned' }, at: posted.closed!.at });
    const second = h.listen(client, agent);
    try {
      await until(() => second.events.find((e) => e.type === 'hello'));
      await new Promise((r) => setTimeout(r, 300));
      assert.deepEqual(second.events.filter((e) => e.type === 'returned'), [], 'an acknowledged notice does not go again');
    } finally {
      second.stop();
    }
  });

  it('sends the same id on every connection, so a session that reconnects before acking reads the verdict once', async () => {
    const agent = 'return-twice-read';
    const t = await triage(h);
    await new Client({ url: h.server.url, token: h.agentToken }).post({ id: 'twice-read', agent, title: 'Ship the export?' });
    await t.verdict('return', 'Say which export.');
    const posted = await getCard('twice-read');
    try {
      // One process, two connections: the first drops before the ack, as a stream that closes mid-acknowledgment does.
      const client = new Client({ url: h.server.url, token: h.agentToken });
      const seen: AgentEvent[] = [];
      const first = new AbortController();
      void client.stream(agent, (e) => { seen.push(e); }, first.signal).catch(() => {});
      await until(() => seen.find((e): e is Extract<AgentEvent, { type: 'returned' }> => e.type === 'returned'));
      first.abort();
      // The next connection gets the notice again, under the id the first one had, and the session is told once.
      const second = new AbortController();
      void client.stream(agent, (e) => { seen.push(e); }, second.signal).catch(() => {});
      await until(() => seen.find((e) => e.type === 'hello'));
      await new Promise((r) => setTimeout(r, 300));
      const heard = seen.filter((e): e is Extract<AgentEvent, { type: 'returned' }> => e.type === 'returned');
      assert.equal(heard.length, 1, 'the session is told once, though the notice went on two connections');
      second.abort();
      // The wire carried it twice, under one id, which the inbox keeps sending until the ack.
      assert.equal(heard[0]!.id, returnEventId('twice-read', posted.closed!.at), 'the id names the return, not the send');
    } finally {
      t.close();
    }
  });

  it('reaches a second process that connected after the first dropped, and stops for both once acknowledged', async () => {
    const agent = 'return-reconnect';
    const t = await triage(h);
    await new Client({ url: h.server.url, token: h.agentToken }).post({ id: 'reconnect', agent, title: 'Ship the export?' });
    await t.verdict('return', 'Say which export.');
    const posted = await getCard('reconnect');
    try {
      // A process that opens a stream, reads nothing into its model, and dies without acknowledging: the ordinary case.
      const dropped = new Client({ url: h.server.url, token: h.agentToken });
      const firstSeen: AgentEvent[] = [];
      const first = new AbortController();
      void dropped.stream(agent, (e) => { firstSeen.push(e); }, first.signal).catch(() => {});
      await until(() => firstSeen.find((e) => e.type === 'returned'));
      first.abort();
      // A new process connects: the inbox still holds the notice, and this session reads it.
      const client = new Client({ url: h.server.url, token: h.agentToken });
      const secondSeen: AgentEvent[] = [];
      const second = new AbortController();
      void client.stream(agent, (e) => { secondSeen.push(e); }, second.signal).catch(() => {});
      try {
        const ev = await until(() => secondSeen.find((e): e is Extract<AgentEvent, { type: 'returned' }> => e.type === 'returned'));
        assert.equal(ev.reason, 'Say which export.');
        await client.ackReturn({ card: { id: 'reconnect' }, at: posted.closed!.at });
        // The acknowledgment of that return ends it for every connection of the agent.
        const third = new AbortController();
        const thirdSeen: AgentEvent[] = [];
        void client.stream(agent, (e) => { thirdSeen.push(e); }, third.signal).catch(() => {});
        await until(() => thirdSeen.find((e) => e.type === 'hello'));
        await new Promise((r) => setTimeout(r, 300));
        assert.deepEqual(thirdSeen.filter((e) => e.type === 'returned'), []);
        third.abort();
      } finally {
        second.abort();
      }
    } finally {
      t.close();
    }
  });
});
