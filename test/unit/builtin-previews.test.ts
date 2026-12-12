import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sealValue } from '../../src/core/sealed.ts';
import type { SecretSources } from '../../src/core/secret-sources.ts';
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

/** A source that holds LINEAR_API_KEY, and counts the releases it was asked for. */
function sources(unattended: boolean): SecretSources & { releases: number } {
  const info = { instance: 'box', name: 'vault', builtin: false, status: 'ready' as const, ...(unattended ? { unattended: true } : {}) };
  const s = {
    releases: 0,
    list: async () => [info],
    lookup: async () => ({ candidates: [{ id: 'k', label: 'LINEAR_API_KEY', source: 'vault', instance: 'box' }], sources: [info] }),
    release: async (_source: string, _candidate: string, publicKey: JsonWebKey) => { s.releases++; return sealValue(publicKey, 'lin_vault'); },
  };
  return s;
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

  it('takes the Linear key from a source marked unattended when the environment has none', async () => {
    const vault = sources(true);
    const { built, seen } = client({ env: {}, sources: vault });
    await built.read([TICKET]);
    await built.read([TICKET]);
    assert.equal(seen.linear[0]!.key, 'lin_vault');
    assert.equal(vault.releases, 1);
  });

  it('never asks a source that needs a person, and says so once', async () => {
    const vault = sources(false);
    const { built, seen } = client({ env: {}, sources: vault });
    assert.deepEqual(await built.read([TICKET]), {});
    assert.deepEqual(await built.read([TICKET]), {});
    assert.equal(vault.releases, 0);
    assert.equal(seen.lines.length, 1);
    assert.match(seen.lines[0]!, /LINEAR_API_KEY/);
  });
});

