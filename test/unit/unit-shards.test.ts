// The split of the unit tier a CI matrix takes: every file once, the shards close in size, and the same tree always
// splits the same way, so a rerun compares like with like.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { globSync } from 'node:fs';
import { shardsOf, unitWeights } from '../../scripts/unit-shards.ts';
import { mergeSection, weightsFromTimes } from '../../scripts/unit-weights-from-times.ts';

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

  it('splits by measured seconds when it has them, though the files are the same size', () => {
    const files = makeFiles([10, 10, 10, 10, 10, 10, 10]);
    const weights = { [files[0]!]: 60, ...Object.fromEntries(files.slice(1).map((file) => [file, 10])) };
    const loads = shardsOf(files, 2, weights).map((shard) => shard.reduce((sum, file) => sum + weights[file]!, 0));
    assert.deepEqual(loads, [60, 60], 'the slow file takes a shard of its own, and the six quick ones share the other');
  });

  it('weighs a file the table lacks by its size, at the rate of the files the table has', () => {
    const [a, b, fresh] = makeFiles([100, 100, 500]);
    const shards = shardsOf([a!, b!, fresh!], 2, { [a!]: 10, [b!]: 10 });
    assert.deepEqual(shards.find((shard) => shard.includes(fresh!)), [fresh], 'a 500-byte file is worth 50 seconds at 10 seconds per 100 bytes, more than the two known files together');
  });

  it('ignores a table entry whose file is gone', () => {
    const files = makeFiles([10, 10]);
    assert.deepEqual(shardsOf(files, 2, { [path.join(dir, 'gone.test.ts')]: 99 }).flat().sort(), [...files].sort());
  });
});

describe('the checked-in weights of the unit tier', () => {
  const files = globSync('test/unit/**/*.test.ts');

  // A runner's time per file differs from another's: the age suites skip on Windows, and process starts cost more
  // there. A table of one platform's seconds left Windows with shards of 1.5, 5.7 and 1.5 minutes.
  for (const platform of ['linux', 'darwin', 'win32']) {
    const weights = unitWeights(platform);

    it(`keep three shards within 15 percent of one another on ${platform}, by the seconds they hold`, () => {
      const loads = shardsOf(files, 3, weights).map((shard) => shard.reduce((sum, file) => sum + (weights[file.replaceAll('\\', '/')] ?? 0), 0));
      assert.ok(Math.min(...loads) > 0, `the table gives a shard no seconds on ${platform}`);
      assert.ok(Math.max(...loads) - Math.min(...loads) <= Math.max(...loads) * 0.15, `shard loads ${loads.map((load) => load.toFixed(1)).join(', ')} s differ by more than 15 percent`);
    });

    it(`name every unit file on ${platform}, so a table that a new file outran does not pass for a measured one`, () => {
      const missing = files.filter((file) => weights[file.replaceAll('\\', '/')] === undefined);
      assert.deepEqual(missing, [], `the table has no seconds on ${platform} for these files; download the unit-times artifacts of a CI run and run scripts/unit-weights-from-times.ts ${platform}`);
    });
  }

  it('reads the section of the platform it runs on, and the linux one for a platform it has no section for', () => {
    assert.deepEqual(unitWeights('freebsd'), unitWeights('linux'));
    assert.deepEqual(unitWeights(), unitWeights(process.platform));
  });
});

describe('turning the timings of a run into weights', () => {
  const line = (file: string, ms: number): string => JSON.stringify({ file, name: 'a suite', ms });

  it('adds up the top-level suites of each file, and reads a path from any checkout', () => {
    const times = [line('/home/runner/work/x/x/test/unit/a.test.ts', 1500), line('D:\\a\\x\\x\\test\\unit\\a.test.ts', 700), line('/Users/runner/x/test/unit/b.test.ts', 40)].join('\n');
    assert.deepEqual(weightsFromTimes(times), { 'test/unit/a.test.ts': 2.2, 'test/unit/b.test.ts': 0.1 });
  });

  it('adds the shards of one platform together, and leaves the other platforms of the table alone', () => {
    const shardOne = line('/w/test/unit/a.test.ts', 3000);
    const shardTwo = line('/w/test/unit/b.test.ts', 2000);
    const table = mergeSection({ linux: { 'test/unit/a.test.ts': 9 } }, 'win32', [shardOne, shardTwo]);
    assert.deepEqual(table, { linux: { 'test/unit/a.test.ts': 9 }, win32: { 'test/unit/a.test.ts': 3, 'test/unit/b.test.ts': 2 } });
  });

  it('refuses a report with no timing, so an empty run cannot wipe a platform', () => {
    assert.throws(() => mergeSection({}, 'win32', ['', '\n']), /no timing/);
  });

  it('refuses a timing that names no unit file, rather than writing a path nothing reads', () => {
    assert.throws(() => weightsFromTimes(line('/w/test/integration/a.test.ts', 10)), /no file of test\/unit/);
  });
});
