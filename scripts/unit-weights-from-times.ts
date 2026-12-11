// Writes one platform's section of `scripts/unit-weights.json`: the seconds each unit test file takes on that runner,
// which `scripts/unit-shards.ts` reads to split the tier so that CI shards finish together. CI keeps the timings of each
// unit job as an artifact named `unit-times-<platform>-<shard>`, written by `scripts/unit-timing-reporter.ts`. After a
// slow file is added or changed, download the artifacts of one run of a platform and give this script their files:
//
//   gh run download <run id> -p 'unit-times-win32-*' -D times
//   node scripts/unit-weights-from-times.ts win32 times/*/unit-times.jsonl
//
// The shards of a platform go in one call, since each holds different files. The seconds rank the files, and CI decides
// the real figure. A report with no timing is refused, so an empty run cannot wipe a platform.
import fs from 'node:fs';

type Table = Record<string, Record<string, number>>;

/** The seconds per file of one report: the sum of the top-level suites of each file, with the path cut down to
 * `test/unit/...` and written with forward slashes, whatever checkout produced it: a run on Windows names `D:\a\...`
 * and one on macOS `/Users/runner/...`. A file never counts for less than 0.1. */
export function weightsFromTimes(report: string): Record<string, number> {
  const milliseconds = new Map<string, number>();
  for (const text of report.replace(/\r\n/g, '\n').split('\n')) {
    if (text.trim() === '') continue;
    const row = JSON.parse(text) as { file: string; ms: number };
    const file = /test\/unit\/.*$/.exec(row.file.replaceAll('\\', '/'))?.[0];
    if (file === undefined) throw new Error(`the timing names ${row.file}, which is no file of test/unit`);
    milliseconds.set(file, (milliseconds.get(file) ?? 0) + row.ms);
  }
  return Object.fromEntries([...milliseconds].sort(([a], [b]) => (a < b ? -1 : 1)).map(([file, ms]) => [file, Math.max(0.1, Math.round(ms / 100) / 10)]));
}

/** `table` with the section of `platform` replaced by the weights of `reports`, which are the shards of one run. */
export function mergeSection(table: Table, platform: string, reports: string[]): Table {
  const section: Record<string, number> = {};
  for (const report of reports) Object.assign(section, weightsFromTimes(report));
  if (Object.keys(section).length === 0) throw new Error(`the reports hold no timing for ${platform}`);
  return { ...table, [platform]: section };
}

/** Whether this file is the process's entry point. The test runner names a glob there, which no path resolves. */
function isEntry(): boolean {
  try { return process.argv[1] !== undefined && fs.realpathSync(process.argv[1]) === fs.realpathSync(import.meta.filename); } catch { return false; }
}

if (isEntry()) {
  const [platform, ...reports] = process.argv.slice(2);
  if (!platform || reports.length === 0) {
    console.error('unit-weights-from-times: give a platform, then the timing file of each shard, as in: unit-weights-from-times win32 times/*/unit-times.jsonl');
    process.exit(2);
  }
  const target = new URL('./unit-weights.json', import.meta.url);
  const table = JSON.parse(fs.readFileSync(target, 'utf8')) as Table;
  try {
    const next = mergeSection(table, platform, reports.map((file) => fs.readFileSync(file, 'utf8')));
    fs.writeFileSync(target, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`unit-weights-from-times: ${Object.keys(next[platform]!).length} files, ${Object.values(next[platform]!).reduce((sum, seconds) => sum + seconds, 0).toFixed(1)} s on ${platform}`);
  } catch (error) {
    console.error(`unit-weights-from-times: ${(error as Error).message}`);
    process.exit(1);
  }
}
