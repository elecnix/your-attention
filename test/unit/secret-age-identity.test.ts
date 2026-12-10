// The local age identity: a Secure Enclave key that a fingerprint releases, the offline recovery recipients beside it,
// and the envelopes that hold each folder's passphrase. A machine with no Secure Enclave has no such key, so most of
// these tests stand in for the plugin, and the encryption they check is real age. SPEC.md#the-age-source.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { newSealKeys, openSealed } from '../../src/core/sealed.ts';
import { ageSource } from '../../src/secrets/age-source.ts';
import {
  envelopePath, ensureIdentity, envelopeRecipients, identityPath, isRecipient, migrateIdentity, readIdentity, readRecovery,
  recoveryPath, resealEnvelopes, shortRecipient, writeEnvelope, writeRecovery,
} from '../../src/secrets/identity.ts';
import {
  ageAskedIn, askedIn, encryptTo, guardedIdentityText, has, makeAgeKey, standInPlugin, stubAge,
  writeGuardedIdentity,
} from '../age-fixtures.ts';

const NO_AGE = process.platform === 'win32' ? 'these tests need a POSIX terminal' : has('age') && has('age-keygen') ? false : 'age or age-keygen is missing';
const PASS = 'made up passphrase for a test';

const made: string[] = [];
after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });
function scratch(prefix = 'ya-age-id-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** A made-up value in a plain file of its own scratch folder. */
function plainFile(value: string): string {
  const file = path.join(scratch('ya-age-plain-'), 'plain');
  fs.writeFileSync(file, value);
  return file;
}

describe('the age identity', { skip: NO_AGE }, () => {
  it('refuses a plaintext key, and leaves it alone', async () => {
    const home = scratch();
    const keys = scratch();
    const old = makeAgeKey(keys);
    fs.mkdirSync(path.join(home, 'age'), { recursive: true, mode: 0o700 });
    fs.copyFileSync(old.file, identityPath(home));
    const before = fs.readFileSync(identityPath(home), 'utf8');
    await assert.rejects(ensureIdentity(home), /plaintext key.*your-attention secret age migrate/);
    assert.equal(fs.readFileSync(identityPath(home), 'utf8'), before, 'the plaintext key is untouched');
    assert.equal(readRecovery(home).length, 0);
  });

  it('refuses a plaintext key hidden below a Secure Enclave one, since age would use it too', () => {
    const home = scratch();
    const keys = scratch();
    const key = makeAgeKey(keys);
    const file = writeGuardedIdentity(home, key.recipient);
    fs.appendFileSync(file, fs.readFileSync(key.file));
    assert.throws(() => readIdentity(file), /plaintext key/);
  });

  it('refuses a file that holds more than one identity, since age would use each one', () => {
    const home = scratch();
    const file = writeGuardedIdentity(home, makeAgeKey(scratch()).recipient);
    fs.appendFileSync(file, guardedIdentityText(makeAgeKey(scratch()).recipient, 'none'));
    assert.throws(() => readIdentity(file), /holds 2 identities/);
  });

  it('takes a plugin recipient, which carries a second 1', () => {
    for (const recipient of [
      'age1tag1qv02pe5uqsdu8e8mxugthqvjyssp96608rwyq2l7m9d2vp57pv7e75cvhhm',
      'age1se1qgg72x2qfk9wg3wh0qg9u0v7l5dkq4jx69fv80p6wdus3ftg6flwg5dz2dp',
      'age1xg48g7sr3p2tmlz8pfzkjjyvmxq233w5sn655ccxg3dgel32upes202258',
    ]) assert.equal(isRecipient(recipient), true, recipient);
    assert.equal(isRecipient('not-a-recipient'), false);
    assert.equal(isRecipient('age1BI'), false);
  });

  it('refuses a Secure Enclave key that the hardware would release without a fingerprint', () => {
    const home = scratch();
    const keys = scratch();
    const key = makeAgeKey(keys);
    const file = writeGuardedIdentity(home, key.recipient, 'none');
    assert.throws(() => readIdentity(file), /releases it without a fingerprint/);
    fs.writeFileSync(file, guardedIdentityText(key.recipient, 'passcode'));
    assert.throws(() => readIdentity(file), /releases it without a fingerprint/);
  });

  it('makes the key with age-plugin-se, asking for a fingerprint, and keeps it', async () => {
    const home = scratch();
    const keys = scratch();
    const key = makeAgeKey(keys);
    const plugin = standInPlugin(keys, key.recipient);
    const identity = await ensureIdentity(home, { plugin });
    assert.equal(identity.file, identityPath(home));
    assert.equal(identity.recipient, key.recipient);
    assert.equal(identity.accessControl, 'any biometry or passcode');
    assert.equal(fs.statSync(identityPath(home)).mode & 0o777, 0o600);
    assert.deepEqual(askedIn(keys), [`keygen -o ${identityPath(home)}.next --access-control=any-biometry-or-passcode --recipient-type=tag`]);
    // The second call reads the key rather than making another one.
    assert.deepEqual(await ensureIdentity(home, { plugin }), identity);
    assert.equal(askedIn(keys).length, 1);
    assert.ok(!fs.existsSync(`${identityPath(home)}.next`), 'the key is moved into place');
  });

  it('says how to install the plugin when this computer has none', async () => {
    const home = scratch();
    await assert.rejects(ensureIdentity(home, { plugin: '/made/up/age-plugin-se' }), /brew install age-plugin-se/);
    assert.ok(!fs.existsSync(identityPath(home)));
  });

  it('refuses a plaintext identity even with a key beside it, and a migration finishes that move', async () => {
    const home = scratch();
    const keys = scratch();
    const old = makeAgeKey(keys);
    const key = makeAgeKey(keys);
    const recovery = makeAgeKey(keys);
    fs.mkdirSync(path.join(home, 'age', 'envelopes'), { recursive: true, mode: 0o700 });
    fs.copyFileSync(old.file, identityPath(home));
    fs.writeFileSync(`${identityPath(home)}.next`, guardedIdentityText(key.recipient), { mode: 0o600 });
    writeRecovery(home, [recovery.recipient]);
    const envelope = envelopePath(home, home);
    encryptTo(old.recipient, plainFile(PASS), envelope);
    // The key beside the identity must not replace it behind the person's back: the envelopes still open only with
    // the plaintext key, so a swap would strand every one of them.
    await assert.rejects(ensureIdentity(home), /plaintext key/);
    assert.equal(spawnSync('age', ['-d', '-i', old.file, envelope], { encoding: 'utf8' }).stdout, PASS);
    // age 1.4's age-keygen makes a post-quantum key by default, AGE-SECRET-KEY-PQ-1…, and both are plaintext keys.
    assert.match(fs.readFileSync(identityPath(home), 'utf8'), /^AGE-SECRET-KEY-(PQ-)?1/m);
    // A migration reuses the key beside the identity, rewrites the envelope, and then moves the key in.
    const moved = await migrateIdentity(home, { plugin: standInPlugin(keys, key.recipient) });
    assert.equal(moved.rewritten, 1);
    assert.equal(readIdentity(identityPath(home)).recipient, key.recipient);
    assert.equal(spawnSync('age', ['-d', '-i', recovery.file, envelope], { encoding: 'utf8' }).stdout, PASS);
    assert.ok(!fs.existsSync(`${identityPath(home)}.next`));
  });

  it('refuses to write an envelope that no recovery key would open', async () => {
    const home = scratch();
    const dir = scratch();
    const keys = scratch();
    writeGuardedIdentity(home, makeAgeKey(keys).recipient);
    await assert.rejects(writeEnvelope(home, dir, PASS), /No recovery recipient is set/);
    assert.ok(!fs.existsSync(envelopePath(home, dir)));
  });

  it('writes an envelope that the Secure Enclave key and every recovery key open', async () => {
    const home = scratch();
    const dir = scratch();
    const keys = scratch();
    const device = makeAgeKey(keys);
    const first = makeAgeKey(keys);
    const second = makeAgeKey(keys);
    writeGuardedIdentity(home, device.recipient);
    writeRecovery(home, [first.recipient, second.recipient]);
    const file = await writeEnvelope(home, dir, PASS);
    assert.ok(!fs.readFileSync(file).includes(PASS), 'the envelope holds the passphrase encrypted');
    assert.deepEqual(readRecovery(home), [first.recipient, second.recipient]);
    assert.deepEqual(envelopeRecipients(home), [device.recipient, first.recipient, second.recipient]);
    assert.equal(fs.statSync(recoveryPath(home)).mode & 0o777, 0o600);
    for (const key of [device, first, second]) {
      const opened = spawnSync('age', ['-d', '-i', key.file, file], { encoding: 'utf8' });
      assert.equal(opened.status, 0, opened.stderr);
      assert.equal(opened.stdout, PASS);
    }
  });

  it('rewrites an envelope to a recovery recipient added later', async () => {
    const home = scratch();
    const dir = scratch();
    const keys = scratch();
    const device = makeAgeKey(keys);
    const first = makeAgeKey(keys);
    const later = makeAgeKey(keys);
    writeGuardedIdentity(home, device.recipient);
    writeRecovery(home, [first.recipient]);
    const file = await writeEnvelope(home, dir, PASS);
    writeRecovery(home, [first.recipient, later.recipient]);
    // A machine with an enclave reads each envelope with the hardware key; here the key that opens them stands in.
    assert.equal(await resealEnvelopes(home, envelopeRecipients(home), { readWith: device.file }), 1);
    for (const key of [first, later]) {
      const opened = spawnSync('age', ['-d', '-i', key.file, file], { encoding: 'utf8' });
      assert.equal(opened.stdout, PASS, `${shortRecipient(key.recipient)} opens it`);
    }
  });

  it('moves a plaintext identity to a Secure Enclave key, and keeps every secret readable', async () => {
    const home = scratch();
    const keys = scratch();
    const old = makeAgeKey(keys);
    const device = makeAgeKey(keys);
    const recovery = makeAgeKey(keys);
    fs.mkdirSync(path.join(home, 'age'), { recursive: true, mode: 0o700 });
    fs.copyFileSync(old.file, identityPath(home));
    fs.mkdirSync(path.join(home, 'age', 'envelopes'), { recursive: true, mode: 0o700 });
    // Two folders whose files are encrypted with a passphrase, each with the envelope the old key wrote.
    const folders: [dir: string, pass: string, before: string][] = [];
    for (const i of [1, 2]) {
      const dir = scratch('ya-age-folder-');
      const pass = `${PASS} ${i}`;
      fs.writeFileSync(path.join(dir, 'TOKEN.age'), `made-up-value-${i}`);
      const before = fs.readFileSync(path.join(dir, 'TOKEN.age'), 'utf8');
      encryptTo(old.recipient, plainFile(pass), envelopePath(home, dir));
      folders.push([dir, pass, before]);
    }
    writeRecovery(home, [recovery.recipient]);
    const plugin = standInPlugin(keys, device.recipient);

    const moved = await migrateIdentity(home, { plugin });
    assert.equal(moved.identity.recipient, device.recipient);
    assert.equal(moved.rewritten, 2);
    assert.equal(moved.recovery, 1);
    assert.match(fs.readFileSync(identityPath(home), 'utf8'), /^# public key: age1/m);
    assert.ok(!fs.readFileSync(identityPath(home), 'utf8').includes('AGE-SECRET-KEY'));
    assert.ok(!fs.existsSync(`${identityPath(home)}.next`), 'nothing is left beside the identity');

    // The same secret is still readable: the offline recovery key opens each migrated envelope to the passphrase the old
    // key had kept there, and the folder's file is the one that envelope describes.
    for (const [dir, pass, before] of folders) {
      const opened = spawnSync('age', ['-d', '-i', recovery.file, envelopePath(home, dir)], { encoding: 'utf8' });
      assert.equal(opened.status, 0, opened.stderr);
      assert.equal(opened.stdout, pass);
      assert.equal(fs.readFileSync(path.join(dir, 'TOKEN.age'), 'utf8'), before, 'the folder is as it was');
    }
    // A second run has nothing to move.
    await assert.rejects(migrateIdentity(home, { plugin }), /already a Secure Enclave key/);
  });

  it('re-encrypts a folder file that the old identity opens, and leaves a file another key wrote alone', async () => {
    const home = scratch();
    const keys = scratch();
    const old = makeAgeKey(keys);
    const device = makeAgeKey(keys);
    const recovery = makeAgeKey(keys);
    const other = makeAgeKey(keys);
    fs.mkdirSync(path.join(home, 'age'), { recursive: true, mode: 0o700 });
    fs.copyFileSync(old.file, identityPath(home));
    writeRecovery(home, [recovery.recipient]);
    const dir = scratch('ya-age-folder-');
    const ours = path.join(dir, 'TOKEN.age');
    const theirs = path.join(dir, 'OTHER.age');
    encryptTo(old.recipient, plainFile('made-up-token'), ours);
    encryptTo(other.recipient, plainFile('made-up-other'), theirs);

    const moved = await migrateIdentity(home, { plugin: standInPlugin(keys, device.recipient), folders: [dir] });
    assert.equal(moved.files, 1);
    // The offline recovery key opens what the old identity opened, at the same path, and the old key no longer does.
    assert.equal(spawnSync('age', ['-d', '-i', recovery.file, ours], { encoding: 'utf8' }).stdout, 'made-up-token');
    assert.notEqual(spawnSync('age', ['-d', '-i', old.file, ours], { encoding: 'utf8' }).status, 0);
    // A file another key wrote stays as it was, since this migration cannot open it either.
    assert.equal(spawnSync('age', ['-d', '-i', other.file, theirs], { encoding: 'utf8' }).stdout, 'made-up-other');
  });

  it('asks the Secure Enclave key for an unwrap, and never hands age a plaintext one', async () => {
    const home = scratch();
    const dir = scratch();
    const keys = scratch();
    const device = makeAgeKey(keys);
    const file = path.join(dir, 'TOKEN.age');
    encryptTo(device.recipient, plainFile('made-up-value'), file);
    const real = fs.realpathSync(file);
    const age = stubAge(keys, 'made-up-value');
    const source = ageSource({ home, settings: { dirs: [dir] }, age });
    const sealed = await newSealKeys();
    const identity = writeGuardedIdentity(home, device.recipient);
    assert.equal(await openSealed(sealed.privateKey, await source.release(file, sealed.publicKey)), 'made-up-value');
    assert.deepEqual(ageAskedIn(keys), [`-d -i ${identity} ${real}`]);

    // The same source, with the plaintext key it used to make, refuses before age is asked anything.
    fs.copyFileSync(device.file, identityPath(home));
    await assert.rejects(source.release(file, sealed.publicKey), /plaintext key/);
    assert.equal(ageAskedIn(keys).length, 1, 'age was not asked again');
  });

  it('reports a plaintext identity, and one without a fingerprint, as the reason the source is off', async () => {
    const home = scratch();
    const dir = scratch();
    const keys = scratch();
    const device = makeAgeKey(keys);
    writeGuardedIdentity(home, device.recipient, 'none');
    const source = ageSource({ home, settings: { dirs: [dir] } });
    const off = await source.detect();
    assert.equal(off.status, 'off');
    assert.match(off.status === 'off' ? off.reason ?? '' : '', /releases it without a fingerprint/);
    fs.copyFileSync(device.file, identityPath(home));
    const plain = await source.detect();
    assert.equal(plain.status, 'off');
    assert.match(plain.status === 'off' ? plain.reason ?? '' : '', /plaintext key/);

    // A guarded key on a computer with no plugin asks nothing of the hardware, so the source says it is off.
    writeGuardedIdentity(home, device.recipient);
    const without = await ageSource({ home, settings: { dirs: [dir] }, plugin: '/made/up/age-plugin-se' }).detect();
    assert.equal(without.status, 'off');
    assert.match(without.status === 'off' ? without.reason ?? '' : '', /age-plugin-se is not installed/);
  });
});
