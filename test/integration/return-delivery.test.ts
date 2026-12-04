// A triage return waits for the session that posted the card, as an answer does. The notice is stored on the card, goes out
// on every connection of that agent until the session acknowledges it, and an acknowledgment through the card's own route
// ends it. The failure this pins: a card posted before its stream connected lost the verdict for good.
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

const getCard = async (id: string): Promise<Card & { pushback?: { id: string }[] }> => (await h.card(id)) as Card & { pushback?: { id: string }[] };

describe('a card triage sends back while its session is away', () => {
  it('waits for that session, reaches it on the next connection, and stops once acknowledged', async () => {
    const agent = 'return-away';
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const t = await triage();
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
});
