// What an inbox keeps when its storage refuses one write of an answer, a hand-over or a post: the person or the agent
// hears the storage's own error, and what is stored is what they had before, or all of what they sent.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CAPABILITIES } from '../../src/core/capabilities/index.ts';
import { cardState } from '../../src/core/card-state.ts';
import { Inbox, type InboxOptions } from '../../src/core/inbox.ts';
import { sealValue } from '../../src/core/sealed.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { HookEvent } from '../../src/core/hooks.ts';
import type { Answer, Card, NewAttachment } from '../../src/core/types.ts';
import { MIN_FILE_CHARGE, Uploads } from '../../src/core/uploads.ts';
import { agent, NOW, owner } from './fixture.ts';

const K = MIN_FILE_CHARGE;
const FULL = /the storage is full/;
const image = (name = 'one'): NewAttachment => ({ src: `data:image/png;base64,${Buffer.from(name).toString('base64')}`, name: `${name}.png` });

/** An inbox whose storage refuses each write that `refuse` picks, by its words and its number since `refuse` was set. */
function setup(opts: InboxOptions = {}) {
  let now = NOW;
  const files = new Set<string>();
  const blobs = new MemoryBlobs();
  const put = blobs.put.bind(blobs);
  blobs.put = async (key, bytes, type) => { files.add(key); return put(key, bytes, type); };
  blobs.delete = async (key) => { files.delete(key); };
  const store = new MemoryStorage();
  let refuse = (_: string, _at: number): boolean => false;
  let writes: string[] = [];
  const guard = <A extends unknown[]>(name: string, write: (...args: A) => void) => (...args: A): void => {
    const what = `${name} ${args.slice(0, name === 'index' ? 0 : 2).join(' ')}`.trim();
    writes.push(what);
    if (refuse(what, writes.length)) throw new Error(`the storage is full: ${what}`);
    write(...args);
  };
  store.put = guard('put', store.put.bind(store)) as typeof store.put;
  store.delete = guard('delete', store.delete.bind(store));
  store.index = guard('index', store.index.bind(store));
  const inbox = new Inbox(store, () => now, blobs, opts);
  return {
    inbox, store, files,
    card: () => store.get<Card>('cards', 'c1'),
    answer: () => store.get<Answer>('answers', 'c1'),
    used: () => inbox.uploads().used,
    refusing: (pick: typeof refuse) => { writes = []; refuse = pick; },
    writes: () => writes,
    advance: (ms: number) => { now += ms; },
  };
}
type Setup = ReturnType<typeof setup>;

/** Run `write` on a new inbox once for each write it makes, with that one refused, and hand the result to `check`. */
async function eachRefused(start: () => Setup | Promise<Setup>, write: (s: Setup) => unknown, check: (s: Setup, which: string) => unknown): Promise<string[]> {
  const refused: string[] = [];
  for (let at = 1; ; at++) {
    const s = await start();
    s.refusing((_, n) => n === at);
    const error = await (async () => write(s))().then(() => undefined, (e: Error) => e);
    const which = s.writes()[at - 1];
    if (which === undefined) return refused;
    s.refusing(() => false);
    refused.push(which);
    assert.match(error?.message ?? 'no error', FULL, which);
    await check(s, which);
  }
}

describe('a hand-over with an answer, when the storage refuses one write', () => {
  const start = () => { const s = setup(); s.inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' }); return s; };
  const handOver = (s: Setup) => s.inbox.handOverWithAnswer(owner, 'c1', { to: 's2', answer: { comment: 'That one.', version: 1, images: [image()] } });

  it('leaves the card with its agent and no answer, or with the new one and the answer', async () => {
    const ends = new Set<string>();
    const refused = await eachRefused(start, handOver, async (s, which) => {
      const end = `${s.card()?.agent} ${s.answer()?.comment ?? 'no answer'}`;
      ends.add(end);
      assert.ok(['s1 no answer', 's2 That one.'].includes(end), `${which}: ${end}`);
      assert.equal(s.card()?.reassignedFrom?.length ?? 0, s.answer() ? 1 : 0, which);
      assert.deepEqual([s.files.size, s.used()], s.answer() ? [1, K] : [0, 0], which);
    });
    assert.ok(refused.includes('put answers c1') && refused.includes('put cards c1'), refused.join(', '));
    assert.equal(ends.size, 2);
  });

  it('lets the person send the same hand-over again', async () => {
    const s = start();
    s.refusing((what) => what === 'put answers c1');
    await assert.rejects(handOver(s), FULL);
    s.refusing(() => false);
    await handOver(s);
    assert.deepEqual([s.card()?.agent, s.answer()?.comment, s.card()?.reassignedFrom?.length], ['s2', 'That one.', 1]);
  });

  it('keeps an earlier answer with the agent that has it', async () => {
    const s = start();
    await s.inbox.answer('c1', { comment: 'First.', by: owner });
    s.refusing((what) => what === 'put answers c1');
    await assert.rejects(handOver(s), FULL);
    assert.deepEqual([s.card()?.agent, s.answer()?.comment], ['s1', 'First.']);
  });

  it('reports the first refusal when the storage also refuses to put the card back', async () => {
    const s = start();
    let answered = false;
    s.refusing((what) => { answered ||= what === 'put answers c1'; return answered && /^put (answers|cards) c1$/.test(what); });
    await assert.rejects(handOver(s), /full: put answers c1$/);
    assert.deepEqual([s.files.size, s.used()], [0, 0]);
  });
});

describe('an answer that fails after its image is stored', () => {
  const posted = (opts: InboxOptions = {}, body?: string) => { const s = setup(opts); s.inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q', ...(body ? { body } : {}) }); return s; };
  const answer = (s: Setup, more: object = {}) => s.inbox.answer('c1', { comment: 'yes', version: 1, images: [image()], by: owner, ...more });
  const nothingKept = (s: Setup) => assert.deepEqual([s.answer(), s.files.size, s.used()], [undefined, 0, 0]);

  it('gives the image and its charge back when the record of a new secret is refused', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['wrapKey', 'unwrapKey']);
    const publicKey = await crypto.subtle.exportKey('jwk', pair.publicKey);
    const s = posted({}, `root = Card([key])\nkey = widget secret ${JSON.stringify({ name: 'API_KEY', publicKey: JSON.stringify(publicKey) })}`);
    s.refusing((what) => what.startsWith('put secrets'));
    await assert.rejects(answer(s, { values: { API_KEY: await sealValue(publicKey, 'v') } }), FULL);
    nothingKept(s);
  });

  it('gives them back when the end of a revoked secret is refused', async () => {
    const s = posted();
    s.store.put('secrets', 'k1', { id: 'k1', agent: 's1', token: 'ta', name: 'X', card: 'c1', field: 'f', receivedAt: 1, expiresAt: NOW * 2, ceiling: NOW * 2, opens: 0, scope: 'session', state: 'live' });
    s.refusing((what) => what.startsWith('put secrets'));
    await assert.rejects(answer(s, { revokeSecrets: ['k1'] }), FULL);
    nothingKept(s);
  });

  it('gives them back when a capability throws as it decides', async () => {
    const s = posted({ capabilities: [{ ...CAPABILITIES[0]!, decide: () => { throw new Error('cannot decide'); } }] });
    await assert.rejects(answer(s), /cannot decide/);
    nothingKept(s);
  });

  it('keeps the charge when the answer was stored, and its act fails after the card is gone', async () => {
    let gone = async (): Promise<void> => {};
    const act = async () => { await gone(); throw new Error('cannot act'); };
    const s = posted({ capabilities: [{ ...CAPABILITIES[0]!, decide: () => ({ values: {}, act }) }] });
    gone = async () => { await s.inbox.reset(owner); };
    await assert.rejects(answer(s), /cannot act/);
    assert.deepEqual([s.files.size, s.used()], [0, K]);
  });

  it('gives them back once, although two handlers do it', async () => {
    const s = posted();
    // The bytes of another card's file, which a second refund of the image would take.
    await s.inbox.postCardWithFiles(agent, { id: 'c2', agent: 's1', title: 'q', attachments: [image('kept')] });
    s.refusing((what) => what === 'put answers c1');
    await assert.rejects(answer(s), FULL);
    assert.deepEqual([s.files.size, s.used()], [1, K]);
  });
});

describe('the undo of an upload', () => {
  it('gives the bytes back once, however often it is called', async () => {
    const store = new MemoryStorage();
    const uploads = new Uploads(store, new MemoryBlobs(), undefined, () => false);
    const file = (key: string) => ({ key, bytes: new Uint8Array(1), name: 'a', type: 'image/png' });
    await uploads.save([file('kept')], 'files');
    const { undo } = await uploads.save([file('gone')], 'files');
    await Promise.all([undo(), undo()]);
    await undo();
    assert.equal(uploads.total().used, K);
  });
});

describe('a refused post, when the storage also refuses to give its bytes back', () => {
  it('keeps its own reason, and the bytes stay counted', async () => {
    const s = setup();
    let counted = 0;
    s.refusing((what) => what === 'put meta uploaded-bytes' && ++counted === 2);
    await assert.rejects(s.inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: ' ', attachments: [image()] }), /title is required/);
    assert.deepEqual([counted, s.files.size, s.used()], [2, 0, K]);
  });
});

describe('a post, when the storage refuses only the write that takes a deleted file off the list', () => {
  const takeOff = (what: string) => what === 'delete meta pending-file-deletes';

  it('keeps its own reason when it was refused, and pays nothing', async () => {
    const s = setup();
    s.refusing(takeOff);
    await assert.rejects(s.inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: ' ', attachments: [image()] }), /title is required/);
    assert.deepEqual([s.files.size, s.used()], [0, 0]);
  });

  it('succeeds when the card was saved, and the next purge clears the list', async () => {
    const s = setup();
    await s.inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'q', attachments: [image()] });
    s.refusing(takeOff);
    const card = await s.inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'revised', attachments: [image('two')] });
    assert.deepEqual([card.title, s.files.size], ['revised', 1]);
    s.refusing(() => false);
    await s.inbox.purge();
    assert.equal(s.store.get('meta', 'pending-file-deletes'), undefined);
  });
});

describe('a card that triage must check, when the storage refuses one write of its post', () => {
  const TIMEOUT = 5_000;
  const triage = (s: Setup, policy: 'fail-open' | 'fail-closed' = 'fail-closed') => {
    const calls: HookEvent[] = [];
    s.inbox.connectExtension({ token: 'te', role: 'extension' }, { name: 'triage', hooks: ['card.created'], timeoutMs: TIMEOUT, policy }, (e) => calls.push(e));
    return calls;
  };
  const checked = (policy?: 'fail-open' | 'fail-closed') => () => { const s = setup(); triage(s, policy); return s; };
  const post = (s: Setup) => s.inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Which one?' });
  const stateOf = (s: Setup) => cardState(s.card()!, undefined);

  it('waits for triage when no write is refused, and its hook is called once', () => {
    const s = setup();
    const calls = triage(s);
    post(s);
    assert.deepEqual([stateOf(s), calls.length], ['in-triage', 1]);
  });

  it('never reads open before triage let it through, and never waits for longer than triage may take', async () => {
    let stored = 0;
    const refused = await eachRefused(checked(), post, (s, which) => {
      if (which === 'put cards c1') assert.equal(s.card(), undefined, 'a card whose own row was refused is not stored');
      if (!s.card()) return;
      stored++;
      assert.equal(stateOf(s), 'in-triage', which);
      s.advance(TIMEOUT);
      s.inbox.sweep();
      assert.equal(stateOf(s), 'held', which);
    });
    assert.ok(stored >= 5, refused.join(', '));
  });

  it('reports the first refusal when the storage also refuses to write the card again', () => {
    const s = checked()();
    let full = false;
    s.refusing((what) => (full ||= what === 'index'));
    assert.throws(() => post(s), /full: index$/);
    assert.equal(stateOf(s), 'in-triage');
  });

  it('reaches the person after that time when the extension lets such a card through, and pushes once', async () => {
    await eachRefused(checked('fail-open'), post, (s, which) => {
      if (!s.card()) return;
      assert.equal(stateOf(s), 'in-triage', which);
      s.advance(TIMEOUT);
      s.inbox.sweep();
      assert.deepEqual([stateOf(s), s.card()?.pushed], ['open', true], which);
    });
  });

  it('is checked when the extension connects again, and when its agent posts it again', async () => {
    for (const again of [(s: Setup) => triage(s), (s: Setup) => { const calls = triage(s); calls.length = 0; post(s); return calls; }]) {
      await eachRefused(checked(), post, (s, which) => {
        if (!s.card()) return;
        const calls = again(s);
        const request = s.card()?.triage?.request;
        assert.deepEqual(calls.map((c) => c.id), [request], which);
        s.inbox.hookVerdict({ token: 'te', role: 'extension' }, request!, 'pass', 'fine');
        assert.equal(stateOf(s), 'open', which);
      });
    }
  });

  it('keeps a card the person already has with them while a revision is checked', async () => {
    const start = () => { const s = setup(); post(s); triage(s); return s; };
    await eachRefused(start, post, (s, which) => {
      assert.deepEqual([stateOf(s), s.card()?.pushed], ['open', true], which);
      if (s.card()?.version === 2) assert.deepEqual([s.card()?.triage?.state, s.card()?.triage?.again], ['pending', true], which);
    });
  });
});

describe('the writes of a post', () => {
  const cards = (s: Setup) => s.writes().filter((w) => w === 'put cards c1').length;
  it('store a card once when triage checks it, and as often as before when none does', () => {
    const plain = setup();
    plain.refusing(() => false);
    plain.inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    assert.equal(cards(plain), 2);
    const s = setup();
    s.inbox.connectExtension({ token: 'te', role: 'extension' }, { name: 'triage', hooks: ['card.created'] }, () => {});
    s.refusing(() => false);
    s.inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'q' });
    assert.equal(cards(s), 1);
  });
});
