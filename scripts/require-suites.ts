// Reads the TAP report of a test run and fails when a suite it names skipped, held a skipped test, or never ran.
// A suite that skips silently has tested nothing: the integration job's ubuntu cell skipped the whole
// `your-attention secret age` suite because its image has no age, and stayed green (issue #379). The workflow runs the
// integration suite with `--test-reporter=tap --test-reporter-destination=<file>`, then this script in its own step, so
// the skip fails the job with the reason the run gave.
import fs from 'node:fs';
import path from 'node:path';

/** One `ok` or `not ok` line: the indent that places it, its name, and its directive if it has one. */
interface Point {
  indent: number;
  name: string;
  directive?: string;
  reason?: string;
}

const POINT = /^( *)(not ok|ok) \d+ - (.*?)(?: # (SKIP|TODO)\b ?(.*))?$/;

/** A test name as TAP escapes it, read back: `\\` is a backslash and `\#` a hash. */
const unescape = (name: string): string => name.replace(/\\([\\#])/g, '$1');

function points(tap: string): Point[] {
  const out: Point[] = [];
  // A Windows run writes CRLF, and the report is a file rather than a pipe, so nothing normalizes it here.
  for (const line of tap.replace(/\r\n/g, '\n').split('\n')) {
    const m = POINT.exec(line);
    if (m) out.push({ indent: (m[1] ?? '').length, name: unescape(m[3] ?? ''), ...(m[4] ? { directive: m[4], reason: m[5] ?? '' } : {}) });
  }
  return out;
}

/** The points inside the suite at index `i`: every one indented deeper than it, back to the nearest point at its own
 * indent. TAP writes a subtest's result after its children and grandchildren, so these sit above it. */
function inside(all: Point[], i: number): Point[] {
  const indent = all[i]!.indent;
  const out: Point[] = [];
  for (let j = i - 1; j >= 0 && all[j]!.indent > indent; j -= 1) out.unshift(all[j]!);
  return out;
}

/** The tests the suite names itself: the points at the shallowest depth inside it. A suite nested in it is one of
 * those, and the tests of that suite belong to it. */
function named(all: Point[], i: number): Point[] {
  const points = inside(all, i);
  if (points.length === 0) return [];
  const least = Math.min(...points.map((p) => p.indent));
  return points.filter((p) => p.indent === least);
}

/**
 * What keeps each named suite from counting, as a sentence each; empty when every one of them ran with no skipped
 * test. A test that failed is left out: the run that reported it already failed.
 */
export function suiteProblems(tap: string, names: string[]): string[] {
  const all = points(tap);
  const problems: string[] = [];
  for (const name of names) {
    const found = all.flatMap((p, i) => (p.name === name && p.directive !== 'TODO' ? [i] : []));
    if (found.length === 0) { problems.push(`the suite "${name}" is not in the report, so it did not run`); continue; }
    let ran = 0;
    const before = problems.length;
    for (const i of found) {
      const suite = all[i]!;
      if (suite.directive === 'SKIP') { problems.push(`the suite "${name}" skipped: ${suite.reason}`); continue; }
      // A skip anywhere below the suite counts, since a test of a suite inside it skipped too.
      const kept = inside(all, i).filter((c) => c.directive === 'SKIP');
      for (const c of kept) problems.push(`the test "${c.name}" in the suite "${name}" skipped: ${c.reason}`);
      const tests = named(all, i);
      if (tests.every((c) => c.directive !== 'SKIP')) ran = Math.max(ran, tests.length);
    }
    // A suite whose every test skipped ran nothing, even when it carries no directive of its own.
    if (ran === 0 && problems.length === before) problems.push(`the suite "${name}" ran no test`);
  }
  return problems;
}

/** How many tests ran in each named suite, as the sentence a passing check prints. */
export function suiteCounts(tap: string, names: string[]): string[] {
  const all = points(tap);
  return names.map((name) => {
    const i = all.findIndex((p) => p.name === name && p.directive !== 'SKIP');
    const count = i === -1 ? 0 : named(all, i).length;
    return `the suite "${name}" ran ${count} ${count === 1 ? 'test' : 'tests'}`;
  });
}

/** Whether this file is the process's entry point. Both paths resolve their links, so a step that names the script
 * through one reaches the check instead of skipping it and exiting 0. A module another file imports is no entry point,
 * and runs no check. */
function isEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try { return fs.realpathSync(entry) === fs.realpathSync(import.meta.filename); } catch { return false; }
}

if (isEntry()) {
  const [report, ...names] = process.argv.slice(2);
  if (!report || names.length === 0) {
    console.error('require-suites: give the TAP report of a run, then each suite that must have run, as in: require-suites report.tap "your-attention secret age"');
    process.exit(2);
  }
  let tap: string;
  try { tap = fs.readFileSync(report, 'utf8'); }
  catch (e) { console.error(`require-suites: cannot read ${report}: ${(e as Error).message}`); process.exit(2); }
  const problems = suiteProblems(tap, names);
  if (problems.length > 0) {
    for (const problem of problems) console.error(`require-suites: ${problem}`);
    process.exit(1);
  }
  for (const line of suiteCounts(tap, names)) console.log(line);
  process.exit(0);
}
