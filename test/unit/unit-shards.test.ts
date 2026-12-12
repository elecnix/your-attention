// The split of the unit tier a CI matrix takes: every file once, the shards close in size, and the same tree always
// splits the same way, so a rerun compares like with like.
import assert from 'node:assert/strict';
import fs, { globSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { shardsOf } from '../../scripts/unit-shards.ts';

let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-shards-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** Files of the given sizes, under the temp dir. */
const makeFiles = (sizes: number[]): string[] => sizes.map((size, i) => {
  const file = path.join(dir, `t${i}.test.ts`);
  fs.writeFileSync(file, 'x'.repeat(size));
  return file;
});

describe('splitting the unit tier into shards', () => {
  it('puts every file in exactly one shard', () => {
    const files = makeFiles([50, 40, 30, 20, 10, 5]);
    const shards = shardsOf(files, 3);
    assert.deepEqual(shards.flat().sort(), [...files].sort());
    assert.equal(new Set(shards.flat()).size, files.length);
  });

  it('keeps the shards within one file of each other, by size', () => {
    const sizes = [90, 70, 60, 50, 40, 30, 20, 10];
    const shards = shardsOf(makeFiles(sizes), 3);
    const loads = shards.map((shard) => shard.reduce((sum, file) => sum + fs.statSync(file).size, 0));
    assert.ok(Math.max(...loads) - Math.min(...loads) <= Math.max(...sizes), `loads ${loads.join(', ')} differ by more than the largest file`);
  });

  it('splits a given tree the same way on every call', () => {
    const files = makeFiles([30, 30, 30, 20, 20, 10]);
    assert.deepEqual(shardsOf(files, 2), shardsOf(files, 2));
  });

  it('refuses a count that cannot be a shard', () => {
    const files = makeFiles([1]);
    for (const count of [0, -1, 1.5]) assert.throws(() => shardsOf(files, count), /whole number/);
  });

  it('cuts the real unit tier into twelve groups with none empty and none much heavier than the mean', () => {
    const files = globSync('test/unit/**/*.test.ts');
    const groups = shardsOf(files, 12);
    const sizes = groups.map((group) => group.reduce((sum, file) => sum + fs.statSync(file).size, 0));
    const mean = sizes.reduce((sum, size) => sum + size, 0) / sizes.length;
    assert.ok(groups.every((group) => group.length > 0), 'a group has no file, so its job would test nothing');
    assert.ok(Math.max(...sizes) <= mean * 1.5, `the heaviest group holds ${Math.max(...sizes)} bytes against a mean of ${Math.round(mean)}`);
    assert.deepEqual(groups.flat().sort(), [...files].sort(), 'the groups do not hold every file exactly once');
  });
});
