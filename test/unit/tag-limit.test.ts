// The tag limit is the inbox's maxTagChars setting: 64 characters unless the owner changes it, from 16 to 200. A post
// past it is refused, and a tag stored longer before the limit existed shows cut to it, on the page as in the inbox.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, InboxError } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { DEFAULT_MAX_TAG_CHARS, type AgentEvent, type Card } from '../../src/core/types.ts';
import { cardTools } from '../../src/integrations/tools.ts';
import { buildQueue, groupByFits, type InboxState } from '../../web/queue.js';
import { agent, httpInbox, oneCardInbox } from './fixture.ts';

const fresh = (store = new MemoryStorage()) => new Inbox(store, () => 1_000, new MemoryBlobs());
const shown = (inbox: Inbox, id: string) => inbox.summaryState().cards.find((c) => c.id === id)?.tags;
const refusal = (fn: () => unknown): string => {
  try { fn(); } catch (e) { assert.ok(e instanceof InboxError, String(e)); assert.equal(e.status, 400); return e.message; }
  throw new Error('expected a refusal');
};

/** A card as an inbox from before the limit stored it: the card the fixture posts, with tags it stored whole whatever
 * their length. */
const legacy = (id: string, tags: Record<string, string>): Card => ({ ...oneCardInbox().getCard('c1'), id, tags });

describe('the tag limit', () => {
  it('is 64 characters unless the owner changes it', () => {
    assert.equal(DEFAULT_MAX_TAG_CHARS, 64);
    assert.equal(fresh().settings().maxTagChars, 64);
  });

  it('posts a 64-character tag and shows it whole', () => {
    const inbox = fresh();
    const value = 'v'.repeat(64);
    const key = 'k'.repeat(64);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', tags: { [key]: value } });
    assert.deepEqual(inbox.getCard('c1').tags, { [key]: value });
    assert.deepEqual(shown(inbox, 'c1'), { [key]: value });
  });

  it('refuses a 65-character tag value or key, naming the setting and the limit', () => {
    const inbox = fresh();
    const value = refusal(() => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', tags: { topic: 'v'.repeat(65) } }));
    assert.match(value, /topic/);
    assert.match(value, /maxTagChars/);
    assert.match(value, /\b64\b/);
    const key = refusal(() => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', tags: { ['k'.repeat(65)]: 'v' } }));
    assert.match(key, /maxTagChars/);
    assert.match(key, /\b64\b/);
    assert.equal(inbox.summaryState().cards.length, 0, 'nothing was stored');
  });

  it('leaves a 32-character md5 and a 64-character sha256 untouched', () => {
    const inbox = fresh();
    const md5 = '9e107d9d372bb6826bd81d3542a419d6';
    const sha256 = 'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592';
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', tags: { md5, sha256 } });
    assert.deepEqual(shown(inbox, 'c1'), { md5, sha256 });
  });

  it('takes a setting of 16 and of 200, and refuses 15, 201 and anything but a whole number, naming the bounds', () => {
    const inbox = fresh();
    assert.equal(inbox.setSettings({ maxTagChars: 16 }).maxTagChars, 16);
    assert.equal(inbox.settings().maxTagChars, 16);
    assert.equal(inbox.setSettings({ maxTagChars: 200 }).maxTagChars, 200);
    for (const bad of [15, 201, 64.5, '64', null, 0]) {
      const message = refusal(() => inbox.setSettings({ maxTagChars: bad as number }));
      assert.match(message, /maxTagChars/);
      assert.match(message, /16/);
      assert.match(message, /200/);
    }
    assert.equal(inbox.settings().maxTagChars, 200, 'a refused write changes nothing');
  });

  it('holds every tag write to the setting: a post, a tag on a posted card, a default tag, a pin and Group by', () => {
    const inbox = fresh();
    inbox.setSettings({ maxTagChars: 16 });
    const seventeen = 'x'.repeat(17);
    assert.match(refusal(() => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', tags: { topic: seventeen } })), /maxTagChars.*16|16.*maxTagChars/);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', tags: { topic: 'x'.repeat(16) } });
    assert.match(refusal(() => inbox.tagCard(agent, 'c1', { topic: seventeen })), /\b16\b/);
    assert.match(refusal(() => inbox.setDefaultTags(agent, { agent: 's1', tags: { topic: seventeen } })), /\b16\b/);
    assert.match(refusal(() => inbox.setSettings({ pins: [['topic', seventeen]] })), /\b16\b/);
    assert.throws(() => inbox.setSettings({ groupBy: `tag:${seventeen}` }), InboxError);
    assert.equal(inbox.setSettings({ groupBy: `tag:${'x'.repeat(16)}` }).groupBy, `tag:${'x'.repeat(16)}`);
    // A write that raises the limit takes a pin of the new length in the same request.
    assert.deepEqual(inbox.setSettings({ maxTagChars: 17, pins: [['topic', seventeen]] }).pins, [['topic', seventeen]]);
  });

  it('shows a tag stored longer before the limit cut to it, never dropped, and follows a later change of the limit', () => {
    const store = new MemoryStorage();
    const long = `note: ${'n'.repeat(82)}`;
    store.put('cards', 'old', legacy('old', { triage: long, repo: 'acme/api' }));
    const inbox = fresh(store);
    assert.equal(inbox.getCard('old').tags?.['triage'], long, 'the card keeps what it stored');
    assert.deepEqual(shown(inbox, 'old'), { triage: long.slice(0, 64), repo: 'acme/api' });
    assert.deepEqual(inbox.tagsInUse().find((t) => t.key === 'triage')?.values.map((v) => v.value), [long.slice(0, 64)]);
    inbox.setSettings({ maxTagChars: 100 });
    assert.equal(shown(inbox, 'old')?.['triage'], long, 'a higher limit shows the whole tag');
    inbox.setSettings({ maxTagChars: 16 });
    assert.equal(shown(inbox, 'old')?.['triage'], long.slice(0, 16));
    // A patch keeps the card's tags as they are, so the stored tag stays and still shows cut.
    inbox.patchCard(agent, 'old', [{ old: 'Which one?', new: 'Which one, revised?' }], 'title');
    assert.equal(shown(inbox, 'old')?.['triage'], long.slice(0, 16));
  });

  it('tells each connected session when the limit changes, with the rule it already sends', () => {
    const inbox = fresh();
    const events: AgentEvent[] = [];
    inbox.connect(agent, 's1', (ev) => events.push(ev));
    inbox.setSettings({ maxTagChars: 32 });
    const sent = events.filter((e): e is Extract<AgentEvent, { type: 'settings' }> => e.type === 'settings');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.maxTagChars, 32);
    assert.equal(sent[0]!.requireCard.mode, 'off', 'the event carries the rule in force beside the limit');
    inbox.setSettings({ allowHtml: true });
    assert.equal(events.filter((e) => e.type === 'settings').length, 2, 'a later write states the settings in force again');
  });

  it('names the limit in GET /v1/guidance, and the tools name the setting instead of a number of their own', async () => {
    const inbox = fresh();
    inbox.setSettings({ maxTagChars: 48 });
    assert.equal(inbox.cardGuidance().maxTagChars, 48);
    for (const name of ['card_post', 'card_tag', 'card_tags']) {
      const text = JSON.stringify(cardTools.find((t) => t.name === name));
      assert.match(text, /maxTagChars/, name);
      assert.match(text, new RegExp(`\\b${DEFAULT_MAX_TAG_CHARS}\\b`), name);
      assert.doesNotMatch(text, /100 characters/, name);
    }
  });

  it('reads and writes the setting through PUT /v1/settings, for the owner only', async () => {
    const { call, owner: ownerToken, agentA } = await httpInbox();
    assert.equal((await call('PUT', '/v1/settings', { token: agentA, body: { maxTagChars: 32 } })).status, 403);
    const saved = await call('PUT', '/v1/settings', { token: ownerToken, body: { maxTagChars: 32 } });
    assert.equal(((await saved.json()) as { maxTagChars: number }).maxTagChars, 32);
    assert.equal(((await (await call('GET', '/v1/settings', { token: ownerToken })).json()) as { maxTagChars: number }).maxTagChars, 32);
    const refused = await call('PUT', '/v1/settings', { token: ownerToken, body: { maxTagChars: 201 } });
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { error: string }).error, /16.*200/);
  });
});

describe('the page and the tag limit', () => {
  it('groups by a tag cut at the inbox limit, whether it reads a summary or a whole card', () => {
    const store = new MemoryStorage();
    // Two values a person reads as one, because they part company past the 64th character.
    const first = `${'r'.repeat(64)}-one`;
    const second = `${'r'.repeat(64)}-two`;
    store.put('cards', 'a', { ...legacy('a', { repo: first }), createdAt: 1 });
    store.put('cards', 'b', { ...legacy('b', { repo: second }), createdAt: 2 });
    const old = fresh(store);
    const summaries = old.summaryState() as unknown as InboxState;
    const whole = { ...old.state(), states: summaries.states } as unknown as InboxState;
    for (const state of [summaries, whole]) {
      const q = buildQueue(state, 'tag:repo');
      assert.deepEqual(q.groups.map(([title, items]) => [title, items.map((c) => c.id)]), [[first.slice(0, 64), ['a', 'b']]]);
      // A pin of the value the page shows matches both cards.
      const pinned = buildQueue(state, 'none', [['repo', first.slice(0, 64)]]);
      assert.deepEqual(pinned.pinned.map((p) => p.items.map((c) => c.id)), [['a', 'b']]);
    }
  });

  it('copies a device Group by only when its key fits the inbox limit', () => {
    assert.equal(groupByFits('tag:topic', 64), true);
    assert.equal(groupByFits(`tag:${'k'.repeat(64)}`, 64), true);
    assert.equal(groupByFits(`tag:${'k'.repeat(65)}`, 64), false);
    assert.equal(groupByFits(`tag:${'k'.repeat(65)}`, 100), true);
    assert.equal(groupByFits('tag:', 64), false);
    assert.equal(groupByFits('agent', 64), true);
    assert.equal(groupByFits('week', 64), false);
    // The page counts a key the way the inbox does, in the units its own tag text counts, so a key of emoji is neither
    // dropped early nor kept past the length the inbox would store.
    assert.equal(groupByFits(`tag:${'🙂'.repeat(32)}`, 64), true);
    assert.equal(groupByFits(`tag:${'🙂'.repeat(33)}`, 64), false);
    assert.equal(groupByFits(`tag:${'🙂'.repeat(33)}`, 200), true);
  });

  it('keeps a pin and a Group by stored past a lowered limit matching what a reader sees', () => {
    const store = new MemoryStorage();
    const long = 'p'.repeat(80);
    store.put('cards', 'a', { ...legacy('a', { topic: long }), createdAt: 1 });
    const inbox = fresh(store);
    // The pin and the tag were stored at 200 characters, and the owner lowered the limit to 64: the pin names the value
    // the page now shows, cut to the same length, so its group still holds the card.
    inbox.setSettings({ maxTagChars: 200, pins: [['topic', long]] });
    inbox.setSettings({ maxTagChars: 64 });
    const state = inbox.summaryState() as unknown as InboxState;
    const queue = buildQueue(state, 'none', [['topic', long]]);
    assert.deepEqual(queue.pinned.map((p) => [p.title, p.items.map((c) => c.id)]), [[`topic: ${long.slice(0, 64)}`, ['a']]]);
  });

  it('cuts a tag at the length the inbox cuts it, emoji included, and pins that value', () => {
    const inbox = fresh();
    const emoji = '🙂'.repeat(40);
    inbox.setSettings({ maxTagChars: 200 });
    inbox.postCard(agent, { id: 'e1', agent: 's1', title: 'q', tags: { mood: emoji } });
    inbox.setSettings({ maxTagChars: 64 });
    const state = inbox.summaryState() as unknown as InboxState;
    const summary = state.cards.find((c) => c.id === 'e1')?.tags?.['mood'];
    assert.equal(summary, emoji.slice(0, 64), 'the inbox cuts at the units its own tag text counts');
    // The page reads the same length, so the pin it draws is the value the summary carries.
    const queue = buildQueue(state, 'none', [['mood', emoji]]);
    assert.deepEqual(queue.pinned.map((q) => q.title), [`mood: ${summary}`]);
  });

  it('keeps a default tag stored past a lowered limit on the cards that inherit it, shown cut', () => {
    const inbox = fresh();
    inbox.setSettings({ maxTagChars: 200 });
    inbox.setDefaultTags(agent, { agent: 's1', tags: { note: 'n'.repeat(80) } });
    inbox.setSettings({ maxTagChars: 64 });
    // The default was held when it was written, so a card that inherits it now posts, and the value shows cut.
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    assert.equal(inbox.getCard('c1').tags?.['note'], 'n'.repeat(80), 'the card keeps the default whole');
    assert.equal(shown(inbox, 'c1')?.['note'], 'n'.repeat(64), 'and every read shows it cut');
  });

  it('keeps every tag of a card on a patch after the limit went down, and refuses a repost that sends them again', () => {
    const inbox = fresh();
    const tags = { topic: 't'.repeat(64), ['k'.repeat(64)]: 'v' };
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', text: 'one', tags });
    inbox.setSettings({ maxTagChars: 16 });
    assert.deepEqual(inbox.patchCard(agent, 'c1', [{ old: 'one', new: 'two' }]).tags, tags);
    assert.deepEqual(inbox.getCard('c1').tags, tags, 'the card stores them whole');
    assert.equal(refusal(() => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', tags })), "tag topic is 64 characters, past this inbox's maxTagChars setting of 16");
  });
});

describe('the record of who set a tag', () => {
  it('stays on a repost for the keys the card still carries, a default among them, and goes with the rest', () => {
    const inbox = fresh();
    inbox.setDefaultTags(agent, { agent: 's1', tags: { repo: 'acme/api' } });
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    inbox.tagCard(agent, 'c1', { repo: 'acme/web', topic: 'billing', area: 'queue' });
    const reposted = inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', tags: { topic: 'ops' } });
    assert.deepEqual(reposted.tags, { repo: 'acme/api', topic: 'ops' });
    assert.deepEqual(reposted.tagFrom, { repo: 'agent', topic: 'agent' });
    inbox.setDefaultTags(agent, { agent: 's1', clear: true });
    assert.equal(inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' }).tagFrom, undefined);
  });
});

describe('the tag rules a post is held to', () => {
  it('leave out the inbox\'s own cards, which keep the tags they send', () => {
    const inbox = fresh();
    inbox.setSettings({ maxTagChars: 16 });
    const tags = { topic: 'x'.repeat(17), priority: 'P4' };
    for (const kind of ['system', 'ask'] as const) assert.deepEqual(inbox.postCard({ token: '', role: 'owner' }, { id: kind, agent: 'system', kind, title: 'q', deliver: 'none', tags }).tags, tags, kind);
  });

  it('refuse tags that are not an object, and read null as none of the card\'s own', () => {
    const inbox = fresh();
    inbox.setDefaultTags(agent, { agent: 's1', tags: { repo: 'acme/api' } });
    const post = (tags: unknown) => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', tags: tags as Record<string, string> });
    for (const tags of ['topic', ['topic'], 7]) assert.equal(refusal(() => post(tags)), 'tags must be an object of tag keys and values', JSON.stringify(tags));
    assert.deepEqual(post(null).tags, { repo: 'acme/api' });
  });

  it('name the level a repost asks for, not the one the card had', () => {
    const inbox = fresh();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', priority: 'later' });
    assert.match(refusal(() => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', priority: 'now', tags: { priority: 'P4' } })), /priority=now on this card$/);
  });
});

describe('a post with a tag fault and another one', () => {
  const LONG = { topic: 'x'.repeat(65) };
  const post = (inbox: Inbox, card: Record<string, unknown>) => (): unknown => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', tags: LONG, ...card });

  it('is refused for its widget, its attachment or its body first', () => {
    const inbox = new Inbox(new MemoryStorage(), () => 1_000, new MemoryBlobs(), { checkBody: () => ['root: no such component'] });
    assert.throws(post(inbox, { body: 'x = widget nope {}' }), /unknown widget nope/);
    assert.throws(post(inbox, { attachments: [{ src: 'ftp://example.com/a.png' }] }), /attachment .*src must be an https URL/);
    assert.throws(post(inbox, { body: 'root = Nope()' }), /no such component/);
  });

  it('is refused for its tag before the count of its tags, a bad diagram or its size', () => {
    const inbox = fresh();
    const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v']));
    assert.match(refusal(post(inbox, { tags: { ...eleven, ...LONG } })), /^tag topic is 65 characters/);
    assert.match(refusal(post(inbox, { text: 'y'.repeat(2_000_000) })), /^tag topic is 65 characters/);
    assert.match(refusal(post(inbox, { text: '```mermaid\nnope\n```' })), /^tag topic is 65 characters/);
    assert.match(refusal(post(inbox, { tags: eleven, text: 'y'.repeat(2_000_000) })), /^a card takes at most 10 tags/);
  });

  it('is refused for the first faulty tag, and for its key before its value', () => {
    const inbox = fresh();
    assert.match(refusal(post(inbox, { tags: { ...LONG, priority: 'P4' } })), /^tag topic is/);
    assert.match(refusal(post(inbox, { tags: { priority: 'P4', ...LONG } })), /^the priority tag belongs to the inbox/);
    assert.match(refusal(post(inbox, { tags: { ['k'.repeat(65)]: 'x'.repeat(65) } })), /^tag key k{20}… is 65 characters/);
  });
});
