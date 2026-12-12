import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MAX_PREVIEW_LINKS, previewLink, Previews, type PreviewClient } from '../../src/core/previews.ts';
import { previewLinkOf } from '../../web/preview-link.js';
import { EXPECTED, ISSUE, PULL, TICKET } from './preview-fixtures.ts';

function stand(answers: Record<string, unknown> = EXPECTED, kinds: ('github' | 'linear')[] = ['github', 'linear']) {
  const batches: string[][] = [];
  const client: PreviewClient = {
    kinds: () => kinds,
    read: async (links) => { batches.push(links); return Object.fromEntries(links.filter((l) => l in answers).map((l) => [l, answers[l]])); },
  };
  return { client, batches };
}

describe('the inbox\'s previews', () => {
  it('forwards the links it has no answer for in one batch, and keeps each answer for 90 seconds', async () => {
    let now = 1000;
    const { client, batches } = stand();
    const previews = new Previews(client, () => now);
    assert.deepEqual(await previews.read([PULL]), { [PULL]: EXPECTED[PULL] });
    now += 89_000;
    await previews.read([PULL, ISSUE, TICKET]);
    now += 2000;
    await previews.read([PULL]);
    assert.deepEqual(batches, [[PULL], [ISSUE, TICKET], [PULL]]);
  });

  it('gives a kind with no client no answer', async () => {
    assert.deepEqual(await new Previews(undefined, Date.now).read([PULL, TICKET]), {});
    const { client, batches } = stand(EXPECTED, ['linear']);
    assert.deepEqual(Object.keys(await new Previews(client, Date.now).read([PULL, TICKET])), [TICKET]);
    assert.deepEqual(batches, [[TICKET]]);
  });

  it('ignores a link of no known kind, and refuses more than 50 links or anything but strings', async () => {
    const { client, batches } = stand();
    const previews = new Previews(client, Date.now);
    assert.deepEqual(await previews.read(['https://example.com/octo/site/pull/1', 'http://github.com/a/b/pull/1']), {});
    assert.deepEqual(batches, []);
    await assert.rejects(previews.read(Array.from({ length: MAX_PREVIEW_LINKS + 1 }, (_, i) => `https://github.com/a/b/pull/${i + 1}`)), /at most 50/);
    await assert.rejects(previews.read('nope'), /list of addresses/);
    await assert.rejects(previews.read([1]), /list of addresses/);
  });

  it('keeps only the fields of each kind, cut to their length', async () => {
    const long = 'x'.repeat(5000);
    const { client } = stand({
      [PULL]: { ...EXPECTED[PULL], title: long, html: '<img>', author: 5, checks: { state: 'odd', passed: -1 } },
      [ISSUE]: { ...EXPECTED[ISSUE], labels: Array(40).fill(long) },
      [TICKET]: { unavailable: long },
    });
    const got = await new Previews(client, Date.now).read([PULL, ISSUE, TICKET]) as Record<string, any>;
    assert.equal(got[PULL].title.length, 200);
    assert.equal('html' in got[PULL], false);
    assert.equal('author' in got[PULL], false);
    assert.equal('checks' in got[PULL], false);
    assert.equal(got[ISSUE].labels.length, 10);
    assert.equal(got[ISSUE].labels[0].length, 50);
    assert.equal(got[TICKET].unavailable.length, 120);
  });

  it('logs a client that fails with no link and no message, and keeps nothing', async () => {
    const lines: string[] = [];
    let fail = true;
    const { client, batches } = stand();
    const previews = new Previews({ kinds: client.kinds, read: async (links) => { if (fail) throw new TypeError(`secret ${links[0]}`); return client.read(links); } }, Date.now, (l) => lines.push(l));
    assert.deepEqual(await previews.read([PULL]), {});
    assert.deepEqual(lines, ['link previews: the client failed (TypeError)']);
    fail = false;
    await previews.read([PULL]);
    assert.equal(batches.length, 1);
  });

  it('reads the same links as the page does', () => {
    for (const url of [PULL, ISSUE, TICKET, `${PULL}/files`, `${ISSUE}#issuecomment-1`, 'https://github.com/a/b', 'https://github.com/a/b/pull/x', 'https://linear.app/a/issue/eng-1', 'https://linear.app/a/project/x', 'https://evil.example/https://github.com/a/b/pull/1']) {
      assert.equal(previewLinkOf(url), previewLink(url) !== undefined, url);
    }
  });
});
