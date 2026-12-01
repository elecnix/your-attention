// `your-attention secret`: adding, listing and removing secret sources, and giving the age source its folders and
// a folder's passphrase, all in a temporary home.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ageSource } from '../../src/secrets/age-source.ts';
import { envelopePath, identityPath, readIdentity, readRecovery, writeRecovery } from '../../src/secrets/identity.ts';
import { loadSecretSources, readSourceEntries } from '../../src/secrets/registry.ts';
import { askedIn, encryptTo, encryptWithPassphrase, has, makeAgeKey, scriptTakesStdin, standInPlugin, writeGuardedIdentity } from '../age-fixtures.ts';
import { runCli, runCliWithInput } from './harness.ts';

// The suite runs on a real age and age-keygen, and on a POSIX `script` with `mkfifo`, which give age the terminal its
// passphrase path asks for. It needs no age-plugin-se on the machine: every test of the Secure Enclave path makes its
// own stand-in, and hands it to the command, or to the source it looks up in this process. So the guard asks for the
// four tools the suite runs, and not for the plugin: asking would skip a suite this machine can run, and leaving the
// plugin to the machine is what made one test fail on a computer with age and no plugin (#379).
const NO_AGE = process.platform === 'win32' ? 'the age source needs a POSIX terminal' : has('age') && has('age-keygen') && has('script') && has('mkfifo') ? false : 'age, age-keygen, script or mkfifo is missing';
const EXAMPLE = path.resolve('examples/secret-source-stdio');
const PASS = 'made up passphrase for the CLI';
const NO_PASSPHRASE = scriptTakesStdin() ? false : "this computer's script cannot be handed a passphrase from a pipe";

const homes: string[] = [];
after(() => { for (const h of homes) fs.rmSync(h, { recursive: true, force: true }); });

function scratch(): { home: string; env: NodeJS.ProcessEnv } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-secret-cli-'));
  homes.push(home);
  return { home, env: { ...process.env, YOUR_ATTENTION_HOME: home, YOUR_ATTENTION_URL: '', YOUR_ATTENTION_TOKEN: '' } };
}


describe('your-attention secret source', () => {
  it('refuses a GitHub or https origin with a sentence that says they come later', async () => {
    const { env, home } = scratch();
    for (const origin of ['github:someone/source', 'https://example.com/source.tgz']) {
      const r = await runCli(env, 'secret', 'source', 'add', origin, '--name', 'later');
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /comes in a later version/);
    }
    const plain = await runCli(env, 'secret', 'source', 'add', EXAMPLE, '--name', 'plain');
    assert.match(plain.stderr, /file:\/\//);
    assert.deepEqual(readSourceEntries(home), []);
  });

  it('refuses to rewrite sources.jsonl while a line of it does not parse, and names the line', async () => {
    const { env, home } = scratch();
    const file = path.join(home, 'sources.jsonl');
    const before = `${JSON.stringify({ kind: 'secret', name: 'kept', form: 'stdio', origin: pathToFileURL(EXAMPLE).href, command: ['node', 'source.ts'] })}\n{"kind": "secret", "name": "half-typed",\n`;
    fs.writeFileSync(file, before);
    const changes = [
      ['source', 'add', pathToFileURL(EXAMPLE).href, '--name', 'another', '--command', 'node source.ts'],
      ['source', 'remove', 'kept'],
      ['age', 'dir', 'remove', home],
    ];
    for (const change of changes) {
      const r = await runCli(env, 'secret', ...change);
      assert.equal(r.code, 1, `${change.join(' ')}: ${r.stderr}`);
      assert.match(r.stderr, /line 2 of .*sources\.jsonl is not JSON/, change.join(' '));
      assert.equal(fs.readFileSync(file, 'utf8'), before, `${change.join(' ')} left the file as it was`);
    }
  });

  it('says in a sentence that it cannot read a folder, for the age folder and its passphrase', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a folder this user cannot search' : false }, async () => {
    const { env, home } = scratch();
    const file = path.join(home, 'a-file');
    fs.writeFileSync(file, 'not a folder');
    const locked = path.join(home, 'locked');
    fs.mkdirSync(locked, { mode: 0o000 });
    try {
      for (const target of [path.join(file, 'inside'), path.join(locked, 'inside')]) {
        for (const args of [['age', 'dir', 'add'], ['age', 'passphrase']]) {
          const r = await runCliWithInput(env, '', 'secret', ...args, target);
          assert.equal(r.code, 1, r.stderr);
          assert.match(r.stderr, /is not a folder this user can read/);
          assert.doesNotMatch(r.stderr, /^\s+at /m);
        }
      }
    } finally {
      fs.chmodSync(locked, 0o700);
    }
  });

  it('adds the example as a stdio source, lists it ready, and removes it', async () => {
    const { env, home } = scratch();
    const origin = pathToFileURL(EXAMPLE).href;
    const added = await runCli(env, 'secret', 'source', 'add', origin, '--name', 'example', '--command', 'node source.ts');
    assert.equal(added.code, 0, added.stderr);
    assert.match(added.stdout, /example.*ready/);
    assert.deepEqual(readSourceEntries(home), [{ kind: 'secret', name: 'example', form: 'stdio', origin, command: ['node', 'source.ts'] }]);

    const again = await runCli(env, 'secret', 'source', 'add', origin, '--name', 'example', '--command', 'node source.ts');
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already named example/);

    const listed = await runCli(env, 'secret', 'source', 'list');
    assert.equal(listed.code, 0, listed.stderr);
    assert.match(listed.stdout, /^ *age +built-in +(off|ready)/m);
    const shown = EXAMPLE.startsWith(`${os.homedir()}${path.sep}`) ? `~${EXAMPLE.slice(os.homedir().length)}` : EXAMPLE;
    assert.ok(listed.stdout.split('\n').some((l) => /^ *example +stdio +ready +/.test(l) && l.endsWith(shown)), listed.stdout);

    const removed = await runCli(env, 'secret', 'source', 'remove', 'example');
    assert.equal(removed.code, 0, removed.stderr);
    assert.deepEqual(readSourceEntries(home), []);
    const refused = await runCli(env, 'secret', 'source', 'remove', 'age');
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /built in/);
  });
});

describe('your-attention secret age', { skip: NO_AGE }, () => {
  it('makes the key through age-plugin-se, adds a folder, and asks for a fingerprint', async () => {
    const { env, home } = scratch();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-secret-dir-'));
    homes.push(dir);
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-secret-bin-'));
    homes.push(bin);
    const device = makeAgeKey(bin);
    const plugin = standInPlugin(bin, device.recipient);
    env['PATH'] = `${bin}:${env['PATH'] ?? ''}`;

    const added = await runCli(env, 'secret', 'age', 'dir', 'add', dir);
    assert.equal(added.code, 0, added.stderr);
    assert.match(added.stdout, /Secure Enclave key that asks for a fingerprint/);
    assert.match(added.stdout, /No recovery recipient is set/);
    assert.equal(readIdentity(identityPath(home)).recipient, device.recipient);
    assert.equal(fs.statSync(identityPath(home)).mode & 0o777, 0o600);
    assert.deepEqual(readSourceEntries(home), [{ kind: 'secret', name: 'age', builtin: true, settings: { dirs: [dir] } }]);
    assert.equal(askedIn(bin).length, 1);
    assert.equal(fs.existsSync(plugin), true);

    // A second folder reads the key it already has rather than making another one.
    const second = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-secret-dir-'));
    homes.push(second);
    const again = await runCli(env, 'secret', 'age', 'dir', 'add', second);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(askedIn(bin).length, 1);

    const removed = await runCli(env, 'secret', 'age', 'dir', 'remove', second);
    assert.equal(removed.code, 0, removed.stderr);
    assert.deepEqual(readSourceEntries(home), [{ kind: 'secret', name: 'age', builtin: true, settings: { dirs: [dir] } }]);
  });

  it('keeps a recovery recipient from an identity file, lists it, and removes it', async () => {
    const { env, home } = scratch();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-secret-bin-'));
    homes.push(bin);
    const device = makeAgeKey(bin);
    const recovery = makeAgeKey(bin);
    writeGuardedIdentity(home, device.recipient);

    // This computer's own key cannot recover anything it cannot open itself.
    const own = await runCli(env, 'secret', 'age', 'recovery', 'add', device.recipient);
    assert.equal(own.code, 1);
    assert.match(own.stderr, /this computer's own Secure Enclave key/);
    assert.deepEqual(readRecovery(home), []);

    const added = await runCli(env, 'secret', 'age', 'recovery', 'add', '--from', recovery.file);
    assert.equal(added.code, 0, added.stderr);
    assert.deepEqual(readRecovery(home), [recovery.recipient]);
    assert.match(added.stdout, /Added the recovery recipient age1/);
    assert.match(added.stdout, /There was no envelope to rewrite yet/);

    const listed = await runCli(env, 'secret', 'age', 'recovery', 'list');
    assert.match(listed.stdout, new RegExp(recovery.recipient));

    const refused = await runCli(env, 'secret', 'age', 'recovery', 'add', 'not-a-recipient');
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /is not an age recipient/);

    const removed = await runCli(env, 'secret', 'age', 'recovery', 'remove', recovery.recipient);
    assert.equal(removed.code, 0, removed.stderr);
    assert.match(removed.stdout, /open only with this computer's Secure Enclave key/);
    assert.deepEqual(readRecovery(home), []);
  });

  it('refuses a plaintext identity, and moves it with one line that says what it moved', async () => {
    const { env, home } = scratch();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-secret-bin-'));
    homes.push(bin);
    const old = makeAgeKey(bin);
    const device = makeAgeKey(bin);
    const recovery = makeAgeKey(bin);
    standInPlugin(bin, device.recipient);
    env['PATH'] = `${bin}:${env['PATH'] ?? ''}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-secret-dir-'));
    homes.push(dir);
    fs.mkdirSync(path.join(home, 'age', 'envelopes'), { recursive: true, mode: 0o700 });
    fs.copyFileSync(old.file, identityPath(home));
    const plain = path.join(home, 'plain');
    fs.writeFileSync(plain, PASS);
    encryptTo(old.recipient, plain, envelopePath(home, dir));
    fs.rmSync(plain);
    const kept = await runCli(env, 'secret', 'age', 'recovery', 'add', recovery.recipient);
    assert.equal(kept.code, 0, kept.stderr);

    // A command that needs the key says how to move it rather than using the plaintext one.
    const refused = await runCli(env, 'secret', 'age', 'dir', 'add', dir);
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /plaintext key.*your-attention secret age migrate/);
    assert.deepEqual(readSourceEntries(home), []);

    const moved = await runCli(env, 'secret', 'age', 'migrate');
    assert.equal(moved.code, 0, moved.stderr);
    assert.match(moved.stdout, /^Moved the identity to a Secure Enclave key at .*identity\.txt, which asks for a fingerprint, and rewrote 1 envelope to it and to 1 recovery recipient\. The plaintext key is gone\.$/m);
    assert.equal(readIdentity(identityPath(home)).recipient, device.recipient);
    // The offline recovery key opens the envelope the migration rewrote.
    const opened = spawnSync('age', ['-d', '-i', recovery.file, envelopePath(home, dir)], { encoding: 'utf8' });
    assert.equal(opened.status, 0, opened.stderr);
    assert.equal(opened.stdout, PASS);

    const nothing = await runCli(env, 'secret', 'age', 'migrate');
    assert.equal(nothing.code, 1);
    assert.match(nothing.stderr, /already a Secure Enclave key/);
  });

  it('keeps the passphrase from stdin in an envelope the recovery key also opens', { skip: NO_PASSPHRASE }, async () => {
    const { env, home } = scratch();
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-secret-bin-'));
    homes.push(bin);
    const device = makeAgeKey(bin);
    const recovery = makeAgeKey(bin);
    const plugin = standInPlugin(bin, device.recipient);
    writeGuardedIdentity(home, device.recipient);
    writeRecovery(home, [recovery.recipient]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-secret-dir-'));
    homes.push(dir);
    // A file encrypted with the passphrase, as a folder made by hand would hold.
    const plain = path.join(home, 'plain');
    fs.writeFileSync(plain, 'made-up-value\n');
    await encryptWithPassphrase(plain, path.join(dir, 'TOKEN.age'), PASS);
    fs.rmSync(plain);

    const added = await runCli(env, 'secret', 'age', 'dir', 'add', dir);
    assert.equal(added.code, 0, added.stderr);
    assert.match(added.stdout, /1 recovery recipient/);
    assert.deepEqual(readSourceEntries(home), [{ kind: 'secret', name: 'age', builtin: true, settings: { dirs: [dir] } }]);

    const wrong = await runCliWithInput(env, 'not the passphrase\n', 'secret', 'age', 'passphrase', dir);
    assert.equal(wrong.code, 1);
    assert.match(wrong.stderr, /does not open/);
    assert.ok(!fs.existsSync(envelopePath(home, dir)));

    const kept = await runCliWithInput(env, `${PASS}\n`, 'secret', 'age', 'passphrase', dir);
    assert.equal(kept.code, 0, kept.stderr);
    assert.match(kept.stdout, /encrypted to the Secure Enclave key and to 1 recovery recipient/);
    assert.ok(fs.existsSync(envelopePath(home, dir)));
    const opened = spawnSync('age', ['-d', '-i', recovery.file, envelopePath(home, dir)], { encoding: 'utf8' });
    assert.equal(opened.status, 0, opened.stderr);
    assert.equal(opened.stdout, PASS);

    // The lookup runs in this process, which the environment of each command above does not reach. The source is given
    // the stand-in directly, so the test asks this suite's plugin rather than whatever this computer happens to have on
    // its PATH: an ambient age-plugin-se here would hide a suite that only passes where one is installed (#379).
    const sources = loadSecretSources({ home, instance: 'laptop', builtins: [{ name: 'age', create: (settings, context) => ageSource({ home: context.home, settings, plugin }) }] });
    try {
      const { candidates, sources: shown } = await sources.lookup({ name: 'TOKEN' });
      // The sources go into the message, so a lookup that finds nothing says why each source answered no candidate.
      assert.deepEqual(candidates.map((c) => [c.source, c.id, c.label]), [['age', path.join(dir, 'TOKEN.age'), 'TOKEN']], JSON.stringify(shown));
    } finally {
      sources.close();
    }
  });

  it('never takes the passphrase as an argument', async () => {
    const { env } = scratch();
    const r = await runCli(env, 'secret', 'age', 'passphrase', os.tmpdir(), 'hunter2');
    assert.equal(r.code, 2);
    assert.match(r.stderr, /stdin/);
  });
});
