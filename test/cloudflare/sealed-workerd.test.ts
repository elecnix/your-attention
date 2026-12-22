// A sealed inbox on workerd itself, where node:crypto's synchronous AES-256-GCM, HMAC and HKDF seal and open each row:
// seal, then restart wrangler dev on the same storage so the object starts without its key, then open and read back.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { encodeKey } from '../../src/core/store-seal.ts';
import { bearer, runWrangler, seedInvite, startHosted } from './wrangler-dev.ts';

const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-sealed-'));
let dev: Awaited<ReturnType<typeof startHosted>> | undefined;

/** Start the hosted build on the shared storage folder, and return its address. */
async function start(): Promise<string> {
  dev = await startHosted(persist);
  return dev.base;
}

async function stop(): Promise<void> {
  await dev?.stop();
  dev = undefined;
}

// A test that fails half way still ends its wrangler, which would otherwise keep this file's process alive.
afterEach(stop);

after(() => {
  fs.rmSync(persist, { recursive: true, force: true });
});

describe('a sealed inbox on workerd', () => {
  it('is sealed when POST /new answers, and a request without a whole key is refused before it spends the invite', async () => {
    const invite = 'create-code-0123456789ab';
    seedInvite(persist, invite, 1);
    const base = await start();
    const create = (body: unknown) => fetch(`${base}/new`, { method: 'POST', body: JSON.stringify(body) });
    const key = encodeKey(crypto.getRandomValues(new Uint8Array(32)));
    const made = await create({ invite, key });
    assert.equal(made.status, 201);
    const { url, login } = (await made.json()) as { url: string; login: string };
    // Nothing has called POST /v1/key, so only the creation can have sealed it.
    const info = (await (await fetch(`${url}v1/info`)).json()) as { sealed: boolean; locked: boolean };
    assert.deepEqual([info.sealed, info.locked], [true, false]);
    assert.ok(!login.includes(key), 'the answer does not repeat the key');
    const call = bearer(url, decodeURIComponent(login.split('#token=')[1] ?? ''));
    assert.equal((await call('POST', 'v1/key/open', { key })).status, 204);
    assert.equal((await call('POST', 'v1/key/open', { key: encodeKey(crypto.getRandomValues(new Uint8Array(32))) })).status, 403);
    const spare = 'unspent-code-0123456789ab';
    seedInvite(persist, spare, 1);
    // The last character of a 43-character key leaves two bits clear, so a key that ends in B is not one.
    for (const bad of [undefined, null, '', key.slice(0, 42), `${key}A`, `${'A'.repeat(42)}B`]) {
      const res = await create({ invite: spare, key: bad });
      assert.equal(res.status, 400, String(bad));
      assert.deepEqual(await res.json(), { error: 'key must be 43 characters of base64url' });
    }
    assert.equal((await create({ invite: spare, key })).status, 201, 'the refusals left the one use of the code');
  });

  it('seals with node:crypto, starts locked after a restart, and opens to read back what it sealed', async () => {
    const invite = 'invite:sealed-code-0123456789ab';
    seedInvite(persist, 'sealed-code-0123456789ab', 1);
    // The value holds a space, which a shell would split: the store has to read back exactly what the seed wrote.
    assert.equal(runWrangler(['kv', 'key', 'get', invite, '--binding', 'INVITES', '--local', '--persist-to', persist]).stdout.trim(), '1 2099-01-01T00:00:00Z');
    let base = await start();
    const key = encodeKey(crypto.getRandomValues(new Uint8Array(32)));
    const made = (await (await fetch(`${base}/new`, { method: 'POST', body: JSON.stringify({ invite: 'sealed-code-0123456789ab', key }) })).json()) as { url: string; login: string };
    const token = decodeURIComponent(made.login.split('#token=')[1] ?? '');
    const at = (b: string) => made.url.replace(/^http:\/\/[^/]+/, b);
    const call = (b: string, method: string, route: string, body?: unknown) => bearer(at(b), token)(method, route, body);
    assert.equal((await call(base, 'POST', 'v1/key', { key })).status, 409, 'the inbox was sealed as it was created');
    assert.equal((await call(base, 'POST', 'v1/cards', { id: 'w1', agent: 's1', title: 'sealed on workerd', options: [{ id: 'o1', label: 'Yes' }] })).status, 201);
    assert.equal((await call(base, 'POST', 'v1/cards/w1/answer', { values: { choice: 'o1' } })).status, 200);
    await stop();
    base = await start();
    const info = (await (await call(base, 'GET', 'v1/info')).json()) as { sealed: boolean; locked: boolean };
    assert.deepEqual([info.sealed, info.locked], [true, true]);
    assert.equal((await call(base, 'GET', 'v1/cards/w1')).status, 428);
    assert.equal((await call(base, 'POST', 'v1/key/open', { key: encodeKey(crypto.getRandomValues(new Uint8Array(32))) })).status, 403);
    assert.equal((await call(base, 'POST', 'v1/key/open', { key })).status, 204);
    const detail = (await (await call(base, 'GET', 'v1/cards/w1')).json()) as { card: { title: string }; answer?: { values?: { choice?: string } } };
    assert.equal(detail.card.title, 'sealed on workerd');
    assert.equal(detail.answer?.values?.choice, 'o1');
    const hits = (await (await call(base, 'GET', 'v1/search?q=workerd')).json()) as { card: { id: string } }[];
    assert.deepEqual(hits.map((h) => h.card.id), ['w1']);
  });
});
