// A card's attachments as a post, a repost and a patch leave them: which file a `ref` may name, which fault a post with
// two of them hears about, and what a refused post leaves in the file store.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { namedAttachments, plannedAttachments, typeFromName } from '../../src/core/attachments.ts';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { MIN_FILE_CHARGE } from '../../src/core/uploads.ts';
import type { NewAttachment, NewCard } from '../../src/core/types.ts';
import { agent, httpInbox } from './fixture.ts';

const other: Caller = { token: 'tb', role: 'agent' };
const text = (words: string, name?: string): NewAttachment => ({ src: `data:text/plain;base64,${Buffer.from(words).toString('base64')}`, ...(name ? { name } : {}) });
const NOT_ITS_FILE = 'attachment 1: ref must name a file this card already has';
const NOT_AN_ID = 'id must be 1 to 80 letters, digits, dots, colons, dashes or underscores';

/** An inbox with the keys its file store holds, and a post of card c1 through the route's path. */
function setup(probeFetch?: typeof fetch) {
  const blobs = new MemoryBlobs();
  const keys = new Set<string>();
  const put = blobs.put.bind(blobs);
  const remove = blobs.delete.bind(blobs);
  let puts = 0;
  blobs.put = async (key, bytes, type) => { puts++; keys.add(key); return put(key, bytes, type); };
  blobs.delete = async (key) => { keys.delete(key); return remove(key); };
  const inbox = new Inbox(new MemoryStorage(), () => 1_000, blobs, probeFetch ? { probeFetch } : {});
  const post = (attachments: unknown, card: Partial<NewCard> = {}, caller = agent) =>
    inbox.postCardWithFiles(caller, { id: 'c1', agent: 's1', title: 'q', attachments: attachments as NewAttachment[], ...card });
  return { inbox, keys, post, puts: () => puts };
}

const refused = (status: number, message: string) => (e: unknown): boolean => {
  assert.ok(e instanceof InboxError, String(e));
  assert.deepEqual([e.status, e.message], [status, message]);
  return true;
};

describe('the file a ref names', () => {
  it('is one the card has now, so a file it had two versions ago is refused', async () => {
    const { inbox, keys, post } = setup();
    const ref = (await post([text('one', 'one.txt')])).attachments![0]!;
    await post([text('two', 'two.txt')]);
    const third = await post([text('three', 'three.txt')]);
    assert.throws(() => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [{ src: '', ref }] }), refused(400, NOT_ITS_FILE));
    await assert.rejects(post([{ src: '', ref }]), refused(400, NOT_ITS_FILE));
    assert.deepEqual([...keys], [third.attachments![0]!.id], 'each revision deleted the file it replaced');
  });

  it('comes back as the card stores it, whatever else the ref says', async () => {
    const { inbox, post } = setup();
    await post([text('one', 'one.txt')]);
    const stored = inbox.getCard('c1').attachments!;
    const again = await post([{ src: 'https://example.com/a.png', name: 'x.png', alt: 'x', ref: { id: stored[0]!.id!, name: 'evil.html', type: 'text/html' } }]);
    assert.deepEqual(again.attachments, stored);
  });

  it('needs an id: a ref without one names no attachment the card gives by address', async () => {
    const { inbox, post } = setup();
    await post([{ src: 'https://example.com/a.png' }]);
    for (const ref of [{ name: 'a.png', type: 'image/png' }, { id: '', name: 'a.png', type: 'image/png' }]) {
      assert.throws(() => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [{ src: '', ref }] }), refused(400, NOT_ITS_FILE));
    }
  });
});

describe('the attachments of a revision', () => {
  it('are the card\'s own when the post names none, and a patch keeps them too', async () => {
    const { inbox, keys, post } = setup();
    await post([text('one', 'one.txt')], { text: 'old' });
    const first = inbox.getCard('c1');
    assert.deepEqual((await post(undefined, { text: 'old' })).attachments, first.attachments);
    assert.deepEqual(inbox.patchCard(agent, 'c1', [{ old: 'old', new: 'new' }]).attachments, first.attachments);
    assert.equal(keys.size, 1);
  });

  it('may come from the owner, on a card another client posted', async () => {
    const { inbox, post } = setup();
    await post([{ src: 'https://example.com/a.png' }]);
    const owner: Caller = { token: 'o', role: 'owner' };
    assert.equal((await post([{ src: 'https://example.com/b.png' }], {}, owner)).attachments?.[0]?.name, 'b.png');
    assert.equal(inbox.postCard(owner, { id: 'c1', agent: 's1', title: 'q', attachments: [{ src: 'https://example.com/c.png' }] }).attachments?.[0]?.name, 'c.png');
  });

  it('are gone after an empty list', async () => {
    const { inbox, post } = setup();
    await post([text('one', 'one.txt')]);
    assert.equal((await post([])).attachments, undefined);
    assert.equal(inbox.getCard('c1').attachments, undefined);
  });
});

describe('a preview of a ref the post refuses', () => {
  it('answers 400 in the words of the post, and names the attachment', async () => {
    const { call, agentA } = await httpInbox();
    for (const ref of [{}, { id: 'nope' }, { id: 'nope', name: 7 }, 'x', { name: 'a.png' }]) {
      const card = { id: 'c1', agent: 's1', title: 'q', attachments: [{ src: 'https://example.com/a.png' }, { ref }] };
      for (const [path, body] of [['/v1/preview', { card }], ['/v1/cards', card]] as const) {
        const res = await call('POST', path, { token: agentA, body });
        assert.equal(res.status, 400, `${path} ${JSON.stringify(ref)}`);
        assert.equal(((await res.json()) as { error: string }).error, 'attachment 2: ref must name a file this card already has', path);
      }
    }
  });

  it('passes over the ref of a data: entry, as the post does', async () => {
    const { call, agentA } = await httpInbox();
    const card = { id: 'c1', agent: 's1', title: 'q', attachments: [{ ...text('one', 'one.txt'), ref: { id: 'gone', name: 'n.png', type: 'image/png' } }] };
    const res = await call('POST', '/v1/preview', { token: agentA, body: { card } });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { attachments: unknown }).attachments, [{ name: 'one.txt', type: 'text/plain' }]);
    assert.equal((await call('POST', '/v1/cards', { token: agentA, body: card })).status, 201);
  });

  it('shows a ref to a file the card has as the card stores it', async () => {
    const { call, post, agentA } = await httpInbox();
    const posted = await post(agentA, { id: 'c1', title: 'q', attachments: [text('one', 'one.txt')] });
    const card = { id: 'c1', agent: 's1', title: 'q', attachments: [{ ref: { id: posted.attachments![0]!.id, name: 'other.png' } }] };
    const res = await call('POST', '/v1/preview', { token: agentA, body: { card } });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { attachments: unknown }).attachments, [{ name: 'one.txt', type: 'text/plain' }]);
  });
});

describe('the attachments a card would store, read before it is sent', () => {
  it('have the name and the type the inbox would give them, and leave out what it would refuse', () => {
    const ref = { id: 'c1.0.aa', name: 'kept.pdf', type: 'application/pdf' };
    const planned = plannedAttachments([
      { src: '', ref },
      text('one'),
      text('two', 'a/b.md'),
      { src: 'https://example.com/plan.md' },
      { src: 'https://example.com/asset', type: 'image/PNG' },
      { src: 'https://' },
      null as unknown as NewAttachment,
    ], [ref]);
    assert.deepEqual(planned, [
      ref,
      { name: 'attachment-2', type: 'text/plain' },
      { name: 'a_b.md', type: 'text/plain' },
      { name: 'plan.md', type: 'text/markdown' },
      { name: 'asset', type: 'image/png' },
    ]);
    assert.deepEqual(plannedAttachments([{ src: 'data:TEXT/HTML;base64,eA==', name: 'x' }]), [{ name: 'x', type: 'text/html' }]);
  });

  it('take a type from each extension the inbox knows', () => {
    const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf', md: 'text/markdown', markdown: 'text/markdown',
      txt: 'text/plain', log: 'text/plain', csv: 'text/csv', json: 'application/json', html: 'text/html', htm: 'text/html' };
    for (const [extension, type] of Object.entries(types)) assert.equal(namedAttachments([{ name: `a.${extension}` }])[0]?.type, type, extension);
  });

  it('take the type of their name when the stored type says nothing', () => {
    assert.deepEqual(namedAttachments([{ name: 'a.PNG', type: 'application/octet-stream' }, { name: 'b.png', type: 'text/plain' }, { name: 'c.zip' }]),
      [{ name: 'a.PNG', type: 'image/png' }, { name: 'b.png', type: 'text/plain' }, { name: 'c.zip', type: 'application/octet-stream' }]);
  });
});

describe('the stored files of a card whose attachments are replaced', () => {
  const two = [text('one', 'one.txt'), text('two', 'two.txt')];
  const ids = (card: { attachments?: { id?: string }[] }): string[] => (card.attachments ?? []).flatMap((f) => f.id ?? []);
  const address = { src: 'https://example.com/a.png' };

  it('are deleted by an empty list', async () => {
    const { keys, post } = setup();
    await post(two);
    await post([]);
    assert.deepEqual([...keys], []);
  });

  it('are deleted by a list of addresses alone', async () => {
    const { keys, post } = setup();
    await post(two);
    await post([address]);
    assert.deepEqual([...keys], []);
  });

  it('are deleted when the new list leaves them out, and kept when a ref in it names them', async () => {
    const { inbox, keys, post } = setup();
    const [one, last] = (await post(two)).attachments!;
    await post([address, { src: '', ref: last }]);
    assert.deepEqual([...keys], [last!.id], `${one!.id} should be gone`);
    assert.deepEqual(ids(inbox.getCard('c1')), [last!.id]);
  });

  it('are deleted by a list with a new file in it, but for the ones a ref names', async () => {
    const { inbox, keys, post } = setup();
    const kept = (await post(two)).attachments![0]!;
    await post([{ src: '', ref: kept }, text('three')]);
    assert.equal(keys.size, 2);
    assert.deepEqual([...keys].sort(), ids(inbox.getCard('c1')).sort());
    assert.ok(keys.has(kept.id!));
  });

  it('stay when the post names no attachments, and when a patch edits the card', async () => {
    const { inbox, keys, post } = setup();
    const before = ids(await post(two, { text: 'old' }));
    await post(undefined, { text: 'old' });
    inbox.patchCard(agent, 'c1', [{ old: 'old', new: 'new' }]);
    await inbox.patchCardChecked(agent, 'c1', [{ old: 'new', new: 'newer' }]);
    assert.deepEqual([...keys], before);
  });

  it('stay when the inbox refuses the post', async () => {
    const { inbox, keys, post } = setup();
    const before = ids(await post(two));
    await assert.rejects(post([], { tags: { topic: 'x'.repeat(65) } }), InboxError);
    await assert.rejects(post([], { title: ' ' }), /title/);
    await assert.rejects(post([address], {}, other), /another client owns this card/);
    await inbox.answer('c1', {});
    await assert.rejects(post([]), (e: unknown) => e instanceof InboxError && e.status === 409);
    assert.deepEqual([...keys], before);
  });

  it('are deleted when another post adds them while a list of addresses waits for a type', async () => {
    let answer = (_: Response): void => {};
    let asked = (): void => {};
    const waiting = new Promise<void>((resolve) => { asked = resolve; });
    const { inbox, keys, post } = setup(() => { asked(); return new Promise<Response>((resolve) => { answer = resolve; }); });
    await post(two);
    const slow = post([{ src: 'https://example.com/asset' }]);
    await waiting;
    await post([text('three')]);
    assert.equal(keys.size, 1);
    answer(new Response(null, { headers: { 'content-type': 'image/png' } }));
    await slow;
    assert.deepEqual(inbox.getCard('c1').attachments?.map((f) => [f.url, f.type]), [['https://example.com/asset', 'image/png']]);
    assert.deepEqual([...keys], []);
  });

  it('are the ones the card lists after posts that land at the same time', async () => {
    const { inbox, keys, post } = setup();
    const [one, last] = (await post(two)).attachments!;
    const lists = [[{ src: '', ref: one }], [{ src: '', ref: one }, text('new')], [{ src: '', ref: one }, address], [{ src: '', ref: one }, { src: '', ref: last }], [text('newer'), { src: '', ref: one }]];
    for (let turn = 0; turn < lists.length; turn++) {
      await Promise.allSettled([...lists.slice(turn), ...lists.slice(0, turn)].map((list) => post(list)));
      assert.ok(keys.has(one!.id!), `turn ${turn}`);
      assert.deepEqual([...keys].sort(), ids(inbox.getCard('c1')).sort(), `turn ${turn}`);
    }
  });
});

describe('a file whose extension is the name of an object member', () => {
  const OCTET = 'application/octet-stream';
  const names = ['notes.constructor', 'notes.__proto__'];

  it('has the type of any extension the inbox does not know', () => {
    assert.deepEqual(names.map(typeFromName), [OCTET, OCTET]);
  });

  it('is stored with that type when the card gives its address', () => {
    const { inbox } = setup();
    const card = inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', attachments: names.map((name) => ({ src: 'https://example.com/f', name })) });
    assert.deepEqual(card.attachments?.map((f) => f.type), [OCTET, OCTET]);
  });

  it('is stored with that type when the card carries its bytes', async () => {
    const { post } = setup();
    const card = await post(names.map((name) => ({ src: 'data:application/octet-stream;base64,eA==', name })));
    assert.deepEqual(card.attachments?.map((f) => f.type), [OCTET, OCTET]);
  });
});

describe('an attachment given by address', () => {
  it('takes the name the agent gives, cleaned and cut, or the last part of the address', () => {
    const { inbox } = setup();
    const card = inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [
      { src: 'https://example.com/a%20b.png', alt: 'y'.repeat(301) },
      { src: 'https://example.com/a', name: `../${'n'.repeat(200)}` },
      { src: 'https://example.com/' },
      { src: 'https://example.com/a', name: 'plan.md' },
      { src: 'https://example.com/b.md', type: 'image/PNG' } as NewAttachment,
    ] });
    assert.deepEqual(card.attachments, [
      { url: 'https://example.com/a%20b.png', name: 'a b.png', type: 'image/png', alt: 'y'.repeat(300) },
      { url: 'https://example.com/a', name: `.._${'n'.repeat(117)}`, type: 'application/octet-stream', alt: undefined },
      { url: 'https://example.com/', name: 'file', type: 'application/octet-stream', alt: undefined },
      { url: 'https://example.com/a', name: 'plan.md', type: 'text/markdown', alt: undefined },
      { url: 'https://example.com/b.md', name: 'b.md', type: 'image/png', alt: undefined },
    ]);
  });

  it('is refused when the address does not parse or its name does not decode, a given name or not', async () => {
    const { inbox, post } = setup();
    for (const src of ['https://', 'https://example.com/%E0%A4%A']) {
      const bad = [{ src: 'https://example.com/a.png' }, { src, name: 'a.png' }];
      assert.throws(() => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', attachments: bad }), refused(400, 'attachment 2: src is not a valid URL'));
      await assert.rejects(post(bad), refused(400, 'attachment 2: src is not a valid URL'));
    }
  });
});

describe('the id and the owner of a card', () => {
  it('take an id of 80 characters and no longer, and make one for a post without one', async () => {
    const { inbox, post } = setup();
    const long = 'x'.repeat(80);
    assert.equal(inbox.postCard(agent, { id: long, agent: 's1', title: 'q' }).id, long);
    assert.throws(() => inbox.postCard(agent, { id: `${long}x`, agent: 's1', title: 'q' }), refused(400, NOT_AN_ID));
    await assert.rejects(post([text('x')], { id: `${long}x` }), refused(400, NOT_AN_ID));
    for (const id of ['', undefined]) assert.match((await post([text('x')], { id } as Partial<NewCard>)).id, /^[0-9a-f]+$/);
  });

  it('keep another client from claiming the card', () => {
    const { inbox } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    assert.throws(() => inbox.claim(other, 'c1', 's2'), refused(403, 'another client owns this card'));
    assert.equal(inbox.getCard('c1').agent, 's1');
  });
});

describe('a post with two faults, one of them in its attachments', () => {
  const eleven = Array.from({ length: 11 }, () => text('x'));
  const COUNT = 'a card takes at most 10 attachments';

  it('hears of the count, then the id, then the owner, before a byte is stored or charged', async () => {
    const { inbox, keys, post, puts } = setup();
    await post([], {}, other);
    await assert.rejects(post(eleven, { id: 'not an id' }), refused(400, COUNT));
    await assert.rejects(post([null], { id: 'not an id' }), refused(400, NOT_AN_ID));
    await assert.rejects(post([null]), refused(403, 'another client owns this card'));
    await assert.rejects(post([null, text('x')], { id: 'c2', title: ' ' }), refused(400, 'each attachment must be an object with src'));
    assert.deepEqual([puts(), keys.size, inbox.uploads().used], [0, 0, 0]);
  });

  it('hears of the id and the owner first when the card alone is posted', () => {
    const { inbox } = setup();
    inbox.postCard(other, { id: 'c1', agent: 's1', title: 'q' });
    const direct = (card: Partial<NewCard>) => (): unknown => inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', attachments: eleven, ...card });
    assert.throws(direct({ id: 'not an id' }), refused(400, NOT_AN_ID));
    assert.throws(direct({}), refused(403, 'another client owns this card'));
    assert.throws(direct({ id: 'c2' }), refused(400, COUNT));
    assert.throws(direct({ id: 'c2', attachments: null as unknown as NewAttachment[] }), refused(400, COUNT));
    assert.throws(direct({ id: 'c2', attachments: [{ src: 'https://', type: 'text/html' }] }), /attachment 1: type must be/);
  });

  it('leaves no file and no charge when the card is refused after its files were stored', async () => {
    const { inbox, keys, post, puts } = setup();
    await post([text('one', 'one.txt')]);
    const first = inbox.getCard('c1');
    await assert.rejects(post([text('two'), { src: 'ftp://example.com/a.png' }], { tags: { topic: 'x'.repeat(65) } }), refused(400, 'attachment 2: src must be an https URL, or a data: URL posted through postCardWithFiles'));
    assert.equal(puts(), 2, 'the second file was stored before the card was refused');
    assert.deepEqual([[...keys], inbox.uploads().used], [[first.attachments![0]!.id], MIN_FILE_CHARGE]);
    assert.deepEqual(inbox.getCard('c1').attachments, first.attachments);
  });
});
