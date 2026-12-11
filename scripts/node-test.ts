// Runs `node --test` with the given flags and patterns, after checking that each pattern selects at least one file.
// `node --test "nothing/**/*.test.ts"` reports 0 tests and exits 0, so a moved or misspelled folder would turn a test job
// green while it runs nothing. Node has no flag that makes an empty selection an error.
//
// Usage: node scripts/node-test.ts [node flags] -- PATTERN...
// The flags go before `--` and the patterns after it, so a flag whose value is a separate argument, such as
// `--test-reporter spec`, is never read as a pattern. After `--`, an argument that starts with `-` is still a flag, so
// `npm run test:unit -- --test-name-pattern=card` reaches `node --test`. A flag given there needs its value after `=`.
// Both go to `node --test` as written, so Node expands the patterns exactly as it did before.
import { spawnSync } from 'node:child_process';
import fs, { globSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, homeOf } from './secret-files.ts';
import { shardsOf } from './unit-shards.ts';

const args = process.argv.slice(2);
const split = args.indexOf('--');
const after = split === -1 ? [] : args.slice(split + 1);
const flags = [...(split === -1 ? [] : args.slice(0, split)), ...after.filter((arg) => arg.startsWith('-'))];
const patterns = after.filter((arg) => !arg.startsWith('-'));
if (patterns.length === 0) {
  console.error('node-test: give the test file patterns after --, as in: node scripts/node-test.ts [flags] -- PATTERN...');
  process.exit(2);
}

const empty = patterns.filter((pattern) => globSync(pattern).length === 0);
if (empty.length > 0) {
  for (const pattern of empty) console.error(`node-test: the pattern ${pattern} selects no test file, so this run would test nothing`);
  process.exit(1);
}

// `YOUR_ATTENTION_SHARD=2/3` runs one shard of the files the patterns select, so a CI matrix can spread one tier across
// several runners. The split is by file, so a shard never runs a test twice or leaves one out.
// An empty value means no shard, so a test that spawns this runner can clear an inherited one.
const shard = process.env['YOUR_ATTENTION_SHARD']?.trim() || undefined;
const selected = shard === undefined ? patterns : shardFiles(patterns, shard);

const run = spawnSync(process.execPath, ['--test', ...flags, ...selected], { stdio: 'inherit', env: testEnv() });
if (run.error) throw run.error;
// A suite that failed already says why, so its status stands and this report is a second line in the log.
const leftover = stale();
if (run.status !== 0) process.exit(run.status);
process.exit(leftover > 0 ? 1 : 0);

/** The files of one shard, named by `YOUR_ATTENTION_SHARD` as `index/count` counting from 1. Every selected file lands
 * in exactly one shard, and a shard that would run nothing is an error like an empty pattern. */
function shardFiles(input: string[], value: string): string[] {
  const [index = 0, count = 0] = value.split('/').map((part) => Number(part));
  if (!Number.isInteger(index) || !Number.isInteger(count) || count < 1 || index < 1 || index > count) {
    console.error(`node-test: YOUR_ATTENTION_SHARD must be index/count with 1 <= index <= count, not ${JSON.stringify(value)}`);
    process.exit(2);
  }
  // A pattern may name a directory, which `node --test` would run whole. A shard needs files, so a directory expands
  // into the test files below it, and a directory that holds none is the empty shard the next check reports.
  const files = [...new Set(input.flatMap((pattern) => globSync(pattern).flatMap((file) => (fs.statSync(file).isDirectory() ? globSync(`${file}/**/*.test.ts`) : [file]))))].sort();
  const mine = shardsOf(files, count)[index - 1] ?? [];
  if (mine.length === 0) {
    console.error(`node-test: shard ${index}/${count} selects no test file, so this run would test nothing`);
    process.exit(1);
  }
  return mine;
}

// A test that resolves a home for itself must not find the real one. The suite gets a folder of its own here, and
// `stale` reads it afterwards: a plaintext secret file in it is a test that wrote a value to disk instead of into the
// memory of a command (#275). A `YOUR_ATTENTION_HOME` that a person exported is replaced too, because the marker says
// this run made the folder.
function testEnv(): NodeJS.ProcessEnv {
  const marker = 'YOUR_ATTENTION_TEST_HOME';
  process.env[marker] ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ya-test-home-'));
  return { ...process.env, YOUR_ATTENTION_HOME: process.env[marker] };
}

/** Report what the suite left in a home that is not a test's, and answer how many files that is. The second home is the
 * one a person exported, which is the inbox that serves this machine, and the default one when nothing is exported. */
function stale(): number {
  const test = process.env['YOUR_ATTENTION_TEST_HOME'];
  const homes = [...new Set([test, homeOf()].filter((home): home is string => home !== undefined))];
  let count = 0;
  for (const home of homes) {
    const result = check(home);
    count += result.stale.length;
    // The folder this run made goes, whatever the suite left in it: a value a test wrote there must not outlive the run.
    if (home === test) fs.rmSync(home, { recursive: true, force: true });
    for (const line of result.lines) console.error(line);
  }
  return count;
}
