// A patch that matches nothing names the closest stored lines, so an agent can patch from the real text instead of
// from the payload it remembers sending.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';

function makeInbox() {
  return { inbox: new Inbox(new MemoryStorage(), () => 1_000_000), owner: { token: 'ta', role: 'agent' } satisfies Caller };
}

describe('a patch whose old text is missing', () => {
  it('names the closest stored lines instead of only counting zero', async () => {
    const { inbox, owner } = makeInbox();
    inbox.postCard(owner, {
      id: 'c1', agent: 's1', title: 'Plan',
      text: '- **Le « 5 % » n\'existe plus.** Le compte chèques paie 1,25 %.\n- **Frais** : 150 $ par compte.',
    });
    assert.throws(
      () => inbox.patchCard(owner, 'c1', [{ old: '### Point de vigilance : le « 5 % » n\'existe plus', new: 'x' }]),
      (e: unknown) => e instanceof InboxError && e.status === 409
        && /occurs 0 times in text/.test(e.message)
        && e.message.includes('Le « 5 % » n\'existe plus'),
    );
  });

  it('says so when nothing stored shares a word, and points at reading the card', async () => {
    const { inbox, owner } = makeInbox();
    inbox.postCard(owner, { id: 'c1', agent: 's1', title: 'Plan', text: 'Use SQLite.' });
    assert.throws(
      () => inbox.patchCard(owner, 'c1', [{ old: 'zzz qqq', new: 'x' }]),
      /no stored line shares a word with it, so read the card/,
    );
  });

  it('does not name lines when the old text is merely repeated', async () => {
    const { inbox, owner } = makeInbox();
    inbox.postCard(owner, { id: 'c1', agent: 's1', title: 'Plan', text: 'a = 1\na = 1' });
    assert.throws(() => inbox.patchCard(owner, 'c1', [{ old: 'a = 1', new: 'a = 2' }]), (e: unknown) => e instanceof InboxError
      && e.status === 409 && /occurs 2 times in text, and it must occur once$/.test(e.message));
  });
});

describe('a patch of a card the person answered', () => {
  const answered = async () => {
    const { inbox, owner } = makeInbox();
    inbox.postCard(owner, { id: 'c1', agent: 's1', title: 'Merge it?', text: 'Old text.', recommendation: 'Yes.' });
    await inbox.answer('c1', { comment: 'Yes.' });
    return { inbox, owner };
  };
  const sentence = (id: string) => `Card ${id} already has the person's answer, so the person will not see a change to it. Post a new card with follows: "${id}" to ask the person again.`;

  for (const [field, old] of [['text', 'Old'], ['title', 'Merge'], ['recommendation', 'Yes'], ['html', 'x']] as const) {
    it(`answers 409 for an edit of ${field}, with the sentence that names the card and follows`, async () => {
      const { inbox, owner } = await answered();
      assert.throws(() => inbox.patchCard(owner, 'c1', [{ old, new: 'New' }], field), (e: unknown) => e instanceof InboxError && e.status === 409 && e.message === sentence('c1'));
    });
  }

  it('answers 409 for an edit of a body', async () => {
    const { inbox, owner } = makeInbox();
    inbox.postCard(owner, { id: 'b1', agent: 's1', title: 'Pick', body: 'Text("Old")' });
    await inbox.answer('b1', { comment: 'ok' });
    assert.throws(() => inbox.patchCard(owner, 'b1', [{ old: 'Old', new: 'New' }], 'body'), (e: unknown) => e instanceof InboxError && e.status === 409 && e.message === sentence('b1'));
  });

  it('still takes a patch of pullRequests alone', async () => {
    const { inbox, owner } = await answered();
    const card = inbox.patchCard(owner, 'c1', [], undefined, undefined, [{ owner: 'o', repo: 'r', number: 7 }]);
    assert.deepEqual(card.pullRequests, [{ owner: 'o', repo: 'r', number: 7 }]);
    assert.equal(card.text, 'Old text.');
  });

  it('refuses an edit that comes with pullRequests', async () => {
    const { inbox, owner } = await answered();
    assert.throws(() => inbox.patchCard(owner, 'c1', [{ old: 'Old', new: 'New' }], undefined, undefined, [{ owner: 'o', repo: 'r', number: 7 }]), (e: unknown) => e instanceof InboxError && e.status === 409);
  });

  it('takes every patch of a card nobody answered', async () => {
    const { inbox, owner } = makeInbox();
    inbox.postCard(owner, { id: 'c2', agent: 's1', title: 'Merge it?', text: 'Old text.' });
    assert.equal(inbox.patchCard(owner, 'c2', [{ old: 'Old', new: 'New' }]).text, 'New text.');
    assert.equal(inbox.patchCard(owner, 'c2', [{ old: 'Merge', new: 'Ship' }], 'title').title, 'Ship it?');
  });
});

describe('a repost that the person answers while the inbox prepares it', () => {
  it('is refused at the write, so the answered card keeps its text', async () => {
    const { inbox, owner } = makeInbox();
    inbox.postCard(owner, { id: 'r1', agent: 's1', title: 'Merge it?', text: 'Old text.' });
    // The answer lands during the diagram check, which the post awaits before it writes.
    const held = inbox as unknown as { checkCard: (input: unknown) => Promise<unknown> };
    const check = held.checkCard.bind(inbox);
    held.checkCard = async (input) => {
      await inbox.answer('r1', { comment: 'Yes.' });
      return check(input);
    };
    await assert.rejects(inbox.postCardWithFiles(owner, { id: 'r1', agent: 's1', title: 'Merge it?', text: 'New text.' }), (e: unknown) => e instanceof InboxError && e.status === 409);
    assert.equal(inbox.getCard('r1').text, 'Old text.');
  });
});
