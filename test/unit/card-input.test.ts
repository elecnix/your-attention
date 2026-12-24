// A post the inbox cannot draw or later act on is refused with a 400 that says what it takes (#753, #756).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, forwardedText, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { Card, NewCard } from '../../src/core/types.ts';

const agent: Caller = { token: 'ta', role: 'agent' };
const card = (fields: Record<string, unknown>) => ({ id: 'c', agent: 's', title: 'A colour?', ...fields }) as NewCard;

function setup() {
  let t = 1000;
  const store = new MemoryStorage();
  const inbox = new Inbox(store, () => ++t);
  /** Store fields on a card as an inbox that checked less did. */
  const stored = async (fields: Record<string, unknown>, answered = false) => {
    inbox.postCard(agent, card({ options: [{ label: 'Yes' }] }));
    if (answered) await inbox.answer('c', { values: {}, comment: 'Later.' });
    store.put('cards', 'c', { ...store.get<Card>('cards', 'c'), ...fields });
  };
  return { inbox, stored };
}

const refused = (message: string) => ({ status: 400, message });

describe('the kind of a post', () => {
  for (const kind of ['question', '', 5]) {
    it(`refuses ${JSON.stringify(kind)}, and lists the kinds a post takes`, () => {
      assert.throws(() => setup().inbox.postCard(agent, card({ kind })), refused('kind must be one of ask, blocked, system'));
    });
  }

  it('takes blocked, and no kind, as before', () => {
    const { inbox } = setup();
    assert.equal(inbox.postCard(agent, card({ kind: 'blocked' })).kind, 'blocked');
    assert.equal(inbox.postCard(agent, card({ id: 'd' })).kind, 'ask');
    assert.equal(inbox.postCard(agent, card({ id: 'e', kind: null })).kind, 'ask');
  });
});

describe('the options of a post', () => {
  for (const options of [{ a: 1 }, 'Yes, No', 5, true]) {
    it(`refuses ${JSON.stringify(options)}, which is not a list`, () => {
      assert.throws(() => setup().inbox.postCard(agent, card({ options })), refused('options must be a list of {label, description, recommended}'));
    });
  }

  for (const entry of [null, 5, 'Yes', {}, { label: 5 }]) {
    it(`refuses the entry ${JSON.stringify(entry)}`, () => {
      assert.throws(() => setup().inbox.postCard(agent, card({ options: [{ label: 'No' }, entry] })), refused('option 2: each option needs a label'));
    });
  }

  it('takes null and a missing field', () => {
    const { inbox } = setup();
    inbox.postCard(agent, card({ options: null }));
    inbox.postCard(agent, card({ id: 'd' }));
  });
});

describe('a card stored with options the inbox now refuses', () => {
  for (const options of ['Yes, No', { a: 1 }, 5, [null]]) {
    it(`takes a repost with a list, after an answer: ${JSON.stringify(options)}`, async () => {
      const { inbox, stored } = setup();
      await stored({ options }, true);
      assert.deepEqual(inbox.postCard(agent, card({ options: [{ label: 'Yes' }] })).options, [{ label: 'Yes' }]);
    });

    it(`takes a patch of another field: ${JSON.stringify(options)}`, async () => {
      const { inbox, stored } = setup();
      await stored({ options });
      assert.equal(inbox.patchCard(agent, 'c', [{ old: 'colour', new: 'shade' }], 'title').title, 'A shade?');
    });

    it(`is forwarded without options: ${JSON.stringify(options)}`, async () => {
      const { inbox, stored } = setup();
      await stored({ options });
      assert.doesNotMatch(forwardedText(inbox.getCard('c'), ''), /\*\*/);
    });
  }
});

describe('the text and the status of a post', () => {
  for (const field of ['text', 'status']) {
    for (const value of [5, { a: 1 }, ['x'], true]) {
      it(`refuses ${field} as ${JSON.stringify(value)}, and stores no card`, () => {
        const { inbox } = setup();
        assert.throws(() => inbox.postCard(agent, card({ [field]: value })), refused(`${field} must be a string`));
        assert.throws(() => inbox.getCard('c'), { status: 404 });
      });
    }

    it(`takes a patch of the title of a card stored with a ${field} that is not a string`, async () => {
      const { inbox, stored } = setup();
      await stored({ [field]: { a: 1 } });
      assert.equal(inbox.patchCard(agent, 'c', [{ old: 'colour', new: 'shade' }], 'title').title, 'A shade?');
    });
  }
});

describe('a card an earlier inbox stored', () => {
  for (const kind of ['question', '']) {
    it(`takes a patch when its kind is ${JSON.stringify(kind)}, and becomes an ask`, async () => {
      const { inbox, stored } = setup();
      await stored({ kind });
      const patched = inbox.patchCard(agent, 'c', [{ old: 'colour', new: 'shade' }], 'title');
      assert.equal(patched.kind, 'ask');
    });
  }

  for (const answered of [false, true]) {
    it(`is forwarded without a text that is not a string, ${answered ? 'answered' : 'open'}`, async () => {
      const { inbox, stored } = setup();
      await stored({}, answered);
      await stored({ text: { a: 1 } });
      assert.doesNotMatch(forwardedText(inbox.getCard('c'), ''), /object Object/);
      assert.equal(inbox.setStatus(agent, 'c', 'waiting').status, 'waiting');
    });
  }

  it('loses a status that is not a string at a patch and at a new post', async () => {
    const { inbox, stored } = setup();
    await stored({ status: { a: 1 } });
    assert.equal(inbox.patchCard(agent, 'c', [{ old: 'colour', new: 'shade' }], 'title').status, undefined);
    await stored({ status: 5 });
    assert.equal(inbox.postCard(agent, card({ options: [{ label: 'Yes' }] })).status, undefined);
  });

  it('loses a text that is not a string at a patch of its pull requests alone', async () => {
    const { inbox, stored } = setup();
    await stored({ text: 5 });
    assert.equal(inbox.patchCard(agent, 'c', [], undefined, undefined, null).text, undefined);
  });

  it('is looked up by id when its text is not a string', async () => {
    const { inbox, stored } = setup();
    await stored({ text: { a: 1 } });
    assert.equal(inbox.linkedCards(agent, ['c'])['c']?.preview, undefined);
  });

  it('keeps the options it can draw when one entry has no label', async () => {
    const { inbox, stored } = setup();
    await stored({ options: [{ label: 'Yes' }, {}, null] });
    const copy = forwardedText(inbox.getCard('c'), '');
    assert.match(copy, /- \*\*Yes\*\*/);
    assert.doesNotMatch(copy, /undefined/);
    assert.deepEqual(inbox.patchCard(agent, 'c', [{ old: 'colour', new: 'shade' }], 'title').options?.map((o) => o.label), ['Yes']);
  });
});
