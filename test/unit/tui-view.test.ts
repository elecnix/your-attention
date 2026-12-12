// The frame: what the terminal can show, the panes at each width, the list's sections and symbols, and the click targets.
import { summarize } from '../../src/core/summary.ts';
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { buildQueue, type InboxState } from '../../web/queue.js';
import type { Card } from '../../src/core/types.ts';
import { loadParser } from '../../src/tui/body.ts';
import { listRows } from '../../src/tui/view.ts';
import { CardView } from '../../src/tui/cardview.ts';
import { newPass } from '../../src/tui/pass.ts';
import type { Caps } from '../../src/tui/screen.ts';
import { detectCaps, makeTheme } from '../../src/tui/theme.ts';
import { drawFrame, listWidth, settleEnter, type Model } from '../../src/tui/view.ts';

const card = (id: string, extra: Partial<Card> = {}): Card => ({ id, agent: `a-${id}`, kind: 'ask', title: `Card ${id}`, priority: 'now', deliver: 'stream', version: 1, createdAt: 1, updatedAt: 1, replies: [], ...extra });

function model(width: number, height: number, caps: Caps = { color: 3, unicode: true, hyperlinks: true }): Model {
  const cards = [card('a'), card('b', { priority: 'later' }), card('c'), card('d')];
  const answer = { card: 'c', version: 1, values: {}, comment: '', delivery: 'default' as const, savedAt: 3, deliveredAt: 4, readAt: null, forcedAt: null, previous: [] };
  // The state has the summaries, and the card on screen is whole.
  const state: InboxState = {
    cards: cards.map((c) => summarize(c, c.id === 'c' ? answer : undefined)),
    answers: { c: { version: 1, savedAt: 3, deliveredAt: 4, readAt: null, forcedAt: null } },
    presence: {},
    states: { a: 'open', b: 'open', c: 'delivered', d: 'open' },
    levels: [{ id: 'now', label: 'Decide now', definition: '', color: '#e5484d' }, { id: 'later', label: 'Can wait', definition: '' }],
  };
  const theme = makeTheme(caps);
  const queue = buildQueue(state, 'none');
  const current = queue.byId['a']!;
  const view = new CardView(cards[0]!, { theme, address: (id) => `http://x/#card=${id}`, act: () => {}, fileText: () => undefined, now: () => 10 });
  return { theme, width, height, state, queue, current, view, zone: 'list', listScroll: 0, cardScroll: 0, groupBy: 'none', collapsed: new Set(), fresh: new Set(['b']), connected: true, help: false, cleared: false, now: 10 };
}

before(async () => { await loadParser(); });

describe('terminal capabilities', () => {
  it('turns color off for NO_COLOR, --mono and a dumb terminal, and picks the depth the terminal reports', () => {
    assert.equal(detectCaps({ NO_COLOR: '1', COLORTERM: 'truecolor' }).color, 0);
    assert.equal(detectCaps({ NO_COLOR: '' , TERM: 'xterm-256color' }).color, 2);
    assert.equal(detectCaps({ TERM: 'xterm-256color' }, { mono: true }).color, 0);
    assert.equal(detectCaps({ TERM: 'dumb' }).color, 0);
    assert.equal(detectCaps({ COLORTERM: 'truecolor' }).color, 3);
    assert.equal(detectCaps({ TERM_PROGRAM: 'ghostty' }).color, 3);
    assert.equal(detectCaps({ TERM: 'xterm' }).color, 1);
    assert.equal(detectCaps({ TERM: 'tmux-256color', YOUR_ATTENTION_TUI_COLOR: 'truecolor' }).color, 3);
  });

  it('uses Unicode with a UTF-8 locale, ASCII on the Linux console or when asked, and no hyperlinks in Apple Terminal', () => {
    assert.equal(detectCaps({ LANG: 'en_US.UTF-8' }).unicode, true);
    assert.equal(detectCaps({ LANG: 'C' }).unicode, false);
    assert.equal(detectCaps({ LANG: 'en_US.UTF-8', TERM: 'linux' }).unicode, false);
    assert.equal(detectCaps({ LANG: 'en_US.UTF-8' }, { ascii: true }).unicode, false);
    assert.equal(detectCaps({ TERM_PROGRAM: 'Apple_Terminal' }).hyperlinks, false);
    assert.equal(detectCaps({ TERM_PROGRAM: 'iTerm.app' }).hyperlinks, true);
  });
});

describe('the frame', () => {
  it('puts the list beside the card from 60 columns, and one pane at a time below', () => {
    assert.equal(listWidth(50), 0);
    assert.equal(listWidth(80), 30);
    assert.equal(listWidth(100), 34);
    const f = drawFrame(model(80, 24));
    assert.match(f.grid.row(0), /Your attention .* Inbox connected .* 3 waiting/);
    assert.equal(f.grid.chars[2 * 80 + 30], '│');
    const narrow = drawFrame(model(50, 24));
    assert.doesNotMatch(narrow.grid.row(3), /│/);
  });

  it('lists each section with a count, each card with a symbol and its level in words, and marks the open card', () => {
    const f = drawFrame(model(100, 30));
    const rows = Array.from({ length: 30 }, (_, y) => f.grid.row(y).slice(0, 34).trimEnd());
    assert.ok(rows.includes('▾ Waiting for you (3)'), rows.join('\n'));
    assert.ok(!rows.some((r) => r.includes('Agent replied')));
    assert.ok(rows.some((r) => r.startsWith('▾ Outbox: not read by the agent')));;
    assert.ok(rows.some((r) => r === '  ● now   Card d'));
    assert.ok(rows.some((r) => r === '▶ ◉ now   Card a'));
    assert.ok(rows.some((r) => r === '  ● later Card b new'));
    assert.ok(rows.some((r) => r === '  ◑ Card c'));
    assert.deepEqual(f.listCards, ['a', 'd', 'b', 'c']);
    const hit = f.hits.find((h) => h.target === 'list:b');
    assert.ok(hit && f.grid.row(hit.y).includes('Card b'));
  });

  it('hides a collapsed group\'s cards, keeps its count, and turns its heading into a click target', () => {
    const m = model(100, 30);
    m.collapsed = new Set(['none: Waiting for you']);
    m.queue = buildQueue(m.state!, 'none', [], m.collapsed);
    const f = drawFrame(m);
    const rows = Array.from({ length: 30 }, (_, y) => f.grid.row(y).slice(0, 34).trimEnd());
    assert.ok(rows.includes('▸ Waiting for you (3)'), rows.join('\n'));
    assert.equal(f.listCards.includes('a'), false);
    assert.equal(f.listCards.includes('b'), false);
    assert.equal(f.listCards.includes('d'), false);
    assert.deepEqual(f.listCards, ['c']);
    assert.ok(f.hits.some((h) => h.target === 'list:collapse:none: Waiting for you'));
  });

  it('keeps every symbol and label in ASCII, and the open card in inverse video without color', () => {
    const m = model(100, 30, { color: 0, unicode: false, hyperlinks: false });
    const f = drawFrame(m);
    const y = Array.from({ length: 30 }, (_, i) => i).find((i) => f.grid.row(i).startsWith('> @ now   Card a'));
    assert.ok(y !== undefined, Array.from({ length: 30 }, (_, i) => f.grid.row(i)).join('\n'));
    for (let i = 0; i < 30; i++) assert.match(f.grid.row(i), /^[\x20-\x7e]*$/);
  });

  it('scrolls the list to the open card after another card opens, however far down it is', () => {
    const m = model(100, 20);
    const cards = Array.from({ length: 80 }, (_, i) => card(`k${i}`));
    m.state = { ...m.state!, cards: cards.map((c) => summarize(c, undefined)), states: Object.fromEntries(cards.map((c) => [c.id, 'open'])) };
    m.queue = buildQueue(m.state, 'none');
    m.current = m.queue.byId['k70']!;
    m.revealList = true;
    const f = drawFrame(m);
    assert.ok(Array.from({ length: 20 }, (_, y) => f.grid.row(y)).some((r) => r.startsWith('▶ ◉ now   Card k70')));
    assert.ok(m.listScroll > 0);
  });
});

describe('the picker of Forward and Hand over on the frame', () => {
  const rowsOf = (f: ReturnType<typeof drawFrame>) => Array.from({ length: f.grid.height }, (_, y) => f.grid.row(y));
  const picker = (extra: Partial<Parameters<typeof newPass>[0]> = {}) => newPass({
    mode: 'forward', card: card('a'), holder: 'fix-login', answer: null, stays: false, note: '',
    agents: [{ id: 'claude:lead', name: 'release lead', facts: 'Claude Code · laptop', state: 'Connected now' }], ...extra,
  });

  it('keeps the note, the agent picked and the footer inside its box in a short, narrow pane', () => {
    const m = model(40, 12);
    m.pass = picker({ note: 'Look at the second option.' });
    const rows = rowsOf(drawFrame(m));
    const at = (text: string) => rows.findIndex((r) => r.includes(text));
    const bottom = rows.findLastIndex((r, y) => y > at('Forward this card') && /┗━+┛/.test(r));
    const [note, agent, foot] = [at('Note:'), at('release lead'), at('Enter')];
    assert.ok(note > 0 && note < agent && agent < foot && foot < bottom, `note ${note}, agent ${agent}, footer ${foot}, border ${bottom}\n${rows.join('\n')}`);
    assert.match(rows[at('Forward this card') + 1]!, /┃ You have filled in nothing/);
  });

  it('keeps a note of wide characters inside its box, with the cursor at its end', () => {
    const m = model(100, 30);
    m.pass = picker({ note: '漢'.repeat(60) });
    const f = drawFrame(m);
    // The box is 72 columns from column 14, so its right border is in column 85.
    const rows = rowsOf(f).map((r, y) => ({ r, y })).filter(({ r }) => r.includes('漢'));
    assert.ok(rows.length > 1);
    const border = f.grid.chars[rows[0]!.y * 100 + 85];
    for (const { r, y } of rows) assert.equal(f.grid.chars[y * 100 + 85], border, r);
    assert.ok(border !== '漢' && border !== ' ', `no border: ${JSON.stringify(border)}`);
    assert.ok(rows.some(({ r }) => r.includes('█')), 'the cursor shows');
  });

  it('draws no control character that an agent put in a name, nor a line break from the note', () => {
    const m = model(100, 30);
    m.pass = picker({ holder: 'fix\x1b]0;x\x07login', note: 'one\ntwo', agents: [{ id: 'claude:lead', name: 'release\x1b[2Jlead', facts: 'lap\ntop', state: 'Conn\x9bected' }] });
    const text = rowsOf(drawFrame(m)).join('');
    assert.doesNotMatch(text, /[\x00-\x1f\x7f-\x9f]/);
    assert.match(text, /release\[2Jlead/);
    assert.match(text, /one two/);
  });
});

describe('Enter on a card whose fields have not loaded', () => {
  it('waits for the fields, then enters the card, at its first field or its last with Shift+Tab', () => {
    assert.equal(settleEnter({ card: 'a', last: false }, 'a', false), 'wait');
    assert.equal(settleEnter({ card: 'a', last: false }, 'a', true), 'enter');
  });

  it('drops the request once the person moves to another card, or none is open', () => {
    assert.equal(settleEnter({ card: 'a', last: false }, 'b', false), 'drop');
    assert.equal(settleEnter({ card: 'a', last: false }, 'b', true), 'drop');
    assert.equal(settleEnter({ card: 'a', last: false }, null, false), 'drop');
  });

  it('says the card is loading while Enter waits for it', () => {
    const m = model(100, 30);
    m.view = null;
    m.entering = { card: 'a', last: false };
    const rows = Array.from({ length: 30 }, (_, y) => drawFrame(m).grid.row(y));
    assert.ok(rows.some((r) => r.includes('Loading the card…')), rows.join('\n'));
  });
});

describe('a system card in the list', () => {
  it('gets its own section above the pinned groups', () => {
    const cards = [card('a'), card('b'), card('sys', { kind: 'system', agent: 'system', tags: { topic: 'billing' } })];
    const state: InboxState = { cards: cards.map((c) => summarize(c, undefined)), answers: {}, presence: {}, states: Object.fromEntries(cards.map((c) => [c.id, 'open'])), levels: [] };
    const q = buildQueue(state, 'none', [['topic', 'billing']]);
    const theme = makeTheme({ color: 0, unicode: true, hyperlinks: false });
    const rows = listRows({ queue: q, state, theme, groupBy: 'none', collapsed: new Set(), fresh: new Set(), listCards: [], listHeight: 30, cardHeight: 20, cardLines: 20, listBox: { x: 0, w: 60 }, cardBox: { x: 60, w: 20 }, width: 80, height: 30 } as never, 60).map((r) => r.spans.map((sp) => sp.text).join(''));
    const sys = rows.findIndex((r) => r.includes('Needs your approval'));
    const pin = rows.findIndex((r) => r.includes('topic: billing'));
    assert.ok(sys >= 0 && pin >= 0, rows.join('\n'));
    assert.ok(sys < pin, `the system section comes first:\n${rows.join('\n')}`);
  });
});
