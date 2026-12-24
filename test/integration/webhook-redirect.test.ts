// A webhook's address is the one the owner approved, so a redirect is a failed call and never a second address.
// SPEC.md#answer-webhooks holds the contract.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { deliverWebhook } from '../../src/core/hooks.ts';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import { waitingAnswer } from '../../web/queue.js';

const agent: Caller = { token: 'ta', role: 'agent' };
const owner: Caller = { token: 'to', role: 'owner' };
const APPROVED = 'https://hooks.example.com';

/** A server on loopback that records each request and answers with the status and the headers `reply` gives. */
async function listen(reply: () => { status: number; headers?: Record<string, string> }) {
  const got: string[] = [];
  const server = http.createServer((req, res) => {
    got.push(`${req.method} ${req.url}`);
    const { status, headers } = reply();
    req.resume().on('end', () => res.writeHead(status, headers).end());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { got, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

describe('a webhook that answers with a redirect', () => {
  let status = 302;
  let other: Awaited<ReturnType<typeof listen>>;
  let approved: Awaited<ReturnType<typeof listen>>;
  // The inbox calls https only, so the approved address leads to the first server, over the real fetch.
  const viaLoopback = ((url: string, init?: RequestInit) => fetch(url.replace(APPROVED, approved.url), init)) as typeof fetch;

  before(async () => {
    other = await listen(() => ({ status: 200 }));
    approved = await listen(() => (status === 200 ? { status } : { status, headers: { location: `${other.url}/elsewhere` } }));
  });
  after(async () => { await approved.close(); await other.close(); });

  for (const code of [301, 302, 303, 307, 308]) {
    it(`sends nothing to the second address on a ${code}, and the card says the call failed`, async () => {
      let now = 1_000_000;
      const inbox = new Inbox(new MemoryStorage(), () => now, undefined, { fetch: viaLoopback });
      const settle = async (): Promise<void> => { while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]); };
      const sub = inbox.subscribe(agent, { agent: 'cli:deploy', kind: 'system', title: 'Subscribe', system: { type: 'subscribe', webhook: { url: `${APPROVED}/hook`, headers: { 'X-Api-Key': 'k' } }, events: ['answer'] } });
      await inbox.answer(sub.card.id, { values: { choice: 'approve' } });
      inbox.postCard(agent, { id: 'c1', agent: 'cli:deploy', title: 'Ship it?' });
      status = code;
      other.got.length = approved.got.length = 0;

      await inbox.answer('c1', { values: { choice: 'yes' } });
      await settle();
      assert.deepEqual(other.got, [], 'the second address receives nothing');
      assert.deepEqual(approved.got, ['POST /hook']);
      const reason = new RegExp(`the webhook answered ${code}, a redirect, which the inbox does not follow`);
      assert.match(inbox.listSubscriptions(agent)[0]?.lastError?.reason ?? '', reason);
      assert.match(inbox.cardDetail('c1', true).answer?.undelivered ?? '', reason);
      assert.equal(inbox.state().states['c1'], 'answered');

      // The approved address takes the retry, and the card stops saying the answer waits.
      status = 200;
      now = inbox.nextDeadline()!;
      await inbox.deliverAnswers();
      assert.equal(inbox.state().states['c1'], 'read');
      assert.equal(inbox.cardDetail('c1', true).answer?.undelivered, undefined);
      assert.deepEqual(other.got, []);
    });
  }

  /** An inbox whose approved webhook redirected the answer to c1, and what the page reads of that answer. */
  async function redirected(waitMs = 0) {
    let now = 1_000_000;
    const inbox = new Inbox(new MemoryStorage(), () => now, undefined, { fetch: viaLoopback });
    const settle = async (): Promise<void> => { while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]); };
    const sub = inbox.subscribe(agent, { agent: 'cli:deploy', kind: 'system', title: 'Subscribe', system: { type: 'subscribe', webhook: { url: `${APPROVED}/hook` }, events: ['answer'] } });
    await inbox.answer(sub.card.id, { values: { choice: 'approve' } });
    inbox.postCard(agent, { id: 'c1', agent: 'cli:deploy', title: 'Ship it?' });
    now += waitMs;
    status = 302;
    await inbox.answer('c1', { values: { choice: 'yes' } });
    const rev = (): string => inbox.summaryState().cards.find((c) => c.id === 'c1')!.rev;
    // What the page draws: it keeps the detail it loaded until the card's rev changes, as web/details.js does.
    let seen = { rev: '', text: '' };
    const shown = (): string => {
      if (seen.rev !== rev()) seen = { rev: rev(), text: waitingAnswer(inbox.cardDetail('c1').answer!) };
      return seen.text;
    };
    // The page has the card open while the first call runs.
    shown();
    await settle();
    const retry = async (): Promise<void> => { now = inbox.nextDeadline()!; await inbox.deliverAnswers(); };
    return { inbox, sub, shown, retry, advance: (ms: number) => { now += ms; } };
  }
  const REDIRECT = /the webhook answered 302, a redirect/;

  it('shows the redirect on a card whose agent has been away for an hour, before or after the answer', async () => {
    assert.match((await redirected(2 * 3_600_000)).shown(), REDIRECT);
    const t = await redirected();
    assert.match(t.shown(), REDIRECT);
    t.advance(2 * 3_600_000);
    assert.match(waitingAnswer(t.inbox.summaryState().answers['c1']!), REDIRECT);
    assert.match(waitingAnswer(t.inbox.deadLetters()[0]!.answer), REDIRECT);
  });

  it('drops the redirect when a later call fails otherwise, when the webhook goes, and when the card moves', async () => {
    const later = await redirected();
    assert.match(later.shown(), REDIRECT);
    status = 503;
    await later.retry();
    assert.doesNotMatch(later.shown(), REDIRECT);

    const over = await redirected();
    assert.match(over.shown(), REDIRECT);
    over.advance(25 * 3_600_000);
    await over.inbox.deliverAnswers();
    assert.doesNotMatch(over.shown(), REDIRECT, 'after a day the inbox stops trying');

    const removed = await redirected();
    assert.match(removed.shown(), REDIRECT);
    removed.inbox.deleteSubscription(agent, removed.sub.subscription.id);
    assert.doesNotMatch(removed.shown(), REDIRECT);

    const moved = await redirected();
    moved.inbox.handOver(owner, 'c1', { to: 'cli:other' });
    assert.equal(moved.inbox.getCard('c1').agent, 'cli:other');
    assert.doesNotMatch(moved.shown(), REDIRECT);
  });

  it('fails an observe-only call too, which takes the same path', async () => {
    status = 307;
    other.got.length = 0;
    assert.equal(await deliverWebhook({ id: 'w1', hook: 'answer.saved', url: `${APPROVED}/hook`, secret: 's' }, { a: 1 }, viaLoopback), false);
    assert.deepEqual(other.got, []);
  });
});
