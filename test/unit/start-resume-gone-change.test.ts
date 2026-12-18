// A spawner that pairs, joins, leaves or is revoked changes what a card reads as resumeGone, so the inbox says so to the
// cards it changes and to no other (docs/spawners.md, "Failure").
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { openSpawner, testOwner } from '../fixtures/spawner.ts';

const agent = { token: 'ta', role: 'agent' } as const;

/** A refused card on `hawthorne`, an unrelated card on the same host, and one on another host, with a page stream open. */
async function world() {
  const inbox = new Inbox(new MemoryStorage(), () => Date.now(), new MemoryBlobs());
  const origin = (session: string, host = 'hawthorne') => ({ harness: 'claude', session, host, name: session });
  inbox.postCard(agent, { id: 'gone', agent: 'claude:gone', title: 'Which one?', origin: origin('gone') });
  inbox.postCard(agent, { id: 'fresh', agent: 'claude:fresh', title: 'And this?', origin: origin('fresh') });
  inbox.postCard(agent, { id: 'far', agent: 'claude:far', title: 'Elsewhere?', origin: origin('far', 'elsewhere') });
  const seen: string[] = [];
  const first = await openSpawner(inbox, { id: 'sp1', hosts: ['hawthorne'], harnesses: ['claude'] });
  const r = inbox.requestStart(testOwner, 'gone', { why: 'command' });
  await first.conn.message(JSON.stringify({ type: 'start-refused', id: r.id, reason: 'no such agent', detail: '' }));
  // The fresh card has no request, and the far card's host has no spawner.
  // The page's event stream is where a change goes: the open card refetches when it hears one for its id.
  inbox.subscribePage((e) => { if (e.type === 'change') seen.push(e.card); });
  seen.length = 0;
  return { inbox, seen, first };
}
const view = (inbox: Inbox, id = 'gone') => inbox.cardDetail(id).start;

describe('a change of the spawners that serve a refused card', () => {
  it('reaches the card when a spawner pairs and joins for its host, and the card then reads no resumeGone', async () => {
    const { inbox, seen } = await world();
    assert.equal(view(inbox)?.resumeGone, true);
    const rev = inbox.cardDetail('gone').rev;
    await openSpawner(inbox, { id: 'sp2', hosts: ['hawthorne'], harnesses: ['claude'] });
    assert.ok(seen.includes('gone'), 'the card whose view changed hears a change');
    assert.notEqual(inbox.cardDetail('gone').rev, rev, 'a new rev makes the page fetch the card again');
    assert.equal(view(inbox)?.resumeGone, undefined);
  });

  it('reaches the card at the pairing alone, before the spawner says hello', async () => {
    const { inbox, seen } = await world();
    const p = inbox.requestPairing('bellwether', 'spawner', ['hawthorne']);
    seen.length = 0;
    await inbox.answer(`pair-${p.id}`, { values: { choice: 'approve' }, by: testOwner });
    await inbox.collectPairing(p.id);
    assert.ok(seen.includes('gone'));
    assert.equal(view(inbox)?.resumeGone, undefined);
  });

  it('reaches the card from the other side when the spawner is revoked, and the card reads the refusal again', async () => {
    const { inbox, seen } = await world();
    const second = await openSpawner(inbox, { id: 'sp2', hosts: ['hawthorne'], harnesses: ['claude'] });
    assert.equal(view(inbox)?.resumeGone, undefined);
    seen.length = 0;
    inbox.revokeToken(second.conn.caller!.token);
    assert.ok(seen.includes('gone'));
    assert.equal(view(inbox)?.resumeGone, true);
  });

  it('reaches the card when the spawner leaves, since the view shows whether it is connected', async () => {
    const { seen, first } = await world();
    seen.length = 0;
    first.conn.close();
    assert.ok(seen.includes('gone'));
  });

  it('reaches no card the spawner does not serve, and no card that was not refused', async () => {
    const { inbox, seen } = await world();
    await openSpawner(inbox, { id: 'sp2', hosts: ['hawthorne'], harnesses: ['claude'] });
    assert.ok(!seen.includes('far'), 'a card on another host gets nothing');
    assert.ok(!seen.includes('fresh'), 'a card on the same host that no spawner refused gets nothing');
  });
});
