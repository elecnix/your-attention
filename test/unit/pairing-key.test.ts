// A session that pairs with a sealed inbox sends its public key, and the owner's approval carries the inbox key sealed
// to it. The inbox moves that sealed key to the pairing record and hands it over with the token, and never stores it
// in the answer, a remark, the history or a webhook payload.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHandler } from '../../src/core/http.ts';
import { Inbox } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import { newSealKeys, openSealed, sealValue } from '../../src/core/sealed.ts';

async function setup() {
  const store = new MemoryStorage();
  const posts: string[] = [];
  const inbox = new Inbox(store, Date.now, undefined, { fetch: async (_url, init) => { posts.push(String(init?.body ?? '')); return new Response('ok'); } });
  const handle = createHandler(inbox, { heartbeatMs: 50 });
  const owner = (await inbox.createToken('page', 'owner')).secret;
  const call = async (method: string, path: string, opts: { token?: string; body?: unknown } = {}) =>
    handle(new Request(`http://inbox.test${path}`, {
      method,
      headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }));
  return { store, inbox, call, owner, posts };
}

const K = 'A'.repeat(42) + 'Q';

describe('a pairing that carries the inbox key', () => {
  it('shows the public key on the pairing card, seals nothing itself, and hands the sealed key over with the token once', async () => {
    const { store, call, owner } = await setup();
    const keys = await newSealKeys();
    const res = await call('POST', '/v1/pair', { body: { name: 'laptop session', publicKey: keys.publicKey } });
    assert.equal(res.status, 201);
    const { id } = (await res.json()) as { id: string };
    const detail = (await (await call('GET', `/v1/cards/pair-${id}`, { token: owner })).json()) as { card: { publicKey?: JsonWebKey } };
    assert.deepEqual(detail.card.publicKey, keys.publicKey);
    // Not in the state summaries.
    const state = JSON.stringify(await (await call('GET', '/v1/state', { token: owner })).json());
    assert.ok(!state.includes(String(keys.publicKey.n)));
    const sealed = await sealValue(keys.publicKey, K);
    assert.equal((await call('POST', `/v1/cards/pair-${id}/answer`, { token: owner, body: { values: { choice: 'approve' }, key: sealed } })).status, 200);
    const done = (await (await call('GET', `/v1/pair/${id}`)).json()) as { status: string; token?: string; key?: unknown };
    assert.equal(done.status, 'approved');
    assert.ok(done.token);
    assert.deepEqual(done.key, sealed);
    assert.equal(await openSealed(keys.privateKey, done.key as never), K);
    // Collected once: the token and the key leave the record together.
    const again = (await (await call('GET', `/v1/pair/${id}`)).json()) as { token?: string; key?: unknown };
    assert.equal(again.token, undefined);
    assert.equal(again.key, undefined);
    // The answer, its history and every other row hold no part of the sealed key.
    const answer = JSON.stringify(store.get('answers', `pair-${id}`));
    assert.ok(!answer.includes(sealed.data), 'the answer holds the sealed key');
    assert.ok(!JSON.stringify(store.list('cards')).includes(sealed.data));
  });

  it('refuses a key on a card that is not a pending pairing card with a public key', async () => {
    const { call, owner } = await setup();
    const keys = await newSealKeys();
    const sealed = await sealValue(keys.publicKey, K);
    await call('POST', '/v1/cards', { token: owner, body: { id: 'c1', agent: 's1', title: 'q', options: [{ id: 'approve', label: 'Yes' }] } });
    assert.equal((await call('POST', '/v1/cards/c1/answer', { token: owner, body: { values: { choice: 'approve' }, key: sealed } })).status, 400);
    const { id } = (await (await call('POST', '/v1/pair', { body: { name: 'no key session' } })).json()) as { id: string };
    assert.equal((await call('POST', `/v1/cards/pair-${id}/answer`, { token: owner, body: { values: { choice: 'approve' }, key: sealed } })).status, 400);
    assert.equal(((await (await call('GET', `/v1/pair/${id}`)).json()) as { status: string }).status, 'pending');
  });

  it('refuses a key with a choice other than approve, and a key that is not a sealed value', async () => {
    const { call, owner } = await setup();
    const keys = await newSealKeys();
    const { id } = (await (await call('POST', '/v1/pair', { body: { name: 'session', publicKey: keys.publicKey } })).json()) as { id: string };
    assert.equal((await call('POST', `/v1/cards/pair-${id}/answer`, { token: owner, body: { values: { choice: 'deny' }, key: await sealValue(keys.publicKey, K) } })).status, 400);
    assert.equal((await call('POST', `/v1/cards/pair-${id}/answer`, { token: owner, body: { values: { choice: 'approve' }, key: K } })).status, 400);
    assert.equal(((await (await call('GET', `/v1/pair/${id}`)).json()) as { status: string }).status, 'pending');
  });

  it('refuses a public key that is not an RSA public key', async () => {
    const { call } = await setup();
    assert.equal((await call('POST', '/v1/pair', { body: { name: 's', publicKey: { kty: 'EC' } } })).status, 400);
    const keys = await newSealKeys();
    assert.equal((await call('POST', '/v1/pair', { body: { name: 's', publicKey: { ...keys.publicKey, d: 'x' } } })).status, 400);
  });

  it('accepts an approval without a key from an older owner client, and the session gets its token and no key', async () => {
    const { call, owner } = await setup();
    const keys = await newSealKeys();
    const { id } = (await (await call('POST', '/v1/pair', { body: { name: 'session', publicKey: keys.publicKey } })).json()) as { id: string };
    assert.equal((await call('POST', `/v1/cards/pair-${id}/answer`, { token: owner, body: { values: { choice: 'approve' } } })).status, 200);
    const done = (await (await call('GET', `/v1/pair/${id}`)).json()) as { token?: string; key?: unknown };
    assert.ok(done.token);
    assert.equal('key' in done, false);
  });

  it('sends no part of the sealed key to an answer webhook', async () => {
    const { call, owner, posts, inbox } = await setup();
    await inbox.addWebhook('answer.saved', 'https://hook.example/answer', 'secret-1');
    const keys = await newSealKeys();
    const { id } = (await (await call('POST', '/v1/pair', { body: { name: 'session', publicKey: keys.publicKey } })).json()) as { id: string };
    const sealed = await sealValue(keys.publicKey, K);
    await call('POST', `/v1/cards/pair-${id}/answer`, { token: owner, body: { values: { choice: 'approve' }, key: sealed } });
    await Promise.allSettled([...inbox.deliveries]);
    assert.ok(!posts.some((p) => p.includes(sealed.data)));
  });
});
