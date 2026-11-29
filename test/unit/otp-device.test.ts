// One-time code keys in a hosted inbox: the person's device seals each key before it reaches the inbox, the inbox keeps
// only that ciphertext, and a code comes back only from a device with a connection open. SPEC.md#one-time-codes holds
// the contract, and the operator's dump plus OTP_KEY_SECRET is the test that fails without the wrap.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { base32Decode, base32Encode, keyChecksum, MINT_MS, totp, type OtpApproval, type OtpMint, type StoredOtpKey } from '../../src/core/otp.ts';
import { isSealed, newSealKeys, openSealed, sealValue } from '../../src/core/sealed.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import { deviceOtpKeys } from '../../src/cloudflare/otp-keys.ts';
import type { Answer, NewCard } from '../../src/core/types.ts';

const RFC_KEY = new TextEncoder().encode('12345678901234567890');
const KEY_TEXT = base32Encode(RFC_KEY);
const CHECKSUM = await keyChecksum(RFC_KEY);
const owner: Caller = { token: 'to', role: 'owner' };
const agent: Caller = { token: 'ta', role: 'agent' };
const SESSION = 'release-session';
const NOW = 1_800_000_000_000 + 10_000;

/** A hosted inbox: its storage keeps only device-sealed keys. */
function hosted(opts: { mintMs?: number } = {}) {
  const storage = new MemoryStorage();
  const keys = deviceOtpKeys(storage);
  let t = NOW;
  const inbox = new Inbox(storage, () => t, undefined, { otpKeys: keys, ...(opts.mintMs === undefined ? {} : { otpMintMs: opts.mintMs }) });
  return { inbox, storage, keys, clock: { now: () => t, advance: (ms: number) => { t += ms; } } };
}

const rejects = (status: number, message: RegExp) => (e: unknown): boolean => e instanceof InboxError && e.status === status && message.test(e.message);

/** Everything the inbox stores, as an operator with the Durable Object's storage reads it. */
const dump = (storage: MemoryStorage): string =>
  JSON.stringify([...((storage as unknown as { data: Map<string, Map<string, string>> }).data)], (_k, v: unknown) => (v instanceof Map ? Object.fromEntries(v) : v));

const otpBody = (publicKey: JsonWebKey, key = 'npm') =>
  `root = Card([npm])\nnpm = widget otp ${JSON.stringify({ name: 'NPM_OTP', key, purpose: 'npm stage publish your-attention@1.4.0', publicKey: JSON.stringify(publicKey) })}`;

const post = (inbox: Inbox, publicKey: JsonWebKey, key = 'npm') =>
  inbox.postCard(agent, { id: 'c1', agent: SESSION, title: 'Publish 1.4.0 to npm?', body: otpBody(publicKey, key) } as NewCard);

/** Approve the card's one code as the person, and answer the ticket it mints. */
async function approve(inbox: Inbox): Promise<string> {
  const answer = await inbox.answer('c1', { values: { NPM_OTP: 'approve' }, by: owner });
  return (answer.values['NPM_OTP'] as OtpApproval).ticket;
}

/** Register a device, as the page does, and keep the private half in the test, as the device does. */
async function device(inbox: Inbox, id: string, name = 'a page') {
  const pair = await newSealKeys();
  inbox.otpDeviceAdd(owner, id, { name, publicKey: JSON.stringify(pair.publicKey) });
  return pair;
}

/** Enroll a key sealed on the device, as the enrolling client does: the key text never leaves this call's caller. */
async function enroll(inbox: Inbox, deviceId: string, publicKey: JsonWebKey, allow = [SESSION]) {
  const wrapped = await sealValue(publicKey, KEY_TEXT);
  return inbox.otpEnroll(owner, 'npm', { device: deviceId, wrapped, checksum: CHECKSUM, allow });
}

/** A page that opens the wrap and computes the code for the inbox's clock. */
function pageAt(inbox: Inbox, deviceId: string, pair: { privateKey: CryptoKey }, now: () => number, opts: { answer?: boolean; before?: () => void } = {}) {
  const heard: OtpMint[] = [];
  const stop = inbox.subscribePage((ev) => {
    if (ev.type !== 'otp.mint') return;
    heard.push(ev);
    opts.before?.();
    if (opts.answer === false) return;
    void (async () => {
      const key = base32Decode(await openSealed(pair.privateKey, ev.wrapped));
      if (await keyChecksum(key) !== ev.checksum) {
        inbox.otpMintAnswer(owner, { request: ev.id, device: deviceId, error: 'the key npm is damaged: its bytes no longer match the ones enrolled, so the inbox sent no code' });
        return;
      }
      const sealed = await sealValue(JSON.parse(ev.publicKey) as JsonWebKey, await totp(key, now()));
      inbox.otpMintAnswer(owner, { request: ev.id, device: deviceId, sealed });
    })();
  }, 'tab-1', undefined, deviceId);
  return { heard, stop };
}

describe('a hosted inbox and its one-time code keys', () => {
  it('keeps only the ciphertext a device sealed, and nothing in its storage opens without that device', async () => {
    const { inbox, storage, keys } = hosted();
    const d = await device(inbox, 'page-1');
    await enroll(inbox, 'page-1', d.publicKey);
    const stored = await keys.load('npm') as StoredOtpKey;
    assert.equal(stored.kind, 'device');
    const wraps = (stored as Extract<StoredOtpKey, { kind: 'device' }>).wraps;
    assert.deepEqual(Object.keys(wraps), ['page-1'], 'the key hangs on the device that sealed it');
    assert.ok(isSealed(wraps['page-1']), 'the store keeps a sealed value');
    const all = dump(storage);
    // The key's bytes in every encoding a stored leak could take: base32 text, ASCII, hex, base64, and a JSON array.
    const forms = [
      KEY_TEXT,
      String.fromCharCode(...RFC_KEY),
      [...RFC_KEY].map((b) => b.toString(16).padStart(2, '0')).join(''),
      btoa(String.fromCharCode(...RFC_KEY)),
      JSON.stringify([...RFC_KEY]),
    ];
    for (const form of forms) assert.ok(!all.includes(form), `the dump holds the key as ${form}`);
    assert.ok(all.includes('RSA-OAEP-256+A256GCM'), 'the dump holds the sealed wrap, so the search is not vacuous');
    // A key pair that is not the device's opens nothing, and the holder says so on every card.
    const other = await newSealKeys();
    await assert.rejects(openSealed(other.privateKey, wraps['page-1']!), "only the device's key opens the wrap");
    // The record keeps the device ids; the sealed wraps live in the key store, keyed by these ids.
    const record = storage.get<{ devices?: string[]; checksum?: string }>('otpkeys', 'npm');
    assert.deepEqual(record?.devices, ['page-1']);
    assert.equal(record?.checksum, CHECKSUM);
  });

  it('computes the code on the connected device and seals it to the posting session, once', async () => {
    const { inbox, storage, clock } = hosted();
    const d = await device(inbox, 'page-1');
    await enroll(inbox, 'page-1', d.publicKey);
    const session = await newSealKeys();
    post(inbox, session.publicKey);
    const ticket = await approve(inbox);
    const pageConn = pageAt(inbox, 'page-1', d, () => clock.now());
    const res = await inbox.otpRedeem(agent, { ticket, agent: SESSION });
    assert.equal(pageConn.heard.length, 1, 'the inbox asked the device once');
    assert.equal(pageConn.heard[0]!.key, 'npm');
    assert.equal(pageConn.heard[0]!.purpose, 'npm stage publish your-attention@1.4.0');
    assert.ok(isSealed(pageConn.heard[0]!.wrapped));
    assert.equal(pageConn.heard[0]!.deadline, NOW + MINT_MS);
    // The session opens exactly the code of the step, and the record says when, never which.
    assert.equal(await openSealed(session.privateKey, res.sealed), await totp(RFC_KEY, clock.now()));
    assert.equal(storage.get<{ issuedAt?: number }>('otptickets', ticket)?.issuedAt, NOW);
    const answer = storage.get<Answer>('answers', 'c1')!;
    assert.equal((answer.values['NPM_OTP'] as OtpApproval).issuedAt, NOW);
    await assert.rejects(inbox.otpRedeem(agent, { ticket, agent: SESSION }), rejects(409, /was used at/));
  });

  it('refuses with the reason when no device that stores the key has a connection open, and never falls back', async () => {
    const { inbox, storage } = hosted();
    const d = await device(inbox, 'page-1');
    await enroll(inbox, 'page-1', d.publicKey);
    const session = await newSealKeys();
    post(inbox, session.publicKey);
    const ticket = await approve(inbox);
    await assert.rejects(inbox.otpRedeem(agent, { ticket, agent: SESSION }), rejects(503, /no device .* has a connection open: open the page on a device that enrolled the key npm/));
    // The refusal sent no code, so the ticket is still unused and works once the page opens.
    assert.equal(storage.get<{ issuedAt?: number }>('otptickets', ticket)?.issuedAt, undefined);
    pageAt(inbox, 'page-1', d, () => NOW);
    const res = await inbox.otpRedeem(agent, { ticket, agent: SESSION });
    assert.equal(await openSealed(session.privateKey, res.sealed), await totp(RFC_KEY, NOW));
  });

  it('asks every device that stores the key, and the answer of the connected one is enough', async () => {
    const { inbox } = hosted();
    const first = await device(inbox, 'page-1', 'the old laptop');
    const d2 = await device(inbox, 'page-2', 'the phone');
    await enroll(inbox, 'page-1', first.publicKey);
    await enroll(inbox, 'page-2', d2.publicKey);
    const session = await newSealKeys();
    post(inbox, session.publicKey);
    const ticket = await approve(inbox);
    pageAt(inbox, 'page-2', d2, () => NOW);
    const res = await inbox.otpRedeem(agent, { ticket, agent: SESSION });
    assert.equal(await openSealed(session.privateKey, res.sealed), await totp(RFC_KEY, NOW));
  });

  it('refuses a key enrolled under the Worker-secret scheme, by name, and says to enroll it again', async () => {
    const { inbox, storage } = hosted();
    const d = await device(inbox, 'page-1');
    await enroll(inbox, 'page-1', d.publicKey);
    const session = await newSealKeys();
    post(inbox, session.publicKey);
    const ticket = await approve(inbox);
    // A row a deployment wrote before the wrap moved to the device: AES-GCM under HKDF(OTP_KEY_SECRET), not a wrap.
    storage.put('otpsealed', 'npm', { iv: 'AAAAAAAAAAAAAAAA', data: 'BBBB' });
    await assert.rejects(inbox.otpRedeem(agent, { ticket, agent: SESSION }), rejects(409, /enrolled under the Worker-secret scheme this inbox no longer opens: enroll it again/));
  });

  it('refuses a card for an old-scheme key at the post, so no ticket is ever approved for it', async () => {
    const { inbox, storage } = hosted();
    storage.put('otpkeys', 'npm', { label: 'npm', allow: [SESSION], checksum: CHECKSUM, enrolledAt: NOW });
    storage.put('otpsealed', 'npm', { iv: 'AAAAAAAAAAAAAAAA', data: 'BBBB' });
    await assert.rejects(async () => post(inbox, (await newSealKeys()).publicKey), rejects(400, /enrolled under the Worker-secret scheme this inbox no longer opens: enroll it again/));
  });

  it('refuses a code the device could not compute, with the device\'s own sentence', async () => {
    const { inbox, storage } = hosted();
    const d = await device(inbox, 'page-1');
    await enroll(inbox, 'page-1', d.publicKey);
    // The wrap no longer opens to the bytes the checksum names, as a damaged key would not.
    const session = await newSealKeys();
    post(inbox, session.publicKey);
    const ticket = await approve(inbox);
    inbox.subscribePage((ev) => {
      if (ev.type !== 'otp.mint') return;
      inbox.otpMintAnswer(owner, { request: ev.id, device: 'page-1', error: 'the key npm is damaged: its bytes no longer match the ones enrolled, so the inbox sent no code' });
    }, 'tab-1', undefined, 'page-1');
    await assert.rejects(inbox.otpRedeem(agent, { ticket, agent: SESSION }), rejects(500, /the key npm is damaged/));
    assert.equal(storage.get<{ issuedAt?: number }>('otptickets', ticket)?.issuedAt, undefined, 'a refused code is no code');
  });

  it('refuses a device that stays silent past the deadline, and answers its late code with 404', async () => {
    const { inbox, storage, clock } = hosted({ mintMs: 20 });
    const d = await device(inbox, 'page-1');
    await enroll(inbox, 'page-1', d.publicKey);
    const session = await newSealKeys();
    post(inbox, session.publicKey);
    const ticket = await approve(inbox);
    const heard: OtpMint[] = [];
    inbox.subscribePage((ev) => { if (ev.type === 'otp.mint') heard.push(ev); }, 'tab-1', undefined, 'page-1');
    const redeeming = inbox.otpRedeem(agent, { ticket, agent: SESSION });
    while (!heard.length) await new Promise((r) => setImmediate(r));
    // The platform alarm reads nextDeadline() and calls sweep(), which ends a wait past its deadline.
    assert.equal(inbox.nextDeadline(), NOW + 20);
    clock.advance(30);
    inbox.sweep();
    await assert.rejects(redeeming, rejects(503, /no device that stores the key npm answered within .* seconds/));
    assert.equal(storage.get<{ issuedAt?: number }>('otptickets', ticket)?.issuedAt, undefined);
    assert.equal(heard.length, 1);
    await assert.rejects(async () => inbox.otpMintAnswer(owner, { request: heard[0]!.id, device: 'page-1', sealed: heard[0]!.wrapped }), rejects(404, /no code request .* waits/));
  });

  it('rechecks the ticket once the device answers, so a dismissal inside the wait sends no code', async () => {
    const { inbox } = hosted();
    const d = await device(inbox, 'page-1');
    await enroll(inbox, 'page-1', d.publicKey);
    const session = await newSealKeys();
    post(inbox, session.publicKey);
    const ticket = await approve(inbox);
    pageAt(inbox, 'page-1', d, () => NOW, { before: () => { inbox.dismiss(owner, 'c1'); } });
    await assert.rejects(inbox.otpRedeem(agent, { ticket, agent: SESSION }), rejects(410, /ended at|dismissed the card|sends nothing/));
  });

  it('refuses to remove the device that stores a key\'s last wrap, and names the key', async () => {
    const { inbox } = hosted();
    const d = await device(inbox, 'page-1');
    await enroll(inbox, 'page-1', d.publicKey);
    await assert.rejects(inbox.otpDeviceRemove(owner, 'page-1'), rejects(409, /the key npm is sealed only to device page-1: removing it leaves that key unusable\. Remove the key first, or enroll it on another device/));
    await inbox.otpRemove(owner, 'npm');
    inbox.otpDeviceRemove(owner, 'page-1');
    assert.deepEqual(inbox.otpDevices(owner), []);
  });

  it('refuses a plain key on a hosted inbox, a device nobody registered, and a checksum that is not one', async () => {
    const { inbox } = hosted();
    const d = await device(inbox, 'page-1');
    await assert.rejects(inbox.otpEnroll(owner, 'npm', { key: KEY_TEXT, code: await totp(RFC_KEY, NOW), allow: [SESSION] }), rejects(400, /keeps only keys a device sealed: enroll from the page|with `your-attention otp enroll/));
    const wrapped = await sealValue(d.publicKey, KEY_TEXT);
    await assert.rejects(inbox.otpEnroll(owner, 'npm', { device: 'page-9', wrapped, checksum: CHECKSUM }), rejects(400, /no device page-9 is enrolled here/));
    await assert.rejects(inbox.otpEnroll(owner, 'npm', { device: 'page-1', wrapped, checksum: 'abc' }), rejects(400, /checksum must be the SHA-256 of the key's bytes/));
    // A device id keeps its key: another key under the same id would strand the wraps it stores.
    const another = await newSealKeys();
    assert.throws(() => inbox.otpDeviceAdd(owner, 'page-1', { name: 'a page', publicKey: JSON.stringify(another.publicKey) }), rejects(409, /device page-1 is enrolled with another key/));
    inbox.otpDeviceAdd(owner, 'page-1', { name: 'the same page', publicKey: JSON.stringify(d.publicKey) });
    assert.deepEqual(inbox.otpDevices(owner).map((x) => x.id), ['page-1']);
  });
});
