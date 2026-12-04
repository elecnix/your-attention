// A card triage sends back tells its agent once. The agent's process has two connections when a link reconnects, and
// the inbox sends a pushback notice to every open connection, so the client must drop the second copy of a judgement.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import type { AgentEvent, Card } from '../../src/core/types.ts';
import { start, triage, until, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h.stop(); });

describe('a card triage sends back', () => {
  it('reaches its agent once across two connections, and not again after the revision passes', async () => {
    const agent = 'pushback-once';
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const got: AgentEvent[] = [];
    const stop = new AbortController();
    // Two connections of one process, as a client holds when it reaches the same inbox over two links.
    void client.stream(agent, (e) => { got.push(e); }, stop.signal).catch(() => {});
    void client.stream(agent, (e) => { got.push(e); }, stop.signal).catch(() => {});
    const t = await triage(h);
    try {
      await until(() => got.filter((e) => e.type === 'hello').length === 2 || undefined);
      await client.post({ id: 'returned-once', agent, title: 'Ship the export?' });
      await t.verdict('return', 'Say which export, and what the command prints.');
      const first = await until(() => got.find((e): e is Extract<AgentEvent, { type: 'returned' }> => e.type === 'returned'));
      // A revised card passes triage, which moves it past the judgement that sent version 1 back.
      await client.patch('returned-once', [{ old: 'Ship the export?', new: 'Ship the export to the warehouse?' }], 'title');
      await t.verdict('pass', 'Every check that ran passed the card.');
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(got.filter((e) => e.type === 'returned').length, 1, 'the judgement reaches the agent once, though two connections carried it');
      const record = (await getCard('returned-once')).pushback![0]!;
      assert.match(record.id, /^[0-9a-f]{6,}$/, 'the record has an id of its own');
      assert.equal(first.pushback, record.id, 'the notice names the record it carries, not the card version');
      assert.equal((await getCard('returned-once')).version, 2, 'the card moved on, and the notice is still the version 1 judgement');
    } finally {
      stop.abort();
      t.close();
    }
  });
});

const getCard = async (id: string): Promise<Card & { pushback?: { id: string }[] }> => (await h.card(id)) as Card & { pushback?: { id: string }[] };
