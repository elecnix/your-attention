// Prints the unit test files of one group of the diagnostic for the slow Windows shard of #561: the third shard of the
// size-based split of `scripts/unit-shards.ts`, which was the slow one in the run that named this group, cut into
// `count` runs of neighbouring files, one per line. `node scripts/windows-group.ts <index> <count>`, index from 1.
import { globSync } from 'node:fs';
import { shardsOf } from './unit-shards.ts';

const [index = 0, count = 0] = process.argv.slice(2).map(Number);
if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || index > count) {
  console.error('windows-group: give an index and a count, as in: windows-group 3 8');
  process.exit(2);
}
const files = shardsOf(globSync('test/unit/**/*.test.ts'), 3)[2] ?? [];
const size = Math.ceil(files.length / count);
console.log(files.slice((index - 1) * size, index * size).join('\n'));
