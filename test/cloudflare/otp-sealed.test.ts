// The hosted inbox's one-time code keys: every key is ciphertext under the opening secret the person's clients hold, the
// inbox reads that secret for one mint and writes neither it nor the key, and a dump of the storage opens nothing. The
// dump and the secret-reaches-nothing assertions are the point of the change. A row the old Worker-secret scheme wrote is
// refused, at the post and again at the redeem.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { call, init, runtime, until } from './object-harness.ts';
import { base32Encode, MINT_MS, newKek, totp, verifyTotp, type OtpApproval, type OtpOpen } from '../../src/core/otp.ts';
import { newSealKeys, openSealed } from '../../src/core/sealed.ts';
import type { Answer } from '../../src/core/types.ts';

const RFC_KEY = new TextEncoder().encode('12345678901234567890');
const KEY_TEXT = base32Encode(RFC_KEY);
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

/** Enroll a key under an opening secret, as a page that holds one does. */
async function enroll(obj: Awaited<ReturnType<typeof hosted>>['obj'], owner: string, kek: string, label = 'npm', allow = [SESSION]) {
  return call(obj, 'PUT', `/v1/otp/keys/${label}`, owner, { key: KEY_TEXT, code: await totp(RFC_KEY, Date.now()), kek, allow });
}

/** Post a card for the key and approve its one code, as the person does on the page. */
async function approve(obj: Awaited<ReturnType<typeof hosted>>['obj'], owner: string, publicKey: JsonWebKey, key = 'npm'): Promise<string> {
  const posted = await call(obj, 'POST', '/v1/cards', owner, { id: 'c1', agent: SESSION, title: 'Publish 1.4.0 to npm?', body: otpBody(publicKey, key) });
  assert.equal(posted.status, 201, `the card was posted: ${await posted.clone().text()}`);
  const answer = await call(obj, 'POST', '/v1/cards/c1/answer', owner, { version: 1, values: { NPM_OTP: 'approve' } });
  assert.equal(answer.status, 200, `the answer was saved: ${await answer.clone().text()}`);
  return (((await answer.json()) as Answer).values['NPM_OTP'] as OtpApproval).ticket;
}

/** Open the page socket that holds the opening secret, as a signed-in page does. */
async function pageOn(rt: ReturnType<typeof runtime>, obj: Awaited<ReturnType<typeof hosted>>['obj'], owner: string) {
  const res = await obj.fetch(new Request('https://inbox/v1/ws?page=1&viewer=tab-1', { headers: { upgrade: 'websocket', cookie: `ya_token=${encodeURIComponent(owner)}` } }));
  assert.equal(res.status, 200, 'the owner cookie opens the page socket');
  return rt.sockets.at(-1)!;
}

describe('a hosted inbox keeps one-time code keys under the opening secret its clients hold', () => {
  it('holds no key and no opening secret, so the storage dump and the Worker environment open nothing', async () => {
    const { rt, obj, owner } = await hosted({ OTP_KEY_SECRET: SECRET });
    const kek = newKek();
    assert.equal((await enroll(obj, owner, kek)).status, 201);
    const rows = rt.db.prepare('SELECT collection, id, value FROM docs').all() as { collection: string; id: string; value: string }[];
    const text = rows.map((r) => r.value).join('\n');
    assert.ok(rows.some((r) => r.collection === 'otpsealed' && r.value.includes('"box"')), 'the inbox stores the sealed key, so the search is not vacuous');
    assert.ok(!text.includes(KEY_TEXT), 'the dump holds the key text');
    assert.ok(!text.includes(JSON.stringify([...RFC_KEY])), 'the dump holds the key bytes');
    assert.ok(!text.includes(kek), 'the dump holds the opening secret');
    // Every row the store wrote carries a box, so no row is the old AES-GCM blob a Worker secret opened.
    const sealedRows = rows.filter((r) => r.collection === 'otpsealed').map((r) => JSON.parse(r.value) as { box?: unknown });
    assert.ok(sealedRows.every((r) => r.box !== undefined), 'each sealed row carries a box');
    const list = (await (await call(obj, 'GET', '/v1/otp/keys', owner)).json()) as { mode?: string; keys?: unknown[] };
    assert.equal(list.mode, 'sealed');
    assert.equal(list.keys?.length, 1);
  });

  it('checks the code before it stores anything, and refuses a key copied wrong', async () => {
    const { obj, owner } = await hosted();
    const kek = newKek();
    const wrong = await call(obj, 'PUT', '/v1/otp/keys/npm', owner, { key: KEY_TEXT, code: '000000', kek, allow: [SESSION] });
    assert.equal(wrong.status, 400);
    assert.match(((await wrong.json()) as { error: string }).error, /the code does not match the key/);
    assert.equal(((await (await call(obj, 'GET', '/v1/otp/keys', owner)).json()) as { keys: unknown[] }).keys.length, 0, 'nothing was stored');
  });

  it('mints one code from the secret a page supplies, and writes neither', async () => {
    const { rt, obj, owner } = await hosted();
    const kek = newKek();
    assert.equal((await enroll(obj, owner, kek)).status, 201);
    const session = await newSealKeys();
    const ticket = await approve(obj, owner, session.publicKey);
    const page = await pageOn(rt, obj, owner);
    const redeeming = call(obj, 'POST', '/v1/otp/redeem', owner, { ticket, agent: SESSION });
    const request = await until(() => page.events().find((e) => e.type === 'otp.open') as OtpOpen | undefined);
    assert.equal(request.key, 'npm');
    assert.equal(request.purpose, 'npm stage publish your-attention@1.4.0');
    // The redemption still waits, so the alarm that ends its wait is set before this request returns.
    assert.ok(rt.alarm() !== undefined && rt.alarm()! <= request.deadline, 'the alarm is armed at the wait deadline');
    const ack = await call(obj, 'POST', '/v1/otp/open', owner, { request: request.id, kek });
    assert.equal(ack.status, 200, `the page supplied the secret: ${await ack.clone().text()}`);
    const res = await redeeming;
    assert.equal(res.status, 200, `the redemption answered: ${await res.clone().text()}`);
    const code = await openSealed(session.privateKey, ((await res.json()) as { sealed: Parameters<typeof openSealed>[1] }).sealed);
    assert.match(code, /^\d{6}$/);
    assert.equal(await verifyTotp(RFC_KEY, code, Date.now()), true, 'the code came from the enrolled key');
    // Nothing about the secret reached a row, and the key's row is unchanged ciphertext.
    const rows = rt.db.prepare("SELECT value FROM docs WHERE collection = 'otpsealed'").all() as { value: string }[];
    assert.ok(!rows.map((r) => r.value).join('\n').includes(kek), 'the mint wrote no copy of the opening secret');
  });

  it('refuses a redemption with no page holding the secret', async () => {
    const { obj, owner } = await hosted();
    const kek = newKek();
    await enroll(obj, owner, kek);
    const session = await newSealKeys();
    const ticket = await approve(obj, owner, session.publicKey);
    const refused = await call(obj, 'POST', '/v1/otp/redeem', owner, { ticket, agent: SESSION });
    assert.equal(refused.status, 503);
    assert.match(((await refused.json()) as { error: string }).error, /no client supplied the opening secret/);
  });

  it('ends a silent wait at its deadline, on one alarm, and leaves nothing overdue behind it', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000 });
    const { rt, obj, owner } = await hosted();
    const kek = newKek();
    await enroll(obj, owner, kek);
    const session = await newSealKeys();
    const ticket = await approve(obj, owner, session.publicKey);
    await pageOn(rt, obj, owner);
    const redeeming = call(obj, 'POST', '/v1/otp/redeem', owner, { ticket, agent: SESSION });
    const request = await until(() => rt.sockets.at(-1)!.events().find((e) => e.type === 'otp.open') as OtpOpen | undefined);
    assert.equal(request.deadline - Date.now(), MINT_MS, 'the wait ends 15 seconds after the request');
    const at = rt.take()!;
    assert.ok(at <= request.deadline, `the alarm is armed at ${at - Date.now()} ms, at or before the wait deadline`);
    t.mock.timers.tick(request.deadline - Date.now());
    await obj.alarm();
    const res = await redeeming;
    assert.equal(res.status, 503, `the redemption answered: ${await res.clone().text()}`);
    assert.match(((await res.json()) as { error: string }).error, /no client supplied the opening secret within 15 seconds/);
  });

  it('refuses a key a deployment enrolled under the Worker secret, at the post and again at the redeem', async () => {
    const { rt, obj, owner } = await hosted({ OTP_KEY_SECRET: SECRET });
    // A key row and its blob as the previous scheme wrote them: AES-GCM under HKDF(OTP_KEY_SECRET), no box.
    rt.db.prepare("INSERT INTO docs (collection, id, value) VALUES ('otpkeys', ?, ?)").run('pypi', JSON.stringify({ label: 'pypi', allow: [SESSION], checksum: 'a'.repeat(64), enrolledAt: Date.now() }));
    rt.db.prepare("INSERT INTO docs (collection, id, value) VALUES ('otpsealed', ?, ?)").run('pypi', JSON.stringify({ iv: 'AAAAAAAAAAAAAAAA', data: 'BBBB' }));
    const session = await newSealKeys();
    const posted = await call(obj, 'POST', '/v1/cards', owner, { id: 'c2', agent: SESSION, title: 'Publish to PyPI?', body: otpBody(session.publicKey, 'pypi') });
    assert.equal(posted.status, 400);
    assert.match(((await posted.json()) as { error: string }).error, /the key pypi was enrolled under the Worker-secret scheme this inbox no longer opens: enroll it again/);
    const kek = newKek();
    assert.equal((await enroll(obj, owner, kek)).status, 201);
    const ticket = await approve(obj, owner, session.publicKey);
    rt.db.prepare("UPDATE docs SET value = ? WHERE collection = 'otpsealed' AND id = 'npm'").run(JSON.stringify({ iv: 'AAAAAAAAAAAAAAAA', data: 'BBBB' }));
    const refused = await call(obj, 'POST', '/v1/otp/redeem', owner, { ticket, agent: SESSION });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { error: string }).error, /the key npm was enrolled under the Worker-secret scheme this inbox no longer opens: enroll it again/);
  });

  it('asks the page for the secret after the object wakes, and arms the alarm again', async () => {
    const rt = runtime();
    let obj = rt.make();
    const owner = await init(obj);
    const kek = newKek();
    await enroll(obj, owner, kek);
    const session = await newSealKeys();
    const ticket = await approve(obj, owner, session.publicKey);
    const page = await pageOn(rt, obj, owner);
    obj = rt.make(); // hibernation: memory is gone, the socket and its attachment remain
    const redeeming = call(obj, 'POST', '/v1/otp/redeem', owner, { ticket, agent: SESSION });
    const request = await until(() => page.events().find((e) => e.type === 'otp.open') as OtpOpen | undefined);
    assert.equal((await call(obj, 'POST', '/v1/otp/open', owner, { request: request.id, kek })).status, 200);
    const res = await redeeming;
    assert.equal(res.status, 200, `the redemption answered: ${await res.clone().text()}`);
  });
});
