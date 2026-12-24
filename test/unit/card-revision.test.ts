// What a revision does to each field of the card it revises, and which refusal a post with two faults hears.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, InboxError, SYSTEM_AGENT, type Caller } from '../../src/core/inbox.ts';
import type { OtpKeyStore } from '../../src/core/otp.ts';
import { GRANT_MAX_MS } from '../../src/core/secret-sources.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { TypingClient } from '../../src/core/typing.ts';
import { MAX_AGENT_CHARS, MAX_FROM_CHARS, MAX_PULL_REQUESTS, MAX_TITLE_CHARS, type Card, type NewCard } from '../../src/core/types.ts';
import { agent, answered } from './fixture.ts';

const NOW = 1_000;
/** The inbox's own caller, whose cards no triage hook screens, so the stored card is the one the revision made. */
const self: Caller = { token: '', role: 'owner' };

/** A stored card with a value in every field, whether or not one card could hold them all. */
const FULL: { [K in keyof Required<Card>]: Card[K] } = {
  id: 'c1', agent: 's1', token: 'ta', kind: 'ask', title: 'Old title', text: 'Old text', recommendation: 'Old recommendation',
  body: 'root = Card([t])\nt = TextContent("Old")', html: '<p>Old</p>', screen: 'Old screen',
  options: [{ id: 'yes', label: 'Yes' }], multiple: true, questions: [{ question: 'Which one?' }], approvals: [{ pane: 'w1:p1', text: 'go' }],
  dialog: true, asked: true, secret: { name: 'KEY', publicKey: { kty: 'RSA' } }, secrets: ['a'], privileged: ['b'], otp: ['c'], otpHolder: 'inbox', secretMaxAge: 5_000,
  images: [{ id: 'i', name: 'i.png', type: 'image/png' }], attachments: [{ id: 'f', name: 'f.png', type: 'image/png' }],
  template: { name: 't', version: 1 }, widgets: [{ name: 'w', version: 1 }], responses: [{ widget: 'w', version: 1, template: 'x', values: {} }],
  bodyFallback: { body: 'x', faults: [] }, localFiles: true, priority: 'now', status: 'waiting on CI', statusAt: 500, expiresAt: 9_000, rating: 4,
  triage: { state: 'passed', at: 1 }, pushback: [{ id: 'p', kind: 'advice', by: 'x', reason: 'r', at: 1, version: 1 }],
  history: [{ version: 1, title: 'Older title', at: 1 }], broadcast: { text: 'b' }, requireCard: { mode: 'off', reminders: 0 }, subscription: 'sub', proposedBy: 's9',
  origin: { harness: 'pi' }, series: 'report', from: 'the agent', tags: { k: 'v' }, tagFrom: { k: 'tool' }, pullRequests: { owner: 'o', repo: 'r', number: 1 },
  follows: 'c0', followedBy: 'c2', deliver: 'none', version: 3, createdAt: 100, updatedAt: 200, archivedAt: 300, pushed: true,
  closed: { kind: 'resolved', outcome: 'done', at: 250 }, replies: [{ text: 'x', at: 1, seenAt: null }],
  reassignedFrom: [{ from: 's8', to: 's0', at: 40, why: 's8 retired' }, { from: 's0', to: 's1', at: 50, why: 's0 retired' }], returnNotices: [{ at: 60, reason: 'r', readAt: 65 }, { at: 70, reason: 'again' }],
};

const OLD_VERSION = { version: 3, title: 'Old title', text: 'Old text', recommendation: 'Old recommendation', body: FULL.body, html: FULL.html, options: FULL.options, multiple: true, questions: FULL.questions, approvals: FULL.approvals, at: 200 };

type Rule = 'kept' | 'cleared' | { now: unknown };
const both = (rule: Rule): { repost: Rule; patch: Rule } => ({ repost: rule, patch: rule });
/** The agent sends this field with each post, so a post that leaves it out clears it, and a patch sends the stored value. */
const sent = { repost: 'cleared', patch: 'kept' } as const;

/** One row for each field of a card: what a repost that names only the title does to it, and what a patch of the text
 * does. The type refuses a field of Card with no row. */
const RULES: Record<keyof Card, { repost: Rule; patch: Rule }> = {
  id: both('kept'), agent: both('kept'), token: both('kept'),
  title: { repost: { now: 'New title' }, patch: 'kept' }, text: { repost: 'cleared', patch: { now: 'New text' } },
  recommendation: sent, body: sent, html: sent, screen: sent, options: sent, multiple: sent, questions: sent, approvals: sent, dialog: sent, asked: sent,
  expiresAt: sent, rating: sent, origin: sent, from: sent, tags: sent, tagFrom: sent, pullRequests: sent,
  // A post without one of these gets the default, so 'ask' is what this card has either way.
  kind: both('kept'), priority: { repost: { now: 'soon' }, patch: 'kept' }, deliver: { repost: { now: 'stream' }, patch: 'kept' },
  // The card keeps these through a post that leaves them out.
  attachments: both('kept'), template: both('kept'), widgets: both('kept'), responses: both('kept'), status: both('kept'), secretMaxAge: both('kept'), series: both('kept'), follows: both('kept'),
  // The inbox writes these, and a revision never changes them.
  followedBy: both('kept'), triage: both('kept'), pushback: both('kept'), broadcast: both('kept'), pushed: both('kept'), createdAt: both('kept'), closed: both('kept'), replies: both('kept'),
  reassignedFrom: both('kept'), returnNotices: both('kept'),
  version: both({ now: 4 }), updatedAt: both({ now: NOW }), history: both({ now: [...FULL.history!, OLD_VERSION] }),
  // The body names these fields, and this one names none.
  secrets: both('cleared'), privileged: both('cleared'), otp: both('cleared'), otpHolder: both('cleared'),
  // Only a card of kind `secret` keeps its request.
  secret: both('cleared'),
  // No revision carries these over.
  images: both('cleared'), bodyFallback: both('cleared'), localFiles: both('cleared'), statusAt: both('cleared'), requireCard: both('cleared'), subscription: both('cleared'),
  proposedBy: both('cleared'), archivedAt: both('cleared'),
};

/** A machine that types approvals for any card, as a card with an approval needs. */
const typing: TypingClient = { serves: () => true, type: () => Promise.reject(new Error('nothing is typed here')), recall: () => undefined };

/** An inbox that holds FULL with `over` laid on it, and the card it stores after `act`. */
function revised(over: Partial<Card>, act: (inbox: Inbox) => unknown): Card {
  const store = new MemoryStorage();
  const inbox = new Inbox(store, () => NOW, new MemoryBlobs(), { typing });
  store.put<Card>('cards', 'c1', { ...FULL, ...over } as Card);
  act(inbox);
  return store.get<Card>('cards', 'c1')!;
}
const repost = (input: Partial<NewCard> = {}, caller = self) => (inbox: Inbox): Card => inbox.postCard(caller, { id: 'c1', agent: 's1', title: 'New title', ...input });
const patch = (inbox: Inbox): Card => inbox.patchCard(self, 'c1', [{ old: 'Old text', new: 'New text' }], 'text');

describe('each field of a card, once a revision leaves it out', () => {
  for (const [way, act] of [['repost', repost()], ['patch', patch]] as const) {
    it(`is what the table says after a ${way}`, () => {
      const got = revised({}, act);
      const want = Object.fromEntries(Object.entries(RULES).map(([field, rules]) => {
        const rule = rules[way];
        return [field, rule === 'kept' ? FULL[field as keyof Card] : rule === 'cleared' ? undefined : rule.now];
      }));
      assert.deepEqual({ ...Object.fromEntries(Object.keys(RULES).map((k) => [k, undefined])), ...got }, want);
    });
  }
});

describe('a rule a revision follows for one field', () => {
  const one = (field: keyof Card, over: Partial<Card>, input: Partial<NewCard>): unknown => revised(over, repost(input))[field];

  it('reopens a card triage sent back, and keeps any other close', () => {
    const returned = { closed: { kind: 'returned', outcome: 'r', at: 250 } } as const;
    assert.equal(revised(returned, repost()).closed, undefined);
    assert.equal(revised(returned, patch).closed, undefined);
    assert.deepEqual(revised({ closed: { kind: 'dismissed', outcome: '', at: 250 } }, repost()).closed, { kind: 'dismissed', outcome: '', at: 250 });
  });

  it('keeps the request of a secret card for a revision of that kind, and drops it with the kind', () => {
    const secretCard = { kind: 'secret', approvals: undefined } as const;
    assert.deepEqual(revised(secretCard, patch).secret, FULL.secret);
    assert.deepEqual(revised(secretCard, repost({ kind: 'secret' })).secret, FULL.secret);
    assert.deepEqual([revised(secretCard, repost()).kind, revised(secretCard, repost()).secret], ['ask', undefined]);
  });

  it('takes what the post states over what the card has', () => {
    assert.equal(one('status', {}, { status: 'ready' }), 'ready');
    assert.equal(one('status', {}, { status: '' }), '');
    assert.equal(one('series', {}, { series: 'digest' }), 'digest');
    assert.equal(one('follows', {}, { follows: 'c9' }), 'c9');
    assert.equal(one('follows', {}, { follows: '' }), '');
    assert.equal(one('deliver', {}, { deliver: 'none' }), 'none');
  });

  it('holds a max age to 24 hours', () => {
    assert.equal(one('secretMaxAge', {}, { secretMaxAge: GRANT_MAX_MS - 1 }), GRANT_MAX_MS - 1);
    assert.equal(one('secretMaxAge', {}, { secretMaxAge: GRANT_MAX_MS + 1 }), GRANT_MAX_MS);
  });

  it('marks a dialog and an answered ask for true alone', () => {
    for (const field of ['dialog', 'asked'] as const) {
      assert.equal(one(field, {}, { [field]: true }), true);
      assert.equal(one(field, {}, { [field]: 'yes' as unknown as boolean }), undefined);
      assert.equal(one(field, {}, { [field]: false }), undefined);
    }
  });

  it('trims and cuts the name an agent gives itself, and stores no blank one', () => {
    assert.equal(one('from', {}, { from: `  ${'x'.repeat(MAX_FROM_CHARS + 5)}` }), 'x'.repeat(MAX_FROM_CHARS));
    assert.equal(one('from', {}, { from: '  ' }), undefined);
    assert.equal(one('from', {}, { from: null as unknown as string }), undefined);
  });

  it('keeps the known fields of an origin, each cut, and the short name of its host', () => {
    assert.deepEqual(one('origin', {}, { origin: { harness: 'pi', host: 'mini.local', cwd: 'd'.repeat(300), session: '', extra: 1 } as unknown as NewCard['origin'] }), { harness: 'pi', host: 'mini', cwd: 'd'.repeat(200) });
    assert.equal(one('origin', {}, { origin: { extra: 1 } as unknown as NewCard['origin'] }), undefined);
  });

  it('gives an option an id, but on a card with an answer or a draft gives back only the ids it had', () => {
    const options = [{ label: 'Yes' }, { label: 'No' }, { id: 'l2', label: 'Later' }, { id: '', label: 'Été' }];
    const stored = { options: [{ id: 'y1', label: 'Yes' }, { id: 'l1', label: 'Later' }] };
    const kept = [{ id: 'y1', label: 'Yes' }, { label: 'No' }, { id: 'l2', label: 'Later' }, { id: '', label: 'Été' }];
    assert.deepEqual(one('options', stored, { options }), [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }, { id: 'l2', label: 'Later' }, { id: 'été', label: 'Été' }]);
    assert.deepEqual(one('options', { ...stored, closed: { kind: 'dismissed', outcome: '', at: 250, draft: { values: {}, comment: '', at: 250 } } }, { options }), kept);
    const store = new MemoryStorage();
    store.put('cards', 'c1', { ...FULL, ...stored });
    store.put('answers', 'c1', answered());
    assert.deepEqual(new Inbox(store, () => NOW, new MemoryBlobs()).postCard(self, { id: 'c1', agent: 's1', title: 'q', options }).options, kept);
  });

  it('marks a card the person had, and no card triage still screens, holds or sent back', () => {
    // The hook takes an agent's card before the inbox marks it as shown, so the mark here is the revision's own.
    const pushed = (over: Partial<Card>): unknown => {
      let seen: Card | undefined;
      revised({ pushed: undefined, approvals: undefined, ...over }, (inbox) => {
        inbox.connectExtension({ token: 'tx', role: 'extension' }, { name: 'x', hooks: ['card.created'] }, () => {});
        seen = inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'New title' });
      });
      return seen!.pushed;
    };
    assert.equal(pushed({}), true);
    assert.equal(pushed({ triage: undefined }), true);
    for (const state of ['pending', 'held', 'returned'] as const) assert.equal(pushed({ triage: { state, at: 1 } }), undefined, state);
    assert.equal(pushed({ closed: { kind: 'returned', outcome: 'r', at: 250 } }), undefined);
    assert.equal(pushed({ pushed: true, triage: { state: 'held', at: 1 } }), true);
  });
});

describe('a card posted for the first time', () => {
  it('has no key for a record it has never had, and its fields in the order the inbox stores them', () => {
    const store = new MemoryStorage();
    const card = new Inbox(store, () => NOW, new MemoryBlobs()).postCard(self, { id: 'c1', agent: ' s1 ', title: ' q ' });
    for (const key of ['series', 'reassignedFrom', 'returnNotices']) assert.equal(key in card, false, key);
    assert.equal('returnNotices' in revised({ returnNotices: [] }, repost()), false);
    assert.equal(JSON.stringify(store.get('cards', 'c1')), JSON.stringify({ id: 'c1', agent: 's1', token: '', kind: 'ask', title: 'q', priority: 'soon', pushed: true, deliver: 'stream', version: 1, createdAt: NOW, updatedAt: NOW, replies: [] }));
  });
});

describe('the card the inbox makes of a post', () => {
  it('has every field in one order, the empty ones too', () => {
    const card = new Inbox(new MemoryStorage(), () => NOW, new MemoryBlobs()).postCard(self, { id: 'c1', agent: 's1', title: 'q' });
    assert.deepEqual(Object.keys(card), ['id', 'agent', 'token', 'kind', 'title', 'text', 'recommendation', 'body', 'options', 'multiple', 'questions', 'approvals', 'dialog', 'screen', 'secret',
      'secrets', 'privileged', 'otp', 'otpHolder', 'html', 'attachments', 'template', 'widgets', 'responses', 'priority', 'asked', 'status', 'expiresAt', 'rating', 'secretMaxAge', 'triage', 'pushback',
      'history', 'broadcast', 'pushed', 'origin', 'from', 'tags', 'tagFrom', 'pullRequests', 'follows', 'followedBy', 'deliver', 'version', 'createdAt', 'updatedAt', 'closed', 'replies']);
  });

  it('names who holds the one-time code keys only when its body asks for a code', () => {
    const otpKeys = { holder: 'this inbox' } as unknown as OtpKeyStore;
    assert.equal(new Inbox(new MemoryStorage(), () => NOW, new MemoryBlobs(), { otpKeys }).postCard(self, { id: 'c1', agent: 's1', title: 'q' }).otpHolder, undefined);
  });
});

describe('a field a post gets wrong, whatever the inbox holds', () => {
  const post = (input: Record<string, unknown>): Card => new Inbox(new MemoryStorage(), () => NOW, new MemoryBlobs()).postCard(agent, { agent: 's1', title: 'q', ...input });
  const pull = { owner: 'o', repo: 'r', number: 1 };

  it('is refused just past each limit, and taken at it', () => {
    for (const rating of [1, 5]) assert.equal(post({ rating }).rating, rating);
    for (const rating of [0, 6, 2.5]) assert.throws(() => post({ rating }), /rating must be 1 to 5/);
    assert.equal(post({ secretMaxAge: 1 }).secretMaxAge, 1);
    for (const secretMaxAge of [0, 1.5]) assert.throws(() => post({ secretMaxAge }), /secretMaxAge must be a whole number/);
    assert.deepEqual(post({ pullRequests: Array(MAX_PULL_REQUESTS).fill(pull) }).pullRequests, Array(MAX_PULL_REQUESTS).fill(pull));
    assert.throws(() => post({ pullRequests: Array(MAX_PULL_REQUESTS + 1).fill(pull) }), /pullRequests takes at most 20/);
  });

  it('is refused when a part of it has the wrong shape', () => {
    assert.throws(() => post({ pullRequests: { ...pull, title: 't' } }), /takes only owner, repo and number, and names title/);
    assert.throws(() => post({ questions: [{ question: 'Q?', text: 7 }] }), /question 1: text must be a string/);
  });

  it('counts an option as recommended for true alone, and passes over one that is no object', () => {
    const options = [{ label: 'a', recommended: true }, { label: 'b', recommended: 'yes' }, null];
    assert.equal(post({ options }).options?.length, 3);
  });
});

describe('a post with two faults', () => {
  const other: Caller = { token: 'tb', role: 'agent' };
  const long = (n: number): string => 'x'.repeat(n + 1);
  const twoPicks = [{ label: 'a', recommended: true }, { label: 'b', recommended: true }];
  /** The faults in the order the inbox names them. `full` caps the inbox at the one card it holds. */
  const FAULTS: { input: Record<string, unknown>; caller?: Caller; full?: true; hears: RegExp }[] = [
    { input: { title: ' ' }, hears: /^title is required/ },
    { input: { agent: ' ' }, hears: /^agent is required/ },
    { input: { agent: long(MAX_AGENT_CHARS) }, hears: /^agent must be at most/ },
    { input: { title: long(MAX_TITLE_CHARS) }, hears: /^title must be at most/ },
    { input: { agent: SYSTEM_AGENT }, hears: /^the system agent is reserved/ },
    { input: { id: 'new' }, full: true, hears: /^the inbox shows 1 cards/ },
    { input: { priority: 'never' }, hears: /^priority must be one of/ },
    { input: { rating: 6 }, hears: /^rating must be 1 to 5/ },
    { input: { secretMaxAge: 0 }, hears: /^secretMaxAge must be/ },
    { input: { options: twoPicks }, hears: /^a card without multiple/ },
    { input: { questions: 'none' }, hears: /^questions must be a list/ },
    { input: { text: 'k = widget secret {"name": "A"}' }, hears: /widget/ },
    { input: { pullRequests: [] }, hears: /^pullRequests must name/ },
    { input: { id: 'not an id' }, hears: /^id must be/ },
    { input: { kind: 'system' }, hears: /^a system card from a client/ },
    { input: { kind: 'secret' }, hears: /^the secret card kind was removed/ },
    { input: {}, caller: other, hears: /^another client owns this card/ },
    { input: { agent: 's2' }, hears: /^card c1 belongs to s1 now/ },
    { input: { template: { name: 'none' } }, hears: /template/ },
    { input: { attachments: 'none' }, hears: /^a card takes at most/ },
    { input: { tags: { priority: 'P1' } }, hears: /priority/ },
    { input: { series: 'not a series' }, hears: /^series must be/ },
  ];
  const hears = (...faults: typeof FAULTS): string => {
    const store = new MemoryStorage();
    store.put('cards', 'c1', { ...FULL, approvals: undefined, archivedAt: undefined });
    const inbox = new Inbox(store, () => NOW, new MemoryBlobs(), faults.some((f) => f.full) ? { shownCardLimit: 1 } : {});
    const input = Object.assign({ id: 'c1', agent: 's1', title: 'q' }, ...faults.map((f) => f.input)) as NewCard;
    try { inbox.postCard(faults.find((f) => f.caller)?.caller ?? agent, input); } catch (e) { return (e as InboxError).message; }
    return 'nothing';
  };

  it('hears of the one the inbox checks first, whichever two they are', () => {
    for (const [i, first] of FAULTS.entries()) {
      assert.match(hears(first), first.hears);
      for (const second of FAULTS.slice(i + 1)) {
        // Two values of one field make one fault. A system card may quote a widget line, so with that kind it is no fault.
        if (Object.keys(second.input).some((k) => k in first.input) || (first.input['text'] && second.input['kind'] === 'system')) continue;
        assert.match(hears(first, second), first.hears, `${first.hears} before ${second.hears}`);
      }
    }
  });

  it('hears that the person answered before it hears who holds the card, and after what is wrong with its id', async () => {
    const store = new MemoryStorage();
    store.put('cards', 'c1', { ...FULL, approvals: undefined, archivedAt: undefined });
    store.put('answers', 'c1', answered());
    const inbox = new Inbox(store, () => NOW, new MemoryBlobs());
    const post = (input: Partial<NewCard>, caller = agent): Promise<Card> => inbox.postCardWithFiles(caller, { id: 'c1', agent: 's1', title: 'q', ...input });
    await assert.rejects(post({}, other), { status: 409, message: /already has the person's answer/ });
    await assert.rejects(post({ agent: 's2' }), { status: 409, message: /already has the person's answer/ });
    await assert.rejects(post({ kind: 'secret' }), { status: 409, message: /already has the person's answer/ });
    await assert.rejects(post({ kind: 'system' }), { status: 400, message: /^a system card from a client/ });
    await assert.rejects(post({ pullRequests: [] }), { status: 400, message: /^pullRequests must name/ });
  });
});
