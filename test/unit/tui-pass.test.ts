// Forward and Hand over in the terminal client: the answer that goes with the card, the picker's keys and what it says.
import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { buildQueue, type InboxState } from '../../web/queue.js';
import { ANSWER_STAYS as CORE_STAYS } from '../../src/core/inbox.ts';
import { newSealKeys } from '../../src/core/sealed.ts';
import type { Card } from '../../src/core/types.ts';
import { loadParser } from '../../src/tui/body.ts';
import { CardView } from '../../src/tui/cardview.ts';
import type { KeyEvent } from '../../src/tui/input.ts';
import { newPass, passKey } from '../../src/tui/pass.ts';
import { detectCaps, makeTheme } from '../../src/tui/theme.ts';
import { ANSWER_STAYS, optionValue } from '../../web/answers.js';

const card = (extra: Partial<Card> = {}): Card => ({ id: 'ask', agent: 'claude:kid', kind: 'ask', title: 'Which schema?', priority: 'now', deliver: 'stream', version: 1, createdAt: 1, updatedAt: 1, replies: [], options: [{ id: 'add', label: 'Add the column' }, { id: 'drop', label: 'Drop it' }], ...extra });
const theme = makeTheme(detectCaps({ COLORTERM: 'truecolor' }));
function view(c: Card): CardView {
  const v = new CardView(c, { theme, address: (id) => `http://x/#card=${id}`, act: () => {}, fileText: () => undefined, now: () => 10 });
  const s: InboxState = { cards: [], answers: {}, presence: {}, states: {}, levels: [] };
  v.build(80, s, buildQueue(s, 'none'));
  return v;
}
const key = (name: string, extra: Partial<KeyEvent> = {}): KeyEvent => ({ type: 'key', name, ctrl: false, alt: false, shift: false, ...(name.length === 1 ? { text: name } : {}), ...extra });
const agents = [{ id: 'claude:lead', name: 'release lead', facts: 'Claude Code · laptop', state: 'Connected now' }, { id: 'claude:doc', name: 'docs', facts: 'pi', state: 'Offline' }];
const open = (mode: 'forward' | 'hand-over', extra: Partial<Parameters<typeof newPass>[0]> = {}) => newPass({ mode, card: card(), holder: 'fix-login', agents, answer: null, stays: false, note: '', ...extra });

before(async () => { await loadParser(); });

describe('the answer that goes with a card in the terminal', () => {
  it('is none for an empty form, and the values and comment the page would send for a filled one', () => {
    const v = view(card());
    assert.deepEqual(v.passing(), { answer: null, stays: false });
    v.store.set('ask', 'choice', optionValue({ id: 'drop', label: 'Drop it' }));
    assert.deepEqual(v.passing(), { answer: { values: { choice: 'drop' }, comment: '', version: 1 }, stays: false });
  });

  it('stays on the card once a secret is typed, and travels while the secret field is empty', async () => {
    const { publicKey } = await newSealKeys();
    const c = card({ options: undefined, secrets: ['token'], body: `root = Form("f", b, [fc])\nb = Buttons([])\nfc = FormControl("Token", SecretInput("token", ${JSON.stringify(JSON.stringify(publicKey))}))` });
    const v = view(c);
    v.store.set('yaAnswer', 'comment', 'Ask the lead.');
    assert.equal(v.passing().stays, false);
    assert.equal(v.passing().answer?.comment, 'Ask the lead.');
    v.store.set('f', 'token', 'hunter2');
    assert.deepEqual(v.passing(), { answer: null, stays: true });
  });
});

describe('the terminal picker of Forward and Hand over', () => {
  it('says the same sentence as the inbox when the answer stays', () => {
    assert.equal(ANSWER_STAYS, CORE_STAYS);
  });

  it('sends only to an agent the person picked with the arrows, and Escape closes it', () => {
    const p = open('forward');
    assert.equal(passKey(p, key('enter')), 'draw');
    assert.match(p.error!, /Pick an agent/);
    assert.equal(passKey(p, key('down')), 'draw');
    assert.equal(passKey(p, key('down')), 'draw');
    assert.equal(passKey(p, key('down')), 'draw');
    assert.equal(p.picked, 1);
    assert.equal(passKey(p, key('up')), 'draw');
    assert.equal(passKey(p, key('enter')), 'send');
    assert.equal(passKey(p, key('escape')), 'close');
  });

  it('takes typed text as the note, up to the length the inbox takes', () => {
    const p = open('hand-over', { note: 'Take' });
    for (const ch of [' ', 'i', 't']) passKey(p, key(ch === ' ' ? 'space' : ch, { text: ch }));
    passKey(p, key('backspace'));
    assert.equal(p.note, 'Take i');
    passKey(p, key('a', { ctrl: true }));
    assert.equal(p.note, 'Take i');
  });
});
