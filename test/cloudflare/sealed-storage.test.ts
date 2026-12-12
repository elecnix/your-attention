// The pages of summaries in SealedStorage, after a purge that ran while the inbox was locked. The key is fixed and the
// ids are picked by the page each one hashes to, so no case depends on luck.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { sqlOn } from './object-harness.ts';
import { RowKeys } from '../../src/cloudflare/row-seal.ts';
import { SealedStorage } from '../../src/cloudflare/sealed-storage.ts';
import { valuePlace } from '../../src/core/store-seal.ts';

const PLACE = 'inbox-1';
const key = new Uint8Array(32).fill(7);
const keys = RowKeys.derive(key);
const pageOf = (id: string) => parseInt(keys.rowId('summaries', id).slice(0, 8), 16) % 8;

/** Three summaries: two that share a page, and one alone on another. */
function pick(): { kept: string; gone: string; alone: string } {
  const ids = Array.from({ length: 100 }, (_, i) => `s${i}`);
  const kept = ids[0]!;
  const gone = ids.find((id) => id !== kept && pageOf(id) === pageOf(kept))!;
  const alone = ids.find((id) => pageOf(id) !== pageOf(kept))!;
  return { kept, gone, alone };
}

/** A sealed store with the three summaries, two of them purged while it was locked, and then opened again. */
async function purgedWhileLocked() {
  const db = new DatabaseSync(':memory:');
  const store = new SealedStorage(sqlOn(db), PLACE);
  await store.seal(key);
  const { kept, gone, alone } = pick();
  for (const id of [kept, gone, alone]) store.put('summaries', id, { id, agent: 'a', createdAt: 1, updatedAt: 1 });
  store.lock();
  store.delete('summaries', gone);
  store.delete('summaries', alone);
  assert.equal(await store.open(key), 'opened');
  /** The ids each stored page holds under its seal, and the ids it names as dropped. */
  const pages = () => (db.prepare("SELECT id, value FROM docs WHERE collection = 'summaries'").all() as { id: string; value: string }[]).map((r) => {
    const env = JSON.parse(r.value) as { sealed: string; readable: { dropped?: string[] } };
    const [, text] = JSON.parse(new TextDecoder().decode(keys.open(valuePlace(PLACE, 'summaries', r.id), Buffer.from(env.sealed, 'base64')))) as [string, string];
    return { held: (JSON.parse(text) as [string, string][]).map(([id]) => id), dropped: env.readable.dropped ?? [] };
  });
  return { store, pages, kept, gone, alone };
}

const held = (pages: { held: string[] }[]) => pages.flatMap((p) => p.held).sort();

describe('the pages of summaries after a locked purge', () => {
  it('keeps the purged summaries under the seal until a read, and the open opens no row', async () => {
    const { store, pages, kept, gone, alone } = await purgedWhileLocked();
    assert.equal(store.openedRows, 0);
    assert.deepEqual(held(pages()), [alone, gone, kept].sort());
  });

  it('writes each page back at its first read, without the purged summaries', async () => {
    const { store, pages, kept } = await purgedWhileLocked();
    assert.deepEqual(store.list<{ id: string }>('summaries').map((s) => s.id), [kept]);
    assert.deepEqual(held(pages()), [kept]);
    assert.deepEqual(pages().flatMap((p) => p.dropped), []);
    // The page that the purge left empty is gone, as after a delete on an open inbox.
    assert.equal(pages().length, 1);
  });

  it('writes a page back when one summary of it is read', async () => {
    const { store, pages, kept, gone } = await purgedWhileLocked();
    assert.equal(store.get<{ id: string }>('summaries', kept)?.id, kept);
    assert.ok(!held(pages()).includes(gone));
  });
});
