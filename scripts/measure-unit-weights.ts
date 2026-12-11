// Writes `scripts/unit-weights.json`: the seconds each unit test file takes on its own, which `scripts/unit-shards.ts`
// reads to split the tier so that CI shards finish together. Each file runs alone in the unit tier's own runner, and the
// startup of that runner, which a shard pays once, is taken off. Run it on a quiet machine after adding or changing a
// slow file: `node scripts/measure-unit-weights.ts [--jobs 2] [--keep-going]`. `--keep-going` writes the table although a
// file failed, which the first measurement needs, since `test/unit/unit-shards.test.ts` fails until a table exists. The seconds rank files, and CI decides the real figure.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { globSync } from 'node:fs';

const jobsFlag = process.argv.indexOf('--jobs');
const jobs = jobsFlag > 0 ? Number(process.argv[jobsFlag + 1]) : 2;
if (!Number.isInteger(jobs) || jobs < 1) {
  console.error('measure-unit-weights: --jobs must be a whole number of at least 1');
  process.exit(2);
}

const files = globSync('test/unit/**/*.test.ts').map((file) => file.replaceAll('\\', '/')).sort();
const seconds = new Map<string, number>();
const failed: string[] = [];

function timeOne(file: string): Promise<void> {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/node-test.ts', '--experimental-test-isolation=none', '--disable-warning=ExperimentalWarning', '--', file], { stdio: 'ignore' });
    child.on('close', (code) => {
      seconds.set(file, (performance.now() - started) / 1000);
      if (code !== 0) failed.push(file);
      resolve();
    });
  });
}

const queue = [...files];
await Promise.all(Array.from({ length: jobs }, async () => {
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) await timeOne(file);
}));

if (failed.length > 0 && !process.argv.includes('--keep-going')) {
  console.error(`measure-unit-weights: these files failed, so their times mean nothing: ${failed.join(', ')}`);
  process.exit(1);
}
const startup = Math.min(...seconds.values());
const table = Object.fromEntries(files.map((file) => [file, Math.max(0.1, Math.round((seconds.get(file)! - startup) * 10) / 10)]));
fs.writeFileSync(new URL('./unit-weights.json', import.meta.url), `${JSON.stringify(table, null, 2)}\n`);
console.log(`measure-unit-weights: ${files.length} files, ${Object.values(table).reduce((sum, value) => sum + value, 0).toFixed(1)} s in all, startup ${startup.toFixed(1)} s`);
