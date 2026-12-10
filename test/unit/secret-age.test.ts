// Reading age files with no terminal prompt and no plaintext file: an identity file for a store's passphrase
// envelope, and age-plugin-batchpass for a passphrase-encrypted file.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PASSPHRASE_NEEDS, ageVersion, decryptWithIdentity, decryptWithPassphrase } from '../../src/secrets/age.ts';
import { NO_PASSPHRASE, ageAskedIn, encryptTo, encryptWithPassphrase as encryptWithPassphraseAs, has, macosScript, stubBatchpassAge } from '../age-fixtures.ts';

/** The stand-ins are shell scripts, and the module needs a POSIX computer. */
const POSIX = process.platform !== 'win32';
const HAVE_AGE = POSIX && has('age') && has('age-keygen');
const NO_AGE = !POSIX ? 'reading an age file needs a POSIX terminal' : HAVE_AGE ? false : 'age is not installed';
const PASS = 'correct horse battery staple';

async function scratch(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'ya-age-test-'));
}

/** A key pair, written where only this user can read it, as the envelope's identity would be. */
async function keyPair(dir: string): Promise<{ identity: string; recipient: string }> {
  const identity = path.join(dir, 'id.key');
  const made = spawnSync('age-keygen', ['-o', identity], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const text = await fs.readFile(identity, 'utf8');
  const recipient = /public key: (age1\w+)/.exec(text)?.[1];
  assert.ok(recipient, 'age-keygen prints the public key beside the identity');
  return { identity, recipient };
}

const encryptWithPassphrase = (source: string, out: string): Promise<void> => encryptWithPassphraseAs(source, out, PASS);

describe('reading an age file', { skip: NO_AGE }, () => {
  it('opens an identity-protected file with no terminal at all', async () => {
    const dir = await scratch();
    try {
      const { identity, recipient } = await keyPair(dir);
      const source = path.join(dir, 'vault.passphrase');
      await fs.writeFile(source, 'twelve words about horses');
      const encrypted = path.join(dir, 'vault.passphrase.age');
      await encryptTo(recipient, source, encrypted);
      assert.equal(await decryptWithIdentity(encrypted, identity), 'twelve words about horses');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses an identity that opens nothing instead of returning an empty secret', async () => {
    const dir = await scratch();
    const cleanup = [dir];
    try {
      const { recipient } = await keyPair(dir);
      const otherDir = await scratch();
      cleanup.push(otherDir);
      const other = await keyPair(otherDir);
      const source = path.join(dir, 'value');
      await fs.writeFile(source, 'not for that key');
      const encrypted = path.join(dir, 'value.age');
      await encryptTo(recipient, source, encrypted);
      await assert.rejects(() => decryptWithIdentity(encrypted, other.identity), /could not decrypt/);
    } finally {
      for (const d of cleanup) await fs.rm(d, { recursive: true, force: true });
    }
  });

  it('opens a passphrase-protected file through age-plugin-batchpass, and writes no file', { skip: NO_PASSPHRASE }, async () => {
    const dir = await scratch();
    try {
      const source = path.join(dir, 'value');
      await fs.writeFile(source, 'sk-live-0123456789');
      const encrypted = path.join(dir, 'value.age');
      await encryptWithPassphrase(source, encrypted);
      assert.equal(await decryptWithPassphrase(encrypted, PASS), 'sk-live-0123456789');
      assert.deepEqual((await fs.readdir(dir)).sort(), ['value', 'value.age'], 'no plaintext file beside the source');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('fails on a wrong passphrase rather than handing back an empty value', { skip: NO_PASSPHRASE }, async () => {
    const dir = await scratch();
    try {
      const source = path.join(dir, 'value');
      await fs.writeFile(source, 'sk-live-0123456789');
      const encrypted = path.join(dir, 'value.age');
      await encryptWithPassphrase(source, encrypted);
      await assert.rejects(() => decryptWithPassphrase(encrypted, 'wrong'), /decrypted to nothing|could not decrypt/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('says so when age is not on the PATH', async () => {
    const dir = await scratch();
    try {
      const { identity, recipient } = await keyPair(dir);
      const source = path.join(dir, 'value');
      await fs.writeFile(source, 'x');
      const encrypted = path.join(dir, 'value.age');
      await encryptTo(recipient, source, encrypted);
      await assert.rejects(() => decryptWithIdentity(encrypted, identity, { age: 'age-not-here' }), /not installed/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('a passphrase on a computer whose script refuses a socket for stdin (#334)', { skip: POSIX ? false : 'the stand-ins are shell scripts' }, () => {
  it('opens the file through age-plugin-batchpass, with no terminal, when age has it', async () => {
    const dir = await scratch();
    try {
      macosScript(dir);
      const age = stubBatchpassAge(dir, 'sk-live-0123456789', PASS);
      const encrypted = path.join(dir, 'value.age');
      await fs.writeFile(encrypted, 'stands in for a passphrase-encrypted file');
      const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env['PATH'] ?? ''}` };
      assert.equal(await decryptWithPassphrase(encrypted, PASS, { env, age, timeoutMs: 5000 }), 'sk-live-0123456789');
      const asked = ageAskedIn(dir);
      assert.deepEqual(asked, [`-d -j batchpass ${encrypted}`], 'the passphrase reaches neither argv nor AGE_PASSPHRASE');
      assert.ok(!existsSync(path.join(dir, 'script-asked')), 'script is never run');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('fails on a wrong passphrase with what age said', async () => {
    const dir = await scratch();
    try {
      const age = stubBatchpassAge(dir, 'sk-live-0123456789', PASS);
      const encrypted = path.join(dir, 'value.age');
      await fs.writeFile(encrypted, 'stands in for a passphrase-encrypted file');
      const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env['PATH'] ?? ''}` };
      await assert.rejects(() => decryptWithPassphrase(encrypted, 'wrong', { env, age, timeoutMs: 5000 }), /could not decrypt .*incorrect passphrase/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('a computer that cannot open a passphrase file', { skip: POSIX ? false : 'the stand-ins are shell scripts' }, () => {
  /** Decrypt through a stand-in age in a folder of its own, with that folder first on the PATH. */
  async function decryptWith(options: { version?: string; plugin?: boolean }): Promise<{ result: Promise<string>; dir: string }> {
    const dir = await scratch();
    const age = stubBatchpassAge(dir, 'sk-live-0123456789', PASS, options);
    const encrypted = path.join(dir, 'value.age');
    await fs.writeFile(encrypted, 'stands in for a passphrase-encrypted file');
    // The stand-in's folder alone, with the shell's own, so no age-plugin-batchpass on this computer's PATH answers.
    const env = { ...process.env, PATH: [dir, '/usr/bin', '/bin'].join(path.delimiter) };
    return { result: decryptWithPassphrase(encrypted, PASS, { env, age, timeoutMs: 5000 }), dir };
  }

  it('refuses with the sentence that names age 1.3 and age-plugin-batchpass when the plugin is missing', async () => {
    const { result, dir } = await decryptWith({ plugin: false });
    try {
      await assert.rejects(result, (e: Error) => e.message === PASSPHRASE_NEEDS);
      assert.deepEqual(ageAskedIn(dir), [], 'age is asked its version and nothing else');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses with the same sentence when age is older than 1.3, plugin or not', async () => {
    const { result, dir } = await decryptWith({ version: '1.1.1' });
    try {
      await assert.rejects(result, (e: Error) => e.message === PASSPHRASE_NEEDS);
      assert.deepEqual(ageAskedIn(dir), []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('says so when age is not installed at all', async () => {
    await assert.rejects(decryptWithPassphrase('/nowhere/value.age', PASS, { age: 'age-not-here' }), /age-not-here is not installed/);
  });

  it('names what to install and how, on macOS and on Linux alike', () => {
    assert.match(PASSPHRASE_NEEDS, /age 1\.3 or later/);
    assert.match(PASSPHRASE_NEEDS, /age-plugin-batchpass/);
    assert.match(PASSPHRASE_NEEDS, /brew install age/);
    assert.match(PASSPHRASE_NEEDS, /github\.com\/FiloSottile\/age\/releases/);
  });

  it('reads the version that each build of age prints', () => {
    assert.deepEqual(ageVersion('v1.4.0\n'), [1, 4]);
    assert.deepEqual(ageVersion('1.1.1\n'), [1, 1]);
    assert.equal(ageVersion('(devel)\n'), undefined);
  });
});
