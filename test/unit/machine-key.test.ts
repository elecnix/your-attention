// The machine key: one ed25519 pair per machine, made the first time and kept,
// whose public half's fingerprint is the machine's id in the protocol. A
// hostname that macOS renames never enters it.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MACHINE_ID } from '../../src/core/machine-key.ts';
import { machineId, machineKeyPath, machineOrigin } from '../../src/node/machine-key.ts';

test('the machine id is made once, kept at mode 0600, and unchanged across calls', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-machine-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { YOUR_ATTENTION_HOME: home };
  const first = machineId(env);
  assert.match(first, MACHINE_ID);
  const file = machineKeyPath(env);
  assert.equal(fs.existsSync(file), true, 'the key is written');
  // Windows has no POSIX mode bits, so the owner-only assertion is Unix's.
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the key is readable by its owner only');
  assert.equal(machineId(env), first, 'a second call answers the same id');
  assert.deepEqual(machineOrigin(env), { machine: first });
});

test('a machine key that cannot be read is refused rather than replaced', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-machine-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { YOUR_ATTENTION_HOME: home };
  fs.writeFileSync(machineKeyPath(env), 'not a key');
  assert.throws(() => machineId(env), /cannot be read/);
});

test('a zero-byte machine-key left by an interrupted mint is replaced, not refused', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-machine-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { YOUR_ATTENTION_HOME: home };
  // A client killed between creating the file and writing its PEM leaves this.
  fs.writeFileSync(machineKeyPath(env), '');
  const id = machineId(env);
  assert.match(id, MACHINE_ID, 'the machine gets an id instead of losing every card its origin would name');
  assert.equal(machineId(env), id, 'and the healed key is the one every later call reads');
});

test('the id is always the key the file holds, so a key another client lands last wins', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-machine-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { YOUR_ATTENTION_HOME: home };
  const first = machineId(env);
  // A concurrent mint renames its own key over this one; every client must
  // then answer the id that key names, not a copy it remembered.
  const other = crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(machineKeyPath(env), other.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const after = machineId(env);
  assert.notEqual(after, first, 'the file decides, not an earlier answer');
  assert.match(after, MACHINE_ID);
});

test('a mint never replaces a key another client already landed', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-machine-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { YOUR_ATTENTION_HOME: home };
  const kept = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  fs.writeFileSync(machineKeyPath(env), kept, { mode: 0o600 });
  const id = machineId(env);
  assert.equal(fs.readFileSync(machineKeyPath(env), 'utf8'), kept, 'the bytes on disk stay the winner\'s');
  assert.equal(id, machineId(env));
});
