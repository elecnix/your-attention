// A sealed hosted inbox: the key routes, the locked state, what storage holds, and what a locked inbox still does.
// "Hibernation" builds a new object on the same storage, which is how the object forgets the key.
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { FakeSocket, call, init, openSocket, runtime, storedPages, type Fault, olderHosted } from './object-harness.ts';
import { encodeKey, parseInboxKey, valuePlace } from '../../src/core/store-seal.ts';
import { RowKeys, base64 } from '../../src/cloudflare/row-seal.ts';
import { newPinKey, pinKey } from '../../src/core/pin.ts';

const { LOCKED_FRAME } = await import('../../src/cloudflare/inbox-object.ts');
const { PURGE_AFTER_MS } = await import('../../src/core/inbox.ts');

type Obj = ReturnType<ReturnType<typeof runtime>['make']>;

const newKey = () => encodeKey(crypto.getRandomValues(new Uint8Array(32)));
const info = async (obj: Obj) => (await (await call(obj, 'GET', '/v1/info')).json()) as { sealed?: boolean; locked?: boolean };

/** Everything an operator holding the storage reads: every SQLite table, row by row, and every object in R2. */
function dump(rt: ReturnType<typeof runtime>): string {
  const tables = rt.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  const rows = tables.flatMap(({ name }) => {
    try { return [name, JSON.stringify(rt.db.prepare(`SELECT * FROM "${name}"`).all())]; } catch { return [name]; }
  });
  // A table's dump holds each row's value as a JSON string, so its inner quotes arrive escaped. The values are read as
  // the text they are as well, which is what a search for a field name like `"d":"` needs.
  const values = (rt.db.prepare('SELECT value FROM docs').all() as { value: string }[]).map((r) => r.value);
  const files = [...rt.blobs.entries()].map(([k, v]) => `${k} ${v.type} ${Buffer.from(v.bytes).toString('latin1')}`);
  return [...rows, ...values, ...files].join('\n');
}

/** The readable fields SPEC.md lists under "Sealed rows and readable rows", by where they sit. A field a change adds
 * to readable storage fails the dump test until SPEC.md and this list name it. */
const READABLE: Record<string, string[]> = {
  tokens: ['id', 'name', 'role', 'hash', 'createdAt', 'hosts', 'machines', 'pinExempt'],
  pairings: ['id', 'name', 'role', 'code', 'status', 'createdAt', 'hosts', 'machines', 'publicKey', 'secret', 'key'],
  'cards readable': ['id', 'agent', 'priority', 'createdAt', 'updatedAt', 'expiresAt', 'archivedAt', 'attachments'],
  'answers readable': ['images', 'previous'],
  'summaries readable': ['items', 'dropped'],
  'summaries item': ['id', 'agent', 'priority', 'createdAt', 'updatedAt', 'answer'],
  live: ['id', 'agent', 'token', 'to', 'pending', 'unread', 'waiting', 'revoke', 'returned', 'notice', 'left', 'triage', 'expiry'],
  seal: ['check', 'files', 'work', 'told', 'retry', 'awake-retry'],
  meta: ['dialog-marked', 'enabled', 'installId', 'invite', 'key', 'live-clock', 'live-index', 'next', 'notified', 'pending', 'priority-tag-removed', 'summaries', 'telemetry', 'today', 'uploaded-bytes', 'version'],
  envelope: ['sealed', 'readable'],
};

/** Every readable field storage holds, by where it sits, as the list above names the places. */
function readableFields(rt: ReturnType<typeof runtime>): Record<string, Set<string>> {
  const seen: Record<string, Set<string>> = {};
  const add = (place: string, keys: string[]) => { for (const k of keys) (seen[place] ??= new Set()).add(k); };
  for (const r of rt.db.prepare('SELECT collection, id, value FROM docs').all() as { collection: string; id: string; value: string }[]) {
    const v = JSON.parse(r.value) as Record<string, unknown>;
    if (typeof v['sealed'] === 'string') {
      add('envelope', Object.keys(v));
      const shown = v['readable'] as Record<string, unknown> | undefined;
      if (shown) add(`${r.collection} readable`, Object.keys(shown));
      if (r.collection === 'summaries') for (const item of (shown?.['items'] ?? []) as object[]) add('summaries item', Object.keys(item));
    // A meta row is named by its id, and its plain fields are readable, so both are what SPEC's list has to name.
    } else if (r.collection === 'meta') add('meta', [r.id, ...Object.keys(v)]);
    else add(r.collection, Object.keys(v));
  }
  add('seal', (rt.db.prepare('SELECT k FROM seal').all() as { k: string }[]).map((r) => r.k));
  return seen;
}

/** An agent token, from a pairing the owner approves. */
async function agentToken(obj: Parameters<typeof call>[0], owner: string): Promise<string> {
  const { id } = (await (await call(obj, 'POST', '/v1/pair', undefined, { name: 'agent laptop' })).json()) as { id: string };
  assert.equal((await call(obj, 'POST', `/v1/cards/pair-${id}/answer`, owner, { values: { choice: 'approve' } })).status, 200);
  const { token } = (await (await call(obj, 'GET', `/v1/pair/${id}`)).json()) as { token?: string };
  assert.ok(token, 'the approved pairing hands out its token');
  return token;
}

async function sealed(extra: Record<string, unknown> = {}, opts: Parameters<typeof runtime>[1] = {}, key = newKey()) {
  const rt = runtime(extra, opts);
  const obj = rt.make();
  const owner = await init(obj);
  assert.equal((await call(obj, 'POST', '/v1/key', owner, { key })).status, 204);
  return { rt, obj, owner, key };
}

/** The world every locked purge retry test starts from: a sealed inbox holding one card, `old`, that the owner cleared
 * long ago, with the clock past the purge window and the purge's own delete failing. The fault goes into the list the
 * harness matches each statement against, so the test's next `alarm()` is the one that meets the failure. */
async function duePurge(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
  const faults: Fault[] = [];
  const { rt, obj: open, owner } = await sealed({}, { faults });
  await call(open, 'POST', '/v1/cards', owner, { id: 'old', agent: 's1', title: 'cleared long ago', options: [{ id: 'o1', label: 'Yes' }] });
  await call(open, 'POST', '/v1/cards/old/answer', owner, { values: { choice: 'o1' } });
  assert.equal((await call(open, 'POST', '/v1/archive', owner)).status, 200);
  t.mock.timers.setTime(1_000_000_000 + PURGE_AFTER_MS + 1);
  // The purge cannot remove the card's record, so its deadline survives the run.
  faults.push({ sql: /^DELETE FROM docs WHERE collection = \? AND id = \?/, bound: ['cleared', 'old'] });
  return rt;
}

describe('an inbox created with its key', () => {
  it('stores no plain content from its first write, takes the PIN with the key, and opens after a wake', async () => {
    const rt = runtime();
    let obj = rt.make();
    const key = newKey();
    const pin = await newPinKey('2468');
    const res = await call(obj, 'POST', '/_init', undefined, { usage: { invite: '0123456789abcdef' }, pin, key });
    assert.equal(res.status, 200);
    const { owner, unlock } = (await res.json()) as { owner: string; unlock: string };
    assert.deepEqual([(await info(obj)).sealed, (await info(obj)).locked], [true, false]);
    assert.ok(!dump(rt).includes(key), 'storage does not hold the key');
    assert.ok(!dump(rt).includes(pin.salt), 'the PIN record is sealed too');
    obj = rt.make();
    assert.deepEqual([(await info(obj)).sealed, (await info(obj)).locked], [true, true]);
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    const state = await obj.fetch(new Request('https://inbox/v1/state', { headers: { authorization: `Bearer ${owner}`, 'x-your-attention-unlock': unlock } }));
    assert.equal(state.status, 200, 'the unlock token of the creation still opens the PIN gate');
  });

  it('takes no key in single mode, where one person runs their own deployment', async () => {
    const obj = runtime({ MODE: 'single' }).make();
    assert.equal((await call(obj, 'POST', '/_init', undefined, {})).status, 200);
    assert.equal((await info(obj)).sealed, false);
  });
});

describe('a refused creation writes nothing', () => {
  const usage = { invite: '0123456789abcdef' };
  const badPin = { key: 'x', salt: 'y', iterations: 1 };
  const badOwner = 'a'.repeat(64);
  // Every refusal of `_init`, one row each. A new refusal is a new row.
  // A wrong owner token keeps the 500 it always had, so nothing that reads the status sees a change.
  const refusals: { why: string; body: () => Record<string, unknown>; status: number; error: RegExp; mode?: string; created?: true }[] = [
    { why: 'no key on the hosted service', body: () => ({ usage }), status: 400, error: /^key must be 43 characters of base64url$/ },
    { why: 'a key of the wrong form', body: () => ({ usage, key: 'short' }), status: 400, error: /^key must be 43 characters of base64url$/ },
    { why: 'a key of the wrong form in single mode', body: () => ({ usage, key: 'short' }), status: 400, error: /^key must be 43 characters of base64url$/, mode: 'single' },
    { why: 'a PIN key it cannot check', body: () => ({ usage, key: newKey(), pin: badPin }), status: 400, error: /^pin: key must be/ },
    { why: 'a PIN key it cannot check in single mode', body: () => ({ usage, pin: badPin }), status: 400, error: /^pin: key must be/, mode: 'single' },
    { why: 'an owner token of the wrong form', body: () => ({ usage, key: newKey(), ownerToken: badOwner }), status: 500, error: /OWNER_TOKEN.*12 hex digits/ },
    { why: 'an owner token of the wrong form in single mode', body: () => ({ usage, ownerToken: badOwner }), status: 500, error: /OWNER_TOKEN.*12 hex digits/, mode: 'single' },
    { why: 'an inbox created already', body: () => ({ usage: { invite: 'fedcba9876543210' }, key: newKey() }), status: 409, error: /sealed already/, created: true },
  ];
  for (const { why, body, status, error, mode = 'hosted', created } of refusals) {
    it(`refuses ${why}`, async () => {
      const rt = runtime({ MODE: mode });
      const obj = rt.make();
      const good = async () => call(obj, 'POST', '/_init', undefined, { usage, key: newKey(), pin: await newPinKey('2468') });
      if (created) assert.equal((await good()).status, 200);
      const before = dump(rt);
      const refused = await call(obj, 'POST', '/_init', undefined, body());
      assert.equal(refused.status, status);
      assert.match(((await refused.json()) as { error: string }).error, error);
      assert.equal(dump(rt), before, 'the refusal wrote to storage');
      assert.equal((await info(obj)).sealed, created === true);
      // The object still answers a correct creation as it would have without the refused one.
      const next = await good();
      assert.equal(next.status, created ? 409 : 200);
      if (!created) assert.match(((await next.json()) as { owner: string }).owner, /^[0-9a-f]{12}\./);
      assert.equal((await info(obj)).sealed, true);
    });
  }
});

describe('a sealed hosted inbox', () => {
  it('reports sealed and locked in GET /v1/info, and an inbox starts unsealed', async () => {
    const rt = runtime();
    const obj = rt.make();
    await init(obj);
    assert.deepEqual(await info(obj), { ...(await info(obj)), sealed: false, locked: false });
  });

  it('opens a locked inbox that has a PIN for a browser without an unlock token, which then unlocks with the PIN', async () => {
    const { rt, obj: first, owner, key } = await sealed();
    assert.equal((await call(first, 'PUT', '/v1/pin', owner, await newPinKey('1357'))).status, 200);
    const obj = rt.make();
    const page = (method: string, path: string, body?: unknown, unlock?: string) => obj.fetch(new Request(`https://inbox${path}`, { method, headers: { cookie: `ya_token=${encodeURIComponent(owner)}`, 'x-your-attention': '1', ...(unlock ? { 'x-your-attention-unlock': unlock } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) }));
    assert.equal((await page('GET', '/v1/state')).status, 428);
    assert.equal((await page('POST', '/v1/key/open', { key })).status, 204);
    assert.equal((await page('GET', '/v1/state')).status, 423, 'the PIN gate still holds once the key opened the inbox');
    const { salt, iterations } = (await (await page('GET', '/v1/pin')).json()) as { salt: string; iterations: number };
    const unlocked = await page('POST', '/v1/unlock', { key: await pinKey('1357', salt, iterations) });
    assert.equal(unlocked.status, 200);
    const { unlock } = (await unlocked.json()) as { unlock: string };
    assert.equal((await page('GET', '/v1/state', undefined, unlock)).status, 200);
  });

  it('seals for the owner only, takes only a key of 32 bytes, and refuses a second seal', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    const agent = await agentToken(obj, owner);
    assert.equal((await call(obj, 'POST', '/v1/key', agent, { key: newKey() })).status, 403);
    assert.equal((await call(obj, 'POST', '/v1/key', owner, { key: 'short' })).status, 400);
    assert.equal((await call(obj, 'POST', '/v1/key', owner, { key: `${newKey()}A` })).status, 400);
    assert.equal((await call(obj, 'POST', '/v1/key', owner, { key: newKey() })).status, 204);
    assert.equal((await call(obj, 'POST', '/v1/key', owner, { key: newKey() })).status, 409);
    assert.deepEqual([(await info(obj)).sealed, (await info(obj)).locked], [true, false]);
  });

  it('keeps every card through the seal, and opens again after it wakes without the key', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    assert.equal((await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: 's1', title: 'Kestrel question', options: [{ id: 'o1', label: 'Yes' }] })).status, 201);
    const key = newKey();
    assert.equal((await call(obj, 'POST', '/v1/key', owner, { key })).status, 204);
    assert.equal(((await (await call(obj, 'GET', '/v1/cards/c1', owner)).json()) as { card: { title: string } }).card.title, 'Kestrel question');
    obj = rt.make();
    assert.deepEqual([(await info(obj)).sealed, (await info(obj)).locked], [true, true]);
    const locked = await call(obj, 'GET', '/v1/cards/c1', owner);
    assert.equal(locked.status, 428);
    assert.deepEqual(((await locked.json()) as { need?: string }).need, 'key');
    assert.equal((await call(obj, 'GET', '/v1/state', owner)).status, 428);
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key: newKey() })).status, 403);
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key: 'nope' })).status, 400);
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    assert.equal((await info(obj)).locked, false);
    assert.equal(((await (await call(obj, 'GET', '/v1/cards/c1', owner)).json()) as { card: { title: string } }).card.title, 'Kestrel question');
    assert.equal((await call(obj, 'POST', '/v1/cards/c1/answer', owner, { values: { choice: 'o1' } })).status, 200);
    obj = rt.make();
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    const detail = (await (await call(obj, 'GET', '/v1/cards/c1', owner)).json()) as { answer?: { values?: { choice?: string } } };
    assert.equal(detail.answer?.values?.choice, 'o1');
  });

  it('answers a pairing request with 428 while locked, since its card is sealed, and pairs once a client opens it', async () => {
    const { rt, owner, key } = await sealed();
    const obj = rt.make();
    const refused = await call(obj, 'POST', '/v1/pair', undefined, { name: 'new laptop' });
    assert.equal(refused.status, 428);
    assert.equal(((await refused.json()) as { need?: string }).need, 'key');
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    assert.equal((await call(obj, 'POST', '/v1/pair', undefined, { name: 'new laptop' })).status, 201);
  });

  it('answers 409 to an open of an inbox that is not sealed, and needs a token to open one', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key: newKey() })).status, 409);
    const { obj: other, key } = await sealed();
    assert.equal((await call(other, 'POST', '/v1/key/open', undefined, { key })).status, 401);
  });

  it('seals once when two seals overlap, and the key of the one that answered 204 opens the inbox', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    const keys = [newKey(), newKey()];
    const answers = await Promise.all(keys.map((key) => call(obj, 'POST', '/v1/key', owner, { key })));
    assert.deepEqual(answers.map((r) => r.status).sort(), [204, 409]);
    const won = keys[answers.findIndex((r) => r.status === 204)]!;
    const lost = keys[answers.findIndex((r) => r.status === 409)]!;
    const woken = rt.make();
    assert.equal((await call(woken, 'POST', '/v1/key/open', owner, { key: lost })).status, 403);
    assert.equal((await call(woken, 'POST', '/v1/key/open', owner, { key: won })).status, 204);
  });

  it('answers 400 to a body of null or of the wrong type on both key routes', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    for (const body of [null, 7, 'text', []]) assert.equal((await call(obj, 'POST', '/v1/key', owner, body)).status, 400, `POST /v1/key with ${JSON.stringify(body)}`);
    const seal = await sealed();
    const woken = seal.rt.make();
    for (const body of [null, 7, 'text', []]) assert.equal((await call(woken, 'POST', '/v1/key/open', seal.owner, body)).status, 400, `POST /v1/key/open with ${JSON.stringify(body)}`);
  });

  it('refuses the right key from a revoked token, or from no token, with 401', async () => {
    const { rt, obj, owner, key } = await sealed();
    const { id } = (await (await call(obj, 'POST', '/v1/pair', undefined, { name: 'old laptop' })).json()) as { id: string };
    assert.equal((await call(obj, 'POST', `/v1/cards/pair-${id}/answer`, owner, { values: { choice: 'approve' } })).status, 200);
    const { token } = (await (await call(obj, 'GET', `/v1/pair/${id}`)).json()) as { token: string };
    const tokenId = token.split('.')[0]!;
    assert.equal((await call(obj, 'DELETE', `/v1/tokens/${tokenId}`, owner)).status, 200);
    const woken = rt.make();
    assert.equal((await call(woken, 'POST', '/v1/key/open', token, { key })).status, 401);
    assert.equal((await call(woken, 'POST', '/v1/key/open', undefined, { key })).status, 401);
    assert.equal((await info(woken)).locked, true);
    assert.equal((await call(woken, 'POST', '/v1/key/open', owner, { key })).status, 204);
  });

  it('keeps each socket through a lock, answers a message on it with the locked frame, and serves it again once opened', async () => {
    const { rt, obj, owner, key } = await sealed();
    assert.equal((await openSocket(obj, 'agent=s1', owner)).status, 200);
    const held = rt.sockets[0]!;
    const woken = rt.make();
    assert.equal(held.closed, undefined, 'a lock closes no socket');
    const refused = await openSocket(woken, 'agent=s1', owner);
    assert.equal(refused.status, 428);
    assert.equal(((await refused.json()) as { need?: string }).need, 'key');
    held.sent = [];
    await woken.webSocketMessage(held as never, JSON.stringify({ type: 'ack', card: 'x' }));
    assert.deepEqual(held.sent, [LOCKED_FRAME]);
    assert.equal(held.closed, undefined);
    assert.equal((await call(woken, 'POST', '/v1/key/open', owner, { key })).status, 204);
    held.sent = [];
    assert.equal((await call(woken, 'POST', '/v1/cards', owner, { id: 'after', agent: 's1', title: 'after the open', options: [{ id: 'o1', label: 'Yes' }] })).status, 201);
    await call(woken, 'POST', '/v1/cards/after/answer', owner, { values: { choice: 'o1' } });
    assert.ok(held.events().some((e) => e.card?.id === 'after'), 'the socket that stayed connected gets the answer after the open');
  });

  it('builds the inbox once when two opens overlap, so a socket kept through the lock hears the answer', async () => {
    const { rt, obj, owner, key } = await sealed();
    assert.equal((await openSocket(obj, 'agent=s1', owner)).status, 200);
    const held = rt.sockets[0]!;
    const woken = rt.make();
    const opens = await Promise.all([call(woken, 'POST', '/v1/key/open', owner, { key }), call(woken, 'POST', '/v1/key/open', owner, { key })]);
    assert.deepEqual(opens.map((r) => r.status), [204, 204]);
    held.sent = [];
    assert.equal((await call(woken, 'POST', '/v1/cards', owner, { id: 'both', agent: 's1', title: 'after two opens', options: [{ id: 'o1', label: 'Yes' }] })).status, 201);
    await call(woken, 'POST', '/v1/cards/both/answer', owner, { values: { choice: 'o1' } });
    assert.ok(held.events().some((e) => e.card?.id === 'both'), 'the socket kept through the lock gets the answer after two opens');
  });

  it('reads no live row to open an inbox whose cards have nothing due, and still closes one whose expiry passed', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const { rt, obj: first, owner, key } = await sealed();
    // Cards an agent waits on, and one that expires in an hour: every one of them keeps a live row.
    for (let i = 0; i < 40; i++) await call(first, 'POST', '/v1/cards', owner, { id: `w${i}`, agent: 's1', title: `card ${i}`, options: [{ id: 'o1', label: 'Yes' }] });
    await call(first, 'POST', '/v1/cards', owner, { id: 'later', agent: 's1', title: 'expires later', options: [{ id: 'o1', label: 'Yes' }], expiresAt: Date.now() + 3_600_000 });
    let obj = rt.make();
    let before = rt.liveRead();
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    assert.equal(rt.liveRead() - before, 0, 'the open read live rows while nothing was due');
    // Once the expiry passes, the open reads the live rows and closes the card at its own moment.
    t.mock.timers.setTime(1_000_000_000 + 3_600_000 + 1);
    obj = rt.make();
    before = rt.liveRead();
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    assert.ok(rt.liveRead() - before > 0);
    const card = ((await (await call(obj, 'GET', '/v1/cards/later', owner)).json()) as { card: { closed?: { kind: string; at: number } } }).card;
    assert.deepEqual(card.closed && { kind: card.closed.kind, at: card.closed.at }, { kind: 'expired', at: 1_000_000_000 + 3_600_000 });
  });

  it('opens the inbox when an expiry throws, ends the cards that come after it, and retries the one that failed', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const faults: Fault[] = [];
    const { rt, obj: first, owner, key } = await sealed({}, { faults });
    const card = (id: string, expiresAt: number) => ({ id, agent: 's1', title: id, options: [{ id: 'o1', label: 'Yes' }], expiresAt });
    await call(first, 'POST', '/v1/cards', owner, card('bad', 1_000_030_000));
    await call(first, 'POST', '/v1/cards', owner, card('good', 1_000_060_000));
    // The first card's row cannot be read at either missed moment, which is the failure an open has to survive.
    faults.push({ sql: /^SELECT value FROM docs WHERE collection = \? AND id = \?/, bound: ['cards', 'bad'], times: 2 });
    t.mock.timers.setTime(1_000_070_000);
    let obj = rt.make();
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204, 'the key still opens the inbox');
    const closed = async (o: Obj, id: string) => ((await (await call(o, 'GET', `/v1/cards/${id}`, owner)).json()) as { card: { closed?: { kind: string } } }).card.closed?.kind;
    assert.equal(await closed(obj, 'good'), 'expired', 'a card after the failing one still ends');
    assert.equal(await closed(obj, 'bad'), undefined, 'the card whose read failed is left for the retry');
    const at = rt.alarm();
    assert.ok(at !== undefined && at >= Date.now() + 60_000, `the retry is ${at === undefined ? 'missing' : `${(at - Date.now()) / 1000} s away`}`);
    // The failed work did not disappear: the next open ends the card, as the awake sweep would.
    obj = rt.make();
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    assert.equal(await closed(obj, 'bad'), 'expired');
  });

  it('retries a locked purge that did not clear after a minute, not after the floor', async (t) => {
    const rt = await duePurge(t);
    await rt.make().alarm();
    const at = rt.alarm();
    assert.ok(at !== undefined && at >= Date.now() + 60_000, `the next alarm is ${at === undefined ? 'missing' : `${(at - Date.now()) / 1000} s away`}`);
  });

  it('retries a locked inbox whose content deadline is due when the tell fails, and clears it when the tell works', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const faults: Fault[] = [];
    const { rt, obj: first, owner, key } = await sealed({}, { faults });
    // A card that expires in five minutes leaves a content deadline, which the object records while the inbox is open.
    await call(first, 'POST', '/v1/cards', owner, { id: 'due', agent: 's1', title: 'expires', options: [{ id: 'o1', label: 'Yes' }], expiresAt: 1_000_300_000 });
    t.mock.timers.setTime(1_000_300_001);
    let obj = rt.make();
    rt.take();
    // The tell cannot record that it happened, so the deadline it was for comes round again.
    faults.push({ sql: /^INSERT INTO seal \(k, v\) VALUES \('told'/ });
    await obj.alarm();
    const at = rt.alarm();
    assert.ok(at !== undefined && at >= Date.now() + 60_000, `the next alarm is ${at === undefined ? 'missing' : `${(at - Date.now()) / 1000} s away`}`);
    // With the tell working, it records itself and the due deadline leaves the alarm alone: only the card's own purge
    // is left, thirty days out.
    faults.length = 0;
    obj = rt.make();
    rt.take();
    await obj.alarm();
    assert.equal(rt.db.prepare("SELECT v FROM seal WHERE k = 'told'").all().length, 1);
    assert.ok(rt.alarm() === undefined || rt.alarm()! > Date.now() + 60_000);
  });

  it('keeps a locked purge retry through a request, rather than re-arming it at the floor', async (t) => {
    const rt = await duePurge(t);
    const obj = rt.make();
    await obj.alarm();
    const armed = rt.alarm();
    assert.ok(armed !== undefined && armed >= Date.now() + 60_000);
    // A request on the locked inbox schedules too, and must not move the retry it just earned.
    assert.equal((await call(obj, 'GET', '/v1/info')).status, 200);
    assert.equal(rt.alarm(), armed);
  });

  it('keeps a locked purge retry across an eviction, so a wake after it still waits a minute', async (t) => {
    const rt = await duePurge(t);
    let obj = rt.make();
    await obj.alarm();
    assert.ok(rt.alarm() !== undefined && rt.alarm()! >= Date.now() + 60_000);
    // The object hibernates between the failed run and the request, so nothing of that run is in memory any more.
    obj = rt.make();
    assert.equal((await call(obj, 'GET', '/v1/info')).status, 200);
    const at = rt.alarm();
    assert.ok(at !== undefined && at >= Date.now() + 60_000, `the woken request left the next alarm ${at === undefined ? 'unset' : `${(at - Date.now()) / 1000} s away`}`);
  });

  it('refuses a spawner token on the open route, as on every other HTTP route', async () => {
    const { rt, obj, owner, key } = await sealed();
    const made = (await (await call(obj, 'POST', '/v1/pair', undefined, { name: 'a machine', role: 'spawner', hosts: ['build'] })).json()) as { id: string };
    assert.equal((await call(obj, 'POST', `/v1/cards/pair-${made.id}/answer`, owner, { values: { choice: 'approve' } })).status, 200);
    const { token } = (await (await call(obj, 'GET', `/v1/pair/${made.id}`)).json()) as { token: string };
    assert.ok(token);
    const woken = rt.make();
    assert.equal((await call(woken, 'POST', '/v1/key/open', token, { key })).status, 403);
  });

  it('tells no socket after an open landed inside the locked alarm', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const { rt, obj, owner, key } = await sealed();
    await openSocket(obj, 'agent=s1', owner);
    await call(obj, 'POST', '/v1/cards', owner, { id: 'due', agent: 's1', title: 'expires', options: [{ id: 'o1', label: 'Yes' }], expiresAt: 1_000_060_000 });
    t.mock.timers.setTime(1_000_070_000);
    // The alarm had started while the inbox was locked; an open finished during its purge, so the tell must stand down.
    const target = obj as unknown as { tellLocked(now: number): void };
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    target.tellLocked(Date.now());
    const held = rt.sockets.at(-1)!;
    assert.deepEqual(held.sent.filter((m) => m === LOCKED_FRAME), []);
    assert.equal(rt.db.prepare("SELECT v FROM seal WHERE k = 'told'").all().length, 0);
  });

  it('keeps the same retry while a locked client keeps asking', async (t) => {
    const rt = await duePurge(t);
    await rt.make().alarm();
    const armed = rt.alarm();
    assert.ok(armed !== undefined && armed >= Date.now() + 60_000);
    // Two requests, half a minute apart, each on an object that was evicted since the last one: the retry stays put.
    for (const step of [30_000, 30_000]) {
      t.mock.timers.setTime(Date.now() + step);
      assert.equal((await call(rt.make(), 'GET', '/v1/info')).status, 200);
      assert.ok(rt.alarm()! <= armed, 'a request pushed the retry later');
    }
  });

  it('opens no row to open the inbox, and only the rows of a card it closes for an expiry that passed', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const { rt, obj: first, owner, key } = await sealed();
    for (let i = 0; i < 50; i++) await call(first, 'POST', '/v1/cards', owner, { id: `n${i}`, agent: 's1', title: `card ${i}`, options: [{ id: 'o1', label: 'Yes' }] });
    const vaultOf = (o: Obj) => (o as unknown as { vault: { openedRows: number } }).vault;
    let obj = rt.make();
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    assert.equal(vaultOf(obj).openedRows, 0, 'the open opened rows');
    await call(obj, 'POST', '/v1/cards', owner, { id: 'due', agent: 's1', title: 'expires', options: [{ id: 'o1', label: 'Yes' }], expiresAt: Date.now() + 60_000 });
    t.mock.timers.setTime(1_000_000_000 + 3_600_000);
    obj = rt.make();
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    const opened = vaultOf(obj).openedRows;
    assert.ok(opened > 0 && opened <= 6, `the expiry at the open opened ${opened} rows`);
  });

  it('finds with the search in memory what it found with the full-text table, and keeps no such table', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    const texts = ['Deploy the release to staging', 'Release notes: the deploy failed twice, deploy again', 'Rotate the staging key before the deploy', 'Lunch menu'];
    for (const [i, title] of texts.entries()) await call(obj, 'POST', '/v1/cards', owner, { id: `c${i}`, agent: 's1', title });
    const found = async (q: string) => ((await (await call(obj, 'GET', `/v1/search?q=${encodeURIComponent(q)}`, owner)).json()) as { card: { id: string } }[]).map((c) => c.card.id);
    const before = await Promise.all(['deploy', 'staging', 'rel', 'menu', 'nothing'].map(found));
    const key = newKey();
    await call(obj, 'POST', '/v1/key', owner, { key });
    const tables = (rt.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    assert.ok(!tables.some((t) => t.startsWith('search')), `the tables are ${tables.join(', ')}`);
    assert.deepEqual(await Promise.all(['deploy', 'staging', 'rel', 'menu', 'nothing'].map(found)), before);
    obj = rt.make();
    await call(obj, 'POST', '/v1/key/open', owner, { key });
    assert.deepEqual(await Promise.all(['deploy', 'staging', 'rel', 'menu', 'nothing'].map(found)), before);
  });

  it('stores no plaintext a person or an agent wrote, in SQLite or in R2', async () => {
    const older = await olderHosted();
    const { rt, owner } = older;
    let { obj } = older;
    const word = (field: string) => `zq${field}zq`;
    const fields = ['title', 'text', 'body', 'tagvalue', 'folder', 'filename', 'filebytes', 'choice', 'comment', 'remark', 'template', 'widget', 'guidance', 'session', 'harness', 'pane', 'hookurl', 'hookheader'];
    const src = `data:text/markdown;base64,${Buffer.from(`# ${word('filebytes')}`).toString('base64')}`;
    // Half the values go in before the seal, which must seal them, and half after.
    assert.equal((await call(obj, 'POST', '/v1/cards', owner, {
      id: 'c1', agent: 's1', title: word('title'), text: word('text'), tags: { topic: word('tagvalue') },
      origin: { harness: word('harness'), name: word('session'), cwd: `/home/${word('folder')}`, herdrPane: word('pane') },
      options: [{ id: word('choice'), label: 'Yes' }], attachments: [{ src, name: `${word('filename')}.md` }],
    })).status, 201);
    assert.equal((await call(obj, 'POST', '/v1/templates', owner, { name: 'release', source: `root = Text("${word('template')}")` })).status < 300, true);
    // An agent's answer webhook keeps the headers it gave.
    const { id: agentPairing } = (await (await call(obj, 'POST', '/v1/pair', undefined, { name: 'agent laptop' })).json()) as { id: string };
    assert.equal((await call(obj, 'POST', `/v1/cards/pair-${agentPairing}/answer`, owner, { values: { choice: 'approve' } })).status, 200);
    const { token: agent } = (await (await call(obj, 'GET', `/v1/pair/${agentPairing}`)).json()) as { token: string };
    const subscribed = await call(obj, 'POST', '/v1/cards', agent, { agent: 's1', kind: 'system', title: 'Subscribe', system: { type: 'subscribe', webhook: { url: 'https://example.com/hooks/abc', headers: { 'x-test': word('hookheader') } }, events: ['answer'] } });
    assert.ok(subscribed.status < 300, `the subscribe card: ${subscribed.status}`);
    // The test can see a word in plain form: before the seal, storage holds the title and the header as they came.
    assert.ok(dump(rt).includes(word('title')));
    assert.ok(dump(rt).includes(word('hookheader')));
    const key = newKey();
    assert.equal((await call(obj, 'POST', '/v1/key', owner, { key })).status, 204);
    obj = rt.make();
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    assert.equal((await call(obj, 'POST', '/v1/cards', owner, { id: 'c2', agent: 's1', title: 'second', body: `root = Text("${word('body')}")`, options: [{ id: 'o1', label: 'Yes' }] })).status, 201);
    assert.equal((await call(obj, 'POST', '/v1/cards/c1/answer', owner, { values: { choice: word('choice') }, comment: word('comment'), comments: [{ quote: word('text'), text: word('remark') }] })).status, 200);
    assert.ok((await call(obj, 'POST', '/v1/widgets', owner, { name: 'gauge', source: `root = Text("${word('widget')}")` })).status < 300);
    assert.ok((await call(obj, 'POST', '/v1/guidance', owner, { replace_all_with: word('guidance'), message: 'new guidance' })).status < 300);
    assert.ok((await call(obj, 'POST', '/v1/webhooks', owner, { hook: 'answer.saved', url: `https://${word('hookurl')}.example/hook` })).status < 300);
    const vapid = ((await (await call(obj, 'GET', '/v1/push', owner)).json()) as { publicKey: string }).publicKey;
    assert.ok(vapid);
    // A token's name and a pairing's name, hosts and machines stay readable, since sign-in reads them while locked.
    const { id: pairing } = (await (await call(obj, 'POST', '/v1/pair', undefined, { name: word('pairingname'), role: 'spawner', hosts: [word('pairinghost')] })).json()) as { id: string };
    assert.equal((await call(obj, 'POST', `/v1/cards/pair-${pairing}/answer`, owner, { values: { choice: 'approve' } })).status, 200);
    const all = dump(rt);
    const shown = fields.filter((f) => all.includes(word(f)));
    assert.deepEqual(shown, [], `storage holds these in plain form: ${shown.join(', ')}`);
    assert.deepEqual(['pairingname', 'pairinghost'].filter((f) => all.includes(word(f))), ['pairingname', 'pairinghost'], 'a token row and a pairing row are readable by design');
    // Every readable field is one SPEC.md lists, and each place it lists shows up.
    const shownFields = readableFields(rt);
    for (const [place, keys] of Object.entries(shownFields)) {
      assert.ok(READABLE[place], `storage holds readable rows in ${place}, which SPEC.md does not list`);
      const unlisted = [...keys].filter((k) => !READABLE[place]!.includes(k));
      assert.deepEqual(unlisted, [], `readable fields of ${place} that SPEC.md does not list`);
    }
    assert.deepEqual(Object.keys(shownFields).sort(), ['answers readable', 'cards readable', 'envelope', 'live', 'meta', 'pairings', 'seal', 'summaries item', 'summaries readable', 'tokens']);
    assert.ok(!all.includes(key), 'storage holds the key');
    // The push signing key is the private half the inbox made: no JWK field of it rests in plain form.
    assert.ok(!/"d":"/.test(all), 'storage holds a private key in plain form');
    // The inbox still reads every one of them back.
    const detail = (await (await call(obj, 'GET', '/v1/cards/c1', owner)).json()) as { card: { title: string; attachments: { id: string }[] } };
    assert.equal(detail.card.title, word('title'));
    assert.equal(await (await call(obj, 'GET', `/v1/attachments/${detail.card.attachments[0]!.id}`, owner)).text(), `# ${word('filebytes')}`);
  });

  it('purges on time while locked, and the alarm it arms is never now or past', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    // A fixed key fixes the page of each summary. 'due' is purged at the open, which rewrites its page, so the test
    // needs 'old' on another one.
    const { rt, obj: first, owner, key } = await sealed({}, {}, encodeKey(new Uint8Array(32).fill(7)));
    const rows = RowKeys.derive(parseInboxKey(key)!);
    const pageOf = (id: string) => parseInt(rows.rowId('summaries', id).slice(0, 8), 16) % 8;
    assert.notEqual(pageOf('old'), pageOf('due'));
    const pages = () => storedPages(rt.db, rows, 'object-1');
    const src = `data:text/markdown;base64,${Buffer.from('# old').toString('base64')}`;
    await call(first, 'POST', '/v1/cards', owner, { id: 'old', agent: 's1', title: 'old card', attachments: [{ src, name: 'old.md' }] });
    // Content work a locked inbox cannot do: a card whose expiry passes while it is locked.
    await call(first, 'POST', '/v1/cards', owner, { id: 'due', agent: 's1', title: 'expires', options: [{ id: 'o1', label: 'Yes' }], expiresAt: Date.now() + 60_000 });
    // Content work that a locked inbox cannot do: an answer webhook that keeps failing.
    await call(first, 'POST', '/v1/webhooks', owner, { hook: 'answer.saved', url: 'https://hook.example/answer' });
    assert.equal(rt.blobs.size, 1);
    t.mock.timers.setTime(1_000_000_000 + PURGE_AFTER_MS + 60_000);
    const obj = rt.make();
    rt.take();
    let runs = 0;
    for (let i = 0; i < 5; i++) {
      await obj.alarm();
      runs++;
      const at = rt.take();
      if (at !== undefined) assert.ok(at > Date.now(), `the locked alarm was armed for ${at - Date.now()} ms from now`);
    }
    assert.equal(runs, 5);
    assert.equal(rt.blobs.size, 0, 'the purge deleted the card\'s file');
    // The purged card's summary sits in a sealed page the locked inbox could not rewrite: the page names it as dropped.
    assert.ok(pages().some((p) => p.dropped.includes('old') && p.held.includes('old')));
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    // Both cards were past their purge time, so the open's state has neither.
    const ids = ((await (await call(obj, 'GET', '/v1/state', owner)).json()) as { cards: { id: string }[] }).cards.map((c) => c.id);
    assert.deepEqual(ids.filter((id) => id === 'old' || id === 'due'), []);
    assert.equal((await call(obj, 'GET', '/v1/cards/old', owner)).status, 404);
    // That state read every page, which wrote the drop into the sealed value: no page names it, and none holds it.
    assert.deepEqual(pages().flatMap((p) => p.dropped), []);
    assert.deepEqual(pages().flatMap((p) => p.held).filter((id) => id === 'old' || id === 'due'), []);
  });

  it('while locked, keeps the file a card still lists, and deletes the others on the list once their delete works', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const { rt, obj: first, owner } = await sealed();
    const src = `data:text/markdown;base64,${Buffer.from('# notes').toString('base64')}`;
    const post = async (id: string) => {
      const res = await call(first, 'POST', '/v1/cards', owner, { id, agent: 's1', title: id, attachments: [{ src, name: 'notes.md' }] });
      return ((await res.json()) as { attachments: { id: string }[] }).attachments[0]!.id;
    };
    const old = await post('old');
    t.mock.timers.setTime(1_000_000_000 + PURGE_AFTER_MS);
    const kept = await post('kept.0');
    const list = () => (rt.db.prepare("SELECT value FROM docs WHERE collection = 'meta' AND id = 'pending-file-deletes'").all() as { value: string }[]).flatMap((r) => JSON.parse(r.value) as string[]);
    const stored = () => [...rt.blobs.keys()].map((k) => (k.endsWith(kept) ? 'kept' : k.endsWith(old) ? 'old' : k)).sort();
    // The list names the file of a card that stayed, as after a purge that stopped before it deleted the card.
    rt.db.prepare("INSERT INTO docs (collection, id, value) VALUES ('meta', 'pending-file-deletes', ?)").run(JSON.stringify([kept]));
    const remove = rt.blobs.delete.bind(rt.blobs);
    rt.blobs.delete = () => { throw new Error('R2 is down'); };
    const obj = rt.make();
    await obj.alarm();
    assert.deepEqual([stored(), list(), (await info(obj)).locked], [['kept', 'old'], [old], true]);
    rt.blobs.delete = remove;
    await obj.alarm();
    assert.deepEqual([stored(), list()], [['kept'], []]);
  });

  it('closes a card that expired while locked at its own expiry, before any route reads it', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const { rt, obj: first, owner, key } = await sealed();
    await call(first, 'POST', '/v1/cards', owner, { id: 'e1', agent: 's1', title: 'expiring', options: [{ id: 'o1', label: 'Yes' }], expiresAt: Date.now() + 60_000 });
    const expiresAt = ((await (await call(first, 'GET', '/v1/cards/e1', owner)).json()) as { card: { expiresAt?: number } }).card.expiresAt;
    assert.ok(expiresAt, 'the card has an expiry');
    t.mock.timers.setTime(expiresAt + 3_600_000);
    const obj = rt.make();
    await obj.alarm();
    assert.equal((await call(obj, 'GET', '/v1/cards/e1', owner)).status, 428);
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    const card = ((await (await call(obj, 'GET', '/v1/cards/e1', owner)).json()) as { card: { closed?: { at?: number; kind?: string } } }).card;
    assert.equal(card.closed?.at, expiresAt);
  });

  it('stores each write sealed within the call that makes it, and a failed write fails the request and leaves memory as storage has it', async () => {
    const { rt, obj, owner } = await sealed();
    assert.equal((await call(obj, 'POST', '/v1/cards', owner, { id: 'w1', agent: 's1', title: 'stored before the answer' })).status, 201);
    const row = rt.db.prepare("SELECT COUNT(*) AS n FROM docs WHERE collection = 'cards'").get() as { n: number };
    assert.equal(row.n, 1);
    // A write that fails at the database: the request fails, as on an inbox that is not sealed.
    const prepare = rt.db.prepare.bind(rt.db);
    let failed = false;
    rt.db.prepare = ((q: string) => {
      if (!failed && /^INSERT INTO docs/.test(q)) { failed = true; throw new Error('disk full'); }
      return prepare(q);
    }) as typeof rt.db.prepare;
    try {
      assert.equal((await call(obj, 'POST', '/v1/cards', owner, { id: 'w2', agent: 's1', title: 'not stored' })).status, 500);
    } finally {
      rt.db.prepare = prepare;
    }
    assert.ok(failed);
    assert.equal((await info(obj)).locked, false);
    assert.equal((await call(obj, 'GET', '/v1/cards/w2', owner)).status, 404, 'memory holds no card that storage lacks');
    assert.equal((await call(obj, 'GET', '/v1/cards/w1', owner)).status, 200);
  });

  it('sends a socket frame only after the rows it speaks of are stored', async () => {
    const { rt, obj, owner } = await sealed();
    await openSocket(obj, 'agent=s1', owner);
    const ws = rt.sockets[0] as FakeSocket;
    ws.sent = [];
    let storedWhenSent: number | undefined;
    const send = ws.send.bind(ws);
    ws.send = (text: string) => {
      storedWhenSent ??= (rt.db.prepare("SELECT COUNT(*) AS n FROM docs WHERE collection = 'cards'").get() as { n: number }).n;
      send(text);
    };
    await call(obj, 'POST', '/v1/cards', owner, { id: 'f1', agent: 's1', title: 'framed', options: [{ id: 'o1', label: 'Yes' }] });
    await call(obj, 'POST', '/v1/cards/f1/answer', owner, { values: { choice: 'o1' } });
    assert.ok(ws.sent.length, 'the agent got a frame');
    assert.equal(storedWhenSent, 1);
  });

  it('drops the opened rows when it forgets the key', async () => {
    const { obj, owner } = await sealed();
    await call(obj, 'POST', '/v1/cards', owner, { id: 'm1', agent: 's1', title: 'kept in memory while open' });
    const vault = (obj as unknown as { vault: { lock(): void; rows: Map<string, Map<string, string>> } }).vault;
    assert.ok(vault.rows.get('cards')?.size);
    vault.lock();
    assert.equal(vault.rows.size, 0);
  });

  it('writes the key into no log line, error message, response or telemetry record', async (t) => {
    const lines: string[] = [];
    for (const m of ['log', 'error', 'warn', 'info', 'debug'] as const) t.mock.method(console, m, (...args: unknown[]) => { lines.push(args.map(String).join(' ')); });
    const points: string[] = [];
    const older = await olderHosted({ TELEMETRY: { writeDataPoint: (p: unknown) => { points.push(JSON.stringify(p)); } } });
    const { rt, owner } = older;
    let { obj } = older;
    const key = newKey();
    const bodies: string[] = [];
    const send = async (o: Obj, method: string, path: string, body?: unknown) => { const r = await call(o, method, path, owner, body); bodies.push(`${r.status} ${await r.text()}`); return r; };
    await send(obj, 'POST', '/v1/key', { key });
    await send(obj, 'POST', '/v1/key', { key });
    await send(obj, 'POST', '/v1/cards', { id: 'k1', agent: 's1', title: 'q' });
    obj = rt.make();
    await send(obj, 'GET', '/v1/state');
    await send(obj, 'POST', '/v1/key/open', { key: `${key.slice(0, 42)}A` === key ? `${key.slice(0, 42)}B` : `${key.slice(0, 42)}A` });
    await send(obj, 'POST', '/v1/key/open', { key });
    await obj.alarm();
    // A row that does not open names no key in its error.
    rt.db.prepare("UPDATE docs SET value = json_set(value, '$.sealed', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA') WHERE collection = 'cards'").run();
    obj = rt.make();
    await send(obj, 'POST', '/v1/key/open', { key });
    await send(obj, 'GET', '/v1/cards/k1');
    const raw = Buffer.from(key, 'base64url');
    const forms = [key, raw.toString('base64'), raw.toString('hex')];
    for (const text of [...lines, ...points, ...bodies]) for (const f of forms) assert.ok(!text.includes(f), `a log line, response or data point holds the key: ${text.slice(0, 80)}`);
    assert.ok(bodies.some((b) => b.startsWith('500')), 'the row that did not open failed its request');
  });

  it('rewrites a version-4 sealed summary store to version 5 on open, with its series and answer intact', async () => {
    const { rt, obj: first, owner, key } = await sealed();
    await call(first, 'POST', '/v1/cards', owner, { id: 'nightly', agent: 'claude:run-7', kind: 'ask', title: 'Which filter?', priority: 'now', series: 'friction-report' });
    await call(first, 'POST', '/v1/cards/nightly/answer', owner, { comment: 'The last one.' });
    await call(first, 'GET', '/v1/state', owner);

    const keys = RowKeys.derive(parseInboxKey(key)!);
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const pageRows = () => rt.db.prepare("SELECT id, value FROM docs WHERE collection = 'summaries'").all() as { id: string; value: string }[];
    const opened = (row: { id: string; value: string }) => {
      const env = JSON.parse(row.value) as { sealed: string; readable: Record<string, unknown> };
      const [name, text] = JSON.parse(dec.decode(keys.open(valuePlace('object-1', 'summaries', row.id), base64.decode(env.sealed)))) as [string, string];
      return { env, name, list: JSON.parse(text) as [string, string][] };
    };
    const summaries = () => pageRows().flatMap((row) => opened(row).list.map(([, text]) => JSON.parse(text) as { id: string; title: string; agent: string; series?: string; answer?: { version: number } }));
    assert.equal(summaries().find((s) => s.id === 'nightly')?.series, 'friction-report');

    // The pages a version 4 lane wrote have no `series`, and the meta row names version 4.
    for (const row of pageRows()) {
      const page = opened(row);
      const old = page.list.map(([id, text]) => { const summary = JSON.parse(text) as Record<string, unknown>; delete summary.series; return [id, JSON.stringify(summary)]; });
      const value = keys.seal(valuePlace('object-1', 'summaries', row.id), enc.encode(JSON.stringify([page.name, JSON.stringify(old)])));
      rt.db.prepare("UPDATE docs SET value = ? WHERE collection = 'summaries' AND id = ?").run(JSON.stringify({ ...page.env, sealed: base64.encode(value) }), row.id);
    }
    const meta = JSON.parse((rt.db.prepare("SELECT value FROM docs WHERE collection = 'meta' AND id = 'summaries'").get() as { value: string }).value) as { version: number };
    meta.version = 4;
    rt.db.prepare("UPDATE docs SET value = ? WHERE collection = 'meta' AND id = 'summaries'").run(JSON.stringify(meta));
    assert.equal(summaries().find((s) => s.id === 'nightly')?.series, undefined);

    const obj = rt.make();
    assert.equal((await call(obj, 'POST', '/v1/key/open', owner, { key })).status, 204);
    const next = JSON.parse((rt.db.prepare("SELECT value FROM docs WHERE collection = 'meta' AND id = 'summaries'").get() as { value: string }).value) as { version: number };
    assert.equal(next.version, 5);
    const nightly = summaries().find((s) => s.id === 'nightly');
    assert.equal(nightly?.title, 'Which filter?');
    assert.equal(nightly?.agent, 'claude:run-7');
    assert.equal(nightly?.series, 'friction-report');
    assert.equal(nightly?.answer?.version, 1);
    const shown = ((await (await call(obj, 'GET', '/v1/state', owner)).json()) as { cards: { id: string; series?: string }[] }).cards.find((c) => c.id === 'nightly');
    assert.equal(shown?.series, 'friction-report');
  });

  it('behaves as before on an inbox that is not sealed', async () => {
    const rt = runtime();
    const obj = rt.make();
    const owner = await init(obj);
    await call(obj, 'POST', '/v1/cards', owner, { id: 'p1', agent: 's1', title: 'plain card' });
    assert.ok(dump(rt).includes('plain card'));
    const tables = (rt.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    assert.ok(tables.includes('search'));
    assert.equal((await call(rt.make(), 'GET', '/v1/cards/p1', owner)).status, 200);
  });
});
