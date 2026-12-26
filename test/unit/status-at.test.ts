// A card posted again keeps the moment of its status label by the rule of the status route (#754).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { NewCard } from '../../src/core/types.ts';

const agent: Caller = { token: 'ta', role: 'agent' };

function setup() {
  let t = 1000;
  const inbox = new Inbox(new MemoryStorage(), () => ++t);
  const post = (fields: Partial<NewCard> = {}) => inbox.postCard(agent, { id: 'c', agent: 's', title: 'A colour?', ...fields });
  post();
  const { statusAt } = inbox.setStatus(agent, 'c', 'waiting on CI');
  return { inbox, post, statusAt };
}

describe('the moment of a status label through a revision', () => {
  it('stays when the new post leaves the status out', () => {
    const { post, statusAt } = setup();
    const card = post({ title: 'A shade?' });
    assert.equal(card.status, 'waiting on CI');
    assert.equal(card.statusAt, statusAt);
  });

  it('stays when the new post repeats the label, and the status route keeps it after', () => {
    const { inbox, post, statusAt } = setup();
    assert.equal(post({ title: 'A shade?', status: 'waiting on CI' }).statusAt, statusAt);
    assert.equal(inbox.setStatus(agent, 'c', 'waiting on CI').statusAt, statusAt);
  });

  it('stays through a patch', () => {
    const { inbox, statusAt } = setup();
    assert.equal(inbox.patchCard(agent, 'c', [{ old: 'colour', new: 'shade' }], 'title').statusAt, statusAt);
  });

  it('is the time of the revision for a new label', () => {
    const { post, statusAt } = setup();
    const card = post({ status: 'building' });
    assert.equal(card.statusAt, card.updatedAt);
    assert.ok((card.statusAt ?? 0) > (statusAt ?? 0));
  });

  it('goes with a label the new post empties', () => {
    const { post } = setup();
    const card = post({ status: '' });
    assert.equal(card.status, undefined);
    assert.equal(card.statusAt, undefined);
  });

  it('is the time of the post for a card that first arrives with a label', () => {
    const { inbox } = setup();
    const card = inbox.postCard(agent, { id: 'd', agent: 's', title: 'T', status: 'building' });
    assert.equal(card.statusAt, card.createdAt);
  });

  it('stays when the person moves the card to another agent', () => {
    const { inbox, statusAt } = setup();
    assert.equal(inbox.reassign({ token: 'o', role: 'owner' }, 'c', { to: 's2', why: 'It knows colours.' }).statusAt, statusAt);
  });

  for (const [name, label] of [['padded', '  waiting  '], ['longer than 60 characters', 'x'.repeat(80)], ['cut at a space', `${'x'.repeat(59)} y`]] as const) {
    it(`stays for a label ${name}, which a post cleans as the status route does`, () => {
      const { inbox, post } = setup();
      const set = inbox.setStatus(agent, 'c', label);
      const posted = post({ status: label });
      assert.deepEqual([posted.status, posted.statusAt], [set.status, set.statusAt]);
      assert.equal(inbox.setStatus(agent, 'c', label).statusAt, set.statusAt);
    });
  }

  it('goes with a blank label', () => {
    const card = setup().post({ status: '   ' });
    assert.deepEqual([card.status, card.statusAt], [undefined, undefined]);
  });
});
