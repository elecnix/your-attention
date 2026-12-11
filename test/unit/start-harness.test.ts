// The harness a start request names is the one the card's agent id names, which is the word a spawner lists. Claude
// Code stamps `claude-code` on a card's origin and connects as `claude:<session>`, so a start read off the origin alone
// named a harness no spawner offers (issue #538).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { agentPrefixOf, originNamesAgent } from '../../src/core/agent-harness.ts';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { spawnerSocket } from '../../src/core/spawners.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';

const owner: Caller = { token: 'to', role: 'owner' };
const agent: Caller = { token: 'ta', role: 'agent' };

class FakeWs {
  sent: Record<string, unknown>[] = [];
  send(text: string) { this.sent.push(JSON.parse(text) as Record<string, unknown>); }
  close() {}
  of(type: string) { return this.sent.filter((f) => f['type'] === type); }
}

/** An inbox with a spawner on hawthorne that starts claude and pi sessions, as Bellwether's says hello. */
async function withSpawner() {
  let now = 1_800_000_000_000;
  const inbox = new Inbox(new MemoryStorage(), () => now++, new MemoryBlobs());
  const ws = new FakeWs();
  const p = inbox.requestPairing('bellwether', 'spawner', ['hawthorne']);
  await inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' }, by: owner });
  const token = await inbox.authenticate(inbox.collectPairing(p.id).token ?? '');
  const conn = spawnerSocket(inbox, 'sp1', ws, { token: token!.id, role: token!.role });
  await conn.message(JSON.stringify({ type: 'spawner-hello', protocol: 1, self: 'hawthorne', hosts: ['hawthorne'], harnesses: ['claude', 'pi'], capabilities: ['resume'] }));
  return { inbox, ws };
}

/** A card as the Claude Code channel posts it: agent `claude:<session>`, origin harness `claude-code`. */
const claudeCard = (inbox: Inbox, id = 'c1', session = '8d93') =>
  inbox.postCard(agent, { id, agent: `claude:${session}`, title: 'Which one?', origin: { harness: 'claude-code', session, host: 'hawthorne', name: 'fix-login' } });

const answer = (inbox: Inbox, id = 'c1') => inbox.answer(id, { comment: 'the second one', values: { choice: 'o1' }, by: owner });

describe('the harness of a start request', () => {
  it('is claude for a card the Claude Code channel posted, so the spawner that lists claude takes it', async () => {
    const { inbox, ws } = await withSpawner();
    claudeCard(inbox);
    const view = inbox.cardDetail('c1').start!;
    assert.equal(view.harness, 'claude');
    assert.equal(view.candidate?.connected, true);
    assert.equal(view.harnessMissing, undefined);
    await answer(inbox);
    const [start] = ws.of('start');
    assert.equal(start?.['harness'], 'claude');
    assert.equal(start?.['agent'], 'claude:8d93');
    assert.equal(start?.['session'], '8d93');
  });

  it('keeps the origin of a Claude Code card handed over and back, with no presence row for its poster', async () => {
    const { inbox, ws } = await withSpawner();
    claudeCard(inbox);
    inbox.connect(agent, 'claude:77aa', () => {}, undefined, { origin: { harness: 'claude-code', session: '77aa', host: 'hawthorne' } });
    inbox.handOver(owner, 'c1', { to: 'claude:77aa' });
    inbox.handOver(owner, 'c1', { to: 'claude:8d93' });
    await answer(inbox);
    const start = ws.of('start').at(-1);
    assert.equal(start?.['agent'], 'claude:8d93');
    assert.equal(start?.['harness'], 'claude');
    assert.equal(start?.['host'], 'hawthorne');
    assert.equal((start?.['origin'] as Record<string, unknown>)['name'], 'fix-login');
  });

  it('comes from the presence row of the agent that holds a card whose origin names another agent', async () => {
    const { inbox, ws } = await withSpawner();
    claudeCard(inbox);
    inbox.connect(agent, 'claude:77aa', () => {}, undefined, { origin: { harness: 'claude-code', session: '77aa', host: 'hawthorne' } })();
    inbox.sweep();
    inbox.handOver(owner, 'c1', { to: 'claude:77aa' });
    const [start] = ws.of('start');
    assert.equal(start?.['agent'], 'claude:77aa');
    assert.equal(start?.['session'], '77aa');
    assert.equal(start?.['harness'], 'claude');
    assert.equal((start?.['origin'] as Record<string, unknown>)['name'], undefined, 'the poster\'s name is not the holder\'s');
  });
});

describe('the agent id prefix of each harness', () => {
  // Every integration stamps a literal harness on its origin and connects as `<prefix>:<session>`. A new harness whose
  // prefix differs from its name must enter the table, or this test fails.
  const integrations = path.join(import.meta.dirname, '../../src/integrations');
  const files = fs.readdirSync(integrations, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  const pairs = new Map<string, string>();
  for (const file of files) {
    const text = fs.readFileSync(path.join(integrations, file), 'utf8');
    const prefixes = [...text.matchAll(/`([a-z][a-z0-9-]*):\$\{/g)].map((m) => m[1]!);
    for (const m of text.matchAll(/harness: '([a-z][a-z0-9-]*)'/g)) {
      const harness = m[1]!;
      const prefix = prefixes.find((p) => harness === p || harness.startsWith(`${p}-`));
      assert.ok(prefix, `${file} stamps harness ${harness} and builds no agent id that starts with it`);
      pairs.set(harness, prefix);
    }
  }

  it('finds the harnesses the integrations register', () => {
    for (const harness of ['claude-code', 'pi', 'opencode']) assert.ok(pairs.has(harness), harness);
  });

  for (const [harness, prefix] of pairs) {
    it(`maps ${harness} to the prefix ${prefix}`, () => {
      assert.equal(agentPrefixOf(harness), prefix);
      assert.equal(originNamesAgent({ harness, session: 's1' }, `${prefix}:s1`), true);
      assert.equal(originNamesAgent({ harness, session: 's1' }, `${prefix}:s2`), false);
    });
  }

  it('keeps a harness the table does not list as its own prefix', () => {
    assert.equal(agentPrefixOf('cli'), 'cli');
    assert.equal(originNamesAgent({ harness: 'cli' }, 'cli:x'), false, 'an origin without a session names no agent');
    for (const inherited of ['toString', 'constructor', '__proto__']) assert.equal(agentPrefixOf(inherited), inherited, 'a name the object inherits is not a row of the table');
    assert.equal(originNamesAgent({ harness: 'toString', session: 's1' }, 'toString:s1'), true);
  });
});
