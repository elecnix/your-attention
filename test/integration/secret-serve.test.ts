// `your-attention serve` runs the secret sources of its home: the proof script posts a card that lists the age source's
// candidate, the owner grants it, and the session opens the sealed value in memory, with no file holding it. A machine
// without a Secure Enclave has no key that asks for a fingerprint, so a stand-in for `age` answers the one decryption
// the release makes; everything else in this test is the real path.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { prove } from '../../scripts/prove-secret-sources.ts';
import { ageSource } from '../../src/secrets/age-source.ts';
import { identityPath, writeRecovery } from '../../src/secrets/identity.ts';
import { writeSourceEntries } from '../../src/secrets/registry.ts';
import { encryptTo, has, makeAgeKey, standInBatchpass, standInPlugin, stubAge, writeGuardedIdentity } from '../age-fixtures.ts';
import { serveForTest } from './harness.ts';

const NO_AGE = process.platform === 'win32' ? 'the age source needs a POSIX terminal' : has('age') && has('age-keygen') ? false : 'age or age-keygen is missing';
const VALUE = 'made-up-value-for-the-serve-test';

const dirs: string[] = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
function scratch(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe('your-attention serve with secret sources', { skip: NO_AGE }, () => {
  it('offers the age source, and a granted card hands the session the value sealed, never as a file', async () => {
    const folder = scratch('ya-serve-secrets-');
    const bin = scratch('ya-serve-bin-');
    const device = makeAgeKey(bin);
    const recovery = makeAgeKey(bin);
    const age = stubAge(bin, VALUE);
    let yaHome = '';
    const server = await serveForTest('ya-serve-secret-', async (env, home) => {
      yaHome = home;
      // The stand-in answers the release, and every other call reaches the real age on the PATH.
      env['PATH'] = `${bin}:${env['PATH'] ?? ''}`;
      standInPlugin(bin, device.recipient);
      // The stand-in age reports 1.3.1, and the source is ready only with age-plugin-batchpass beside it.
      standInBatchpass(bin);
      writeGuardedIdentity(home, device.recipient);
      writeRecovery(home, [recovery.recipient]);
      writeSourceEntries(home, [{ kind: 'secret', name: 'age', builtin: true, settings: { dirs: [folder] } }]);
      const plain = path.join(folder, 'plain');
      fs.writeFileSync(plain, VALUE);
      encryptTo(device.recipient, plain, path.join(folder, 'PROOF_TOKEN.age'));
      fs.rmSync(plain);
      assert.equal(fs.existsSync(age), true);
    });
    try {
      // As the runbook runs it: with the SHA-256 only, so the leak checks work from the value the session opened.
      const expectSha256 = createHash('sha256').update(VALUE).digest('hex');
      const result = await prove({ url: server.url, agentToken: server.read('agent-token'), ownerToken: server.read('owner-token'), name: 'PROOF_TOKEN', expectSha256, home: yaHome, log: () => {} });
      assert.equal(result.ok, true, result.lines.join('\n'));
      assert.ok(!result.lines.join('\n').includes(VALUE), 'the proof never prints the value');
    } finally {
      await server.close();
    }
  });

  it('reports the age source off, with the sentence that moves a plaintext identity', async () => {
    const folder = scratch('ya-serve-secrets-');
    const keys = scratch('ya-serve-keys-');
    const plainKey = makeAgeKey(keys);
    fs.writeFileSync(path.join(keys, 'plain'), VALUE);
    encryptTo(plainKey.recipient, path.join(keys, 'plain'), path.join(folder, 'PROOF_TOKEN.age'));
    let yaHome = '';
    const server = await serveForTest('ya-serve-secret-', async (_env, home) => {
      yaHome = home;
      fs.mkdirSync(path.join(home, 'age'), { recursive: true, mode: 0o700 });
      fs.copyFileSync(plainKey.file, identityPath(home));
      writeSourceEntries(home, [{ kind: 'secret', name: 'age', builtin: true, settings: { dirs: [folder] } }]);
    });
    try {
      const { candidates, sources } = await fetch(`${server.url}/v1/secrets/lookup`, {
        method: 'POST',
        headers: { authorization: `Bearer ${server.read('agent-token')}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'PROOF_TOKEN' }),
      }).then((r) => r.json() as Promise<{ candidates: unknown[]; sources: { name: string; status: string; reason?: string }[] }>);
      const source = sources.find((s) => s.name === 'age');
      assert.equal(source?.status, 'off');
      assert.match(source?.reason ?? '', /plaintext key.*your-attention secret age migrate/);
      assert.deepEqual(candidates, []);
      // The same source on the disk refuses the identity as well, before any age process runs.
      const direct = ageSource({ home: yaHome, settings: { dirs: [folder] } });
      assert.equal((await direct.detect()).status, 'off');
    } finally {
      await server.close();
    }
  });
});
