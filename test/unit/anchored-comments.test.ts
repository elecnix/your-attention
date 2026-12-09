// A remark the person anchors to selected text on a card: what the page sends, what the inbox stores, and what the agent
// reads. The quote is the anchor, so it travels with the remark to the agent and to every webhook.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeAnswer as describeWithIds } from '../../src/client.ts';
import { Inbox, InboxError } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { AnchoredComment, Answer, AnswerEvent, Card, NewCard } from '../../src/core/types.ts';
import { summarize } from '../../src/core/summary.ts';
import { describe as describeForPerson } from '../../web/answers.js';
import { matchCard, searchTerms } from '../../web/search.js';
import { httpInbox, withoutIds } from './fixture.ts';

const describeAnswer = (...args: Parameters<typeof describeWithIds>): string => withoutIds(describeWithIds(...args));

/** The two remarks a page sends for one card, deliberately not in the order the quoted text appears on it: the clause at
 * the end of the card first, then the sentence at its start. */
const TWO: AnchoredComment[] = [
  { quote: 'a rollback that has been rehearsed', text: 'Rehearse it on staging first.' },
  { quote: 'Ship the migration on Friday', text: 'Not Friday: the on-call is alone that night.' },
];

const TEXT = 'Ship the migration on Friday. Take a backup first, and keep a rollback that has been rehearsed.';

function setup() {
  let t = 1_000_000;
  const inbox = new Inbox(new MemoryStorage(), () => t, new MemoryBlobs());
  const agent = { token: 'ta', role: 'agent' } as const;
  const owner = { token: 'to', role: 'owner' } as const;
  inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Ship the migration?', text: TEXT });
  return { inbox, agent, owner, advance: (ms: number) => { t += ms; } };
}

const rejects = (status: number, message: RegExp) => (e: unknown): boolean => e instanceof InboxError && e.status === status && message.test(e.message);

/** Answer c1 with one remark, and give back the two fields the inbox stored for it. */
async function stored(comment: AnchoredComment): Promise<AnchoredComment | undefined> {
  const { inbox, owner } = setup();
  return (await inbox.answer('c1', { comments: [comment], by: owner })).comments?.[0];
}

describe('a remark anchored to selected text', () => {
  it('stores each quote beside its remark, in the order the page sent them', async () => {
    const { inbox, owner } = setup();
    const saved = await inbox.answer('c1', { comments: TWO, by: owner });
    assert.deepEqual(saved.comments, TWO);
    // The answer as the inbox stores it, which GET /v1/cards/<id> hands the owner back whole.
    assert.deepEqual((inbox as unknown as { store: MemoryStorage }).store.get<Answer>('answers', 'c1')?.comments, TWO);
    assert.equal(inbox.state().states['c1'], 'answered');
  });

  it('keeps the quote as one line of plain text, and the remark as the person typed it', async () => {
    assert.deepEqual(await stored({ quote: '  Take a backup\n   first, and keep\t a rollback ', text: '  Two lines:\nthe first one counts.  ' }),
      { quote: 'Take a backup first, and keep a rollback', text: 'Two lines:\nthe first one counts.' });
  });

  it('caps a quote at 200 characters, so a long selection still anchors to its start', async () => {
    const long = `${'a clause that goes on and on '.repeat(20)}`.trim();
    const saved = await stored({ quote: long, text: 'Too long to quote whole.' });
    assert.equal(saved?.quote.length, 200);
    assert.equal(saved?.quote, long.slice(0, 200));
  });

  it('refuses a remark with no quote, one with no remark, and more than 20 of them', async () => {
    const { inbox, owner } = setup();
    await assert.rejects(inbox.answer('c1', { comments: [{ quote: '   ', text: 'No anchor.' }], by: owner }), rejects(400, /comment 1: quote/));
    await assert.rejects(inbox.answer('c1', { comments: [{ quote: 'Take a backup', text: '  ' }], by: owner }), rejects(400, /comment 1: text/));
    await assert.rejects(inbox.answer('c1', { comments: 'Take a backup', by: owner } as never), rejects(400, /comments must be a list/));
    await assert.rejects(inbox.answer('c1', { comments: Array.from({ length: 21 }, () => TWO[0]!), by: owner }), rejects(400, /at most 20/));
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('replaces the remarks when the person answers again, as it replaces the comment', async () => {
    const { inbox, owner, advance } = setup();
    await inbox.answer('c1', { comments: TWO, by: owner });
    advance(1);
    const saved = await inbox.answer('c1', { comments: [...TWO, { quote: 'Take a backup first', text: 'And check it restores.' }], by: owner });
    assert.equal(saved.comments?.length, 3);
    advance(1);
    const plain = await inbox.answer('c1', { comment: 'No selection this time.', by: owner });
    assert.equal(plain.comments, undefined);
    assert.equal(plain.comment, 'No selection this time.');
  });

  it('gives the agent each quote with its remark, after the comment', async () => {
    const { inbox, owner } = setup();
    const saved = await inbox.answer('c1', { comment: 'Both clauses matter.', comments: TWO, by: owner });
    const text = describeAnswer(inbox.getCard('c1'), saved);
    assert.match(text, /Comment: Both clauses matter\./);
    assert.match(text, /Comment on "a rollback that has been rehearsed": Rehearse it on staging first\./);
    assert.match(text, /Comment on "Ship the migration on Friday": Not Friday: the on-call is alone that night\./);
    // The remarks keep the order the page sent them, not the order the quoted text appears in.
    assert.ok(text.indexOf('a rollback that has been rehearsed') < text.indexOf('Ship the migration on Friday'), text);
  });

  it('keeps each line of a remark that has more than one', async () => {
    const { inbox, owner } = setup();
    const saved = await inbox.answer('c1', { comments: [{ quote: 'Take a backup first', text: 'Two lines:\nthe second one too.' }], by: owner });
    assert.equal(describeAnswer(inbox.getCard('c1'), saved), 'Comment on "Take a backup first": Two lines:\n  the second one too.');
  });

  it('shows the person the same quote beside the same remark', async () => {
    const { inbox, owner } = setup();
    const saved = await inbox.answer('c1', { comments: TWO, by: owner });
    const text = describeForPerson(inbox.getCard('c1'), saved);
    assert.match(text, /Comment on "Ship the migration on Friday": Not Friday: the on-call is alone that night\./);
    assert.match(text, /Comment on "a rollback that has been rehearsed": Rehearse it on staging first\./);
  });

  it('is found by a search for words only a remark mentions, in the inbox and on the page', async () => {
    const { inbox, owner } = setup();
    await inbox.answer('c1', { comments: [{ quote: 'the flaky restore', text: 'The quokka restores it.' }], by: owner });
    assert.deepEqual(inbox.search('quokka').results.map((r) => r.card.id), ['c1']);
    // A word only the quote holds, which the card's own text never says.
    assert.deepEqual(inbox.search('flaky').results.map((r) => r.card.id), ['c1']);
    const asked = matchCard(searchTerms('quokka'), summarize(inbox.getCard('c1'), undefined), { card: inbox.getCard('c1'), answer: { comments: [{ quote: 'the flaky restore', text: 'The quokka restores it.' }] } as Answer });
    assert.equal(asked?.snippet?.label, 'Answer');
    assert.equal(asked?.snippet?.hit, 'quokka');
  });

  it('travels with the answer to a webhook, quote and all', async () => {
    const sent: { body: string }[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push({ body: String(init?.body) });
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    let t = 2_000_000;
    const inbox = new Inbox(new MemoryStorage(), () => t, new MemoryBlobs(), { fetch: fetcher });
    const agent = { token: 'ta', role: 'agent' } as const;
    const owner = { token: 'to', role: 'owner' } as const;
    const subscribe: NewCard = {
      agent: 'cli:deploy', kind: 'system', title: 'Subscribe',
      system: { type: 'subscribe', webhook: { url: 'https://example.com/hooks/abc', headers: {} }, events: ['answer'] },
    };
    const r = inbox.subscribe(agent, subscribe);
    await inbox.answer(r.card.id, { values: { choice: 'approve' }, by: owner });
    inbox.postCard(agent, { id: 'c1', agent: 'cli:deploy', title: 'Ship the migration?', text: TEXT });
    await inbox.answer('c1', { comments: TWO, by: owner });
    while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]);
    const ev = JSON.parse(sent[0]!.body) as AnswerEvent;
    assert.deepEqual(ev.answer.comments, TWO);
  });

  it('keeps the words around the quote, as the W3C text quote selector does, so repeated words name their place', async () => {
    const saved = await stored({ quote: 'Friday', prefix: ' on\n the migration on ', suffix: '. Take a backup', text: 'Not this Friday.' });
    // Whitespace reads as one space, as in the quote, and the space at each edge stays: it is part of the context.
    assert.deepEqual(saved, { quote: 'Friday', prefix: ' on the migration on ', suffix: '. Take a backup', text: 'Not this Friday.' });
    // The context next to the quote is what tells two places apart, so a long one keeps the characters nearest it.
    const long = await stored({ quote: 'Friday', prefix: `${'x'.repeat(40)}ship on `, suffix: ` evening${'y'.repeat(40)}`, text: 'Long context.' });
    assert.equal(long?.prefix, `${'x'.repeat(24)}ship on `);
    assert.equal(long?.suffix, ` evening${'y'.repeat(24)}`);
    // A remark with no context, or an empty one, keeps none.
    assert.deepEqual(await stored({ quote: 'Friday', prefix: '', text: 'No context.' }), { quote: 'Friday', text: 'No context.' });
  });

  it('shows the agent and the person the quote inside its context', async () => {
    const { inbox, owner } = setup();
    const saved = await inbox.answer('c1', {
      comments: [
        { quote: 'Friday', prefix: 'Ship the migration on ', suffix: '. Take a backup first, and keeps', text: 'Not this Friday.' },
        { quote: 'Ship', prefix: '', suffix: ' the migration', text: 'At the start.' },
      ],
      by: owner,
    });
    // A context of the full 32 characters was cut from a longer text, so it ends with an ellipsis there.
    // The quote is marked as CriticMarkup marks a highlight, which square brackets cannot do: they are the field ids.
    const line = 'Comment on "Ship the migration on {==Friday==}. Take a backup first, and keeps…": Not this Friday.';
    assert.ok(describeAnswer(inbox.getCard('c1'), saved).includes(line), describeAnswer(inbox.getCard('c1'), saved));
    assert.ok(describeForPerson(inbox.getCard('c1'), saved).includes(line));
    assert.ok(describeAnswer(inbox.getCard('c1'), saved).includes('Comment on "{==Ship==} the migration": At the start.'));
  });

  it('stores the remarks an HTTP answer carries, and refuses the field it cannot read', async () => {
    const { call, owner } = await httpInbox();
    await call('POST', '/v1/cards', { token: owner, body: { id: 'c1', agent: 's1', title: 'Ship it?', text: TEXT } });
    const ok = await call('POST', '/v1/cards/c1/answer', { token: owner, body: { comments: TWO } });
    assert.equal(ok.status, 200);
    const shown = (await (await call('GET', '/v1/cards/c1', { token: owner })).json()) as { card: Card; answer: Answer };
    assert.deepEqual(shown.answer.comments, TWO);
    const bad = await call('POST', '/v1/cards/c1/answer', { token: owner, body: { comments: [{ text: 'Where?' }] } });
    assert.equal(bad.status, 400);
    assert.match((await bad.json() as { error: string }).error, /comment 1: quote/);
  });
});
