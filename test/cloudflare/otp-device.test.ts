// The hosted inbox's one-time code keys: the person's device seals each key, so a storage dump plus the Worker secret
// opens nothing, and a code comes back only from a device with a connection open. The dump is the sentence this change
// exists to make true: an operator that reads every row the Durable Object stores cannot compute a code.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { call, init, runtime, until } from './object-harness.ts';
import { base32Decode, base32Encode, keyChecksum, MINT_MS, totp, type OtpApproval, type OtpMint } from '../../src/core/otp.ts';
import { newSealKeys, openSealed, sealValue } from '../../src/core/sealed.ts';
import type { Answer } from '../../src/core/types.ts';

const RFC_KEY = new TextEncoder().encode('12345678901234567890');
const KEY_TEXT = base32Encode(RFC_KEY);
const CHECKSUM = await keyChecksum(RFC_KEY);
const SECRET = 'the-worker-secret-an-operator-holds';
const SESSION = 's1';

const otpBody = (publicKey: JsonWebKey, key = 'npm') =>
  `root = Card([npm])\nnpm = widget otp ${JSON.stringify({ name: 'NPM_OTP', key, purpose: 'npm stage publish your-attention@1.4.0', publicKey: JSON.stringify(publicKey) })}`;

async function hosted(extra: Record<string, unknown> = {}) {
  const rt = runtime(extra);
  const obj = rt.make();
  const owner = await init(obj);
  return { rt, obj, owner };
}

/** Register a device, as the page does when it turns on one-time codes. */
async function register(obj: Awaited<ReturnType<typeof hosted>>['obj'], owner: string, id: string, pair: { publicKey: JsonWebKey }) {
  const res = await call(obj, 'PUT', `/v1/otp/devices/${id}`, owner, { name: 'the page', publicKey: JSON.stringify(pair.publicKey) });
  assert.equal(res.status, 201, `the device was registered: ${await res.clone().text()}`);
}

/** Enroll a key the device sealed, as the enrolling client does. */
async function enroll(obj: Awaited<ReturnType<typeof hosted>>['obj'], owner: string, device: string, pair: { publicKey: JsonWebKey }, label = 'npm', allow = [SESSION]) {
  const wrapped = await sealValue(pair.publicKey, KEY_TEXT);
  return call(obj, 'PUT', `/v1/otp/keys/${label}`, owner, { device, wrapped, checksum: CHECKSUM, allow });
}

/** Post a card for the key and approve its one code, as the person does on the page. */
async function approve(obj: Awaited<ReturnType<typeof hosted>>['obj'], owner: string, publicKey: JsonWebKey, key = 'npm'): Promise<string> {
  const posted = await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: SESSION, title: 'Publish 1.4.0 to npm?', body: otpBody(publicKey, key) });
  assert.equal(posted.status, 201, `the card was posted: ${await posted.clone().text()}`);
  const answer = await call(obj, 'POST', '/v1/cards/c1/answer', owner, { values: { NPM_OTP: 'approve' } });
  assert.equal(answer.status, 200, `the answer was saved: ${await answer.clone().text()}`);
  return (((await answer.json()) as Answer).values['NPM_OTP'] as OtpApproval).ticket;
}

/** Open the page socket that says which device it holds the key for. */
async function pageOn(rt: ReturnType<typeof runtime>, obj: Awaited<ReturnType<typeof hosted>>['obj'], owner: string, device: string) {
  const res = await obj.fetch(new Request(`https://inbox/v1/ws?page=1&viewer=tab-1&device=${device}`, { headers: { upgrade: 'websocket', cookie: `ya_token=${encodeURIComponent(owner)}` } }));
  assert.equal(res.status, 200, 'the owner cookie opens the page socket');
  return rt.sockets.at(-1)!;
}

describe('a hosted inbox keeps one-time code keys sealed to a device', () => {
  it('holds nothing that its storage dump plus OTP_KEY_SECRET opens', async () => {
    const { rt, obj, owner } = await hosted({ OTP_KEY_SECRET: SECRET });
    const d = await newSealKeys();
    await register(obj, owner, 'page-1', d);
    await enroll(obj, owner, 'page-1', d);
    // Everything the Durable Object stores, as the operator with the database reads it.
    const rows = rt.db.prepare('SELECT collection, id, value FROM docs').all() as { collection: string; id: string; value: string }[];
    const text = rows.map((r) => r.value).join('\n');
    assert.ok(rows.some((r) => r.collection === 'otpsealed' && r.value.includes('"wraps"')), 'the inbox stores the sealed key, so the search is not vacuous');
    assert.ok(!text.includes(KEY_TEXT), 'the dump holds the key text');
    assert.ok(!text.includes(JSON.stringify(RFC_KEY)), 'the dump holds the key bytes');
    // The derivation the Worker secret allowed before this change: HKDF over the secret and the inbox id, then AES-GCM.
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), 'HKDF', false, ['deriveKey']);
    const wrapping = await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('object-1'), info: new TextEncoder().encode('your-attention one-time code keys v1') },
      base, { name: 'AES-GCM', length: 256 }, false, ['decrypt'],
    );
    const sealed = rows.filter((r) => r.collection === 'otpsealed');
    assert.equal(sealed.length, 1, 'one row holds the sealed key');
    const value = JSON.parse(sealed[0]!.value) as { iv?: string; data?: string; wraps?: Record<string, { key: string; iv: string; data: string }> };
    assert.equal(value.iv, undefined, 'no row is the old AES-GCM blob the Worker secret opens');
    const wraps = Object.values(value.wraps ?? {});
    assert.equal(wraps.length, 1);
    // Nothing in the row opens under the Worker secret: neither the wrapped AES key nor the ciphertext it seals.
    for (const wrap of wraps) {
      for (const part of [wrap.key, wrap.data]) {
        await assert.rejects(async () => crypto.subtle.decrypt({ name: 'AES-GCM', iv: Uint8Array.from(atob(wrap.iv), (c) => c.charCodeAt(0)) }, wrapping, Uint8Array.from(atob(part), (c) => c.charCodeAt(0))));
      }
    }
    // The inbox names the holder, and says a code needs a device.
    const list = (await (await call(obj, 'GET', '/v1/otp/keys', owner)).json()) as { mode?: string; holder?: string; keys?: { label: string; wraps?: string[] }[] };
    assert.equal(list.mode, 'device');
    assert.match(list.holder ?? '', /cannot open/);
    assert.deepEqual(list.keys?.[0]?.wraps, ['page-1']);
  });

  it('keeps keys without OTP_KEY_SECRET, which the Worker no longer needs for them', async () => {
    const { obj, owner } = await hosted();
    const d = await newSealKeys();
    await register(obj, owner, 'page-1', d);
    assert.equal((await enroll(obj, owner, 'page-1', d)).status, 201);
    const list = (await (await call(obj, 'GET', '/v1/otp/keys', owner)).json()) as { mode?: string; keys?: unknown[] };
    assert.equal(list.mode, 'device');
    assert.equal(list.keys?.length, 1);
  });

  it('refuses a redemption with no device online, naming the reason, and never mints in the Worker', async () => {
    const { obj, owner } = await hosted();
    const d = await newSealKeys();
    await register(obj, owner, 'page-1', d);
    await enroll(obj, owner, 'page-1', d);
    const session = await newSealKeys();
    const ticket = await approve(obj, owner, session.publicKey);
    const refused = await call(obj, 'POST', '/v1/otp/redeem', owner, { ticket, agent: SESSION });
    assert.equal(refused.status, 503);
    assert.match(((await refused.json()) as { error: string }).error, /no device .* has a connection open: open the page on a device that enrolled the key npm/);
  });

  it('asks the page socket that holds the key, and answers the session with the code the device sealed', async () => {
    const { rt, obj, owner } = await hosted();
    const d = await newSealKeys();
    await register(obj, owner, 'page-1', d);
    await enroll(obj, owner, 'page-1', d);
    const session = await newSealKeys();
    const ticket = await approve(obj, owner, session.publicKey);
    const page = await pageOn(rt, obj, owner, 'page-1');
    const redeeming = call(obj, 'POST', '/v1/otp/redeem', owner, { ticket, agent: SESSION });
    const mint = await until(() => page.events().find((e) => e.type === 'otp.mint') as OtpMint | undefined);
    assert.equal(mint.key, 'npm');
    assert.equal(mint.purpose, 'npm stage publish your-attention@1.4.0');
    const key = base32Decode(await openSealed(d.privateKey, mint.wrapped));
    assert.equal(await keyChecksum(key), mint.checksum);
    const code = await totp(key, Date.now());
    const sealed = await sealValue(JSON.parse(mint.publicKey) as JsonWebKey, code);
    const ack = await call(obj, 'POST', '/v1/otp/mint', owner, { request: mint.id, device: 'page-1', sealed });
    assert.equal(ack.status, 200, `the device answered: ${await ack.clone().text()}`);
    const res = await redeeming;
    assert.equal(res.status, 200, `the redemption answered: ${await res.clone().text()}`);
    const body = (await res.json()) as { sealed: Parameters<typeof openSealed>[1] };
    assert.equal(await openSealed(session.privateKey, body.sealed), code);
  });

  it('asks the page for a code after the object wakes, from the device its socket carries, and arms the alarm', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    const d = await newSealKeys();
    await register(obj, owner, 'page-1', d);
    await enroll(obj, owner, 'page-1', d);
    const session = await newSealKeys();
    const ticket = await approve(obj, owner, session.publicKey);
    const page = await pageOn(rt, obj, owner, 'page-1');
    obj = rt.make(); // hibernation: memory is gone, the socket and its attachment remain
    const redeeming = call(obj, 'POST', '/v1/otp/redeem', owner, { ticket, agent: SESSION });
    const mint = await until(() => page.events().find((e) => e.type === 'otp.mint') as OtpMint | undefined);
    // The redemption still waits, so the alarm that ends its wait is set before this request returns.
    assert.ok(rt.alarm() !== undefined && rt.alarm()! <= mint.deadline, 'the alarm is armed at the wait deadline');
    const sealed = await sealValue(JSON.parse(mint.publicKey) as JsonWebKey, await totp(base32Decode(await openSealed(d.privateKey, mint.wrapped)), Date.now()));
    assert.equal((await call(obj, 'POST', '/v1/otp/mint', owner, { request: mint.id, device: 'page-1', sealed })).status, 200);
    const res = await redeeming;
    assert.equal(res.status, 200, `the redemption answered: ${await res.clone().text()}`);
  });

  it('ends a silent wait at its deadline, on one alarm, and leaves nothing overdue behind it', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const { rt, obj, owner } = await hosted();
    const d = await newSealKeys();
    await register(obj, owner, 'page-1', d);
    await enroll(obj, owner, 'page-1', d);
    const session = await newSealKeys();
    const ticket = await approve(obj, owner, session.publicKey);
    await pageOn(rt, obj, owner, 'page-1');
    const redeeming = call(obj, 'POST', '/v1/otp/redeem', owner, { ticket, agent: SESSION });
    const mint = await until(() => rt.sockets.at(-1)!.events().find((e) => e.type === 'otp.mint') as OtpMint | undefined);
    assert.equal(mint.deadline - Date.now(), MINT_MS, 'the wait ends 15 seconds after the request');
    const at = rt.take()!;
    assert.ok(at <= mint.deadline, `the alarm is armed at ${at - Date.now()} ms, at or before the wait deadline`);
    t.mock.timers.tick(mint.deadline - Date.now());
    await obj.alarm();
    const res = await redeeming;
    assert.equal(res.status, 503, `the redemption answered: ${await res.clone().text()}`);
    assert.match(((await res.json()) as { error: string }).error, /answered within 15 seconds/);
    // The mint is settled and removed, so the only moment left is the page's own heartbeat.
    const next = rt.take();
    assert.ok(next !== undefined && next >= mint.deadline + 4 * 60_000, `nothing else is due: ${next === undefined ? 'no alarm' : next - Date.now()} ms`);
  });

  it('refuses a key a deployment enrolled under the Worker secret, at the post and again at the redeem', async () => {
    const { rt, obj, owner } = await hosted({ OTP_KEY_SECRET: SECRET });
    // A key row and its blob as the previous scheme wrote them: AES-GCM under HKDF(OTP_KEY_SECRET), no wraps.
    rt.db.prepare("INSERT INTO docs (collection, id, value) VALUES ('otpkeys', ?, ?)").run('pypi', JSON.stringify({ label: 'pypi', allow: [SESSION], checksum: CHECKSUM, enrolledAt: Date.now() }));
    rt.db.prepare("INSERT INTO docs (collection, id, value) VALUES ('otpsealed', ?, ?)").run('pypi', JSON.stringify({ iv: 'AAAAAAAAAAAAAAAA', data: 'BBBB' }));
    const session = await newSealKeys();
    const posted = await call(obj, 'POST', '/v1/cards', owner, { id: 'c2', agent: SESSION, title: 'Publish to PyPI?', body: otpBody(session.publicKey, 'pypi') });
    assert.equal(posted.status, 400);
    assert.match(((await posted.json()) as { error: string }).error, /the key pypi was enrolled under the Worker-secret scheme this inbox no longer opens: enroll it again/);
    // The same key enrolled under the device wrap works, until the blob a deployment left behind replaces it.
    const d = await newSealKeys();
    await register(obj, owner, 'page-1', d);
    await enroll(obj, owner, 'page-1', d);
    const ticket = await approve(obj, owner, session.publicKey);
    rt.db.prepare("UPDATE docs SET value = ? WHERE collection = 'otpsealed' AND id = 'npm'").run(JSON.stringify({ iv: 'AAAAAAAAAAAAAAAA', data: 'BBBB' }));
    const refused = await call(obj, 'POST', '/v1/otp/redeem', owner, { ticket, agent: SESSION });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /the key npm was enrolled under the Worker-secret scheme this inbox no longer opens: enroll it again/);
  });

  it('refuses to remove the device that stores a key\'s last wrap', async () => {
    const { obj, owner } = await hosted();
    const d = await newSealKeys();
    await register(obj, owner, 'page-1', d);
    await enroll(obj, owner, 'page-1', d);
    const refused = await call(obj, 'DELETE', '/v1/otp/devices/page-1', owner);
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /the key npm is sealed only to device page-1/);
    assert.equal((await call(obj, 'DELETE', '/v1/otp/keys/npm', owner)).status, 200);
    assert.equal((await call(obj, 'DELETE', '/v1/otp/devices/page-1', owner)).status, 200);
  });
});
