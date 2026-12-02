// A machine on the network reaches this inbox only through an address that is not its loopback, and a session that
// stops and comes back must read online again under the agent id it kept. Both are what the person checks in the Agents
// list when a session answers from another machine, or after restarting one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { start, until, type Harness } from './harness.ts';

let h: Harness;
before(async () => { h = await start({ host: '0.0.0.0' }); });
after(async () => { await h.stop(); });

/** The addresses this machine holds, which another machine on the same network can open. */
function ownAddresses(): string[] {
  return Object.values(os.networkInterfaces()).flatMap((list) => list ?? []).filter((i) => !i.internal).map((i) => i.address);
}

/** The address the inbox wrote down for other machines to read. */
function written(): { url: string; port: number } {
  return JSON.parse(fs.readFileSync(path.join(h.home, 'server.json'), 'utf8')) as { url: string; port: number };
}

/** Whether the inbox reads this agent online right now. */
async function online(agent: string): Promise<boolean | undefined> {
  const presence = (await h.stored()).presence as Record<string, { online: boolean }>;
  return presence[agent]?.online;
}

describe('the address a server bound to every interface writes down', () => {
  it('names an address of this machine that another machine opens, not the loopback', () => {
    const { url } = written();
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    assert.notEqual(host, '127.0.0.1', `server.json names the loopback: ${url}`);
    assert.notEqual(host, '::1', `server.json names the IPv6 loopback: ${url}`);
    assert.ok(ownAddresses().includes(host), `server.json names ${host}, which this machine does not hold, from ${url}`);
    // The file is the one a paired machine copies, so it has to carry the address that machine will dial.
    assert.match(url, /^http:\/\/[^/]+:\d+$/);
  });

  it('lets a second client at that address post a card and receive the answer', async () => {
    const { url } = written();
    const client = new Client({ url, token: h.agentToken });
    const events: AgentEvent[] = [];
    const ctl = new AbortController();
    const stream = client.stream('claude:lan-session', (ev) => { events.push(ev); }, ctl.signal);
    try {
      await until(async () => (await online('claude:lan-session')) === true, 10_000);
      const posted = await fetch(`${url}/v1/cards`, {
        method: 'POST',
        headers: { authorization: `Bearer ${h.agentToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'lan-card', agent: 'claude:lan-session', title: 'Post from the network?', text: 'Sent over the address server.json names.' }),
      });
      assert.equal(posted.status, 201, `the card was refused: ${posted.status}`);
      const answered = await h.owner('POST', '/v1/cards/lan-card/answer', { values: { choice: 'o1' }, comment: 'answered from the inbox' });
      assert.equal(answered.status, 200);
      await until(() => events.some((ev) => ev.type === 'answer' && ev.card.id === 'lan-card'), 10_000);
    } finally {
      ctl.abort();
      await stream;
    }
  });
});

describe('a session that stops and comes back', () => {
  it('reads online again under the same agent id, with no card posted in between', async () => {
    const agent = 'pi:resumed-session';
    const first = new Client({ url: h.server.url, token: h.agentToken });
    const stopped = new AbortController();
    const running = first.stream(agent, () => {}, stopped.signal, 'sse');
    await until(async () => (await online(agent)) === true, 10_000);
    stopped.abort();
    await running;
    await until(async () => (await online(agent)) === false, 10_000);
    // The same session id, in a new process: what the harness does when a person resumes the session.
    const second = new Client({ url: h.server.url, token: h.agentToken });
    const back = new AbortController();
    const resumed = second.stream(agent, () => {}, back.signal, 'sse');
    try {
      await until(async () => (await online(agent)) === true, 10_000);
      const presence = (await h.stored()).presence as Record<string, { online: boolean }>;
      assert.equal(Object.keys(presence).filter((id) => id === agent).length, 1, 'a resumed session keeps one row');
    } finally {
      back.abort();
      await resumed;
    }
  });
});
