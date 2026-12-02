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

/** Why a host cannot run the address assertions: a runner, or a sandbox, whose interfaces are all internal has no
 * address that another machine opens, and the product cannot fix that. */
const noLan = ownAddresses().length ? false : 'this host has no address that another machine can open';

describe('the address a server bound to every interface writes down', () => {
  it('names an address of this machine that another machine opens, not the loopback', { skip: noLan }, () => {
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
      // A resume that minted a new session id would leave the old row and add a second one, so the count of keys whose
      // session part starts with this session's is what can fail.
      const resumedIds = Object.keys(presence).filter((id) => id.startsWith('pi:') && id.slice('pi:'.length).startsWith('resumed-session'));
      assert.deepEqual(resumedIds, ['pi:resumed-session'], `a resume that minted a new id would leave two rows: ${resumedIds.join(', ')}`);
    } finally {
      back.abort();
      await resumed;
    }
  });
});

describe('an inbox that starts before its network does', () => {
  /** The interfaces this process reports, which the inbox reads as it runs. */
  function interfaces(onlyLoopback: boolean): NodeJS.Dict<os.NetworkInterfaceInfo[]> {
    const loop = [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: true, cidr: '127.0.0.1/8' }] as os.NetworkInterfaceInfo[];
    if (onlyLoopback) return { lo: loop };
    return { lo: loop, en0: [{ address: '192.0.2.44', netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:01', internal: false, cidr: '192.0.2.44/24' }] as os.NetworkInterfaceInfo[] };
  }

  it('writes the address that appears after it started, so a reader does not keep the loopback', async () => {
    const real = os.networkInterfaces;
    os.networkInterfaces = () => interfaces(true);
    const inbox = await start({ host: '0.0.0.0' });
    try {
      const first = JSON.parse(fs.readFileSync(path.join(inbox.home, 'server.json'), 'utf8')) as { url: string };
      assert.match(first.url, /^http:\/\/127\.0\.0\.1:/, 'a machine with only loopback writes it');
      os.networkInterfaces = () => interfaces(false);
      // A home that refuses the write, as a full disk does, must not end the inbox: the alarm keeps running and tries
      // again, and the file keeps the address it already published until a write lands. Windows has no 0500 directory
      // mode, so that half runs on POSIX alone, where the directory permission is the lever; the alarm's own path is
      // the same code either way.
      if (process.platform !== 'win32') {
        fs.chmodSync(inbox.home, 0o500);
        try {
          await new Promise((r) => setTimeout(r, 1_500));
          // The address the server really listens on is its port, whatever the file says while the write fails.
          const info = await fetch(`http://127.0.0.1:${inbox.server.port}/v1/info`);
          assert.equal(info.status, 200, 'a write that threw did not end the inbox');
          assert.match((JSON.parse(fs.readFileSync(path.join(inbox.home, 'server.json'), 'utf8')) as { url: string }).url, /^http:\/\/127\.0\.0\.1:/, 'the file keeps the address it published');
        } finally {
          fs.chmodSync(inbox.home, 0o700);
        }
      }
      // The alarm notices the address within a second and writes the file again.
      const followed = await until(() => {
        const now = JSON.parse(fs.readFileSync(path.join(inbox.home, 'server.json'), 'utf8')) as { url: string };
        return now.url.startsWith('http://192.0.2.44:') ? now.url : undefined;
      }, 10_000);
      assert.match(followed, /^http:\/\/192\.0\.2\.44:/, 'the file follows the address once the home takes the write');
      assert.equal(inbox.server.url, 'http://192.0.2.44:' + String(inbox.server.port), 'the running inbox reports the address it wrote');
      // The fake address is routable nowhere, so the call goes to the port the server really listens on, and the file
      // is what says which address a reader should dial.
      const served = await fetch(`http://127.0.0.1:${inbox.server.port}/v1/info`);
      assert.equal(served.status, 200, 'the inbox still answers on the address it listens on');
    } finally {
      os.networkInterfaces = real;
      await inbox.stop();
    }
  });
});
