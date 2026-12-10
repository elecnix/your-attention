// A remark keeps the whole quote it is about, or says where it cut it, keeps the quote's lines and table cells, and says
// where on the card it is (#503). The inbox validates what the page sends, and one function writes the line the agent,
// the webhook's reader, the terminal client and the page all read.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeAnswer as describeWithIds } from '../../src/client.ts';
import { Inbox, InboxError } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { AnchoredComment, AnswerEvent, NewCard } from '../../src/core/types.ts';
import { cutQuote, describe as describeForPerson, remarkLine } from '../../web/answers.js';
import { withoutIds } from './fixture.ts';

const describeAnswer = (...args: Parameters<typeof describeWithIds>): string => withoutIds(describeWithIds(...args));

function setup() {
  const inbox = new Inbox(new MemoryStorage(), () => 1_000_000, new MemoryBlobs());
  const agent = { token: 'ta', role: 'agent' } as const;
  const owner = { token: 'to', role: 'owner' } as const;
  inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Who owns each step?', text: 'The rollout, step by step.' });
  return { inbox, owner };
}

const rejects = (status: number, message: RegExp) => (e: unknown): boolean => e instanceof InboxError && e.status === status && message.test(e.message);

async function stored(comment: AnchoredComment): Promise<AnchoredComment | undefined> {
  const { inbox, owner } = setup();
  return (await inbox.answer('c1', { comments: [comment], by: owner })).comments?.[0];
}

/** A paragraph of `n` characters, words and spaces, with no two places alike. */
const paragraph = (n: number): string => Array.from({ length: n }, (_, i) => (i % 7 === 6 ? ' ' : String.fromCharCode(97 + (i % 26)))).join('').slice(0, n);

describe('a remark keeps its whole quote', () => {
  it('keeps a quote of 1,500 characters whole, with the suffix right after it', async () => {
    const quote = paragraph(1500).trim();
    const saved = await stored({ quote, prefix: 'Before it: ', suffix: ' and after it.', text: 'All of it.' });
    assert.equal(saved?.quote, quote);
    assert.equal(saved?.quoteEnd, undefined);
    assert.equal(saved?.omitted, undefined);
    assert.equal(saved?.suffix, ' and after it.');
  });

  it('cuts a quote of 5,000 characters into its first and last 1,000, and counts the characters between them', async () => {
    const quote = `A${paragraph(4998)}Z`;
    const saved = await stored({ quote, suffix: ' after the real end', text: 'Too long.' });
    assert.equal(saved?.quote, quote.slice(0, 1000));
    assert.equal(saved?.quoteEnd, quote.slice(-1000));
    assert.equal(saved?.omitted, 3000);
    assert.equal(saved!.quote.length + saved!.omitted! + saved!.quoteEnd!.length, quote.length);
    // The suffix is what follows the real end, which the page read from the selection.
    assert.equal(saved?.suffix, ' after the real end');
  });

  it('cuts on the page the same way the inbox cuts', () => {
    const quote = `A${paragraph(4998)}Z`;
    assert.deepEqual(cutQuote(quote), { quote: quote.slice(0, 1000), quoteEnd: quote.slice(-1000), omitted: 3000 });
    assert.deepEqual(cutQuote(paragraph(2000)), { quote: paragraph(2000) });
  });

  it('keeps a quote the page already cut, and moves a side over 1,000 characters into the count', async () => {
    const saved = await stored({ quote: 'h'.repeat(1000), quoteEnd: 't'.repeat(1000), omitted: 3000, text: 'Cut by the page.' });
    assert.deepEqual([saved?.quote.length, saved?.quoteEnd?.length, saved?.omitted], [1000, 1000, 3000]);
    const over = await stored({ quote: 'h'.repeat(1200), quoteEnd: 't'.repeat(1100), omitted: 10, text: 'Sides too long.' });
    assert.deepEqual([over?.quote.length, over?.quoteEnd?.length, over?.omitted], [1000, 1000, 310]);
  });

  it('refuses a cut without its count, and a count without a cut', async () => {
    const { inbox, owner } = setup();
    await assert.rejects(inbox.answer('c1', { comments: [{ quote: 'head', quoteEnd: 'tail', text: 'x' }], by: owner }), rejects(400, /comment 1: omitted/));
    await assert.rejects(inbox.answer('c1', { comments: [{ quote: 'head', omitted: 5, text: 'x' }], by: owner }), rejects(400, /comment 1: omitted/));
    await assert.rejects(inbox.answer('c1', { comments: [{ quote: 'head', quoteEnd: 'tail', omitted: 0, text: 'x' }], by: owner }), rejects(400, /comment 1: omitted/));
    await assert.rejects(inbox.answer('c1', { comments: [{ quote: 'head', quoteEnd: 'tail', omitted: 1.5, text: 'x' }], by: owner }), rejects(400, /comment 1: omitted/));
  });
});

describe('a remark keeps the lines and cells of its quote', () => {
  it('keeps one line break where the selection crossed a block, and collapses spaces and tabs', async () => {
    const saved = await stored({ quote: '  First  item\t one\n\n  \nSecond item ', prefix: 'List:\n\n', suffix: ' \n Third', text: 'Both items.' });
    assert.equal(saved?.quote, 'First item one\nSecond item');
    assert.equal(saved?.prefix, 'List:\n');
    assert.equal(saved?.suffix, '\nThird');
  });

  it('keeps the cells of a table row apart with a bar, one line per row', async () => {
    const saved = await stored({ quote: 'Back up | Ana\nMigrate | Bilal', text: 'Two rows.' });
    assert.equal(saved?.quote, 'Back up | Ana\nMigrate | Bilal');
  });
});

describe('a remark says where on the card it is', () => {
  const where = { field: 'body', under: 'Rollout', kind: 'table', row: 3, column: 'Owner' } as const;

  it('stores the anchor the page sends', async () => {
    const saved = await stored({ quote: 'Dana', prefix: 'Notify | ', suffix: '\nVerify', where, text: 'Dana is away.' });
    assert.deepEqual(saved?.where, where);
    const span = { field: 'body', kind: 'table', row: 1, column: 'Step', rowEnd: 2, columnEnd: 'Owner' } as const;
    assert.deepEqual((await stored({ quote: 'Back up | Ana\nMigrate | Bilal', where: span, text: 'Both.' }))?.where, span);
    for (const kind of ['paragraph', 'heading', 'list', 'code'] as const) {
      assert.deepEqual((await stored({ quote: 'step', where: { field: 'text', kind }, text: 'x' }))?.where, { field: 'text', kind });
    }
    // A question or a field is named by its id.
    assert.deepEqual((await stored({ quote: 'step', where: { field: 'q1' }, text: 'x' }))?.where, { field: 'q1' });
  });

  it('refuses an anchor with an unknown key, a kind outside the list, or a value over its limit', async () => {
    const { inbox, owner } = setup();
    const bad = async (w: unknown, message: RegExp) =>
      assert.rejects(inbox.answer('c1', { comments: [{ quote: 'Dana', where: w, text: 'x' } as never], by: owner }), rejects(400, message));
    await bad({ field: 'body', offset: 12 }, /comment 1: where\.offset/);
    await bad({ field: 'body', kind: 'figure' }, /comment 1: where\.kind/);
    await bad({ field: 'body', under: 'h'.repeat(121) }, /comment 1: where\.under/);
    await bad({ field: 'body', kind: 'table', column: 'c'.repeat(121) }, /comment 1: where\.column/);
    await bad({ field: 'body', kind: 'table', row: 0 }, /comment 1: where\.row/);
    await bad({ field: 'body', kind: 'table', row: 2, rowEnd: 2 }, /comment 1: where\.rowEnd/);
    await bad({ field: 'body', kind: 'paragraph', row: 2 }, /comment 1: where\.row/);
    await bad({ kind: 'table' }, /comment 1: where\.field/);
    await bad({ field: 'f'.repeat(65) }, /comment 1: where\.field/);
    await bad('body', /comment 1: where/);
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('accepts an answer without an anchor, as an older page sends it', async () => {
    assert.deepEqual(await stored({ quote: 'step by step', text: 'Fine.' }), { quote: 'step by step', text: 'Fine.' });
  });
});

describe('the line the agent reads', () => {
  it('leads with the place in words, then the quote', () => {
    assert.equal(remarkLine({ quote: 'Dana', prefix: 'Notify | ', suffix: '\nVerify', text: 'Dana is away.', where: { field: 'body', under: 'Rollout', kind: 'table', row: 3, column: 'Owner' } }),
      'Comment on the body, under "Rollout", table row 3, column "Owner", on "Notify | {==Dana==}\n  Verify": Dana is away.');
  });

  it('names every part of the anchor', () => {
    const line = (where: AnchoredComment['where']) => remarkLine({ quote: 'x', text: 't', where });
    assert.equal(line({ field: 'title' }), 'Comment on the title, on "x": t');
    assert.equal(line({ field: 'text', kind: 'paragraph' }), 'Comment on the text, on "x": t');
    assert.equal(line({ field: 'recommendation', kind: 'list' }), 'Comment on the recommendation, in a list, on "x": t');
    assert.equal(line({ field: 'body', under: 'Plan', kind: 'heading' }), 'Comment on the body, under "Plan", in a heading, on "x": t');
    assert.equal(line({ field: 'body', kind: 'code' }), 'Comment on the body, in a code block, on "x": t');
    assert.equal(line({ field: 'body', kind: 'table' }), 'Comment on the body, in a table, on "x": t');
    assert.equal(line({ field: 'body', kind: 'table', column: 'Owner' }), 'Comment on the body, table, column "Owner", on "x": t');
    assert.equal(line({ field: 'body', kind: 'table', row: 1, column: 'Step', rowEnd: 2, columnEnd: 'Owner' }),
      'Comment on the body, table rows 1 to 2, columns "Step" to "Owner", on "x": t');
    assert.equal(line({ field: 'q2' }), 'Comment on field [q2], on "x": t');
  });

  it('reads as it does today for a remark without an anchor', () => {
    assert.equal(remarkLine({ quote: 'Friday', text: 'Not Friday.' }), 'Comment on "Friday": Not Friday.');
  });

  it('shows a quote of up to 300 characters whole, and a longer one as its first and last 120 with the count between', () => {
    const whole = paragraph(300);
    assert.equal(remarkLine({ quote: whole, text: 't' }), `Comment on "${whole}": t`);
    const long = paragraph(1720);
    assert.equal(remarkLine({ quote: long, text: 't' }), `Comment on "${long.slice(0, 120)} [… 1,480 characters …] ${long.slice(-120)}": t`);
    const cut = cutQuote(`A${paragraph(4998)}Z`);
    assert.equal(remarkLine({ ...cut, suffix: ' after', text: 't' }), `Comment on "{==${cut.quote.slice(0, 120)} [… 4,760 characters …] ${cut.quoteEnd!.slice(-120)}==} after": t`);
  });

  it('is the line describeAnswer, the page and the terminal client show for a stored answer', async () => {
    const { inbox, owner } = setup();
    const comments: AnchoredComment[] = [
      { quote: 'Ana', where: { field: 'body', under: 'Staging', kind: 'table', row: 1, column: 'Owner' }, text: 'Away.' },
      { quote: 'Ana', where: { field: 'body', under: 'Production', kind: 'table', row: 1, column: 'Owner' }, text: 'Away.' },
      { quote: `A${paragraph(4998)}Z`, text: 'Long.' },
    ];
    const saved = await inbox.answer('c1', { comments, by: owner });
    const lines = saved.comments!.map(remarkLine);
    // Two tables with the same words read as two places.
    assert.notEqual(lines[0], lines[1]);
    const agent = describeAnswer(inbox.getCard('c1'), saved);
    const person = describeForPerson(inbox.getCard('c1'), saved);
    for (const line of lines) {
      assert.ok(agent.includes(line), agent);
      assert.ok(person.includes(line), person);
    }
  });

  it('reaches a webhook with every part the inbox kept', async () => {
    const sent: string[] = [];
    const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => { sent.push(String(init?.body)); return new Response(null, { status: 200 }); }) as typeof fetch;
    const inbox = new Inbox(new MemoryStorage(), () => 2_000_000, new MemoryBlobs(), { fetch: fetcher });
    const agent = { token: 'ta', role: 'agent' } as const;
    const owner = { token: 'to', role: 'owner' } as const;
    const subscribe: NewCard = { agent: 'cli:deploy', kind: 'system', title: 'Subscribe', system: { type: 'subscribe', webhook: { url: 'https://example.com/hooks/abc', headers: {} }, events: ['answer'] } };
    const r = inbox.subscribe(agent, subscribe);
    await inbox.answer(r.card.id, { values: { choice: 'approve' }, by: owner });
    inbox.postCard(agent, { id: 'c1', agent: 'cli:deploy', title: 'Long', text: 'x' });
    const quote = `A${paragraph(4998)}Z`;
    await inbox.answer('c1', { comments: [{ quote, where: { field: 'text', kind: 'paragraph' }, text: 'Long.' }], by: owner });
    while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]);
    const ev = JSON.parse(sent[0]!) as AnswerEvent;
    assert.deepEqual(ev.answer.comments, [{ quote: quote.slice(0, 1000), quoteEnd: quote.slice(-1000), omitted: 3000, where: { field: 'text', kind: 'paragraph' }, text: 'Long.' }]);
  });
});
