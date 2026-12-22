// A hosted inbox runs no herdr, so it asks the spawner of the card's machine to focus a session (SPEC.md, "Focusing a
// session"). The handler here has no `focusSession` and no `openOrigin`, as the Cloudflare build has none.
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { createHandler } from '../../src/core/http.ts';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import { openSpawner, type FakeWs } from '../fixtures/spawner.ts';

const HREF = 'https://herdr.invalid/v1/tab/w7:t3';

async function setup() {
  const store = new MemoryStorage();
  const inbox = new Inbox(store, () => 1_800_000_000_000, new MemoryBlobs());
  const handle = createHandler(inbox);
  const owner = (await inbox.createToken('page', 'owner')).secret;
  const agent = (await inbox.createToken('agents', 'agent')).secret;
  const post = async (path: string, body: unknown, token = owner) => {
    const res = await handle(new Request(`http://inbox.test${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as { ok?: boolean; error?: string } };
  };
  const card = (id: string, origin: Record<string, unknown> = {}) => inbox.postCard({ token: 'ta', role: 'agent' }, { id, agent: 'claude:8d93', title: 'Look', origin: { harness: 'claude', session: '8d93', host: 'hawthorne', herdrPane: 'w1:p3', ...origin } });
  return { store, inbox, post, card, agent };
}

/** The nth focus frame a spawner got, once the request reached it. It waits by the clock and not by event-loop turns,
 * since the inbox hashes the caller's token on another thread, and `setImmediate` runs while a test mocks setTimeout. */
async function asked(ws: FakeWs, nth = 1): Promise<Record<string, unknown>> {
  const end = performance.now() + 5_000;
  while (ws.of('focus').length < nth && performance.now() < end) await new Promise((r) => setImmediate(r));
  assert.equal(ws.of('focus').length, nth, `focus frame ${nth}, and the socket holds ${JSON.stringify(ws.sent)}`);
  return ws.of('focus')[nth - 1]!;
}

afterEach(() => { mock.timers.reset(); });

describe('a focus through the spawner of the card\'s machine', () => {
  it('sends the link once, and replies with the spawner\'s result', async () => {
    const { inbox, post, card } = await setup();
    card('c1');
    // The harness plays no part: a spawner that starts only pi sessions still focuses a Claude Code card's tab.
    const { ws, conn } = await openSpawner(inbox, { capabilities: ['resume', 'focus'], harnesses: ['pi'] });
    const done = post('/v1/focus', { href: HREF, card: 'c1' });
    const frame = await asked(ws);
    assert.deepEqual(frame, { type: 'focus', id: frame['id'], href: HREF });
    await conn.message(JSON.stringify({ type: 'focus-done', id: frame['id'] }));
    assert.deepEqual(await done, { status: 200, body: { ok: true } });

    const failed = post('/v1/focus', { href: HREF, card: 'c1' });
    await conn.message(JSON.stringify({ type: 'focus-failed', id: (await asked(ws, 2))['id'], reason: 'that tab is closed' }));
    const answer = await failed;
    assert.equal(answer.status, 502);
    assert.match(answer.body.error ?? '', /hawthorne.*that tab is closed/);

    const silent = post('/v1/focus', { href: HREF, card: 'c1' });
    await conn.message(JSON.stringify({ type: 'focus-failed', id: (await asked(ws, 3))['id'], reason: '' }));
    assert.match((await silent).body.error ?? '', /: it gave no reason$/);
  });

  it('opens the card\'s own pane the same way', async () => {
    const { inbox, post, card } = await setup();
    card('c1');
    card('c2', { herdrPane: undefined });
    const { ws, conn } = await openSpawner(inbox, { capabilities: ['focus'] });
    const done = post('/v1/cards/c1/open', {});
    const frame = await asked(ws);
    assert.equal(frame['href'], 'https://herdr.invalid/v1/pane/w1:p3');
    await conn.message(JSON.stringify({ type: 'focus-done', id: frame['id'] }));
    assert.equal((await done).status, 200);
    assert.equal((await post('/v1/cards/c2/open', {})).status, 409, 'a card with no pane has nothing to open');
    assert.equal(ws.of('focus').length, 1);
  });

  it('asks the machine of the agent that holds a card handed over, as a start request does', async () => {
    const { inbox, post, card } = await setup();
    card('c1');
    inbox.connect({ token: 'ta', role: 'agent' }, 'claude:77aa', () => {}, undefined, { origin: { harness: 'claude', session: '77aa', host: 'vandenberg', herdrPane: 'w5:p6' } });
    inbox.handOver({ token: 'to', role: 'owner' }, 'c1', { to: 'claude:77aa' });
    const poster = await openSpawner(inbox, { id: 'poster', capabilities: ['focus'] });
    const holder = await openSpawner(inbox, { id: 'holder', hosts: ['vandenberg'], capabilities: ['focus'] });
    const done = post('/v1/cards/c1/open', {});
    const frame = await asked(holder.ws);
    assert.equal(frame['href'], 'https://herdr.invalid/v1/pane/w5:p6');
    await holder.conn.message(JSON.stringify({ type: 'focus-done', id: frame['id'] }));
    assert.equal((await done).status, 200);
    assert.deepEqual(poster.ws.of('focus'), []);
  });

  it('answers 409 with the host and what to run there when no spawner serves it, and leaves the card as it was', async () => {
    const { store, post, card } = await setup();
    card('c1');
    const before = structuredClone(store.get('cards', 'c1'));
    for (const [path, body] of [['/v1/focus', { href: HREF, card: 'c1' }], ['/v1/cards/c1/open', {}]] as const) {
      const res = await post(path, body);
      assert.equal(res.status, 409, path);
      assert.match(res.body.error ?? '', /^No spawner is paired for hawthorne\b/);
      assert.match(res.body.error ?? '', /checkout of the your-attention repository/);
      assert.match(res.body.error ?? '', /node examples\/spawner\/spawner\.ts pair .*--hosts hawthorne/);
      assert.match(res.body.error ?? '', /node examples\/spawner\/spawner\.ts run/);
    }
    assert.deepEqual(store.get('cards', 'c1'), before);
    assert.deepEqual(store.list('starts'), []);
  });

  it('sends nothing to a spawner without focus, or to one that left, and answers 409', async () => {
    const { store, inbox, post, card } = await setup();
    card('c1');
    const plain = await openSpawner(inbox, { id: 'plain' });
    const before = structuredClone(store.get('cards', 'c1'));
    const res = await post('/v1/focus', { href: HREF, card: 'c1' });
    assert.equal(res.status, 409);
    // A spawner is there, so the sentence never says that none is: it says what this one cannot do.
    assert.match(res.body.error ?? '', /^The spawner for hawthorne is connected, but it can't open herdr sessions\./);
    assert.match(res.body.error ?? '', /serves that machine alone/);
    assert.deepEqual(plain.ws.of('focus'), []);
    plain.conn.close();
    const away = await post('/v1/focus', { href: HREF, card: 'c1' });
    assert.equal(away.status, 409);
    assert.match(away.body.error ?? '', /^The spawner for hawthorne is not connected\./);
    assert.doesNotMatch(away.body.error ?? '', /spawner\.ts pair/, 'it is paired already');
    const gone = await openSpawner(inbox, { id: 'gone', capabilities: ['focus'] });
    gone.conn.close();
    assert.equal((await post('/v1/focus', { href: HREF, card: 'c1' })).status, 409);
    assert.deepEqual(gone.ws.of('focus'), []);
    assert.deepEqual(store.get('cards', 'c1'), before);
    // The next spawner to connect gets no focus from before: each one goes out once.
    const late = await openSpawner(inbox, { id: 'late', capabilities: ['focus'] });
    assert.deepEqual(late.ws.of('focus'), []);
  });

  it('replies after 5 seconds without an answer, and an answer after that changes nothing', async () => {
    const { store, inbox, post, card } = await setup();
    card('c1');
    const { ws, conn } = await openSpawner(inbox, { capabilities: ['focus'] });
    const before = structuredClone(store.get('cards', 'c1'));
    mock.timers.enable({ apis: ['setTimeout'] });
    let reply: { status: number; body: { error?: string } } | undefined;
    const done = post('/v1/focus', { href: HREF, card: 'c1' }).then((r) => { reply = r; });
    const frame = await asked(ws);
    mock.timers.tick(4_999);
    await new Promise((r) => setImmediate(r));
    assert.equal(reply, undefined, 'the request stays open for the whole 5 seconds');
    mock.timers.tick(1);
    await done;
    assert.equal(reply!.status, 504);
    assert.match(reply!.body.error ?? '', /hawthorne/);
    const sent = ws.sent.length;
    await conn.message(JSON.stringify({ type: 'focus-done', id: frame['id'] }));
    assert.equal(reply!.status, 504);
    assert.equal(ws.sent.length, sent, 'the inbox answers a late report with nothing');
    assert.deepEqual(store.get('cards', 'c1'), before);
  });

  it('takes the result only from the spawner it asked', async () => {
    const { inbox, post, card } = await setup();
    card('c1');
    const mine = await openSpawner(inbox, { id: 'mine', capabilities: ['focus'] });
    const other = await openSpawner(inbox, { id: 'other', hosts: ['vandenberg'], capabilities: ['focus'] });
    const done = post('/v1/focus', { href: HREF, card: 'c1' });
    const frame = await asked(mine.ws);
    assert.deepEqual(other.ws.of('focus'), []);
    await other.conn.message(JSON.stringify({ type: 'focus-failed', id: frame['id'], reason: 'forged' }));
    await mine.conn.message(JSON.stringify({ type: 'focus-done', id: frame['id'] }));
    assert.equal((await done).status, 200);
  });

  it('answers 501 when no spawner could ever serve it, and refuses every caller but the owner', async () => {
    const { inbox, post, card, agent } = await setup();
    card('c1');
    card('nowhere', { host: undefined });
    card('odd', { host: 'x; rm -rf ~' });
    const { ws } = await openSpawner(inbox, { capabilities: ['focus'] });
    for (const body of [{ href: HREF }, { href: HREF, card: 'nowhere' }, { href: HREF, card: 'odd' }]) {
      assert.deepEqual(await post('/v1/focus', body), { status: 501, body: { error: 'this inbox cannot open sessions' } });
    }
    assert.equal((await post('/v1/focus', { href: HREF, card: 'c1' }, agent)).status, 403);
    assert.equal((await post('/v1/cards/c1/open', {}, agent)).status, 403);
    assert.equal((await post('/v1/focus', { href: 'https://example.com/', card: 'c1' })).status, 400);
    assert.equal((await post('/v1/focus', { href: HREF, card: 'missing' })).status, 404);
    assert.deepEqual(ws.of('focus'), []);
  });
});
