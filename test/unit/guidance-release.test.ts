// A changed default guidance reaches an inbox that stored its own, as a proposal card the person approves or rejects.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { GUIDANCE_BASELINE_VERSION, GUIDANCE_CHANGES, type GuidanceChange } from '../../src/core/guidance-changes.ts';
import { DEFAULT_GUIDANCE, DEFAULT_GUIDANCE_VERSION, Inbox, editGuidance } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { Card, Guidance } from '../../src/core/types.ts';
import { agent, owner } from './fixture.ts';

const BASELINE = (JSON.parse(readFileSync(new URL('guidance-baseline.json', import.meta.url), 'utf8')) as string[]).join('\n');
const [CHANGE] = GUIDANCE_CHANGES;
const NEIGHBOUR = CHANGE!.edits[0]!.old;
const SENTENCE = CHANGE!.edits[0]!.new.slice(NEIGHBOUR.length + 1);

/** A storage that holds guidance the way an inbox of an earlier release stored it, with no `defaultVersion`. */
function stored(text: string = BASELINE, version = 11): MemoryStorage {
  const storage = new MemoryStorage();
  storage.put('meta', 'guidance', { text, version, at: 0 });
  return storage;
}
const start = (storage: MemoryStorage, guidanceChanges?: GuidanceChange[]): Inbox => new Inbox(storage, Date.now, undefined, { guidanceChanges });
const cards = (inbox: Inbox): Card[] => inbox.state().cards.filter((c) => c.id.startsWith('guidance-release-')).map((c) => inbox.getCard(c.id));
const open = (inbox: Inbox): Card[] => cards(inbox).filter((c) => !c.closed);
const shown = (inbox: Inbox, id: string): Card => inbox.cardDetail(id, true).card;
const seen = (inbox: Inbox): number | undefined => inbox.guidance().defaultVersion;

/** Two later releases, for an inbox that is several behind. */
const LATER: GuidanceChange[] = [
  { version: 11, reason: 'Reason eleven.', edits: [{ old: 'alpha', new: 'alpha two' }] },
  { version: 12, reason: 'Reason twelve.', edits: [{ old: 'gamma', new: 'gamma two' }] },
];

describe('the change list of the default guidance', () => {
  it('rebuilds the default guidance from the text before it', () => {
    let text = BASELINE;
    for (const [i, c] of GUIDANCE_CHANGES.entries()) {
      assert.equal(c.version, GUIDANCE_BASELINE_VERSION + 1 + i, 'one entry per version, in order');
      text = editGuidance({ text, version: c.version - 1 }, c.edits);
    }
    assert.equal(text, DEFAULT_GUIDANCE);
    assert.equal(GUIDANCE_CHANGES.at(-1)!.version, DEFAULT_GUIDANCE_VERSION);
  });
});

describe('a new release with a changed default guidance', () => {
  it('posts exactly one proposal card on an inbox that stored its guidance, and none on a restart', () => {
    const storage = stored();
    const inbox = start(storage);
    assert.equal(cards(inbox).length, 1);
    const card = cards(inbox)[0]!;
    assert.equal(card.agent, 'system');
    assert.equal(card.proposedBy, 'release');
    assert.equal(card.broadcast?.from, 'release');
    assert.deepEqual(card.broadcast?.release?.map((r) => r.version), [11]);
    assert.equal(cards(start(storage)).length, 1);
  });

  it('posts no card on an inbox that never stored guidance', () => {
    assert.equal(cards(start(new MemoryStorage())).length, 0);
  });

  it('shows a one-line change as that line and its neighbour, and nothing else of the guidance', () => {
    const inbox = start(stored());
    const card = shown(inbox, cards(inbox)[0]!.id);
    assert.deepEqual(card.broadcast?.release?.[0]?.edits, [{ old: NEIGHBOUR, new: `${NEIGHBOUR}\n${SENTENCE}` }]);
    assert.equal(card.broadcast?.text, undefined);
    assert.equal(card.broadcast?.base, undefined);
    const everything = JSON.stringify(card);
    for (const line of BASELINE.split('\n').filter((l) => l && l !== NEIGHBOUR)) {
      assert.ok(!everything.includes(JSON.stringify(line).slice(1, -1)), `the card holds another line: ${line}`);
    }
  });

  it('applies the change on approval, records the release, and never asks again', async () => {
    const storage = stored();
    const inbox = start(storage);
    await inbox.answer(cards(inbox)[0]!.id, { values: { choice: 'approve' } });
    assert.ok(inbox.guidance().text.includes(SENTENCE));
    assert.equal(inbox.guidance().version, 12);
    assert.equal(seen(inbox), 11);
    const again = start(storage);
    assert.equal(open(again).length, 0);
    assert.equal(cards(again).length, 1);
  });

  for (const [name, end] of [
    ['rejects', (inbox: Inbox, id: string) => inbox.answer(id, { values: { choice: 'reject' } })],
    ['dismisses', (inbox: Inbox, id: string) => inbox.dismiss(owner, id)],
  ] as const) {
    it(`leaves the guidance and asks no more when the person ${name} the card`, async () => {
      const storage = stored();
      const inbox = start(storage);
      await end(inbox, cards(inbox)[0]!.id);
      assert.equal(inbox.guidance().text, BASELINE);
      assert.equal(inbox.guidance().version, 11);
      assert.equal(seen(inbox), 11);
      assert.equal(open(start(storage)).length, 0);
    });
  }

  it('lists a change to a passage the person rewrote with its new text, and applies the others', async () => {
    const inbox = start(stored('alpha\nbeta\nmy own words'), LATER);
    const card = shown(inbox, cards(inbox)[0]!.id);
    assert.deepEqual(card.broadcast?.release?.map((r) => [r.version, r.reason, r.edits.map((e) => [e.old, e.new, e.state])]), [
      [11, 'Reason eleven.', [['alpha', 'alpha two', undefined]]],
      [12, 'Reason twelve.', [['gamma', 'gamma two', 'missing']]],
    ]);
    await inbox.answer(card.id, { values: { choice: 'approve' } });
    assert.equal(inbox.guidance().text, 'alpha two\nbeta\nmy own words');
    assert.equal(seen(inbox), 12);
    assert.match(inbox.getCard(card.id).closed!.outcome, /by hand[\s\S]*gamma two/);
  });

  it('keeps the guidance version when no change applies', async () => {
    const inbox = start(stored('my own words'), LATER);
    const id = cards(inbox)[0]!.id;
    await inbox.answer(id, { values: { choice: 'approve' } });
    assert.equal(inbox.guidance().version, 11);
    assert.equal(seen(inbox), 12);
    assert.match(inbox.getCard(id).closed!.outcome, /^Not applied:[\s\S]*alpha two[\s\S]*gamma two/);
  });

  it('posts no card when the guidance already holds the change, and records the release', () => {
    const inbox = start(stored(DEFAULT_GUIDANCE));
    assert.equal(cards(inbox).length, 0);
    assert.equal(seen(inbox), DEFAULT_GUIDANCE_VERSION);
  });

  it('replaces an open card with one for every release the inbox has not answered', () => {
    const storage = stored('alpha\ngamma');
    start(storage, LATER.slice(0, 1));
    const inbox = start(storage, LATER);
    assert.deepEqual(open(inbox).map((c) => c.broadcast?.release?.map((r) => r.version)), [[11, 12]]);
  });

  it('keeps the recorded release when the person approves an agent proposal', async () => {
    const inbox = start(stored());
    const card = inbox.proposeGuidance('Always include a diff.', 'Adds a rule.', { caller: agent, agent: 's1' });
    await inbox.answer(card.id, { values: { choice: 'approve' } });
    assert.equal((seen(inbox) ?? GUIDANCE_BASELINE_VERSION), GUIDANCE_BASELINE_VERSION);
    assert.equal(open(inbox).length, 1, 'the release card still waits');
  });

  it('records the current release when a new inbox first stores guidance', async () => {
    const storage = new MemoryStorage();
    const inbox = start(storage);
    const card = inbox.proposeGuidance('Always include a diff.', 'Adds a rule.');
    await inbox.answer(card.id, { values: { choice: 'approve' } });
    assert.equal(storage.get<Guidance>('meta', 'guidance')?.defaultVersion, DEFAULT_GUIDANCE_VERSION);
    assert.equal(cards(start(storage)).length, 0);
  });
});
