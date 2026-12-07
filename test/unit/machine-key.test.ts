// The machine key: one ed25519 pair per machine, made the first time and kept,
// whose public half's fingerprint is the machine's id in the protocol. A
// hostname that macOS renames never enters it.
import assert from 'node:assert/strict';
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
