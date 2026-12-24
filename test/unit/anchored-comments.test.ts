// A remark the person anchors to selected text on a card: what the page sends, what the inbox stores, and what the agent
// reads. The quote is the anchor, so it travels with the remark to the agent and to every webhook.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeAnswer as describeWithIds } from '../../src/client.ts';
import { Inbox, InboxError } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { AnchoredComment, Answer, AnswerEvent, Card, NewCard } from '../../src/core/types.ts';
import { summarize } from '../../src/core/summary.ts';
import { cutQuote, describe as describeForPerson, headOf, remarkLine, tailOf } from '../../web/answers.js';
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

/** Answer a card of an agent that subscribed a webhook to its answers with these remarks, and give back the event the
 * webhook received. */
async function answerThroughWebhook(comments: AnchoredComment[]): Promise<AnswerEvent> {
  const sent: string[] = [];
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => { sent.push(String(init?.body)); return new Response(null, { status: 200 }); }) as typeof fetch;
  const inbox = new Inbox(new MemoryStorage(), () => 2_000_000, new MemoryBlobs(), { fetch: fetcher });
  const agent = { token: 'ta', role: 'agent' } as const;
  const owner = { token: 'to', role: 'owner' } as const;
  const subscribe: NewCard = {
    agent: 'cli:deploy', kind: 'system', title: 'Subscribe',
    system: { type: 'subscribe', webhook: { url: 'https://example.com/hooks/abc', headers: {} }, events: ['answer'] },
  };
  const r = inbox.subscribe(agent, subscribe);
  await inbox.answer(r.card.id, { values: { choice: 'approve' }, by: owner });
  inbox.postCard(agent, { id: 'c1', agent: 'cli:deploy', title: 'Ship the migration?', text: TEXT });
  await inbox.answer('c1', { comments, by: owner });
  while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]);
  return JSON.parse(sent[0]!) as AnswerEvent;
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

  it('keeps the quote as plain text with its line breaks, and the remark as the person typed it', async () => {
    assert.deepEqual(await stored({ quote: '  Take a backup\n   first, and keep\t a rollback ', text: '  Two lines:\nthe first one counts.  ' }),
      { quote: 'Take a backup\nfirst, and keep a rollback', text: 'Two lines:\nthe first one counts.' });
  });

  it('keeps a quote of more than 200 characters whole', async () => {
    const long = `${'a clause that goes on and on '.repeat(20)}`.trim();
    const saved = await stored({ quote: long, text: 'Long, and still whole.' });
    assert.equal(saved?.quote, long);
  });

  it('refuses a remark with no quote and one with no remark', async () => {
    const { inbox, owner } = setup();
    await assert.rejects(inbox.answer('c1', { comments: [{ quote: '   ', text: 'No anchor.' }], by: owner }), rejects(400, /comment 1: quote/));
    await assert.rejects(inbox.answer('c1', { comments: [{ quote: 'Take a backup', text: '  ' }], by: owner }), rejects(400, /comment 1: text/));
    await assert.rejects(inbox.answer('c1', { comments: 'Take a backup', by: owner } as never), rejects(400, /comments must be a list/));
    assert.equal(inbox.state().states['c1'], 'open');
  });

  it('takes as many remarks as the person writes, and gives the agent every one', async () => {
    const { inbox, owner } = setup();
    const many = Array.from({ length: 200 }, (_, i) => ({ quote: 'Take a backup first', text: `Remark number ${i + 1}.` }));
    const saved = await inbox.answer('c1', { comments: many, by: owner });
    assert.equal(saved.comments?.length, 200);
    const text = describeAnswer(inbox.getCard('c1'), saved);
    for (let i = 1; i <= 200; i++) assert.match(text, new RegExp(`Remark number ${i}\\.`));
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
    const ev = await answerThroughWebhook(TWO);
    assert.deepEqual(ev.answer.comments, TWO);
  });

  it('keeps the words around the quote, as the W3C text quote selector does, so repeated words name their place', async () => {
    const saved = await stored({ quote: 'Friday', prefix: ' on\n the migration on ', suffix: '. Take a backup', text: 'Not this Friday.' });
    // Spaces read as one space, and a line break as one line break, as in the quote. The space at each edge stays: it is
    // part of the context.
    assert.deepEqual(saved, { quote: 'Friday', prefix: ' on\nthe migration on ', suffix: '. Take a backup', text: 'Not this Friday.' });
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

// A remark keeps the whole quote it is about, or says where it cut it, keeps the quote's lines and table cells, and says
// where on the card it is (#503).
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

  it('never cuts through a character that takes two code units, such as an emoji', async () => {
    // The 1,000th code unit is the first half of an emoji, and the 1,000th from the end is the second half of another.
    const quote = `${'a'.repeat(999)}😀${'b'.repeat(3000)}😀${'c'.repeat(999)}`;
    const saved = await stored({ quote, text: 'Emoji at both cuts.' });
    assert.deepEqual(cutQuote(quote), { quote: saved?.quote, quoteEnd: saved?.quoteEnd, omitted: saved?.omitted });
    assert.equal(saved?.quote, 'a'.repeat(999));
    assert.equal(saved?.quoteEnd, 'c'.repeat(999));
    assert.equal(saved!.quote.length + saved!.omitted! + saved!.quoteEnd!.length, quote.length);
    // The agent's line cuts its own two ends the same way.
    const shown = remarkLine({ quote: `${'a'.repeat(119)}😀${'b'.repeat(400)}`, text: 't' });
    // No half of a surrogate pair stands alone in it.
    assert.doesNotMatch(shown, /[\uD800-\uDFFF]/u);
  });

  it('keeps no half of an emoji at the edge of the context it cuts', async () => {
    // The 32nd code unit from the quote is the second half of an emoji on each side.
    const saved = await stored({ quote: 'Friday', prefix: `😀${'p'.repeat(31)}`, suffix: `${'s'.repeat(31)}😀`, text: 'Emoji at the edge.' });
    assert.equal(saved?.prefix, 'p'.repeat(31));
    assert.equal(saved?.suffix, 's'.repeat(31));
  });

  it('cuts a head or a tail of any length, down to one code unit, without half of an emoji', () => {
    assert.equal(tailOf('x😀', 1), '');
    assert.equal(tailOf('x😀', 2), '😀');
    assert.equal(headOf('😀x', 1), '');
    assert.equal(headOf('😀x', 2), '😀');
    // A text already cut to the length asked for may end, or start, in half a pair: that half goes too.
    assert.equal(headOf(`ab${'😀'[0]}`, 3), 'ab');
    assert.equal(tailOf(`${'😀'[1]}ab`, 3), 'ab');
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

// A remark may quote a file the card draws, such as a Markdown attachment. Its place names the file, and the inbox checks
// that the card holds a file of that name (#636).
describe('a remark on an attached file', () => {
  const md = 'https://example.com/plan.md';
  function withFile() {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c2', agent: 's1', title: 'Review the plan', text: 'Read plan.md.', attachments: [{ src: md, name: 'plan.md' }] });
    return { inbox, owner };
  }
  const place = { field: 'attachment', file: 'plan.md', under: 'Plan', kind: 'paragraph' } as const;

  it('keeps the file the quote is in', async () => {
    const { inbox, owner } = withFile();
    const saved = (await inbox.answer('c2', { comments: [{ quote: 'Ship the migration on Friday.', where: place, text: 'Not Friday.' }], by: owner })).comments?.[0];
    assert.deepEqual(saved?.where, place);
  });

  it('refuses a file that is not one of the card attachments', async () => {
    const { inbox, owner } = withFile();
    for (const file of ['other.md', 'PLAN.md', '']) {
      await assert.rejects(inbox.answer('c2', { comments: [{ quote: 'Ship', where: { ...place, file }, text: 'x' }], by: owner }), rejects(400, /file/));
    }
    // A card with no attachments has no file to name.
    const { inbox: bare, owner: o } = setup();
    await assert.rejects(bare.answer('c1', { comments: [{ quote: 'Ship', where: { field: 'attachment', file: 'plan.md' }, text: 'x' }], by: o }), rejects(400, /file/));
  });

  it('takes a file only with the attachment field, and a form field of that name without one', async () => {
    const { inbox, owner } = withFile();
    await assert.rejects(inbox.answer('c2', { comments: [{ quote: 'Ship', where: { field: 'text', file: 'plan.md' }, text: 'x' }], by: owner }), rejects(400, /file/));
    await assert.rejects(inbox.answer('c2', { comments: [{ quote: 'Ship', where: { field: 'attachment', file: 7 as unknown as string }, text: 'x' }], by: owner }), rejects(400, /file/));
    assert.deepEqual((await inbox.answer('c2', { comments: [{ quote: 'Ship', where: { field: 'attachment' }, text: 'x' }], by: owner })).comments?.[0]?.where, { field: 'attachment' });
  });

  it('tells the agent which file, beside the heading and the row', () => {
    const line = remarkLine({ quote: 'harbor', where: { field: 'attachment', file: 'scores.csv', kind: 'table', row: 2, column: 'name' }, text: 'Check.' });
    assert.equal(line, 'Comment in the attached file "scores.csv", table row 2, column "name", on "harbor": Check.');
    assert.equal(remarkLine({ quote: 'Ship', where: place, text: 'x' }), 'Comment in the attached file "plan.md", under "Plan", on "Ship": x');
  });
});

describe('one answer with remarks on the text, the HTML page and the attachments', () => {
  const file = (name: string) => ({ src: `data:text/markdown;base64,${Buffer.from('# Plan').toString('base64')}`, name });

  it('refuses words around a quote from the HTML page, and any place inside it', async () => {
    const { inbox, agent, owner } = setup();
    inbox.postCard(agent, { id: 'c4', agent: 's1', title: 'Ship?', text: TEXT, html: '<p>Three regions</p>' });
    const send = (more: object, where: object = {}) => inbox.answer('c4', { by: owner, comments: [{ quote: 'Three', text: 'Two.', ...more, where: { field: 'html', ...where } }] });
    for (const [more, where] of [[{ prefix: 'Not ' }, {}], [{ suffix: ' or none' }, {}], [{}, { under: 'Rollout' }], [{}, { kind: 'paragraph' }]] as const) {
      await assert.rejects(async () => send(more, where), rejects(400, /comment 1: a remark on the HTML page/));
    }
    assert.deepEqual((await send({ prefix: '' }))?.comments, [{ quote: 'Three', where: { field: 'html' }, text: 'Two.' }]);
  });

  it('lists them in card order, and each line names its surface', async () => {
    const { inbox, agent, owner } = setup();
    await inbox.postCardWithFiles(agent, { id: 'c3', agent: 's1', title: 'Ship?', text: TEXT, html: '<p>Three regions</p>', attachments: [file('plan.md'), file('costs.md')] });
    const remark = (quote: string, where: NonNullable<AnchoredComment['where']>): AnchoredComment => ({ quote, where, text: `about ${quote}` });
    // Written last to first, so only the card's order explains the answer's. Two remarks on one surface keep their order.
    const comments = [
      remark('costs', { field: 'attachment', file: 'costs.md' }), remark('plan', { field: 'attachment', file: 'plan.md' }),
      remark('regions', { field: 'html' }), remark('Three', { field: 'html' }), remark('Friday', { field: 'text' }),
    ];
    const saved = await inbox.answer('c3', { comments, by: owner });
    assert.deepEqual(saved.comments?.map((c) => c.quote), ['Friday', 'regions', 'Three', 'plan', 'costs']);
    const lines = [
      'Comment on the text, on "Friday": about Friday',
      'Comment on the HTML page, on "regions": about regions',
      'Comment on the HTML page, on "Three": about Three',
      'Comment in the attached file "plan.md", on "plan": about plan',
      'Comment in the attached file "costs.md", on "costs": about costs',
    ].join('\n');
    for (const read of [describeAnswer(inbox.getCard('c3'), saved), describeForPerson(inbox.getCard('c3'), saved)]) assert.ok(read.includes(lines), read);
  });
});

describe('a remark says where on the card it is', () => {
  const where = { field: 'body', under: 'Rollout', kind: 'table', row: 3, column: 'Owner' } as const;

  it('stores the anchor the page sends', async () => {
    const saved = await stored({ quote: 'Dana', prefix: 'Notify | ', suffix: '\nVerify', where, text: 'Dana is away.' });
    assert.deepEqual(saved?.where, where);
    const span = { field: 'body', kind: 'table', row: 1, column: 'Step', rowEnd: 2, columnEnd: 'Owner' } as const;
    assert.deepEqual((await stored({ quote: 'Back up | Ana\nMigrate | Bilal', where: span, text: 'Both.' }))?.where, span);
    // A selection from the header row down into the rows below it has an end row and no start row.
    const fromHeader = { field: 'body', kind: 'table', column: 'Status', rowEnd: 1, columnEnd: 'Step' } as const;
    assert.deepEqual((await stored({ quote: 'Status\nBack up', where: fromHeader, text: 'From the header.' }))?.where, fromHeader);
    for (const kind of ['paragraph', 'heading', 'list', 'code'] as const) {
      assert.deepEqual((await stored({ quote: 'step', where: { field: 'text', kind }, text: 'x' }))?.where, { field: 'text', kind });
    }
    // A form or a field is named as its entry in the field list names it.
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
    await bad({ field: 'body', kind: 'table', rowEnd: 0 }, /comment 1: where\.rowEnd/);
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
    // Each place, and the words the line gives it before the quote.
    const places: [NonNullable<AnchoredComment['where']>, string][] = [
      [{ field: 'title' }, 'the title'],
      [{ field: 'text', kind: 'paragraph' }, 'the text'],
      [{ field: 'recommendation', kind: 'list' }, 'the recommendation, in a list'],
      [{ field: 'body', under: 'Plan', kind: 'heading' }, 'the body, under "Plan", in a heading'],
      [{ field: 'body', kind: 'code' }, 'the body, in a code block'],
      [{ field: 'body', kind: 'table' }, 'the body, in a table'],
      [{ field: 'body', kind: 'table', column: 'Owner' }, 'the body, table, column "Owner"'],
      [{ field: 'body', kind: 'table', row: 1, column: 'Step', rowEnd: 2, columnEnd: 'Owner' }, 'the body, table rows 1 to 2, columns "Step" to "Owner"'],
      [{ field: 'html' }, 'the HTML page'],
      [{ field: 'q2' }, 'field [q2]'],
      // An ID that names a member every object inherits is still an ID.
      [{ field: 'toString' }, 'field [toString]'],
      [{ field: 'constructor' }, 'field [constructor]'],
      // A kind the inbox would refuse, read from an older record, adds no words rather than an inherited member.
      [{ field: 'body', kind: 'toString' as never }, 'the body'],
      [{ field: 'body', kind: 'table', column: 'Owner', rowEnd: 1 }, 'the body, table header to row 1, column "Owner"'],
      [{ field: 'body', kind: 'table', column: 'Status', columnEnd: 'Owner' }, 'the body, table, columns "Status" to "Owner"'],
      [{ field: 'body', kind: 'table', column: 'Step', rowEnd: 2, columnEnd: 'Owner' }, 'the body, table header to row 2, columns "Step" to "Owner"'],
    ];
    for (const [where, words] of places) assert.equal(remarkLine({ quote: 'x', text: 't', where }), `Comment on ${words}, on "x": t`);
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
    const quote = `A${paragraph(4998)}Z`;
    const ev = await answerThroughWebhook([{ quote, where: { field: 'text', kind: 'paragraph' }, text: 'Long.' }]);
    assert.deepEqual(ev.answer.comments, [{ quote: quote.slice(0, 1000), quoteEnd: quote.slice(-1000), omitted: 3000, where: { field: 'text', kind: 'paragraph' }, text: 'Long.' }]);
  });
});
