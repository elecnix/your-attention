// A consultation is a harness started on an existing session to ask it questions. It connects as the same agent id
// with deliver=off, so the answer the person gave that session waits for the session that does the work.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client, deliverOffFromEnv } from '../../src/client.ts';
import type { AgentEvent, Presence } from '../../src/core/types.ts';
import { connectChannel } from './channel-harness.ts';
import { start, until, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h.stop(); });

const presence = async (agent: string): Promise<Presence | undefined> =>
  ((await (await h.owner('GET', '/v1/state')).json()) as { presence: Record<string, Presence> }).presence[agent];

describe('a consultation', () => {
  for (const transport of ['auto', 'sse', 'poll'] as const) {
    it(`never takes an answer over ${transport}, and the session that does the work takes it`, async () => {
      const agent = `consulted-${transport}`;
      const client = new Client({ url: h.server.url, token: h.agentToken });
      await client.post({ id: agent, agent, title: 'Which branch?' });
      const consulted: AgentEvent[] = [];
      const stopConsult = new AbortController();
      void client.stream(agent, (ev) => { consulted.push(ev); }, stopConsult.signal, transport, { deliverOff: true });
      await until(async () => (await presence(agent))?.consulting);
      assert.equal((await presence(agent))?.online, false);
      await h.owner('POST', `/v1/cards/${agent}/answer`, { values: { choice: 'o1' } });
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(consulted.filter((e) => e.type === 'answer').length, 0);
      const work: AgentEvent[] = [];
      const stopWork = new AbortController();
      void client.stream(agent, (ev) => { work.push(ev); }, stopWork.signal, transport, { deliverOff: false });
      await until(() => work.find((e) => e.type === 'answer' && e.card.id === agent));
      assert.equal(consulted.filter((e) => e.type === 'answer').length, 0);
      stopConsult.abort();
      stopWork.abort();
    });
  }

  it('is what the Claude Code channel opens under YOUR_ATTENTION_DELIVER=off', async () => {
    const session = 'consulted-channel';
    const mcp = await connectChannel(h, session, { YOUR_ATTENTION_DELIVER: 'off' });
    try {
      const row = await until(async () => { const p = await presence(`claude:${session}`); return p?.consulting ? p : undefined; });
      assert.equal(row.online, false);
    } finally {
      await mcp.close();
    }
  });
});

describe('YOUR_ATTENTION_DELIVER', () => {
  it('opens a consultation only when it says off', () => {
    assert.equal(deliverOffFromEnv({ YOUR_ATTENTION_DELIVER: 'off' }), true);
    assert.equal(deliverOffFromEnv({ YOUR_ATTENTION_DELIVER: ' OFF ' }), true);
    assert.equal(deliverOffFromEnv({ YOUR_ATTENTION_DELIVER: 'on' }), false);
    assert.equal(deliverOffFromEnv({}), false);
  });
});
