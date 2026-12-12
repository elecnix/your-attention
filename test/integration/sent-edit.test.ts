// An agent may revise a closed card nobody answered. Once the person answered, a repost and a patch of the card are
// refused, and only its pull requests may still change, with a warning that the person won't see the revision.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import { serve } from '../../src/node/server.ts';
import { runTool, type ToolContext } from '../../src/integrations/run-tool.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-sent-edit-'));
const server = await serve({ port: 0, host: '127.0.0.1', home, mdns: false, watch: false, log: () => {}, telemetry: { url: 'http://127.0.0.1:9/v1/report', blocked: 'a test inbox sends nothing' } });
after(async () => { await server.close(); fs.rmSync(home, { recursive: true, force: true }); });
const agent = new Client({ url: server.url, token: fs.readFileSync(path.join(home, 'agent-token'), 'utf8').trim() });
const owner = {
  answer: async (id: string, body: unknown) => {
    const res = await fetch(`${server.url}/v1/cards/${id}/answer`, { method: 'POST', headers: { authorization: `Bearer ${server.ownerToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.ok, true, await res.text());
  },
};

describe('revising a sent card', () => {
  it('refuses a repost and a patch of an answered card, and warns for a patch of its pull requests alone', async () => {
    await agent.post({ id: 'c1', agent: 's1', title: 'Merge it?', text: 'Old text.' });
    assert.equal((await agent.post({ id: 'c1', agent: 's1', title: 'Merge it?', text: 'Still open.' })).warning, undefined);
    await owner.answer('c1', { comment: 'Yes.' });
    const sentence = /Card c1 already has the person's answer, so the person will not see a change to it\. Post a new card with follows: "c1" to ask the person again\./;
    await assert.rejects(() => agent.post({ id: 'c1', agent: 's1', title: 'Merge it?', text: 'New text.' }), sentence);
    const followUp = await agent.post({ id: 'c1b', agent: 's1', title: 'Merge it now?', follows: 'c1' });
    assert.equal(followUp.follows, 'c1');
    await assert.rejects(() => agent.patch('c1', [{ old: 'New', new: 'Newer' }]), /Card c1 already has the person's answer, so the person will not see a change to it\. Post a new card with follows: "c1" to ask the person again\./);
    const prs = await agent.patch('c1', [], undefined, [{ owner: 'o', repo: 'r', number: 7 }]);
    assert.equal(prs.text, 'Still open.');
    assert.match(prs.warning ?? '', /already answered/);
  });

  it('warns for a closed card too', async () => {
    await agent.post({ id: 'c2', agent: 's1', title: 'Ship it?' });
    await agent.close('c2', 'resolved', 'Shipped.');
    assert.match((await agent.post({ id: 'c2', agent: 's1', title: 'Ship it?', text: 'Again.' })).warning ?? '', /closed/);
  });

  it('passes the refusal, and the warning for a pull requests patch, to the agent through the tools', async () => {
    const ctx: ToolContext = { inbox: agent, secrets: new SecretRequests(), agent: 's1', arrival: 'in this session', origin: async () => undefined };
    await runTool(ctx, 'card_post', { id: 'c3', title: 'Rename it?', text: 'A card.' });
    await owner.answer('c3', { comment: 'No.' });
    await assert.rejects(() => runTool(ctx, 'card_patch', { card_id: 'c3', edits: [{ old: 'Rename', new: 'Really rename' }], field: 'title' }), /follows: "c3"/);
    await assert.rejects(() => runTool(ctx, 'card_post', { id: 'c3', title: 'Really rename it now?', text: 'A card.' }), /follows: "c3"/);
    assert.match(await runTool(ctx, 'card_patch', { card_id: 'c3', pullRequests: [{ owner: 'o', repo: 'r', number: 7 }] }), /already answered/);
  });
});
