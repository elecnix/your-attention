import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { deliverWebhook, sign, type HookEvent } from '../../src/core/hooks.ts';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { AgentEvent } from '../../src/core/types.ts';

type CardCall = Extract<HookEvent, { hook: 'card.created' }>;

function setup() {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
  const inbox = new Inbox(new MemoryStorage(), clock.now);
  const agent: Caller = { token: 'ta', role: 'agent' };
  const ext: Caller = { token: 'tx', role: 'extension' };
  const calls: CardCall[] = [];
  return { inbox, clock, agent, ext, calls };
}

describe('the card.created hook', () => {
  it('lets a card through to the person when no extension is connected, and screens it once one reconnects', () => {
    const { inbox, agent, ext, calls, clock } = setup();
    // The extension has been connected before, which is what makes a reconnection screen the gap.
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, () => {})();
    clock.advance(1_000);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    assert.equal(inbox.state().states['c1'], 'open');
    assert.equal(inbox.getCard('c1').triage?.state, 'skipped');
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as CardCall));
    assert.equal(calls.length, 1);
    // The card reached the person while the extension was away, so it stays theirs while the hook screens it again.
    assert.equal(inbox.getCard('c1').triage?.state, 'pending');
    assert.equal(inbox.getCard('c1').triage?.again, true);
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('reopens a card triage returned when the person asks, and drops the return it added', () => {
    const { inbox, agent, ext, calls } = setup();
    const owner: Caller = { token: 'to', role: 'owner' };
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as CardCall));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    inbox.hookVerdict(ext, calls[0]!.id, 'return', 'Say what you recommend.');
    assert.equal(inbox.getCard('c1').closed?.kind, 'returned');
    const back = inbox.reopen(owner, 'c1');
    assert.equal(back.closed, undefined);
    assert.equal(back.triage, undefined);
    assert.equal(back.pushback, undefined);
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('reopens only a card that triage returned, and only for the owner', () => {
    const { inbox, agent } = setup();
    const owner: Caller = { token: 'to', role: 'owner' };
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    assert.throws(() => inbox.reopen(owner, 'c1'), /only a card that triage returned/);
    inbox.close(agent, 'c1', 'retracted', 'Not needed.');
    assert.throws(() => inbox.reopen(owner, 'c1'), /only a card that triage returned/);
    assert.throws(() => inbox.reopen(agent, 'c1'), /only the owner reopens a card/);
  });

  it('keeps the bypass a pass reports, and leaves it off a pass that ran the checks', () => {
    const { inbox, agent, ext, calls } = setup();
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as CardCall));
    inbox.postCard(agent, { id: 'skipped', agent: 's1', title: 'Urgent' });
    inbox.postCard(agent, { id: 'checked', agent: 's1', title: 'Ordinary' });
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', 'Passed without checks: the agent used a triage bypass code for an urgent card.', '', true);
    inbox.hookVerdict(ext, calls[1]!.id, 'pass', 'Every check that ran passed the card.');
    assert.equal(inbox.getCard('skipped').triage?.bypass, true);
    assert.equal(inbox.getCard('checked').triage?.bypass, undefined);
  });

  it('passes, holds, or returns a card', () => {
    const { inbox, agent, ext, calls } = setup();
    const back: AgentEvent[] = [];
    inbox.connect(agent, 's1', (e) => back.push(e));
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as CardCall));
    for (const id of ['pass', 'hold', 'return']) inbox.postCard(agent, { id, agent: 's1', title: id });
    for (const c of calls) inbox.hookVerdict(ext, c.id, c.card.id as 'pass' | 'hold' | 'return', `because ${c.card.id}`);
    const s = inbox.state().states;
    assert.equal(s['pass'], 'open');
    assert.equal(s['hold'], 'held');
    assert.equal(s['return'], 'closed');
    assert.equal(inbox.getCard('return').closed?.kind, 'returned');
    assert.equal(back.find((e) => e.type === 'returned')?.type === 'returned' && (back.find((e) => e.type === 'returned') as { reason: string }).reason, 'because return');
    assert.equal(inbox.release('hold').triage?.state, 'passed');
  });

  it('waits for every extension on the hook', () => {
    const { inbox, agent, calls } = setup();
    const a: Caller = { token: 'xa', role: 'extension' };
    const b: Caller = { token: 'xb', role: 'extension' };
    inbox.connectExtension(a, { name: 'a', hooks: ['card.created'] }, (e) => calls.push(e as CardCall));
    inbox.connectExtension(b, { name: 'b', hooks: ['card.created'] }, () => {});
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    inbox.hookVerdict(a, calls[0]!.id, 'pass', '');
    assert.equal(inbox.state().states['c1'], 'in-triage');
    inbox.hookVerdict(b, calls[0]!.id, 'pass', '');
    assert.equal(inbox.state().states['c1'], 'open');
    assert.throws(() => inbox.hookVerdict({ token: 'other', role: 'extension' }, calls[0]!.id, 'pass', ''), /does not wait/);
  });

  it('applies the declared policy when an extension answers late', () => {
    const { inbox, agent, ext, clock } = setup();
    inbox.connectExtension(ext, { name: 'slow', hooks: ['card.created'], timeoutMs: 5000 }, () => {});
    inbox.postCard(agent, { id: 'open', agent: 's1', title: 'q' });
    clock.advance(5001);
    inbox.sweep();
    assert.equal(inbox.state().states['open'], 'open');
    assert.match(inbox.getCard('open').triage?.reason ?? '', /slow did not answer within 5 s, so the card went through/);
    inbox.connectExtension(ext, { name: 'slow', hooks: ['card.created'], timeoutMs: 5000, policy: 'fail-closed' }, () => {});
    inbox.postCard(agent, { id: 'closed', agent: 's1', title: 'q' });
    clock.advance(5001);
    inbox.sweep();
    assert.equal(inbox.state().states['closed'], 'held');
    assert.match(inbox.getCard('closed').triage?.reason ?? '', /slow did not answer within 5 s, and its policy holds the card/);
  });

  it('says how long the inbox waited, as the deadline it set, even after another extension answered', () => {
    const { inbox, agent, calls, clock } = setup();
    const a: Caller = { token: 'xa', role: 'extension' };
    const b: Caller = { token: 'xb', role: 'extension' };
    // A registration asks for 5 min 10 s, and the inbox sets the deadline from the longest one.
    inbox.connectExtension(a, { name: 'triage-a', hooks: ['card.created'], timeoutMs: 310_000 }, () => {});
    inbox.connectExtension(b, { name: 'triage-b', hooks: ['card.created'], timeoutMs: 310_000 }, (e) => calls.push(e as CardCall));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    const start = inbox.getCard('c1').triage!.at;
    assert.equal(calls[0]!.deadline - start, 310_000, 'the inbox sets the deadline from the longest timeout');
    // One extension answers a minute later, and the other never does.
    clock.advance(60_000);
    inbox.hookVerdict(a, calls[0]!.id, 'pass', '');
    clock.advance(250_001);
    inbox.sweep();
    // The notice names the wait the inbox set, not what was left after the first answer.
    assert.match(inbox.getCard('c1').triage?.reason ?? '', /^triage-b did not answer within 5 min 10 s, so the card went through\.$/);
  });

  it('names the 30 s wait of a registration that asks for no timeout', () => {
    const { inbox, agent, ext, clock } = setup();
    inbox.connectExtension(ext, { name: 'triage-example', hooks: ['card.created'] }, () => {});
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    clock.advance(30_001);
    inbox.sweep();
    assert.match(inbox.getCard('c1').triage?.reason ?? '', /^triage-example did not answer within 30 s, so the card went through\.$/);
  });

  it('records how long the run took, from the call to the verdict that ended it', () => {
    const { inbox, agent, ext, calls, clock } = setup();
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as CardCall));
    for (const id of ['pass', 'hold', 'return']) inbox.postCard(agent, { id, agent: 's1', title: id });
    clock.advance(4_000);
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', 'Every check that ran passed the card.');
    clock.advance(2_000);
    inbox.hookVerdict(ext, calls[1]!.id, 'hold', 'Waiting for the owner.');
    clock.advance(1_000);
    inbox.hookVerdict(ext, calls[2]!.id, 'return', 'Say what you recommend.');
    assert.equal(inbox.getCard('pass').triage?.tookMs, 4_000);
    assert.equal(inbox.getCard('pass').triage?.timedOut, undefined);
    assert.equal(inbox.getCard('hold').triage?.tookMs, 6_000);
    assert.equal(inbox.getCard('return').triage?.tookMs, 7_000);
  });

  it("keeps the run's own span when the owner releases a held card", () => {
    const { inbox, agent, ext, calls, clock } = setup();
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as CardCall));
    inbox.postCard(agent, { id: 'held', agent: 's1', title: 'q' });
    clock.advance(3_000);
    inbox.hookVerdict(ext, calls[0]!.id, 'hold', 'Waiting for the owner.');
    clock.advance(60_000);
    assert.equal(inbox.release('held').triage?.tookMs, 3_000);
    // The minute the person held it for is not part of the run.
    assert.equal(inbox.getCard('held').triage?.at, 1_063_000);
  });

  it('records no span on a card that no extension saw', () => {
    const { inbox, agent } = setup();
    inbox.postCard(agent, { id: 'plain', agent: 's1', title: 'q' });
    assert.equal(inbox.getCard('plain').triage?.state, 'skipped');
    assert.equal(inbox.getCard('plain').triage?.tookMs, undefined);
  });

  it('records a timeout as the span the sweep measured, and marks it as no check', () => {
    const { inbox, agent, ext, clock } = setup();
    inbox.connectExtension(ext, { name: 'triage-example', hooks: ['card.created'], timeoutMs: 310_000 }, () => {});
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    // The alarm that resolves the deadline runs two seconds after it.
    clock.advance(312_000);
    inbox.sweep();
    const triage = inbox.getCard('c1').triage;
    assert.equal(triage?.timedOut, true);
    assert.equal(triage?.tookMs, 312_000);
    assert.match(triage?.reason ?? '', /did not answer within 5 min 10 s/);
  });

  it('sends a missed call again when the extension reconnects', () => {
    const { inbox, agent, ext, calls } = setup();
    const close = inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, () => {});
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    close();
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'] }, (e) => calls.push(e as CardCall));
    assert.equal(calls[0]?.card.id, 'c1');
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', '');
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('keeps agents from registering hooks, and refuses unknown hooks', () => {
    const { inbox, agent, ext } = setup();
    assert.throws(() => inbox.connectExtension(agent, { name: 'x', hooks: ['card.created'] }, () => {}), /extension or owner/);
    assert.throws(() => inbox.connectExtension(ext, { name: 'x', hooks: ['card.deleted' as 'card.created'] }, () => {}), /hooks must name/);
  });
});

describe('the person.changed hook', () => {
  it('tells extensions when the person opens the inbox, looks at a card, or leaves', () => {
    const { inbox, ext, agent, calls } = setup();
    const seen: HookEvent[] = [];
    inbox.connectExtension(ext, { name: 'watch', hooks: ['person.changed', 'card.created'] }, (e) => { seen.push(e); if (e.hook === 'card.created') calls.push(e); });
    assert.equal(inbox.person().pages, 0);
    const close = inbox.subscribePage(() => {}, 'page-1');
    inbox.reportViewer('page-1', { focus: 'c9', active: true });
    inbox.reportViewer('page-1', { active: true });
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    assert.equal(calls[0]?.person.focus, 'c9', 'triage sees what the person is doing');
    inbox.reportViewer('page-1', { visible: false });
    close();
    const changes = seen.filter((e) => e.hook === 'person.changed').map((e) => e.hook === 'person.changed' && e.person);
    assert.deepEqual(changes.map((p) => p && [p.pages, p.visible, p.focus]), [[1, true, null], [1, true, 'c9'], [1, false, null], [0, false, null]]);
  });

  it('combines two people on two pages', () => {
    const { inbox } = setup();
    inbox.subscribePage(() => {}, 'tab-a');
    inbox.subscribePage(() => {}, 'tab-b');
    inbox.reportViewer('tab-a', { visible: false });
    inbox.reportViewer('tab-b', { focus: 'c2', active: true });
    assert.deepEqual([inbox.person().pages, inbox.person().visible, inbox.person().focus], [2, true, 'c2']);
  });
});

describe('the answer.saved hook', () => {
  it('tells observing extensions about each answer', async () => {
    const { inbox, agent, ext, calls } = setup();
    const seen: HookEvent[] = [];
    inbox.connectExtension(ext, { name: 'notify', hooks: ['answer.saved'] }, (e) => seen.push(e));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    await inbox.answer('c1', { comment: 'yes' });
    const ev = seen.find((c) => c.hook === 'answer.saved');
    assert.ok(ev && ev.hook === 'answer.saved');
    assert.equal(ev.answer.comment, 'yes');
  });

  it('signs each webhook call with HMAC-SHA256', async () => {
    const seen: { headers: Headers; body: string }[] = [];
    const fake = (async (_url: string, init: RequestInit) => {
      seen.push({ headers: new Headers(init.headers), body: String(init.body) });
      return new Response('ok');
    }) as unknown as typeof fetch;
    const ok = await deliverWebhook({ id: 'w1', hook: 'answer.saved', url: 'https://example.com/hook', secret: 's3cret' }, { a: 1 }, fake);
    assert.equal(ok, true);
    assert.equal(seen[0]?.headers.get('x-your-attention-signature'), await sign('s3cret', '{"a":1}'));
    assert.match(await sign('s3cret', 'x'), /^sha256=[0-9a-f]{64}$/);
  });
});

describe('registration from review', () => {
  it('replaces a timeout that is not a number with the default', () => {
    const { inbox, ext } = setup();
    assert.equal(inbox.checkExtension(ext, { name: 'x', hooks: ['card.created'], timeoutMs: 'abc' as unknown as number }).timeoutMs, 30_000);
  });
});
