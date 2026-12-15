// The name an agent picker labels a row with: the session name and the handle together, so a person can tell
// two sessions apart and still find the handle that other screens use.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CardSummary } from '../../src/core/summary.ts';
import type { Presence } from '../../src/core/types.ts';
import { pickerName } from '../../web/queue.js';

const presence = (origin: Record<string, string>): Record<string, Presence> => ({ 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: 1, origin } as Presence });

describe('an agent picker row', () => {
  it('shows the session name with the handle', () => {
    assert.equal(pickerName('claude:s1', [], presence({ name: 'First Mate', handle: 'cc-rustic-lark-57' })), 'First Mate (cc-rustic-lark-57)');
  });

  it('shows the name alone when the session has no handle', () => {
    assert.equal(pickerName('claude:s1', [], presence({ name: 'First Mate' })), 'First Mate');
  });

  it('shows the handle alone when the session has no name', () => {
    assert.equal(pickerName('claude:s1', [], presence({ handle: 'cc-rustic-lark-57' })), 'cc-rustic-lark-57');
  });

  it('shows the handle alone when the name is the folder name the session did not choose', () => {
    assert.equal(pickerName('claude:s1', [], presence({ name: 'main-9c', handle: 'cc-rustic-lark-57', cwd: '/home/n/Source/x/main' })), 'cc-rustic-lark-57');
  });

  it('counts the name as chosen when the session reports no cwd', () => {
    assert.equal(pickerName('claude:s1', [], presence({ name: 'main-9c', handle: 'cc-rustic-lark-57' })), 'main-9c (cc-rustic-lark-57)');
  });

  it('shows a name that already starts with the handle once', () => {
    assert.equal(pickerName('pi:s2', [], { 'pi:s2': { agent: 'pi:s2', online: true, lastSeen: 1, origin: { name: 'ripe-snake-11: the task', handle: 'ripe-snake-11' } } as Presence }), 'ripe-snake-11: the task');
  });

  it('is the id when nothing names the session', () => {
    assert.equal(pickerName('claude:s9', [], {}), 'claude:s9');
  });
});

describe('an agent picker row for a session that posted a card', () => {
  it("reads the folder from the newest card, since presence keeps no cwd", () => {
    const cards = [{ agent: 'claude:s1', createdAt: 1, origin: { cwd: '/home/n/Source/x/main' } }] as unknown as CardSummary[];
    assert.equal(pickerName('claude:s1', cards, presence({ name: 'main-9c', handle: 'cc-rustic-lark-57' })), 'cc-rustic-lark-57');
  });
});

describe('an agent picker row for a session that was handed a card', () => {
  it("ignores the folder of a card that moved to it, which carries the poster's origin", () => {
    const moved = { agent: 'claude:s1', createdAt: 9, origin: { cwd: '/home/n/Source/x/main' }, lastReassignment: { from: 'claude:s0', to: 'claude:s1', at: 9, why: 'handed over' } } as unknown as CardSummary;
    assert.equal(pickerName('claude:s1', [moved], presence({ name: 'main-9c', handle: 'cc-rustic-lark-57' })), 'main-9c (cc-rustic-lark-57)');
  });
});

describe('an agent picker row for a session that a command line posted a card for', () => {
  it("ignores the folder of a card the command line posted, which names the command's own directory", () => {
    const cli = { agent: 'claude:s1', createdAt: 9, origin: { harness: 'cli', cwd: '/home/n/Source/x/main' } } as unknown as CardSummary;
    assert.equal(pickerName('claude:s1', [cli], presence({ name: 'main-9c', handle: 'cc-rustic-lark-57' })), 'main-9c (cc-rustic-lark-57)');
  });
});

describe('an agent picker row whose origin reports a number', () => {
  it('reads the number as text and does not throw', () => {
    assert.equal(pickerName('claude:s1', [], presence({ name: 42 as unknown as string, handle: 'cc-rustic-lark-57' })), '42 (cc-rustic-lark-57)');
  });
});
