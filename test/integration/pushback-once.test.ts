// A card triage sends back tells its agent once. The agent's process holds two connections when a link reconnects, and
// the inbox sends each event to every open connection, so the client must drop the second copy of a judgement.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import type { AgentEvent, Card } from '../../src/core/types.ts';
import { start, until, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start(); });
after(async () => { await h.stop(); });

/** A card.created extension on its own connection, which answers the hook for one card as triage does. */
async function triage(): Promise<{ verdict(verdict: 'pass' | 'return', reason: string): Promise<void>; close(): void }> {
  const token = fs.readFileSync(path.join(h.home, 'extension-token'), 'utf8').trim();
  const ctl = new AbortController();
  const res = await fetch(`${h.server.url}/v1/extensions/stream?name=triage&hooks=card.created&policy=fail-open&timeoutMs=120000&screen=new`, { headers: { authorization: `Bearer ${token}` }, signal: ctl.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const next = async (): Promise<{ request: string; card: Card }> => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error('the extension stream ended');
      buf += dec.decode(value, { stream: true });
      let end: number;
      while ((end = buf.indexOf('\n\n')) >= 0) {
        const data = buf.slice(0, end).split('\n').find((l) => l.startsWith('data: '));
        buf = buf.slice(end + 2);
        if (!data) continue;
        const ev = JSON.parse(data.slice(6)) as { type: string; hook?: string; id?: string; card?: Card };
        if (ev.type === 'hook' && ev.hook === 'card.created') return { request: ev.id!, card: ev.card! };
      }
    }
  };
  return {
    async verdict(v, reason) {
      const ev = await next();
      const r = await fetch(`${h.server.url}/v1/hooks/${ev.request}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ verdict: v, reason }) });
      assert.equal(r.status, 200);
    },
    close: () => ctl.abort(),
  };
}

describe('a card triage sends back', () => {
  it('reaches its agent once across two connections, and not again after the revision passes', async () => {
    const agent = 'pushback-once';
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const got: AgentEvent[] = [];
    const stop = new AbortController();
    // Two connections of one process, as a client holds when it reaches the same inbox over two links.
    void client.stream(agent, (e) => { got.push(e); }, stop.signal).catch(() => {});
    void client.stream(agent, (e) => { got.push(e); }, stop.signal).catch(() => {});
    const t = await triage();
    try {
      await until(() => got.filter((e) => e.type === 'hello').length === 2 || undefined);
      await client.post({ id: 'returned-once', agent, title: 'Ship the export?' });
      await t.verdict('return', 'Say which export, and what the command prints.');
      const first = await until(() => got.find((e): e is Extract<AgentEvent, { type: 'returned' }> => e.type === 'returned'));
      // A revised card passes triage, which moves it past the judgement that sent version 1 back.
      await client.patch('returned-once', [{ old: 'Ship the export?', new: 'Ship the export to the warehouse?' }], 'title');
      await t.verdict('pass', 'Every check that ran passed the card.');
      await until(() => getCard('returned-once'));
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
