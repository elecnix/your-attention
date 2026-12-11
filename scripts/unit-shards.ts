// A deterministic split of the unit tier across shards of a CI matrix. The largest files go first, each to the shard
// with the least work so far, so the shards stay close without running the tests to measure them: a file's size is the
// proxy for its duration. A given tree always splits the same way, and a test can call the same function.
import fs from 'node:fs';

/** Split `files` into `shards` groups that carry about the same total size. Every file lands in exactly one group, and
 * each group is sorted, so a log lists its files the same way on every run. */
export function shardsOf(files: string[], shards: number): string[][] {
  if (!Number.isInteger(shards) || shards < 1) throw new Error(`shards must be a whole number of at least 1, not ${shards}`);
  const sized = files
    .map((file) => ({ file, size: fs.statSync(file).size }))
    .sort((a, b) => b.size - a.size || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const groups: string[][] = Array.from({ length: shards }, () => []);
  const load = new Array<number>(shards).fill(0);
  for (const { file, size } of sized) {
    const least = load.indexOf(Math.min(...load));
    groups[least]!.push(file);
    load[least]! += size;
  }
  for (const group of groups) group.sort();
  return groups;
}
