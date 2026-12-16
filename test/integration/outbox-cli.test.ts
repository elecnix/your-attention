// `your-attention outbox` lists what the person sent that no session acknowledged, and its forward and handle
// subcommands end an entry, with the owner's token. A machine that holds only an agent's token gets the inbox's 403
// (issue #625).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runCli, serveForTest } from './harness.ts';

describe('the outbox from the command line', () => {
  for (const [what, status, type, body] of [['a sign-in page', 200, 'text/html', '<html>Sign in to the network</html>'], ['a JSON null', 200, 'application/json', 'null'], ['an entry with no id', 200, 'application/json', '{"entries":[{}]}'], ['a JSON null with a 500', 500, 'application/json', 'null']] as const) it(`says so in a sentence when the address answers ${what}`, async () => {
    // A sign-in portal or a proxy in front of the address, which answers every request with its own body.
    const portal = http.createServer((_req, res) => { res.writeHead(status, { 'content-type': type }); res.end(body); });
    await new Promise<void>((resolve) => { portal.listen(0, '127.0.0.1', resolve); });
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-outbox-portal-'));
    try {
      fs.writeFileSync(path.join(home, 'owner.json'), JSON.stringify({ url: `http://127.0.0.1:${(portal.address() as AddressInfo).port}`, token: 'owner-of-the-portal' }));
      const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: home };
      delete env['YOUR_ATTENTION_URL'];
      delete env['YOUR_ATTENTION_TOKEN'];
      const r = await runCli(env, 'outbox');
      assert.equal(r.code, 1);
      assert.match(r.stderr, status === 200 ? /answered without a list of outbox entries/ : /The inbox refused: 500/);
      assert.doesNotMatch(r.stderr, /TypeError/);
    } finally {
      await new Promise<void>((resolve) => { portal.close(() => resolve()); });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });


  it('lists, forwards and handles entries with the owner token, and refuses an agent token', async () => {
    // The served inbox's environment leaves out every variable that would aim a command at another inbox.
    const { env, url, read, call, close } = await serveForTest('ya-outbox-');
    const agentHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-outbox-agent-'));
    try {
      const owner = read('owner-token');
      const agent = read('agent-token');
      const first = (await (await call(owner, 'POST', '/v1/send', { agent: 'run-1', text: 'Rerun the report' })).json()) as { id: string };
      const second = (await (await call(owner, 'POST', '/v1/send', { agent: 'run-1', text: 'Check the cache too' })).json()) as { id: string };

      const agentEnv = { ...env, HOME: agentHome, USERPROFILE: agentHome, YOUR_ATTENTION_HOME: path.join(agentHome, '.your-attention') };
      fs.mkdirSync(agentEnv.YOUR_ATTENTION_HOME, { recursive: true });
      fs.writeFileSync(path.join(agentEnv.YOUR_ATTENTION_HOME, 'client.json'), JSON.stringify({ url, token: agent }), { mode: 0o600 });
      for (const args of [['outbox'], ['outbox', 'forward', first.id, '--to', 'first-mate'], ['outbox', 'handle', first.id, '--outcome', 'Done.']]) {
        const refused = await runCli(agentEnv, ...args);
        assert.notEqual(refused.code, 0, args.join(' '));
        assert.match(refused.stderr, /as an agent, so it can't act as you/);
      }

      const listed = await runCli(env, 'outbox');
      assert.equal(listed.code, 0, listed.stderr);
      assert.match(listed.stdout, new RegExp(`${first.id}  message  gone  run-1  Rerun the report`));
      const json = JSON.parse((await runCli(env, 'outbox', '--json')).stdout) as { id: string }[];
      assert.deepEqual(json.map((e) => e.id).sort(), [first.id, second.id].sort());

      const forwarded = await runCli(env, 'outbox', 'forward', first.id, '--to', 'first-mate');
      assert.equal(forwarded.code, 0, forwarded.stderr);
      assert.match(forwarded.stdout, new RegExp(`Forwarded ${first.id} to first-mate as \\w+, and closed ${first.id} as forwarded`));

      const handled = await runCli(env, 'outbox', 'handle', second.id, '--outcome', 'Reran it myself.');
      assert.equal(handled.code, 0, handled.stderr);
      const state = (await (await call(owner, 'GET', '/v1/state')).json()) as { sent: { id: string; closed?: { kind: string; outcome?: string } }[] };
      assert.deepEqual(state.sent.find((m) => m.id === second.id)?.closed?.outcome, 'Reran it myself.');
      assert.equal(state.sent.find((m) => m.id === first.id)?.closed?.kind, 'forwarded');

      const unknown = await runCli(env, 'outbox', 'handle', 'nope', '--outcome', 'x');
      assert.notEqual(unknown.code, 0);
      assert.match(unknown.stderr, /no answer or message in the outbox has the id nope/);
    } finally {
      fs.rmSync(agentHome, { recursive: true, force: true });
      await close();
    }
  });
});
