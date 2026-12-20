// A card whose every candidate spawner answered `no such agent` cannot be started: the start view says so, and the page,
// the terminal client and card_read draw the same sentence and offer no Start this session (docs/spawners.md, "Failure").
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { runTool } from '../../src/integrations/run-tool.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import { summarize } from '../../src/core/summary.ts';
import { loadParser } from '../../src/tui/body.ts';
import { canStart, startLine } from '../../web/start-line.js';
import { openSpawner, testOwner } from '../fixtures/spawner.ts';
import { setup as paneSetup } from './tui-pane.ts';

const agent = { token: 'ta', role: 'agent' } as const;
const GONE = 'This session has no connection to the inbox, and no machine that serves it has a record of it. The inbox has stored your answer. Hand the card over to another agent to act on it.';

before(async () => { await loadParser(); });

async function world(ids: string[]) {
  const inbox = new Inbox(new MemoryStorage(), () => Date.now(), new MemoryBlobs());
  inbox.postCard(agent, { id: 'c1', agent: 'claude:8d93', title: 'Which one?', origin: { harness: 'claude', session: '8d93', host: 'hawthorne', name: 'fix-login' } });
  const spawners = [];
  for (const id of ids) spawners.push(await openSpawner(inbox, { id, hosts: ['hawthorne'], harnesses: ['claude'] }));
  return { inbox, spawners };
}
const refuse = (s: Awaited<ReturnType<typeof openSpawner>>, id: string, reason = 'no such agent') => s.conn.message(JSON.stringify({ type: 'start-refused', id, reason, detail: '' }));
const view = (inbox: Inbox) => inbox.cardDetail('c1').start;

describe('the start view of a card no spawner can start', () => {
  it('says resumeGone when every candidate refused no such agent', async () => {
    const { inbox, spawners } = await world(['sp1', 'sp2']);
    const r = inbox.requestStart(testOwner, 'c1', { why: 'command' });
    await refuse(spawners[0]!, r.id);
    await refuse(spawners[1]!, r.id);
    assert.equal(view(inbox)?.resumeGone, true);
  });

  it('leaves it unset while a candidate is untried', async () => {
    const { inbox, spawners } = await world(['sp1', 'sp2']);
    const r = inbox.requestStart(testOwner, 'c1', { why: 'command' });
    await refuse(spawners[0]!, r.id);
    assert.equal(view(inbox)?.resumeGone, undefined);
  });

  it('leaves it unset after any other refusal', async () => {
    const { inbox, spawners } = await world(['sp1']);
    const r = inbox.requestStart(testOwner, 'c1', { why: 'command' });
    await refuse(spawners[0]!, r.id, 'not allowed');
    assert.equal(inbox.spawners.start(r.id)?.state, 'refused');
    assert.equal(view(inbox)?.resumeGone, undefined);
  });

  it('clears when a spawner that never refused pairs afterwards', async () => {
    const { inbox, spawners } = await world(['sp1']);
    const r = inbox.requestStart(testOwner, 'c1', { why: 'command' });
    await refuse(spawners[0]!, r.id);
    assert.equal(view(inbox)?.resumeGone, true);
    await openSpawner(inbox, { id: 'sp3', hosts: ['hawthorne'], harnesses: ['claude'] });
    assert.equal(view(inbox)?.resumeGone, undefined, 'a spawner that never refused is a candidate');
  });

  it('stops saying so while the session is connected, since a connected session needs no start', async () => {
    const { inbox, spawners } = await world(['sp1']);
    const r = inbox.requestStart(testOwner, 'c1', { why: 'command' });
    await refuse(spawners[0]!, r.id);
    assert.equal(view(inbox)?.resumeGone, true);
    inbox.connect(agent, 'claude:8d93', () => {});
    const connected = view(inbox)!;
    // The flag describes the refused request and stays; the line and the button follow the session's connection.
    const presence = { agent: 'claude:8d93', online: true, lastSeen: 0 };
    assert.equal(connected.online, true);
    assert.notEqual(startLine({ ...connected, presence, answered: true, delivered: false, time: () => '00:00' })?.text, GONE);
    assert.equal(canStart({ ...connected, presence, delivered: false }), false);
  });

  it('is replaced by the next request, which reads the new request alone', async () => {
    const { inbox, spawners } = await world(['sp1']);
    const r = inbox.requestStart(testOwner, 'c1', { why: 'command' });
    await refuse(spawners[0]!, r.id);
    assert.equal(view(inbox)?.resumeGone, true);
    inbox.requestStart(testOwner, 'c1', { why: 'command' });
    assert.equal(view(inbox)?.resumeGone, undefined, 'a request that is under way has no refusal yet');
  });
});

describe('the surfaces of a card no spawner can start', () => {
  it('draw one sentence on the page, in the terminal client and in card_read, and offer no start', async () => {
    const { inbox, spawners } = await world(['sp1']);
    // Under `command` the answer asks for no start, so the refused request stays the card's latest.
    inbox.setSettings({ resume: 'command' });
    const r = inbox.requestStart(testOwner, 'c1', { why: 'command' });
    await refuse(spawners[0]!, r.id);
    await inbox.answer('c1', { comment: 'go on', by: testOwner });
    const detail = inbox.cardDetail('c1');
    const start = detail.start!;
    const page = startLine({ ...start, presence: undefined, answered: true, delivered: false, time: () => '00:00' });
    assert.equal(page?.text, GONE);
    assert.equal(startLine({ ...start, presence: undefined, answered: false, delivered: false, time: () => '00:00' })?.text, GONE.replace(' The inbox has stored your answer.', ''), 'a card with no answer claims none');
    assert.equal(canStart({ ...start, presence: undefined, delivered: false }), false);
    const pane = paneSetup(detail.card, { states: { c1: 'answered' }, answers: { c1: detail.answer! } as never, cards: [summarize(detail.card, detail.answer)] }, 200);
    pane.view.start = start;
    pane.view.saved = detail.answer!;
    assert.ok(pane.text().replace(/\s+/g, ' ').includes(GONE), pane.text());
    const read = await runTool({ inbox: { get: async () => detail } as never, secrets: new SecretRequests(), agent: 'claude:reader', origin: async () => undefined, arrival: 'as a test' as const }, 'card_read', { card_id: 'c1' });
    assert.ok(read.includes(`Session: ${GONE}`), read);
  });
});
