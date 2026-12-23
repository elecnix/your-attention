// The capability interface: a widget whose answer acts is a module the inbox calls in a loop, so a new one needs no
// change to inbox.ts. The sixth capability here is made up, and it exists only in this file.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeAnswer } from '../../src/client.ts';
import type { Capability } from '../../src/core/capabilities/capability.ts';
import { CAPABILITIES } from '../../src/core/capabilities/index.ts';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { AgentEvent, Answer, Card } from '../../src/core/types.ts';
import type { HookEvent } from '../../src/core/hooks.ts';
import { agent, owner } from './fixture.ts';
import { sending } from './typing-fixture.ts';

/** A capability for the answer field `shout` of a card whose body says SHOUT. */
function shouting() {
  const revoked: string[] = [];
  const acted: string[] = [];
  const capability: Capability = {
    fields(card, post) {
      if (!card.body?.includes('SHOUT')) return [];
      if (post && card.title === 'quiet') throw new Error('a quiet card takes no shout');
      return ['shout'];
    },
    needs: () => 'none',
    decide(_card, values, context) {
      if (context.answer.late || typeof values['shout'] !== 'string') return { values: {} };
      const loud = values['shout'].toUpperCase();
      return { values: { shout: loud }, act: async () => { acted.push(loud); } };
    },
    redact: () => '(shouted)',
    describe: (_card, field, answer) => (field in answer.values ? `shout: heard ${String(answer.values[field])}` : 'shout: silence'),
    revoke(card, field) { revoked.push(`${card.id} ${field}`); },
  };
  return { capability, revoked, acted };
}

describe('a sixth capability', () => {
  const body = 'root = Card([t])\nt = TextContent("SHOUT")';

  function setup() {
    const made = shouting();
    const capabilities = [...CAPABILITIES, made.capability];
    const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { capabilities });
    const heard: AgentEvent[] = [];
    const hooked: Answer[] = [];
    inbox.connectExtension({ token: 'te', role: 'extension' }, { name: 'watch', hooks: ['answer.saved'] }, (ev: HookEvent) => { if (ev.type === 'hook' && ev.hook === 'answer.saved') hooked.push(ev.answer); });
    inbox.connect(agent, 's1', (ev) => heard.push(ev));
    return { ...made, capabilities, inbox, heard, hooked };
  }

  it('refuses a card at post time with its own check', () => {
    const { inbox } = setup();
    assert.throws(() => inbox.postCard(agent, { agent: 's1', title: 'quiet', body }), /quiet card/);
  });

  it('decides the answer, acts after it is stored, and redacts it for a hook', async () => {
    const { inbox, heard, hooked, acted, capabilities } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Say it', body });
    await inbox.answer('c1', { values: { shout: 'go' }, version: 1, by: owner });
    assert.deepEqual(acted, ['GO']);
    assert.deepEqual(hooked.map((a) => a.values['shout']), ['(shouted)']);
    const ev = heard.filter((e) => e.type === 'answer').at(-1);
    assert.ok(ev && ev.type === 'answer');
    assert.equal(ev.answer.values['shout'], 'GO');
    const text = describeAnswer(ev.card, ev.answer, undefined, capabilities);
    assert.match(text, /shout: heard GO/);
    assert.doesNotMatch(text, /^(\[[^\]]*\] )?shout: GO$/m, 'the field is described once, by the capability');
  });

  it('needs the version the person read with an answer to its field', async () => {
    const { inbox, acted } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Say it', body });
    await assert.rejects(inbox.answer('c1', { values: { shout: 'go' }, by: owner }), (e: Error & { status?: number }) => e.status === 400 && /version/.test(e.message));
    assert.equal(inbox.cardDetail('c1').answer, undefined);
    assert.deepEqual(acted, []);
    await assert.doesNotReject(inbox.answer('c1', { comment: 'no field, no version', by: owner }));
  });

  it('takes back what it gave when the card closes', () => {
    const { inbox, revoked } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Say it', body });
    inbox.close(agent, 'c1', 'retracted', 'Never mind.');
    assert.deepEqual(revoked, ['c1 shout']);
  });
});

describe('the approval capability', () => {
  const approval = { pane: 'w6P:p2', text: 'Yes, push it.' };
  const sender = () => {
    const sent: string[] = [];
    return { sent, ...sending(async (_pane, text) => { sent.push(text); }) };
  };
  const setup = () => {
    const s = sender();
    return { s, inbox: new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { typing: s }) };
  };

  it('needs the version the person read to approve, and stores and sends nothing without it', async () => {
    const { inbox, s } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    await assert.rejects(inbox.answer('c1', { values: { approval_0: true }, by: owner }), (e: Error & { status?: number }) => e.status === 400 && /version/.test(e.message));
    assert.equal(inbox.cardDetail('c1').answer, undefined);
    assert.deepEqual(s.sent, []);
    // An approval left off types nothing, so it needs no version.
    assert.equal((await inbox.answer('c1', { values: { approval_0: false }, by: owner })).values['approval_0'], false);
    assert.deepEqual(s.sent, []);
  });

  it('types an approval on a card that delivers to no stream, since the pane is not the agent stream', async () => {
    const { inbox, s } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval], deliver: 'none' });
    const saved = await inbox.answer('c1', { values: { approval_0: true }, version: 1, by: owner });
    assert.deepEqual(s.sent, ['Yes, push it.']);
    assert.ok('sentAt' in (saved.approvalResults?.[0] ?? {}));
  });

  it('drops an approval on a closed card and keeps the comment', async () => {
    const { inbox, s } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    inbox.close(agent, 'c1', 'retracted', 'Pushed already.');
    const saved = await inbox.answer('c1', { values: { approval_0: true }, comment: 'Late.', version: 1, by: owner });
    assert.deepEqual(saved.values, {});
    assert.equal(saved.comment, 'Late.');
    assert.equal(saved.approvalResults, undefined);
    assert.deepEqual(s.sent, []);
  });

  it('still covers an approval that a revision took off the card', async () => {
    const { inbox } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', approvals: [approval] });
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Push?', text: 'No approval now.' });
    const card: Card = inbox.getCard('c1');
    await assert.rejects(inbox.answer(card.id, { values: { approval_0: true }, by: owner }), /version/);
  });
});
