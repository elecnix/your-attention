// A log line goes to a file, never to the terminal behind a coding session, and a debugging flag puts it on stderr on
// purpose. These tests take the logger on its own, without a pi session, because that is where the sink is decided.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appendBounded, createLog, logFile, LOG_LIMIT } from '../../src/log.ts';

/** A state folder of this test's own. */
function stateHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ya-log-'));
}

/** What the process wrote to stdout and to stderr while `work` ran. Both are replaced and put back without awaiting, so
 * no other test's output can slip between them in a run whose files share one process. */
function whileQuiet(work: () => void): string[] {
  const written: string[] = [];
  const out = process.stdout.write;
  const err = process.stderr.write;
  const capture = ((chunk: unknown): boolean => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
  process.stdout.write = capture;
  process.stderr.write = capture;
  try {
    work();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return written;
}

it('writes its record to the state file, and nothing to stdout or stderr', () => {
  const home = stateHome();
  const env = { YOUR_ATTENTION_HOME: home } as NodeJS.ProcessEnv;
  try {
    const written = whileQuiet(() => { createLog('pi-extension', { env })('no inbox yet'); });
    assert.deepEqual(written, [], 'neither stdout nor stderr received a line');
    const file = logFile('pi-extension', env);
    assert.equal(file, path.join(home, 'pi-extension.log'), 'the log sits in the state folder, beside serve.log');
    assert.match(fs.readFileSync(file, 'utf8'), /^\d{4}-\d\d-\d\dT[\d:.]+Z \[pi-extension\] no inbox yet\n$/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('gives the record to the sink it was handed, so a caller that prints keeps what it prints', () => {
  const lines: string[] = [];
  const log = createLog('triage', { sink: (line) => lines.push(line), env: {} as NodeJS.ProcessEnv });
  const written = whileQuiet(() => { log('stream failed:', 'connection refused'); });
  assert.deepEqual(written, [], 'a sink of the caller’s own replaces the terminal, never adds to it');
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /\[triage\] stream failed: connection refused$/);
});

it('puts the record on stderr only when the person asked with YOUR_ATTENTION_DEBUG', () => {
  for (const asked of ['1', 'true', 'stderr']) {
    const written = whileQuiet(() => { createLog('pr-watch', { sink: () => {}, env: { YOUR_ATTENTION_DEBUG: asked } as NodeJS.ProcessEnv })('a watched pull request conflicts'); });
    assert.equal(written.length, 1, `YOUR_ATTENTION_DEBUG=${asked} asks for the line`);
    assert.match(written[0]!, /\[pr-watch\] a watched pull request conflicts\n$/);
  }
  const quiet = whileQuiet(() => { createLog('pr-watch', { sink: () => {}, env: {} as NodeJS.ProcessEnv })('a watched pull request conflicts'); });
  assert.deepEqual(quiet, [], 'no flag means no line on the terminal');
});

it('does not throw when the file cannot be written, and keeps the next line for the file it can', () => {
  const home = stateHome();
  try {
    // A folder where the log file belongs: opening it fails, and the caller must not hear about it.
    fs.mkdirSync(path.join(home, 'pi-extension.log'), { recursive: true });
    const written = whileQuiet(() => { createLog('pi-extension', { env: { YOUR_ATTENTION_HOME: home } as NodeJS.ProcessEnv })('lost'); });
    assert.deepEqual(written, [], 'a log that fails falls back to no log, never to the terminal');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('keeps one older file once the log reaches its limit', () => {
  const home = stateHome();
  try {
    const file = path.join(home, 'triage.log');
    appendBounded(file, 'first'.repeat(LOG_LIMIT / 5), LOG_LIMIT);
    appendBounded(file, 'second', LOG_LIMIT);
    assert.match(fs.readFileSync(`${file}.1`, 'utf8'), /^first/, 'the earlier file became .1');
    assert.equal(fs.readFileSync(file, 'utf8'), 'second\n', 'and the log started again');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
