// The pi extension runs inside a session whose screen is not a log sink: pi draws the session on the terminal behind
// stderr without capturing it, so a line written there lands above the person's prompt. The extension logs to its own
// file instead, and nothing reaches stdout or stderr unless the person asked with YOUR_ATTENTION_DEBUG.
//
// Each test runs the extension in its own process against a stand-in for pi's ExtensionAPI, with a home that holds no
// inbox: that is the path that logs without asking anyone anything. A spawned pi session would show the same screen,
// but the TUI draws it and it could not be read back without a flaky guess at timing.
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Start the extension with no inbox to find, and answer what the process wrote to stdout and to stderr. */
function runExtension(home: string, extraEnv: NodeJS.ProcessEnv = {}): { stdout: string; stderr: string; file: string } {
  const url = pathToFileURL(path.resolve('src/integrations/pi/extension.ts')).href;
  const script = `
const { default: yourAttention } = await import(${JSON.stringify(url)});
const handlers = new Map();
const pi = { on: (name, fn) => handlers.set(name, fn), registerTool: () => {}, sendUserMessage: () => {}, sendMessage: () => {} };
yourAttention(pi, async () => undefined);
const ctx = { isIdle: () => true, sessionManager: { getSessionId: () => 'pi-log-noise', getCwd: () => '/repo', getSessionName: () => 'log noise' } };
await handlers.get('session_start')({}, ctx);
// The wait for an inbox would keep the process alive; the line this test is about is already written.
process.exit(0);
`;
  // The debug flag comes from this call alone: one exported by the person running the suite would put a line on stderr
  // and fail a test about a quiet screen.
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, YOUR_ATTENTION_DEBUG: '', YOUR_ATTENTION_HOME: home, ...extraEnv },
  });
  assert.equal(run.status, 0, `the extension failed: ${run.stderr}`);
  return { stdout: run.stdout, stderr: run.stderr, file: path.join(home, 'pi-extension.log') };
}

it('writes its records to a file, and puts nothing on the terminal the session draws on', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-log-noise-'));
  try {
    const run = runExtension(home);
    assert.equal(run.stdout, '', 'nothing reached stdout');
    assert.equal(run.stderr, '', 'nothing reached stderr, which pi draws the session on');
    const logged = fs.existsSync(run.file) ? fs.readFileSync(run.file, 'utf8') : '';
    assert.match(logged, /\[pi-extension\] no inbox yet: this session connects when one starts/, 'the record reached its file');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('copies a record to stderr only when the person asked to watch the log', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-log-noise-'));
  try {
    const run = runExtension(home, { YOUR_ATTENTION_DEBUG: '1' });
    assert.match(run.stderr, /\[pi-extension\] no inbox yet: this session connects when one starts/, 'the debug flag put the record on stderr');
    assert.ok(fs.readFileSync(run.file, 'utf8').includes('[pi-extension] no inbox yet'), 'the file kept the record too');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
