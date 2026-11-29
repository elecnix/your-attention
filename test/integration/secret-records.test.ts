// The record of a granted secret, end to end against a real `serve` and its SQLite file: what each surface shows, what a
// revoke or a forget takes back, and the value that appears in none of them. SPEC.md#secrets-the-person-holds holds the
// contract.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { newSealKeys, openSealed, sealValue } from '../../src/core/sealed.ts';
import type { Answer, Card, SecretInfo } from '../../src/core/types.ts';
import { runCli, serveForTest } from './harness.ts';

const MARKER = 'sk-integration-marker-4b7d1e';

const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));

describe('a granted secret on a real inbox', () => {
  it('lists it, opens it, and leaves its value in no card, answer, history, search, log or stored file', async () => {
    const output: string[] = [];
    const server = await serveForTest('ya-secret-record-', undefined, { output });
    try {
      const owner = server.read('owner-token');
      const agent = server.read('agent-token');
      const keys = await newSealKeys();
      const body = `root = Card([intro, key])\nintro = TextContent("A key.")\nkey = widget secret ${JSON.stringify({ name: 'API_KEY', publicKey: JSON.stringify(keys.publicKey) })}`;
      const posted = await server.call(agent, 'POST', '/v1/cards', { agent: 's1', title: 'A key?', body });
      assert.equal(posted.status, 201);
      const card = (await posted.json()) as Card;
      const sealed = await sealValue(keys.publicKey, MARKER);
      const answered = await server.call(owner, 'POST', `/v1/cards/${card.id}/answer`, { values: { API_KEY: sealed }, version: card.version });
      assert.equal(answered.status, 200, await answered.clone().text());

      const listed = (await (await server.call(owner, 'GET', '/v1/secrets')).json()) as { secrets: SecretInfo[] };
      assert.equal(listed.secrets.length, 1);
      const record = listed.secrets[0]!;
      assert.equal(record.name, 'API_KEY');
      assert.equal(record.state, 'live');

      // The posting session opens it; the owner and the list carry metadata only.
      const mine = (await (await server.call(agent, 'GET', `/v1/secrets/${record.id}?agent=s1`)).json()) as { sealed?: Parameters<typeof openSealed>[1]; session: boolean };
      assert.equal(mine.session, true);
      assert.equal(await openSealed(keys.privateKey, mine.sealed!), MARKER);
      const owners = (await (await server.call(owner, 'GET', `/v1/secrets/${record.id}`)).json()) as { sealed?: unknown };
      assert.equal(owners.sealed, undefined);

      // Every surface a person, an agent or a hook can read, and the bytes on disk and the server's own output.
      const surfaces = await Promise.all([
        server.call(owner, 'GET', `/v1/cards/${card.id}`).then((r) => r.text()),
        server.call(agent, 'GET', `/v1/cards/${card.id}`).then((r) => r.text()),
        server.call(owner, 'GET', `/v1/secrets`).then((r) => r.text()),
        server.call(agent, 'GET', `/v1/secrets?agent=s1`).then((r) => r.text()),
        server.call(owner, 'GET', `/v1/state`).then((r) => r.text()),
        server.call(owner, 'GET', `/v1/search?q=${encodeURIComponent(MARKER)}`).then((r) => r.text()),
        server.call(agent, 'GET', `/v1/search?q=${encodeURIComponent('API_KEY')}`).then((r) => r.text()),
        server.call(owner, 'GET', `/v1/guidance`).then((r) => r.text()),
      ]);
      for (const surface of surfaces) assert.equal(surface.includes(MARKER), false, `a surface leaked the value: ${surface.slice(0, 200)}`);
      assert.equal(output.join('').includes(MARKER), false, 'the server printed the value');
      const home = path.join(server.home, '.your-attention');
      for (const file of files(home)) {
        if (!fs.statSync(file).isFile()) continue;
        assert.equal(fs.readFileSync(file).includes(MARKER), false, `${path.relative(home, file)} holds the value`);
      }
      // The ciphertext is there, in the record and in the answer, in the database or the write-ahead log beside it.
      const ciphertext = Buffer.from(sealed.data);
      assert.ok(files(home).some((f) => fs.readFileSync(f).includes(ciphertext)), 'the sealed value is stored, as ciphertext');
    } finally {
      await server.close();
    }
  });

  it('lists, forgets and expires a record from the command line', async () => {
    const server = await serveForTest('ya-secret-record-cli-');
    try {
      const owner = server.read('owner-token');
      const agent = server.read('agent-token');
      const keys = await newSealKeys();
      const body = `root = Card([intro, key])\nintro = TextContent("A key.")\nkey = widget secret ${JSON.stringify({ name: 'API_KEY', publicKey: JSON.stringify(keys.publicKey) })}`;
      const card = (await (await server.call(agent, 'POST', '/v1/cards', { agent: 's1', title: 'A key?', body })).json()) as Card;
      await server.call(owner, 'POST', `/v1/cards/${card.id}/answer`, { values: { API_KEY: await sealValue(keys.publicKey, MARKER) }, version: card.version });
      const record = ((await (await server.call(owner, 'GET', '/v1/secrets')).json()) as { secrets: SecretInfo[] }).secrets[0]!;

      const listed = await runCli(server.env, 'secret', 'list');
      assert.equal(listed.code, 0, listed.stderr);
      assert.match(listed.stdout, /API_KEY/);
      assert.match(listed.stdout, /s1/);
      assert.match(listed.stdout, new RegExp(record.id));

      const expired = await runCli(server.env, 'secret', 'expire', record.id, '2h');
      assert.equal(expired.code, 0, expired.stderr);
      assert.match(expired.stdout, /now ends at/);
      const moved = ((await (await server.call(owner, 'GET', `/v1/secrets/${record.id}`)).json()) as { secret: SecretInfo }).secret;
      assert.ok(moved.expiresAt > Date.now() + 60 * 60_000, 'the deadline moved about two hours out');

      const forgotten = await runCli(server.env, 'secret', 'forget', record.id);
      assert.equal(forgotten.code, 0, forgotten.stderr);
      assert.match(forgotten.stdout, /Forgot API_KEY/);
      assert.equal(((await (await server.call(owner, 'GET', `/v1/secrets/${record.id}`)).json()) as { secret: SecretInfo }).secret.state, 'forgotten');
    } finally {
      await server.close();
    }
  });

  it('takes the value back on a revoke and on a forget, and refuses every later read', async () => {
    const server = await serveForTest('ya-secret-record-');
    try {
      const owner = server.read('owner-token');
      const agent = server.read('agent-token');
      const keys = await newSealKeys();
      const body = `root = Card([intro, key])\nintro = TextContent("A key.")\nkey = widget secret ${JSON.stringify({ name: 'API_KEY', publicKey: JSON.stringify(keys.publicKey) })}`;
      const card = (await (await server.call(agent, 'POST', '/v1/cards', { agent: 's1', title: 'A key?', body })).json()) as Card;
      const sealed = await sealValue(keys.publicKey, MARKER);
      await server.call(owner, 'POST', `/v1/cards/${card.id}/answer`, { values: { API_KEY: sealed }, version: card.version });
      const record = ((await (await server.call(owner, 'GET', '/v1/secrets')).json()) as { secrets: SecretInfo[] }).secrets[0]!;

      // The person unchecks it and sends the answer.
      const answered = await server.call(owner, 'POST', `/v1/cards/${card.id}/answer`, { values: {}, comment: 'not needed', revokeSecrets: [record.id], version: card.version });
      assert.equal(answered.status, 200, await answered.clone().text());
      const after = (await (await server.call(agent, 'GET', `/v1/secrets/${record.id}?agent=s1`)).json()) as { secret: SecretInfo; sealed?: unknown };
      assert.equal(after.secret.state, 'revoked');
      assert.equal(after.sealed, undefined);
      // The ciphertext left the stored answer and every version before it.
      const detail = (await (await server.call(agent, 'GET', `/v1/cards/${card.id}`)).json()) as { answer: Answer; secrets: SecretInfo[] };
      assert.equal(JSON.stringify(detail.answer).includes(sealed.data), false);
      assert.equal(detail.secrets.length, 0);
      // A second revoke is the same decision, and no error.
      assert.equal((await server.call(owner, 'POST', `/v1/cards/${card.id}/answer`, { values: {}, revokeSecrets: [record.id], version: card.version })).status, 200);

      // A second card, forgotten by the person from the list, refuses a read the same way.
      const again = (await (await server.call(agent, 'POST', '/v1/cards', { agent: 's1', title: 'A key?', body })).json()) as Card;
      await server.call(owner, 'POST', `/v1/cards/${again.id}/answer`, { values: { API_KEY: sealed }, version: again.version });
      const second = ((await (await server.call(owner, 'GET', '/v1/secrets')).json()) as { secrets: SecretInfo[] }).secrets[0]!;
      // An agent cannot open a typed value at its source, because there is no source, and the record is still live here.
      const open = await server.call(agent, 'POST', `/v1/secrets/${second.id}/open`, { agent: 's1', publicKey: keys.publicKey });
      assert.equal(open.status, 409);
      assert.equal((await server.call(owner, 'DELETE', `/v1/secrets/${second.id}`)).status, 200);
      const read = (await (await server.call(agent, 'GET', `/v1/secrets/${second.id}?agent=s1`)).json()) as { secret: SecretInfo; sealed?: unknown };
      assert.equal(read.secret.state, 'forgotten');
      assert.equal(read.sealed, undefined);
      // The owner's token cannot open one either.
      assert.equal((await server.call(owner, 'POST', `/v1/secrets/${second.id}/open`, { agent: 's1', publicKey: keys.publicKey })).status, 403);
    } finally {
      await server.close();
    }
  });
});
