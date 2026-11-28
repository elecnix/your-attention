// The reproduction of #183 against a real inbox: a card posted with the owner token, its answer, and the agent stream
// that connected with the agent token. The answer used to be stored and never sent, with the page showing "answered".
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import type { Answer, Card } from '../../src/core/types.ts';
import { start, until, type Harness } from './harness.ts';

let h: Harness;
const logged: string[] = [];
before(async () => {
  h = await start({ log: (line) => { logged.push(String(line)); } });
});
after(async () => { await h.stop(); });

describe('an answer and the credential of its stream', () => {
  it('delivers the answer to a card the person posted by hand, over the agent credential its session uses', async () => {
    // The person posts with the owner token, as `curl` with owner-token does.
    const posted = await h.owner('POST', '/v1/cards', { id: 'by-hand', agent: 'hand-1', title: 'Use SQLite?', text: 'The deploy needs an answer.' });
    assert.equal(posted.status, 201, await posted.clone().text());
    const client = new Client({ url: h.server.url, token: h.agentToken });
    const listener = h.listen(client, 'hand-1');
    try {
      await until(async () => (await h.stored()).presence['hand-1']?.online);
      assert.equal((await h.owner('POST', '/v1/cards/by-hand/answer', { comment: 'Yes, use it.' })).status, 200);
      const ev = await until(() => listener.events.find((e) => e.type === 'answer' && e.card.id === 'by-hand'));
      assert.ok(ev.type === 'answer');
      assert.equal(ev.answer.comment, 'Yes, use it.');
      const answer = (await (await h.owner('GET', '/v1/cards/by-hand')).json() as { answer: Answer }).answer;
      assert.equal(answer.deliveredAt !== null, true, 'the record says the answer went');
      assert.equal(answer.undelivered, undefined);
      // The session that took the answer acknowledges it, though the card keeps the owner's token.
      const acked = await fetch(`${h.server.url}/v1/cards/by-hand/ack`, { method: 'POST', headers: { authorization: `Bearer ${h.agentToken}` } });
      assert.equal(acked.status, 200, await acked.clone().text());
      assert.equal(((await acked.json()) as Answer).readAt !== null, true, 'the session marked it read');
    } finally { listener.stop(); }
  });

  it('keeps another client\'s answer out, and says on the card why it waits', async () => {
    // A second paired machine, with the same agent name on its stream.
    const other = await h.server.inbox.createToken('another laptop', 'agent');
    assert.equal((await h.postAsAgent({ id: 'from-me', agent: 's1', title: 'Restart nginx?' })).status, 201);
    const client = new Client({ url: h.server.url, token: other.secret });
    const listener = h.listen(client, 's1');
    try {
      await until(async () => (await h.stored()).presence['s1']?.online);
      assert.equal((await h.owner('POST', '/v1/cards/from-me/answer', { comment: 'Yes, restart it.' })).status, 200);
      // Give the inbox a turn to deliver, and check that it did not.
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(listener.events.filter((e) => e.type === 'answer' && e.card.id === 'from-me').length, 0, 'another client never receives it');
      const detail = await (await h.owner('GET', '/v1/cards/from-me')).json() as { card: Card; answer: Answer };
      assert.equal(detail.answer.deliveredAt, null);
      assert.match(detail.answer.undelivered ?? '', /another credential of this inbox/);
      // The person reads every waiting answer in one place, whatever keeps it from going.
      const waiting = await (await h.owner('GET', '/v1/dead-letters')).json() as { card: Card; answer: Answer }[];
      const listed = waiting.find((d) => d.card.id === 'from-me');
      assert.equal(listed?.answer.undelivered, detail.answer.undelivered, 'the list says what the card says');
      assert.ok(logged.some((line) => line.includes('from-me') && line.includes('another credential of this inbox')), 'the inbox log said why');
    } finally { listener.stop(); }
  });
});
