import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { PreviewClient } from '../../src/core/previews.ts';
import { start, type Harness } from './harness.ts';

const LINK = 'https://github.com/sentinel-owner/sentinel-repo/pull/12';
const TITLE = 'SENTINEL-TITLE-7f3a';
const lines: string[] = [];
let broken = false;
const client: PreviewClient = {
  kinds: () => ['github'],
  read: async (links) => {
    if (broken) throw new Error(`cannot read ${links[0]} ${TITLE}`);
    return Object.fromEntries(links.map((l) => [l, { kind: 'pull', repository: 'sentinel-owner/sentinel-repo', number: 12, title: TITLE, state: 'open' }]));
  },
};

let h: Harness;
before(async () => { h = await start({ previews: client, log: (...a) => lines.push(a.join(' ')) }); });
after(async () => { await h.stop(); });

const post = (token: string, body: unknown) => fetch(`${h.server.url}/v1/previews`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
/** Every byte the inbox keeps on disk. */
const stored = (dir: string): string => fs.readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? stored(path.join(dir, e.name)) : fs.readFileSync(path.join(dir, e.name), 'latin1'))).join('\n');

describe('POST /v1/previews', () => {
  it('answers the owner with each preview, and no cache may keep the reply', async () => {
    const res = await h.owner('POST', '/v1/previews', { links: [LINK, 'https://example.com/'] });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { previews: { [LINK]: { kind: 'pull', repository: 'sentinel-owner/sentinel-repo', number: 12, title: TITLE, state: 'open' } } });
  });

  it('answers 403 to an agent token and to an extension token', async () => {
    const extension = fs.readFileSync(path.join(h.home, 'extension-token'), 'utf8').trim();
    for (const token of [h.agentToken, extension]) assert.equal((await post(token, { links: [LINK] })).status, 403);
  });

  it('answers 400 to more than 50 links', async () => {
    const res = await h.owner('POST', '/v1/previews', { links: Array(51).fill(LINK) });
    assert.equal(res.status, 400);
  });

  it('keeps no preview and no link in storage or in the log, after an answer and after a failure', async () => {
    h.server.inbox.previews.clear();
    broken = true;
    assert.deepEqual(await (await h.owner('POST', '/v1/previews', { links: [LINK] })).json(), { previews: {} });
    broken = false;
    await h.owner('POST', '/v1/previews', { links: [LINK] });
    assert.doesNotMatch(stored(h.home), /SENTINEL|sentinel-owner/i);
    assert.doesNotMatch(lines.join('\n'), /SENTINEL|sentinel-owner/i);
    assert.match(lines.join('\n'), /link previews: the client failed \(Error\)/);
  });
});
