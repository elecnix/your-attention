// `your-attention archive --states held` clears the answers no session will read, with the owner's token, and a machine
// that holds only an agent's token gets the inbox's 403 (issue #625).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { callAt, runCli, startServe, stopAndRemove } from './harness.ts';

describe('clearing held answers from the command line', () => {
  it('closes them as cleared with the owner token, and refuses an agent token', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-archive-'));
    const env = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: path.join(home, '.your-attention') };
    const { child: serve, url } = await startServe(env, home);
    const agentHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-archive-agent-'));
    try {
      const read = (f: string) => fs.readFileSync(path.join(env.YOUR_ATTENTION_HOME, f), 'utf8').trim();
      const call = (token: string, method: string, route: string, body?: unknown) => callAt(url, token, method, route, body);
      const agent = read('agent-token');
      const owner = read('owner-token');
      await call(agent, 'POST', '/v1/cards', { id: 'held', agent: 'run-1', title: 'Nobody reads this' });
      await call(agent, 'POST', '/v1/cards', { id: 'waits', agent: 'run-2', title: 'Still waiting' });
      // The run retired with no agent above it alive, so no session will take the answer.
      assert.equal((await call(owner, 'POST', '/v1/cards/held/reassign', { why: 'run-1 retired' })).status, 200);
      await call(owner, 'POST', '/v1/cards/held/answer', { values: {}, comment: 'The slow CI one.' });
      await call(owner, 'POST', '/v1/cards/waits/answer', { values: {} });

      // A machine paired only as an agent reaches the inbox with the agent's token.
      const agentEnv = { ...process.env, HOME: agentHome, USERPROFILE: agentHome, YOUR_ATTENTION_HOME: path.join(agentHome, '.your-attention') };
      fs.mkdirSync(agentEnv.YOUR_ATTENTION_HOME, { recursive: true });
      fs.writeFileSync(path.join(agentEnv.YOUR_ATTENTION_HOME, 'client.json'), JSON.stringify({ url, token: agent }), { mode: 0o600 });
      const refused = await runCli(agentEnv, 'archive', '--states', 'held');
      assert.notEqual(refused.code, 0);
      assert.match(refused.stderr, /as an agent, so it can't act as you/);

      const cleared = await runCli(env, 'archive', '--states', 'held');
      assert.equal(cleared.code, 0, cleared.stderr);
      assert.match(cleared.stdout, /Cleared 1 card/);
      const card = (await (await call(owner, 'GET', '/v1/cards/held')).json()) as { card: { closed?: { kind: string; outcome: string } } };
      assert.equal(card.card.closed?.kind, 'cleared');
      assert.equal(card.card.closed?.outcome, 'no session read the answer');
      const waits = (await (await call(owner, 'GET', '/v1/cards/waits')).json()) as { card: { closed?: unknown } };
      assert.equal(waits.card.closed, undefined, 'an answer that still waits for its session stays');

      const bad = await runCli(env, 'archive', '--states', 'held,nonsense');
      assert.notEqual(bad.code, 0);
      assert.match(bad.stderr, /states lists what to clear/);
    } finally {
      fs.rmSync(agentHome, { recursive: true, force: true });
      await stopAndRemove(serve, home);
    }
  });
});
