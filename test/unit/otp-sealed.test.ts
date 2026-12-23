// A hosted inbox keeps each one-time code key as ciphertext under the opening secret its paired clients hold. The secret
// reaches the inbox only for the one mint it serves, the code is computed there, and the checksum refuses bytes that
// changed. SPEC.md#key-storage and SPEC.md#redeeming-a-ticket hold the contract. The last test dumps everything the inbox
// stores and looks for the key and the secret in it.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sealedOtpKeys } from '../../src/cloudflare/otp-keys.ts';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { base32Encode, KEK_TEXT, newKek, totp, verifyTotp, type OtpApproval, type OtpOpen } from '../../src/core/otp.ts';
import { newSealKeys, openSealed } from '../../src/core/sealed.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import type { PageEvent } from '../../src/core/types.ts';

const RFC_KEY = new TextEncoder().encode('12345678901234567890');
const KEY_TEXT = base32Encode(RFC_KEY);
const owner: Caller = { token: 'to', role: 'owner' };
const agent: Caller = { token: 'ta', role: 'agent' };
const extension: Caller = { token: 'te', role: 'extension' };
const SESSION = 'release-session';
// A moment 10 seconds into its step, so a redemption made at once has 20 seconds left.
const NOW = 1_800_000_000_000 + 10_000;

/** An inbox whose key store is a hosted inbox's, with the page events a test reads. */
function hosted() {
  const storage = new MemoryStorage();
  const inbox = new Inbox(storage, () => NOW, undefined, { otpKeys: sealedOtpKeys(storage) });
  const events: PageEvent[] = [];
  inbox.subscribePage((event) => events.push(event));
  return { storage, inbox, events };
}

/** The code request the inbox broadcast, once the redemption waits on it. */
async function requestOf(events: PageEvent[]): Promise<OtpOpen> {
  for (let i = 0; i < 200; i++) {
    const found = events.find((e): e is OtpOpen => e.type === 'otp.open');
    if (found) return found;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error('the inbox never asked for the opening secret');
}

/** Enroll the RFC key under `kek`, as the page does when the person pastes a key and the code their app shows. */
const enroll = async (inbox: Inbox, kek: string, allow = [SESSION]) =>
  inbox.otpEnroll(owner, 'npm', { key: KEY_TEXT, code: await totp(RFC_KEY, NOW), kek, allow });

/** Post and approve an otp card, and return the ticket its approval minted and the key the code seals to. */
async function approved(inbox: Inbox): Promise<{ ticket: string; session: Awaited<ReturnType<typeof newSealKeys>> }> {
  const session = await newSealKeys();
  inbox.postCard(agent, {
    id: 'c1', agent: SESSION, title: 'Publish 1.4.0 to npm?',
    body: `root = Card([npm])\nnpm = widget otp ${JSON.stringify({ name: 'NPM_OTP', key: 'npm', purpose: 'npm stage publish your-attention@1.4.0', publicKey: JSON.stringify(session.publicKey) })}`,
  });
  const answer = await inbox.answer('c1', { version: 1, values: { NPM_OTP: 'approve' }, by: owner });
  return { ticket: (answer.values['NPM_OTP'] as OtpApproval).ticket, session };
}

describe('a hosted inbox keeps one-time code keys under the opening secret its clients hold', () => {
  it('enrolls a key it can only store sealed, and checks the code first', async () => {
    const { inbox } = hosted();
    const kek = newKek();
    assert.match(kek, KEK_TEXT);
    const info = await enroll(inbox, kek);
    assert.deepEqual(info.allow, [SESSION]);
    assert.equal(info.legacy, undefined);
    // A key copied wrong is refused before anything is stored, whatever secret comes with it.
    await assert.rejects(
      inbox.otpEnroll(owner, 'pypi', { key: KEY_TEXT, code: '000000', kek }),
      (e: unknown) => e instanceof InboxError && e.status === 400 && /the code does not match the key/.test(e.message),
    );
    // A hosted inbox takes no checksum from a client: it takes the one of the bytes it verified.
    await assert.rejects(
      inbox.otpEnroll(owner, 'pypi', { key: KEY_TEXT, code: await totp(RFC_KEY, NOW), kek, checksum: 'a'.repeat(64) }),
      (e: unknown) => e instanceof InboxError && e.status === 400 && /takes no checksum/.test(e.message),
    );
  });

  it('mints one code from the secret a page supplies, and the code opens with the card key', async () => {
    const { inbox, events } = hosted();
    const kek = newKek();
    await enroll(inbox, kek);
    const { ticket, session } = await approved(inbox);
    const redemption = inbox.otpRedeem(agent, { ticket, agent: SESSION });
    const request = await requestOf(events);
    assert.equal(request.key, 'npm');
    assert.equal(request.type, 'otp.open');
    inbox.otpOpenAnswer(owner, { request: request.id, kek });
    const got = await redemption;
    const code = await openSealed(session.privateKey, got.sealed);
    assert.match(code, /^\d{6}$/);
    assert.equal(await verifyTotp(RFC_KEY, code, NOW), true, 'the code came from the enrolled key');
  });

  it('refuses a mint when no page holds the secret, and when the page sends another one', async () => {
    const { inbox, events } = hosted();
    const kek = newKek();
    await enroll(inbox, kek);
    const { ticket } = await approved(inbox);
    // A wrong secret leaves every byte closed, and no code is issued.
    const wrong = inbox.otpRedeem(agent, { ticket, agent: SESSION });
    const request = await requestOf(events);
    inbox.otpOpenAnswer(owner, { request: request.id, kek: newKek() });
    await assert.rejects(wrong, (e: unknown) => e instanceof InboxError && /the opening secret does not open the key npm/.test(e.message));
    // A page that says nothing ends the wait with no code, when the platform's alarm sweeps the deadline.
    let at = NOW;
    const silentEvents: PageEvent[] = [];
    const silent = new Inbox(new MemoryStorage(), () => at, undefined, { otpKeys: sealedOtpKeys(new MemoryStorage()), otpMintMs: 1_000 });
    silent.subscribePage((event) => silentEvents.push(event));
    await enroll(silent, kek);
    const { ticket: ticket2 } = await approved(silent);
    const waited = silent.otpRedeem(agent, { ticket: ticket2, agent: SESSION });
    await requestOf(silentEvents);
    at += 2_000;
    silent.sweep();
    await assert.rejects(waited, (e: unknown) => e instanceof InboxError && /no client supplied the opening secret/.test(e.message));
  });

  it('lets only the owner supply the secret, so an agent session cannot mint without the card', async () => {
    const { inbox, events } = hosted();
    await enroll(inbox, newKek());
    const { ticket } = await approved(inbox);
    const redemption = inbox.otpRedeem(agent, { ticket, agent: SESSION });
    const request = await requestOf(events);
    for (const caller of [agent, extension]) {
      assert.throws(() => inbox.otpOpenAnswer(caller, { request: request.id, kek: newKek() }), (e: unknown) => e instanceof InboxError && e.status === 403);
    }
    inbox.otpOpenAnswer(owner, { request: request.id, kek: newKek() });
    await assert.rejects(redemption, /the opening secret does not open the key npm/);
  });

  it('stores neither the key nor the opening secret, so a dump of it opens nothing', async () => {
    const { inbox, storage } = hosted();
    const kek = newKek();
    await enroll(inbox, kek);
    // What the inbox keeps about a key: the sealed bytes, its label, the checksum and the times.
    const dump = JSON.stringify([storage.list('otpsealed'), storage.list('otpkeys')]);
    assert.ok(/"data"/.test(dump), 'the dump holds the sealed bytes, so the search is not vacuous');
    assert.ok(!dump.includes(KEY_TEXT), 'the dump holds the key text');
    assert.ok(!dump.includes(JSON.stringify([...RFC_KEY])), 'the dump holds the key bytes');
    assert.ok(!dump.includes(kek), 'the dump holds the opening secret');
  });

  it('refuses bytes that changed, by the checksum taken at enrollment', async () => {
    const { inbox, storage, events } = hosted();
    const kek = newKek();
    await enroll(inbox, kek);
    // Another key's bytes, sealed under the right secret: the checksum is what refuses them.
    const { sealOtpKey } = await import('../../src/core/otp.ts');
    storage.put('otpsealed', 'npm', { box: await sealOtpKey(kek, 'npm', new TextEncoder().encode('09876543210987654321')) });
    const { ticket } = await approved(inbox);
    const redemption = inbox.otpRedeem(agent, { ticket, agent: SESSION });
    const request = await requestOf(events);
    inbox.otpOpenAnswer(owner, { request: request.id, kek });
    await assert.rejects(redemption, (e: unknown) => e instanceof InboxError && /the key npm is damaged: its bytes no longer match the ones enrolled/.test(e.message));
  });
});
