// The built-in age source: a folder of *.age files, read with the instance's Secure Enclave identity, or with a
// passphrase kept in an envelope encrypted to that identity. The folder is never rewritten, and a release asks for a
// fingerprint but nothing else. A machine with no Secure Enclave has no such key, so a stand-in for `age` answers the
// decryptions here, and the real encryption is checked in secret-age-identity.test.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { newSealKeys, openSealed } from '../../src/core/sealed.ts';
import { ageSource, isInside } from '../../src/secrets/age-source.ts';
import { envelopePath, identityPath, writeEnvelope, writeRecovery } from '../../src/secrets/identity.ts';
import { encryptTo, encryptWithPassphrase, has, makeAgeKey, NO_PASSPHRASE, standInPlugin, stubAge, stubBatchpassAge, writeGuardedIdentity } from '../age-fixtures.ts';
import { PASSPHRASE_NEEDS } from '../../src/secrets/age.ts';

const POSIX = process.platform !== 'win32';
const NO_AGE = !POSIX ? 'the age source needs a POSIX terminal' : has('age') && has('age-keygen') ? false : 'age or age-keygen is missing';
const PASS = 'made up passphrase for a test';

/** Every folder the tests make, removed after the last one. */
const made: string[] = [];
after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });
function scratch(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/** A made-up value in a plain file of its own scratch folder, which a test encrypts into the folder under test. */
function plainFile(value: string): string {
  const file = path.join(scratch('ya-age-plain-'), 'plain');
  fs.writeFileSync(file, value);
  return file;
}

/** A home whose identity is in the shape age-plugin-se writes, for a recipient this test holds the key of. */
function homeWithIdentity(): { home: string; keys: string; device: { file: string; recipient: string }; recovery: { file: string; recipient: string } } {
  const home = scratch('ya-age-home-');
  const keys = scratch('ya-age-keys-');
  const device = makeAgeKey(keys);
  const recovery = makeAgeKey(keys);
  writeGuardedIdentity(home, device.recipient);
  writeRecovery(home, [recovery.recipient]);
  return { home, keys, device, recovery };
}

/** Each file of a folder with its bytes and its modification time, to show the folder was left as it was. */
function snapshot(dir: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(dir).sort().map((f) => {
    const p = path.join(dir, f);
    return [f, `${createHash('sha256').update(fs.readFileSync(p)).digest('hex')} ${fs.statSync(p).mtimeMs}`];
  }));
}

describe('a real path inside a folder', () => {
  it('counts a file below the folder, the root folder included, and nothing outside or the folder itself', () => {
    const cases: [folder: string, file: string, inside: boolean][] = [
      ['/vault', '/vault/x.age', true],
      ['/vault', '/vault/sub/x.age', true],
      ['/', '/x.age', true],
      ['/vault', '/vault', false],
      ['/vault', '/vault-other/x.age', false],
      ['/vault', '/elsewhere/x.age', false],
      ['/vault', '/vault/../elsewhere/x.age', false],
    ];
    for (const [folder, file, inside] of cases) assert.equal(isInside(folder, file), inside, `${file} in ${folder}`);
  });
});

describe('the age source', { skip: NO_AGE }, () => {
  it('is off, and says why, until it has an identity and a folder', async () => {
    const home = scratch('ya-age-home-');
    const keys = scratch('ya-age-keys-');
    const device = makeAgeKey(keys);
    const plugin = standInPlugin(keys, device.recipient);
    assert.deepEqual(await ageSource({ home, settings: {} }).detect(), { status: 'off', reason: `no identity file at ${identityPath(home)}; run \`your-attention secret age dir add <dir>\` to make one` });
    writeGuardedIdentity(home, device.recipient);
    assert.deepEqual(await ageSource({ home, settings: {}, plugin }).detect(), { status: 'off', reason: 'no folder of age files is set; add one with `your-attention secret age dir add <dir>`' });
    const missing = path.join(home, 'nowhere');
    assert.deepEqual(await ageSource({ home, settings: { dirs: [missing] }, plugin }).detect(), { status: 'off', reason: `none of its folders exists: ${missing}` });
    assert.deepEqual(await ageSource({ home, settings: { dirs: [home] }, age: '/made/up/age', plugin }).detect(), { status: 'off', reason: '/made/up/age is not installed, or not on the PATH' });
    assert.deepEqual(await ageSource({ home, settings: { dirs: [home] }, plugin }).detect(), { status: 'ready' });
  });

  it('is off for want of age-plugin-batchpass only when one of its folders has a kept passphrase', async () => {
    const home = scratch('ya-age-home-');
    const keys = scratch('ya-age-keys-');
    const device = makeAgeKey(keys);
    const plugin = standInPlugin(keys, device.recipient);
    writeGuardedIdentity(home, device.recipient);
    const bin = scratch('ya-age-bin-');
    const env = { ...process.env, PATH: [bin, '/usr/bin', '/bin'].join(path.delimiter) };
    const withoutPlugin = stubBatchpassAge(bin, '', PASS, { plugin: false });
    const old = stubBatchpassAge(scratch('ya-age-old-'), '', PASS, { version: '1.1.1' });
    const dir = scratch('ya-age-dir-');
    // A vault whose files are all encrypted to a recipient opens with the identity, and needs no plugin.
    assert.deepEqual(await ageSource({ home, settings: { dirs: [dir] }, age: withoutPlugin, plugin, env }).detect(), { status: 'ready' });
    assert.deepEqual(await ageSource({ home, settings: { dirs: [dir] }, age: old, plugin, env }).detect(), { status: 'ready' });
    // A folder whose passphrase `secret age passphrase` kept has files that open only through the plugin.
    fs.mkdirSync(path.dirname(envelopePath(home, dir)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(envelopePath(home, dir), 'stands in for an envelope', { mode: 0o600 });
    assert.deepEqual(await ageSource({ home, settings: { dirs: [dir] }, age: withoutPlugin, plugin, env }).detect(), { status: 'off', reason: PASSPHRASE_NEEDS });
    assert.deepEqual(await ageSource({ home, settings: { dirs: [dir] }, age: old, plugin, env }).detect(), { status: 'off', reason: PASSPHRASE_NEEDS });
    const recent = stubBatchpassAge(scratch('ya-age-recent-'), '', PASS);
    const withPlugin = { ...env, PATH: [path.dirname(recent), env.PATH].join(path.delimiter) };
    assert.deepEqual(await ageSource({ home, settings: { dirs: [dir] }, age: recent, plugin, env: withPlugin }).detect(), { status: 'ready' });
  });

  it('looks up a file by its name, and releases it through the Secure Enclave key', async () => {
    const { home, keys, device } = homeWithIdentity();
    const dir = scratch('ya-age-dir-');
    encryptTo(device.recipient, plainFile('made-up-token\n'), path.join(dir, 'GITHUB_TOKEN.age'));
    fs.writeFileSync(path.join(dir, 'README'), 'not a secret');
    const source = ageSource({ home, settings: { dirs: [dir] }, age: stubAge(keys, 'made-up-token') });
    const found = await source.lookup({ name: 'github-token' });
    assert.equal(found.length, 1);
    const file = path.join(dir, 'GITHUB_TOKEN.age');
    assert.deepEqual({ ...found[0], changedAt: undefined }, { id: file, label: 'GITHUB_TOKEN', type: 'file', store: dir, changedAt: undefined });
    assert.deepEqual(await source.lookup({ name: 'README' }), []);
    assert.deepEqual(await source.lookup({ type: 'api-key', host: 'api.example.com' }), []);
    const sealed = await newSealKeys();
    assert.equal(await openSealed(sealed.privateKey, await source.release(file, sealed.publicKey)), 'made-up-token');
  });

  it('gives two candidates when two folders hold a file of the same name, and releases each from its own folder', async () => {
    const { home, keys, device } = homeWithIdentity();
    const personal = scratch('ya-age-personal-');
    const work = scratch('ya-age-work-');
    encryptTo(device.recipient, plainFile('made-up-personal'), path.join(personal, 'openai.age'));
    encryptTo(device.recipient, plainFile('made-up-work'), path.join(work, 'openai.age'));
    // The stand-in answers with the file it was asked about, so each release shows which folder it read.
    const source = ageSource({ home, settings: { dirs: [personal, work] }, age: stubAge(keys, '', { echoSource: true }) });
    const found = await source.lookup({ name: 'OPENAI' });
    assert.deepEqual(found.map((c) => [c.id, c.label, c.store]), [
      [path.join(personal, 'openai.age'), 'openai', personal],
      [path.join(work, 'openai.age'), 'openai', work],
    ]);
    const sealed = await newSealKeys();
    assert.equal(await openSealed(sealed.privateKey, await source.release(path.join(work, 'openai.age'), sealed.publicKey)), fs.realpathSync(path.join(work, 'openai.age')));
    assert.equal(await openSealed(sealed.privateKey, await source.release(path.join(personal, 'openai.age'), sealed.publicKey)), fs.realpathSync(path.join(personal, 'openai.age')));
  });

  it('writes a folder envelope to the recovery key as well, and leaves the folder byte for byte as it was', { skip: NO_PASSPHRASE }, async () => {
    const { home, keys, device, recovery } = homeWithIdentity();
    const dir = scratch('ya-age-dir-');
    await encryptWithPassphrase(plainFile('made-up-password'), path.join(dir, 'DB_PASSWORD.age'), PASS);
    const before = snapshot(dir);
    const source = ageSource({ home, settings: { dirs: [dir] }, age: stubAge(keys, PASS) });
    const sealed = await newSealKeys();
    const file = path.join(dir, 'DB_PASSWORD.age');
    await assert.rejects(source.release(file, sealed.publicKey), new RegExp(`no passphrase for ${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    const envelope = await writeEnvelope(home, dir, PASS);
    assert.equal(envelope, envelopePath(home, dir));
    assert.ok(!fs.readFileSync(envelope).includes(PASS), 'the envelope holds the passphrase encrypted');
    // Two stanzas, one for the Secure Enclave key and one for the recovery key, and the recovery key opens it.
    // age 1.4's age-keygen makes a post-quantum key by default, whose stanza is mlkem768x25519 rather than X25519.
    assert.equal((fs.readFileSync(envelope, 'latin1').match(/^-> (X25519|mlkem768x25519) /gm) ?? []).length, 2);
    const opened = spawnSync('age', ['-d', '-i', recovery.file, envelope], { encoding: 'utf8' });
    assert.equal(opened.status, 0, opened.stderr);
    assert.equal(opened.stdout, PASS);
    assert.ok(device.recipient.startsWith('age1'));
    assert.deepEqual(snapshot(dir), before);
  });

  it('refuses a candidate that is not a file of its folders', async () => {
    const { home, keys } = homeWithIdentity();
    const dir = scratch('ya-age-dir-');
    const sealed = await newSealKeys();
    const source = ageSource({ home, settings: { dirs: [dir] }, age: stubAge(keys, PASS) });
    for (const id of ['../identity', identityPath(home), path.join(dir, '..', path.basename(home), 'age', 'identity.txt'), path.join(dir, 'missing.age'), path.join(dir, 'sub', 'nested.age')]) {
      await assert.rejects(source.release(id, sealed.publicKey), /no age file at/, id);
    }
  });

  it('neither lists nor releases a symlink that leaves its folder, and keeps one that stays inside', async () => {
    const { home, keys, device } = homeWithIdentity();
    const dir = scratch('ya-age-dir-');
    const outside = scratch('ya-age-outside-');
    // The envelope of a folder is exactly the kind of file outside every folder that a link must not reach.
    await writeEnvelope(home, outside, PASS);
    fs.symlinkSync(envelopePath(home, outside), path.join(dir, 'LEAK.age'));
    encryptTo(device.recipient, plainFile('made-up-inside'), path.join(dir, 'real.age'));
    fs.symlinkSync(path.join(dir, 'real.age'), path.join(dir, 'ALIAS.age'));
    const source = ageSource({ home, settings: { dirs: [dir] }, age: stubAge(keys, '', { echoSource: true }) });
    const sealed = await newSealKeys();
    assert.deepEqual(await source.lookup({ name: 'LEAK' }), []);
    await assert.rejects(source.release(path.join(dir, 'LEAK.age'), sealed.publicKey), /leaves/);
    assert.deepEqual((await source.lookup({ name: 'ALIAS' })).map((c) => c.id), [path.join(dir, 'ALIAS.age')]);
    assert.equal(await openSealed(sealed.privateKey, await source.release(path.join(dir, 'ALIAS.age'), sealed.publicKey)), fs.realpathSync(path.join(dir, 'real.age')));
  });
});
