import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { builtinPreviews, type BuiltinPreviews } from '../../src/node/previews.ts';
import { githubAnswer, ISSUE, linearData, PULL, readsAllThreeKinds, TICKET, type GraphQL } from './preview-fixtures.ts';

interface Seen { gh: GraphQL[]; ghArgs: string[][]; linear: { body: GraphQL; key: string | null }[]; lines: string[] }

function client(opts: Partial<BuiltinPreviews> = {}) {
  const seen: Seen = { gh: [], ghArgs: [], linear: [], lines: [] };
  const built = builtinPreviews({
    gh: async (args, input) => { seen.ghArgs.push(args); const body = JSON.parse(input) as GraphQL; seen.gh.push(body); return githubAnswer(body); },
    fetch: (async (_url: string, init: RequestInit) => {
      seen.linear.push({ body: JSON.parse(String(init.body)) as GraphQL, key: new Headers(init.headers).get('authorization') });
      return new Response(JSON.stringify({ data: linearData }));
    }) as typeof fetch,
    env: { LINEAR_API_KEY: 'lin_env' },
    log: (line) => seen.lines.push(line),
    ...opts,
  });
  return { built, seen };
}

describe('the built-in preview client', () => {
  it('answers a batch of all three kinds from gh and Linear', async () => {
    await readsAllThreeKinds(client().built);
  });

  it('asks GitHub for every link in one query, with the links on standard input and not in argv', async () => {
    const { built, seen } = client();
    await built.read([PULL, ISSUE]);
    assert.equal(seen.gh.length, 1);
    assert.deepEqual(seen.ghArgs[0], ['api', '--hostname', 'github.com', 'graphql', '--input', '-']);
    assert.doesNotMatch(seen.gh[0]!.query, /octo|site/);
  });

  it('sends one GitHub request at a time', async () => {
    let running = 0;
    let most = 0;
    const { built } = client({ gh: async (_args, input) => {
      most = Math.max(most, ++running);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      return githubAnswer(JSON.parse(input) as GraphQL);
    } });
    await Promise.all([built.read([PULL]), built.read([ISSUE])]);
    assert.equal(most, 1);
  });

  it('answers nothing for GitHub when gh prints no data, and logs no link', async () => {
    const { built, seen } = client({ gh: async () => ({ code: 4, stdout: '' }) });
    const got = await built.read([PULL, TICKET]);
    assert.deepEqual(Object.keys(got), [TICKET]);
    assert.deepEqual(seen.lines, ['link previews: gh exited with 4, so GitHub links have none']);
  });

  it('keeps the GitHub answers when Linear cannot be reached', async () => {
    const { built, seen } = client({ fetch: (async () => { throw new TypeError('getaddrinfo api.linear.app'); }) as typeof fetch });
    assert.deepEqual(Object.keys(await built.read([PULL, TICKET])), [PULL]);
    assert.deepEqual(seen.lines, ['link previews: Linear could not be read (TypeError)']);
  });

  it('answers no access for a ticket of another Linear workspace', async () => {
    const other = 'https://linear.app/elsewhere/issue/ENG-123/x';
    assert.deepEqual(await client().built.read([other]), { [other]: { unavailable: 'no access' } });
  });

  it('takes the Linear key from the linear-key file of the inbox home when the environment has none', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-previews-'));
    const { built, seen } = client({ env: {}, home });
    fs.writeFileSync(path.join(home, 'linear-key'), 'lin_file\n', { mode: 0o600 });
    await built.read([TICKET]);
    assert.equal(seen.linear[0]!.key, 'lin_file');
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('has no Linear preview without a key, and says once how to turn them on', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-previews-'));
    const { built, seen } = client({ env: {}, home });
    assert.deepEqual(await built.read([TICKET]), {});
    assert.deepEqual(await built.read([TICKET]), {});
    assert.equal(seen.linear.length, 0);
    assert.deepEqual(seen.lines, [`link previews: Linear links have none. Set LINEAR_API_KEY for serve, or put the key alone in ${path.join(home, 'linear-key')} with mode 0600`]);
    fs.rmSync(home, { recursive: true, force: true });
  });
});

