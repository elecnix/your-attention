// The page keeps a device key and computes codes with its own module, so its digits must match the inbox's: the same
// RFC 6238 key gives the same six digits in both, and a wrap the page seals opens with the core's own code.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { base32Decode as coreDecode, base32Encode as coreEncode, keyChecksum, readKey, STEP_MS, totp as coreTotp, verifyTotp as coreVerify } from '../../src/core/otp.ts';
import { newSealKeys, openSealed } from '../../src/core/sealed.ts';
import { base32Decode, base32Encode, keyChecksum as pageChecksum, openSealed as pageOpen, readKey as pageReadKey, stepOf, totp, verifyTotp } from '../../web/otp-device.js';

const RFC_KEY = new TextEncoder().encode('12345678901234567890');
const KEY_TEXT = coreEncode(RFC_KEY);

describe('the page computes the same one-time codes as the inbox', () => {
  it('reads and writes base32 the way the core does, in any case with spaces and padding', () => {
    assert.equal(base32Encode(RFC_KEY), KEY_TEXT);
    assert.deepEqual(base32Decode(KEY_TEXT.toLowerCase().replace(/(.{4})/g, '$1 ')), RFC_KEY);
    assert.deepEqual(base32Decode(`${KEY_TEXT.slice(0, 8)}==${KEY_TEXT.slice(8)}`), RFC_KEY);
    assert.deepEqual(pageReadKey(`otpauth://totp/npm:me?secret=${KEY_TEXT}&period=30&digits=6&algorithm=SHA1`), RFC_KEY);
    assert.deepEqual(readKey(KEY_TEXT), RFC_KEY);
    assert.throws(() => pageReadKey('otpauth://totp/npm:me?secret=AAAA&digits=6'), /the key is 2 bytes, and a TOTP key has at least 10/);
  });

  it('gives the RFC 6238 six-digit codes of the core for every test vector', async () => {
    for (const [seconds, code] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924']] as [number, string][]) {
      assert.equal(await totp(RFC_KEY, seconds * 1000), code, `T = ${seconds}`);
      assert.equal(await totp(RFC_KEY, seconds * 1000), await coreTotp(RFC_KEY, seconds * 1000));
      assert.equal(stepOf(seconds * 1000), Math.floor((seconds * 1000) / STEP_MS));
    }
  });

  it('accepts the code of one step either side, as the verifier does', async () => {
    const at = 1111111111_000;
    for (const steps of [-1, 0, 1]) assert.equal(await verifyTotp(RFC_KEY, await totp(RFC_KEY, at + steps * STEP_MS), at), await coreVerify(RFC_KEY, await coreTotp(RFC_KEY, at + steps * STEP_MS), at), `${steps} steps`);
    for (const steps of [-2, 2]) assert.equal(await verifyTotp(RFC_KEY, await totp(RFC_KEY, at + steps * STEP_MS), at), false, `${steps} steps`);
  });

  it('takes the same checksum, so the bytes a wrap opens to are the ones the inbox enrolled', async () => {
    assert.equal(await pageChecksum(RFC_KEY), await keyChecksum(RFC_KEY));
  });

  it('opens a wrap the core sealed, and the core opens one the page sealed', async () => {
    const device = await newSealKeys();
    const { seal } = await import('../../web/sealed.js');
    const sealedByPage = await seal(device.publicKey, KEY_TEXT);
    assert.equal(await openSealed(device.privateKey, sealedByPage), KEY_TEXT, 'the core opens the page seal');
    assert.equal(await pageOpen(device.privateKey, sealedByPage), KEY_TEXT, 'the page opens its own seal');
    assert.deepEqual(base32Decode(await pageOpen(device.privateKey, sealedByPage)), RFC_KEY);
  });
});
