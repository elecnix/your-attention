// The ask-cancel hook closes a pending card on the way out of a question. A close that never answers must not hold the
// hook: the inbox can be behind a link that went silent, and Claude Code waits for the hook before the next prompt.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it } from 'node:test';

const CLI = path.join(import.meta.dirname, '..', '..', 'src', 'cli.ts');

/** A listener that accepts a request and never answers it, as a link that went silent does. */
const silentInbox = (): Promise<{ url: string; close: () => void }> => new Promise((resolve) => {
  const held: http.ServerResponse[] = [];
  const server = http.createServer((_req, res) => { held.push(res); });
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address() as { port: number };
    resolve({ url: `http://127.0.0.1:${port}`, close: () => { for (const res of held) res.destroy(); server.close(); } });
  });
});

/** Run one hook the way Claude Code does, and report how long it took to exit and what it said. */
const runHook = (mode: string, home: string, url: string, event: unknown): Promise<{ ms: number; code: number | null; out: string }> => new Promise((resolve) => {
  const started = Date.now();
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'claude-hook', mode], {
    env: { ...process.env, YOUR_ATTENTION_HOME: home, YOUR_ATTENTION_URL: url, YOUR_ATTENTION_TOKEN: 'test-token' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { out += chunk; });
  child.stderr.on('data', (chunk: string) => { out += chunk; });
  child.on('exit', (code) => resolve({ ms: Date.now() - started, code, out }));
  child.stdin.end(JSON.stringify(event));
});

describe('a hook whose inbox stops answering', () => {
  it('gives up on the close and exits, rather than holding the session', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-hook-'));
    const inbox = await silentInbox();
    try {
      fs.mkdirSync(path.join(home, 'claude'), { recursive: true });
      fs.writeFileSync(path.join(home, 'claude', 'sess-1.pending'), 'card-1');
      const run = await runHook('ask-cancel', home, inbox.url, { session_id: 'sess-1', prompt: 'hello', hook_event_name: 'UserPromptSubmit' });
      assert.equal(run.code, 0, `a hook must never fail the session: ${run.out}`);
      assert.ok(run.ms < 9000, `the hook took ${run.ms} ms against a silent inbox`);
    } finally {
      inbox.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
