// A deterministic split of the unit tier across shards of a CI matrix. The heaviest files go first, each to the shard
// with the least work so far. A file's weight is the seconds `scripts/measure-unit-weights.ts` recorded for it in
// `scripts/unit-weights.json`, because size predicts duration badly: a small file that starts subprocesses outlasts a
// large one that does not, and size alone left one Windows shard at 461 seconds beside shards of 123 and 85. A file the
// table lacks, such as one added since the last measurement, weighs its size at the rate of the files the table has.
// A given tree always splits the same way, and a test can call the same function.
import fs from 'node:fs';

/** Seconds per unit file on one platform, keyed by repository-relative path with forward slashes. A runner's seconds
 * differ from another's, because the age suites skip on Windows and a process starts slower there, so the table has a
 * section per `process.platform` and a platform without one reads the `linux` section. */
export function unitWeights(platform: string = process.platform): Record<string, number> {
  const table = JSON.parse(fs.readFileSync(new URL('./unit-weights.json', import.meta.url), 'utf8')) as Record<string, Record<string, number>>;
  return table[platform] ?? table['linux'] ?? {};
}

/** The table's key for a file: the path as given, or with forward slashes when a Windows checkout gave backslashes. */
const weightOf = (weights: Record<string, number>, file: string): number | undefined => weights[file] ?? weights[file.replaceAll('\\', '/')];

/** Split `files` into `shards` groups that carry about the same total weight. Every file lands in exactly one group,
 * and each group is sorted, so a log lists its files the same way on every run. */
export function shardsOf(files: string[], shards: number, weights: Record<string, number> = unitWeights()): string[][] {
  if (!Number.isInteger(shards) || shards < 1) throw new Error(`shards must be a whole number of at least 1, not ${shards}`);
  const sizes = files.map((file) => ({ file, size: fs.statSync(file).size }));
  const known = sizes.filter(({ file }) => weightOf(weights, file) !== undefined);
  const knownSize = known.reduce((sum, { size }) => sum + size, 0);
  const secondsPerByte = knownSize > 0 ? known.reduce((sum, { file }) => sum + weightOf(weights, file)!, 0) / knownSize : 1;
  const sized = sizes
    .map(({ file, size }) => ({ file, size: weightOf(weights, file) ?? size * secondsPerByte }))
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
