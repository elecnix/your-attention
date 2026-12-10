// Who sent a card, as the page's header says it: the Agent chip names the agent, the `from` the agent wrote follows it,
// and one quiet line under them says where the session runs. The chip already names the agent, so the line never names
// it again, and a card with no stated `from` gets no From line made up from its handle.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Origin } from '../../src/core/types.ts';
import { cardOrigin, splitPath } from '../../web/queue.js';

const card = (origin: Origin | undefined, from?: string, agent = 'claude:s1') => ({ agent, createdAt: 1, ...(origin ? { origin } : {}), ...(from ? { from } : {}) });
const mainCheckout: Origin = { harness: 'claude-code', session: 's1', name: 'main-9c', host: 'hawthorne', handle: 'cc-keen-serval-92', cwd: '/home/n/Source/your-attention/main', herdrPane: 'w3:p2', herdrWorkspace: 'DevEx', herdrTab: 'ya-363' };

describe("the card header's origin", () => {
  it('makes up no From line for a card with no stated from, and the quiet line carries the herdr tab', () => {
    const o = cardOrigin(card(mainCheckout), {}, 'cc-keen-serval-92');
    assert.equal(o.from, '');
    assert.deepEqual(o.where, ['main-9c', 'claude-code', 'hawthorne']);
    assert.equal(o.cwd, '/home/n/Source/your-attention/main');
    assert.equal(o.herdr, 'workspace DevEx › tab ya-363');
  });

  it('keeps a stated from, and leaves the handle out of the quiet line, since the chip shows it', () => {
    for (const from of ['the release agent', 'cc-keen-serval-92, the release agent']) {
      const o = cardOrigin(card(mainCheckout, from), {}, 'cc-keen-serval-92');
      assert.equal(o.from, from);
      assert.deepEqual(o.where, ['main-9c', 'claude-code', 'hawthorne'], from);
    }
  });

  it('treats a from that only repeats the session name as no from', () => {
    assert.equal(cardOrigin(card(mainCheckout, 'main-9c'), {}, 'cc-keen-serval-92').from, '');
  });

  it('says nothing the chip says: a pi name that starts with its handle, or a session name with no handle', () => {
    const pi = cardOrigin(card({ harness: 'pi', handle: 'ripe-snake-11', name: 'ripe-snake-11: the review', host: 'laptop' }), {}, 'ripe-snake-11: the review');
    assert.deepEqual(pi.where, ['pi', 'laptop']);
    const bare = cardOrigin(card({ harness: 'claude-code', name: 'main-9c', host: 'hawthorne' }), {}, 'main-9c');
    assert.deepEqual(bare.where, ['claude-code', 'hawthorne']);
  });

  it('names the handle on the quiet line when the chip names another agent, such as the one a card moved to', () => {
    const o = cardOrigin(card(mainCheckout, undefined, 'claude:lead'), {}, 'release lead');
    assert.deepEqual(o.where, ['cc-keen-serval-92', 'main-9c', 'claude-code', 'hawthorne']);
  });

  it('names a pi session once on a handed-over card: the handle, then what its name adds', () => {
    const o = cardOrigin(card({ harness: 'pi', handle: 'ripe-snake-11', name: 'ripe-snake-11: the task', host: 'laptop' }, undefined, 'claude:lead'), {}, 'release lead');
    assert.deepEqual(o.where, ['ripe-snake-11', 'the task', 'pi', 'laptop']);
  });

  it('leaves out what a pi name adds when the stated from already says it', () => {
    const o = cardOrigin(card({ harness: 'pi', handle: 'ripe-snake-11', name: 'ripe-snake-11: the review', host: 'laptop' }, 'the review'), {}, 'ripe-snake-11');
    assert.deepEqual(o.where, ['pi', 'laptop']);
  });

  it('says nothing for a card the person wrote', () => {
    assert.deepEqual(cardOrigin(card(undefined), {}, 'claude:s1'), { from: '', where: [], cwd: '', herdr: '' });
  });
});

describe('a folder shortened in its middle', () => {
  it('keeps the last two parts whole, and the rest is what shortens', () => {
    assert.deepEqual(splitPath('/home/n/Source/your-attention/main'), ['/home/n/Source', '/your-attention/main']);
    assert.deepEqual(splitPath('~/Source/your-attention/feat-518-card-header'), ['~/Source', '/your-attention/feat-518-card-header']);
  });

  it('keeps a short folder whole', () => {
    assert.deepEqual(splitPath('/src/app'), ['', '/src/app']);
    assert.deepEqual(splitPath('app'), ['', 'app']);
  });

  it('splits a Windows folder at its backslashes', () => {
    assert.deepEqual(splitPath('C:\\work\\repo\\main'), ['C:\\work', '\\repo\\main']);
  });
});
