// A file on disk that the inbox fails to delete: the post that dropped it succeeds, and the file goes once its delete
// works, although the server restarted in between. The records are in SQLite, and the files in the inbox's folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { serve } from '../../src/node/server.ts';

const start = (home: string) => serve({ host: '127.0.0.1', port: 0, home, mdns: false, watch: false, log: () => {} });

async function post(home: string, url: string, content: string): Promise<string> {
  const token = fs.readFileSync(path.join(home, 'agent-token'), 'utf8').trim();
  const src = `data:text/markdown;base64,${Buffer.from(content).toString('base64')}`;
  const res = await fetch(`${url}/v1/cards`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'c1', agent: 's1', title: content, attachments: [{ src, name: 'notes.md' }] }),
  });
  assert.ok(res.ok, `${res.status}`);
  return ((await res.json()) as { attachments: { id: string }[] }).attachments[0]!.id;
}

/** The files in the inbox's folder, without the ones that hold each type. */
const onDisk = (dir: string) => fs.readdirSync(dir).filter((f) => !f.endsWith('.type'));

it('a file whose delete fails on disk goes after a restart, once its delete works, and the new one stays', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-deletes-'));
  const files = path.join(home, 'files');
  let server = await start(home);
  try {
    const old = await post(home, server.url, 'first');
    // A folder at the file's path makes the inbox's own delete fail, on every platform.
    fs.renameSync(path.join(files, old), path.join(home, 'aside'));
    fs.mkdirSync(path.join(files, old));
    const now = await post(home, server.url, 'second');
    assert.deepEqual(onDisk(files).sort(), [old, now].sort());
    await server.close();
    fs.rmdirSync(path.join(files, old));
    fs.renameSync(path.join(home, 'aside'), path.join(files, old));
    server = await start(home);
    // The server runs a purge every second.
    for (let i = 0; i < 100 && onDisk(files).length > 1; i++) await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(onDisk(files), [now]);
    assert.deepEqual(server.inbox.getCard('c1').attachments?.map((f) => f.id), [now]);
  } finally {
    await server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
