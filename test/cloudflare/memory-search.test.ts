// The search a sealed inbox runs in memory finds and ranks what the full-text table found and ranked.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { DurableSqlStorage } from '../../src/cloudflare/storage.ts';
import { MemorySearch } from '../../src/cloudflare/memory-search.ts';

function table(): DurableSqlStorage {
  const db = new DatabaseSync(':memory:');
  return new DurableSqlStorage({ exec: (q: string, ...b: unknown[]) => {
    const stmt = db.prepare(q);
    const rows = /^\s*select/i.test(q) ? stmt.all(...(b as never[])) as Record<string, unknown>[] : (stmt.run(...(b as never[])), []);
    return { toArray: () => rows };
  } });
}

const fixture: [string, string][] = [
  ['c1', 'Deploy the release to staging'],
  ['c2', 'Release notes for version 2: the deploy failed twice, deploy again'],
  ['c3', 'Café opening hours, and the release of the new menu'],
  ['c4', 'Review pull request #42 about the deploy-script'],
  ['c5', 'Which database should the release use? SQLite or Postgres'],
  ['c6', 'Rotate the staging key before the deploy'],
  ['c7', 'Approve the sudo command: systemctl restart nginx'],
  ['c8', 'A long card that says release once among many other words about nothing in particular at all today'],
  ['c9', 'deploy deploy deploy'],
  ['c10', 'Ünïcode NAÏVE résumé straße'],
];

const queries = ['deploy', 'release', 'rel', 'deploy release', 'staging deploy', 'cafe', 'resume', 'naive', 'deploy-script', 'script', 'sqlite', 'nothing here', '"quoted"', 'Release', 'restart nginx', 'straße', 'pull 42', 'a'];

test('the search in memory finds the cards the full-text table finds, in the same order', () => {
  const fts = table();
  const mem = new MemorySearch();
  for (const [card, text] of fixture) { fts.index(card, text); mem.index(card, text); }
  // A card indexed again keeps its row, and one removed and indexed again takes a new one, in both.
  fts.index('c1', 'Deploy the release to staging now'); mem.index('c1', 'Deploy the release to staging now');
  fts.index('c4', ''); mem.index('c4', '');
  fts.index('c4', 'Review pull request #42 about the deploy-script'); mem.index('c4', 'Review pull request #42 about the deploy-script');
  for (const q of queries) {
    const want = fts.search(q, 100);
    const got = mem.search(q, 100);
    assert.deepEqual(got.map((h) => h.card), want.map((h) => h.card), `the cards for "${q}"`);
    got.forEach((h, i) => assert.ok(Math.abs(h.rank - want[i]!.rank) < 1e-9, `the rank of ${h.card} for "${q}": ${h.rank} against ${want[i]!.rank}`));
  }
  assert.deepEqual(mem.search('deploy', 2).map((h) => h.card), fts.search('deploy', 2).map((h) => h.card));
});
