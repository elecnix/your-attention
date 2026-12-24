// An agent subscribes a webhook to the answers to its cards, with a system card the owner approves.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sign } from '../../src/core/hooks.ts';
import { createHandler } from '../../src/core/http.ts';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { AnswerEvent, NewCard } from '../../src/core/types.ts';

interface Sent { url: string; headers: Record<string, string>; body: string }

function setup(status: () => number = () => 200) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
  const sent: Sent[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body) });
    return new Response(null, { status: status() });
  }) as typeof fetch;
  const inbox = new Inbox(new MemoryStorage(), clock.now, undefined, { fetch: fetcher });
  const agent: Caller = { token: 'ta', role: 'agent' };
  const owner: Caller = { token: 'to', role: 'owner' };
  const settle = async (): Promise<void> => { while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]); };
  return { inbox, clock, sent, agent, owner, settle };
}

const subscribe = (agent = 'cli:deploy', headers: Record<string, string> = { Authorization: 'Bearer hook-secret' }): NewCard => ({
  agent, kind: 'system', title: 'Subscribe',
  system: { type: 'subscribe', webhook: { url: 'https://example.com/hooks/abc', headers }, events: ['answer'] },
});

const rejects = (status: number, message: RegExp) => (e: unknown): boolean => e instanceof InboxError && e.status === status && message.test(e.message);

describe('answer webhooks', () => {
  it('asks the owner on a system card, and sends nothing before the owner approves', async () => {
    const { inbox, agent, sent, settle } = setup();
    const r = inbox.subscribe(agent, subscribe());
    assert.ok(r.secret.length >= 32);
    assert.equal(r.subscription.status, 'pending');
    const card = inbox.getCard(r.card.id);
    assert.equal(card.kind, 'system');
    assert.equal(card.agent, 'system');
    assert.match(card.title, /cli:deploy/);
    assert.match(card.text ?? '', /https:\/\/example\.com\/hooks\/abc/);
    assert.match(card.text ?? '', /Authorization/);
    assert.doesNotMatch(JSON.stringify(card), /hook-secret/);
    inbox.postCard(agent, { id: 'c1', agent: 'cli:deploy', title: 'Ship it?' });
    await inbox.answer('c1', { values: { choice: 'yes' } });
    await settle();
    assert.equal(sent.length, 0);
  });

  it('after approval, posts each answer as the agent stream event, signed, with the agent headers, and marks it read', async () => {
    const { inbox, agent, sent, settle } = setup();
    const r = inbox.subscribe(agent, subscribe());
    await inbox.answer(r.card.id, { values: { choice: 'approve' } });
    assert.equal(inbox.listSubscriptions(agent)[0]?.status, 'approved');
    assert.equal(inbox.getCard(r.card.id).closed?.kind, 'resolved');
    inbox.postCard(agent, { id: 'c1', agent: 'cli:deploy', title: 'Ship it?' });
    await inbox.answer('c1', { values: { choice: 'yes' }, comment: 'go' });
    await settle();
    assert.equal(sent.length, 1);
    const call = sent[0]!;
    assert.equal(call.url, 'https://example.com/hooks/abc');
    assert.equal(call.headers['authorization'], 'Bearer hook-secret');
    assert.equal(call.headers['x-your-attention-event'], 'answer');
    assert.equal(call.headers['x-your-attention-signature'], await sign(r.secret, call.body));
    const ev = JSON.parse(call.body) as AnswerEvent;
    assert.equal(ev.type, 'answer');
    assert.equal(ev.card.id, 'c1');
    assert.equal(ev.card.token, undefined);
    assert.equal(ev.answer.comment, 'go');
    assert.equal(call.headers['x-your-attention-delivery'], ev.id);
    assert.equal(inbox.state().states['c1'], 'read');
  });

  it('retries a failed delivery with backoff, on the platform alarm, with the same answer id', async () => {
    let code = 503;
    const { inbox, agent, sent, settle, clock } = setup(() => code);
    const r = inbox.subscribe(agent, subscribe());
    await inbox.answer(r.card.id, { values: { choice: 'approve' } });
    inbox.postCard(agent, { id: 'c1', agent: 'cli:deploy', title: 'Ship it?' });
    await inbox.answer('c1', { values: { choice: 'yes' } });
    await settle();
    assert.equal(sent.length, 1);
    assert.equal(inbox.state().states['c1'], 'answered');
    const retry = inbox.nextDeadline();
    assert.ok(retry !== undefined && retry > clock.now());
    await inbox.deliverAnswers();
    assert.equal(sent.length, 1, 'nothing goes out before the retry time');
    assert.match(inbox.listSubscriptions(agent)[0]?.lastError?.reason ?? '', /503/);
    code = 200;
    clock.advance(retry - clock.now());
    await inbox.deliverAnswers();
    assert.equal(sent.length, 2);
    assert.equal(JSON.parse(sent[1]!.body).id, JSON.parse(sent[0]!.body).id);
    assert.equal(inbox.state().states['c1'], 'read');
    assert.equal(inbox.nextDeadline(), undefined);
  });

  it('sends only the answers to cards of the same agent id and token', async () => {
    const { inbox, agent, sent, settle } = setup();
    const r = inbox.subscribe(agent, subscribe());
    await inbox.answer(r.card.id, { values: { choice: 'approve' } });
    inbox.postCard(agent, { id: 'other-agent', agent: 'cli:other', title: 'q' });
    inbox.postCard({ token: 'tb', role: 'agent' }, { id: 'other-token', agent: 'cli:deploy', title: 'q' });
    await inbox.answer('other-agent', {});
    await inbox.answer('other-token', {});
    await settle();
    assert.equal(sent.length, 0);
  });

  it('stops when the owner denies on the card, when the agent unsubscribes, or when its token goes', async () => {
    const { inbox, agent, owner, sent, settle } = setup();
    const answerCard = async (id: string): Promise<void> => {
      inbox.postCard(agent, { id, agent: 'cli:deploy', title: id });
      await inbox.answer(id, {});
      await settle();
    };
    const a = inbox.subscribe(agent, subscribe());
    await inbox.answer(a.card.id, { values: { choice: 'approve' } });
    // The owner changes the answer on the closed card.
    await inbox.answer(a.card.id, { values: { choice: 'deny' } });
    assert.deepEqual(inbox.listSubscriptions(owner), []);
    await answerCard('after-deny');

    const b = inbox.subscribe(agent, subscribe());
    await inbox.answer(b.card.id, { values: { choice: 'approve' } });
    assert.deepEqual(inbox.systemRequest(agent, { agent: 'cli:deploy', kind: 'system', title: 'Unsubscribe', system: { type: 'unsubscribe' } }), { removed: 1 });
    assert.match(inbox.getCard(b.card.id).closed?.outcome ?? '', /unsubscribed/);
    await answerCard('after-unsubscribe');

    const { token } = await inbox.createToken('deploy script', 'agent');
    const c = inbox.subscribe({ token: token.id, role: 'agent' }, subscribe());
    await inbox.answer(c.card.id, { values: { choice: 'approve' } });
    inbox.revokeToken(token.id);
    assert.match(inbox.getCard(c.card.id).closed?.outcome ?? '', /revoked/);
    assert.deepEqual(inbox.listSubscriptions(owner), []);
    assert.equal(sent.length, 0);
  });

  it('shows the address and the agent id on the card as text, so neither adds links or words of its own', () => {
    const { inbox, agent } = setup();
    const r = inbox.subscribe(agent, { ...subscribe('bot [approve](https://evil.example)'), system: { type: 'subscribe', webhook: { url: 'https://example.com/h?x=`[click](https://evil.example)`' } } });
    const text = inbox.getCard(r.card.id).text ?? '';
    // A code span shows its text as typed, and neither value can close one.
    assert.ok(text.includes('`bot [approve](https://evil.example)`'), text);
    assert.ok(text.includes('`https://example.com/h?x=%60[click](https://evil.example)%60`'), text);
    assert.equal(text.split('`').length % 2, 1, 'every code span closes');
    for (const o of inbox.getCard(r.card.id).options ?? []) assert.equal((o.description ?? '').split('`').length % 2, 1);
  });

  it('keeps going when recording a call throws, so the alarm that runs it goes on to its other work', async () => {
    const { inbox, agent, settle } = setup();
    const r = inbox.subscribe(agent, subscribe());
    await inbox.answer(r.card.id, { values: { choice: 'approve' } });
    inbox.postCard(agent, { id: 'c1', agent: 'cli:deploy', title: 'q' });
    // A store that closed while the call ran throws when the inbox records the result.
    (inbox as unknown as { called: () => void }).called = () => { throw new Error('the store is closed'); };
    await inbox.answer('c1', {});
    await settle();
    await assert.doesNotReject(inbox.deliverAnswers());
  });

  it('never makes a second call while one runs, even when the person force-sends the answer', async () => {
    let release: () => void = () => {};
    let called: () => void = () => {};
    const firstCall = new Promise<void>((r) => { called = r; });
    const sent: string[] = [];
    let t = 1_000_000;
    const fetcher = (async (_u: string | URL | Request, init?: RequestInit) => {
      sent.push(String(init?.body));
      // Only the first call waits for release. A second call, the bug this test looks for, answers at once, so the
      // test fails on the count instead of waiting forever.
      if (sent.length > 1) return new Response(null, { status: 200 });
      called();
      await new Promise<void>((r) => { release = r; });
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const inbox = new Inbox(new MemoryStorage(), () => t, undefined, { fetch: fetcher });
    const agent: Caller = { token: 'ta', role: 'agent' };
    const r = inbox.subscribe(agent, subscribe());
    await inbox.answer(r.card.id, { values: { choice: 'approve' } });
    inbox.postCard(agent, { id: 'c1', agent: 'cli:deploy', title: 'q' });
    await inbox.answer('c1', {});
    // The call signs its body first, which Web Crypto finishes on another thread, so wait for the call itself.
    await firstCall;
    t += 1000;
    const running = new Set(inbox.deliveries);
    inbox.force('c1');
    // The force runs a delivery pass of its own. Once that pass ends, any second call it made has been made.
    await Promise.all([...inbox.deliveries].filter((p) => !running.has(p)));
    assert.equal(sent.length, 1, 'the running call holds its lease');
    release();
    while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]);
    assert.equal(sent.length, 1);
    assert.equal(inbox.state().states['c1'], 'read');
  });

  it('replaces an earlier request from the same agent id and token', () => {
    const { inbox, agent, owner } = setup();
    const a = inbox.subscribe(agent, subscribe());
    inbox.subscribe(agent, subscribe());
    assert.equal(inbox.listSubscriptions(owner).length, 1);
    assert.match(inbox.getCard(a.card.id).closed?.outcome ?? '', /new request/);
  });

  it('refuses a webhook it cannot send safely', () => {
    const { inbox, agent, owner } = setup();
    const withHook = (webhook: unknown, events?: unknown): NewCard => ({ agent: 'a', kind: 'system', title: 's', system: { type: 'subscribe', webhook, events } as never });
    assert.throws(() => inbox.systemRequest(agent, withHook({ url: 'http://example.com/h' })), rejects(400, /https/));
    assert.throws(() => inbox.systemRequest(agent, withHook({ url: 'https://example.com/h', headers: { 'bad name': 'x' } })), rejects(400, /header/));
    assert.throws(() => inbox.systemRequest(agent, withHook({ url: 'https://example.com/h', headers: { 'X-Your-Attention-Signature': 'x' } })), rejects(400, /header/));
    assert.throws(() => inbox.systemRequest(agent, withHook({ url: 'https://example.com/h', headers: { A: 'x\r\nB: y' } })), rejects(400, /header/));
    assert.throws(() => inbox.systemRequest(agent, withHook({ url: 'https://example.com/h' }, ['closed'])), rejects(400, /events/));
    // A name that differs only in case would reach the webhook as one header with two values.
    assert.throws(() => inbox.systemRequest(agent, withHook({ url: 'https://example.com/h', headers: { Authorization: 'a', authorization: 'b' } })), rejects(400, /twice/));
    assert.throws(() => inbox.systemRequest(agent, { agent: 'a', kind: 'system', title: 's', system: { type: 'other' } as never }), rejects(400, /subscribe or unsubscribe/));
    assert.throws(() => inbox.subscribe({ token: 'tx', role: 'extension' }, subscribe()), rejects(403, /extension/));
    // A card from a client that sets kind system without a request is refused, so no agent posts as the inbox.
    assert.throws(() => inbox.postCard(agent, { agent: 'a', kind: 'system', title: 'Pair me' }), rejects(400, /system card/));
    assert.deepEqual(inbox.listSubscriptions(owner), []);
  });

  it('serves the routes, and never returns a header value', async () => {
    const { inbox } = setup();
    const ownerSecret = (await inbox.createToken('page', 'owner', { pinExempt: true })).secret;
    const agentSecret = (await inbox.createToken('agent', 'agent')).secret;
    const otherSecret = (await inbox.createToken('other', 'agent')).secret;
    const handle = createHandler(inbox, { heartbeatMs: 50 });
    const call = (secret: string, method: string, route: string, body?: unknown) => handle(new Request(`http://inbox${route}`, {
      method, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
    }));
    const once = { 'x-message-id': 'subscribe-0001' };
    const posted = await handle(new Request('http://inbox/v1/cards', { method: 'POST', headers: { authorization: `Bearer ${agentSecret}`, 'content-type': 'application/json', ...once }, body: JSON.stringify(subscribe()) }));
    assert.equal(posted.status, 201);
    // The message store never keeps the secret to replay it.
    assert.doesNotMatch(JSON.stringify(inbox.recallMessage(`${(await inbox.authenticate(agentSecret))!.id}:subscribe-0001`) ?? {}), /secret/);
    const created = await posted.json() as { subscription: { id: string; headers: string[] }; card: { id: string }; secret: string };
    assert.deepEqual(created.subscription.headers, ['Authorization']);
    for (const secret of [ownerSecret, agentSecret]) {
      const text = await (await call(secret, 'GET', '/v1/subscriptions')).text();
      assert.match(text, /Authorization/);
      assert.doesNotMatch(text, /hook-secret/);
      assert.ok(!text.includes(created.secret), 'the signing secret');
    }
    assert.deepEqual(await (await call(otherSecret, 'GET', '/v1/subscriptions')).json(), []);
    assert.equal((await call(otherSecret, 'DELETE', `/v1/subscriptions/${created.subscription.id}`)).status, 403);
    assert.doesNotMatch(JSON.stringify(inbox.state()), /hook-secret/);
    const gone = await call(agentSecret, 'POST', '/v1/cards', { agent: 'cli:deploy', kind: 'system', title: 'Unsubscribe', system: { type: 'unsubscribe' } });
    assert.deepEqual(await gone.json(), { removed: 1 });
    // Revoking from the owner removes it too.
    const again = await (await call(agentSecret, 'POST', '/v1/cards', subscribe())).json() as { subscription: { id: string } };
    assert.equal((await call(ownerSecret, 'DELETE', `/v1/subscriptions/${again.subscription.id}`)).status, 200);
    assert.deepEqual(await (await call(ownerSecret, 'GET', '/v1/subscriptions')).json(), []);
  });
});

/** An inbox with an approved webhook for each agent named. The first call to each webhook waits until the test ends it,
 * so a card moves while the call runs. A later call gets 200 at once, so a call nobody expects never hangs the test. */
async function slowWebhooks(...hooked: string[]) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
  const calls: string[] = [];
  const gates = new Map<string, { started: Promise<void>; start: () => void; end: (status: number) => void; answered: Promise<number> }>();
  const gate = (name: string) => {
    let g = gates.get(name);
    if (!g) {
      let start: () => void = () => {};
      let end: (status: number) => void = () => {};
      const started = new Promise<void>((r) => { start = r; });
      const answered = new Promise<number>((r) => { end = r; });
      gates.set(name, (g = { started, start, end, answered }));
    }
    return g;
  };
  const fetcher = (async (url: string | URL | Request) => {
    const name = String(url).split('/').at(-1)!;
    calls.push(name);
    if (calls.filter((c) => c === name).length > 1) return new Response(null, { status: 200 });
    gate(name).start();
    return new Response(null, { status: await gate(name).answered });
  }) as typeof fetch;
  const inbox = new Inbox(new MemoryStorage(), clock.now, undefined, { fetch: fetcher });
  const agent: Caller = { token: 'ta', role: 'agent' };
  const owner: Caller = { token: 'to', role: 'owner' };
  for (const name of hooked) {
    const r = inbox.subscribe(agent, { ...subscribe(`cli:${name}`), system: { type: 'subscribe', webhook: { url: `https://example.com/${name}` } } });
    await inbox.answer(r.card.id, { values: { choice: 'approve' } });
  }
  inbox.postCard(agent, { id: 'c1', agent: 'cli:a', title: 'Ship it?' });
  await inbox.answer('c1', { values: { choice: 'yes' } });
  await gate('a').started;
  const webhook = (name: string) => inbox.listSubscriptions(owner).find((s) => s.url.endsWith(`/${name}`))!;
  const settle = async (): Promise<void> => { while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]); };
  /** End the first call to a webhook, and wait until the inbox recorded it. Other calls may still run. */
  const end = async (name: string, status: number): Promise<void> => {
    // Each read returns a new copy of the webhook, so compare the values of its counters.
    const counters = (): string => JSON.stringify([webhook(name).delivered, webhook(name).lastError]);
    const before = counters();
    gate(name).end(status);
    const recorded = (): boolean => counters() !== before;
    for (let turn = 0; turn < 1000 && !recorded(); turn++) await new Promise((r) => setImmediate(r));
    assert.ok(recorded(), `the inbox recorded nothing for the call to ${name}`);
  };
  const state = (): string | undefined => inbox.state().states['c1'];
  return { inbox, agent, owner, clock, calls, webhook, started: (name: string) => gate(name).started, end, settle, state };
}

describe('a card that changes hands while its webhook call runs', () => {
  it('keeps the answer unread after a late 200, so the new agent gets it on its stream', async () => {
    const { inbox, agent, owner, webhook, end, state } = await slowWebhooks('a');
    inbox.handOver(owner, 'c1', { to: 'cli:b' });
    await end('a', 200);
    assert.equal(state(), 'answered', 'the webhook of the agent that lost the card marked the answer read');
    const events: string[] = [];
    inbox.connect(agent, 'cli:b', (ev) => events.push(ev.type));
    assert.ok(events.includes('answer'), events.join());
    // The old webhook did accept a call.
    assert.equal(webhook('a').delivered, 1);
    assert.equal(webhook('a').waiting, 0);
  });

  it('calls the webhook of the new agent, and a late result of the old call leaves that call alone', async () => {
    for (const status of [200, 503]) {
      const { inbox, owner, webhook, started, end, settle, state } = await slowWebhooks('a', 'b');
      inbox.handOver(owner, 'c1', { to: 'cli:b' });
      assert.equal(webhook('b').waiting, 1, 'the answer waits for the webhook of the new agent');
      await started('b');
      await end('a', status);
      assert.equal(state(), 'answered');
      assert.equal(webhook('a').waiting, 0);
      assert.equal(webhook('b').waiting, 1);
      await end('b', 200);
      await settle();
      assert.equal(state(), 'read');
      assert.equal(webhook('b').waiting, 0);
    }
  });

  it('drops a call that fails after the move, with no retry to the old webhook and no change to the card', async () => {
    const { inbox, owner, clock, calls, webhook, end, settle, state } = await slowWebhooks('a');
    inbox.handOver(owner, 'c1', { to: 'cli:b' });
    const before = inbox.getCard('c1');
    await end('a', 503);
    await settle();
    assert.equal(webhook('a').waiting, 0, 'a retry waits for the webhook of the agent that lost the card');
    assert.match(webhook('a').lastError?.reason ?? '', /503/);
    assert.deepEqual(inbox.getCard('c1'), before);
    assert.equal(state(), 'answered');
    clock.advance(3_600_000);
    await inbox.deliverAnswers();
    assert.deepEqual(calls, ['a']);
  });

  it('counts the running call for an agent the card left and came back to, with no second call beside it', async () => {
    const { inbox, owner, calls, webhook, end, settle, state } = await slowWebhooks('a');
    inbox.handOver(owner, 'c1', { to: 'cli:b' });
    inbox.handOver(owner, 'c1', { to: 'cli:a' });
    await inbox.deliverAnswers();
    await end('a', 200);
    await settle();
    assert.deepEqual(calls, ['a']);
    assert.equal(state(), 'read');
    assert.equal(webhook('a').waiting, 0);
  });

  it('retries a call that fails for an agent the card left and came back to', async () => {
    const { inbox, owner, clock, calls, end, settle, state } = await slowWebhooks('a');
    inbox.handOver(owner, 'c1', { to: 'cli:b' });
    inbox.handOver(owner, 'c1', { to: 'cli:a' });
    await end('a', 503);
    await settle();
    clock.advance(3_600_000);
    await inbox.deliverAnswers();
    assert.deepEqual(calls, ['a', 'a']);
    assert.equal(state(), 'read');
  });

  it('calls the webhook of the agent that claims the card', async () => {
    const { inbox, agent, webhook, started, end, settle, state } = await slowWebhooks('a', 'b');
    inbox.claim(agent, 'c1', 'cli:b');
    assert.equal(webhook('b').waiting, 1, 'the answer waits for the webhook of the claiming agent');
    await started('b');
    await end('a', 200);
    assert.equal(webhook('a').waiting, 0);
    await end('b', 200);
    await settle();
    assert.equal(state(), 'read');
  });

  it('leaves the answer unread when the card moved to another credential of the same agent', async () => {
    const { inbox, owner, end, settle, state } = await slowWebhooks('a');
    inbox.connect({ token: 'tb', role: 'agent' }, 'cli:a', () => {})();
    inbox.claim(owner, 'c1', 'cli:a');
    await end('a', 200);
    await settle();
    assert.equal(state(), 'answered');
  });

  it('calls the webhook of the credential a claim moves the card to, for the same agent', async () => {
    const { inbox, owner, webhook, started, end, settle, state } = await slowWebhooks('a');
    const other: Caller = { token: 'tb', role: 'agent' };
    const r = inbox.subscribe(other, { ...subscribe('cli:a'), system: { type: 'subscribe', webhook: { url: 'https://example.com/other' } } });
    await inbox.answer(r.card.id, { values: { choice: 'approve' } });
    inbox.connect(other, 'cli:a', () => {})();
    inbox.claim(owner, 'c1', 'cli:a');
    assert.equal(webhook('other').waiting, 1, 'the answer waits for the webhook of the new credential');
    await started('other');
    await end('a', 200);
    assert.equal(state(), 'answered');
    await end('other', 200);
    await settle();
    assert.equal(state(), 'read');
  });

  it('sends a changed answer saved in the same millisecond as the one whose call runs', async () => {
    const { inbox, calls, end, settle } = await slowWebhooks('a');
    await inbox.answer('c1', { values: { choice: 'no' } });
    await end('a', 200);
    await settle();
    assert.deepEqual(calls, ['a', 'a']);
  });

  it('sends the answer changed while the card was away, when the card comes back during the old call', async () => {
    const { inbox, owner, clock, calls, settle, state, end } = await slowWebhooks('a');
    clock.advance(1);
    await inbox.handOverWithAnswer(owner, 'c1', { to: 'cli:b', answer: { values: { choice: 'no' }, version: inbox.getCard('c1').version } });
    inbox.handOver(owner, 'c1', { to: 'cli:a' });
    await end('a', 200);
    await settle();
    assert.deepEqual(calls, ['a', 'a']);
    assert.equal(state(), 'read');
  });

  it('treats a retirement as a hand-over', async () => {
    const { inbox, owner, webhook, started, end, settle, state } = await slowWebhooks('a', 'b');
    inbox.reassign(owner, 'c1', { to: 'cli:b', why: 'cli:a retired' });
    assert.equal(webhook('b').waiting, 1, 'the answer waits for the webhook of the ancestor');
    await started('b');
    await end('a', 200);
    assert.equal(state(), 'answered', 'the webhook of the retired agent marked the answer read');
    await end('b', 200);
    await settle();
    assert.equal(state(), 'read');
  });
});
