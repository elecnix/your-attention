// A command the hook rewrote writes through the masker, and the shell runs that masker to the end before it exits. A
// harness reads a tool result until the shell exits, so a masker still holding bytes after that writes where nobody
// reads: with a live secret every Bash result came back empty, which is issue #441.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it } from 'node:test';
import { rewrite } from '../../src/integrations/claude/secret-socket.ts';

const SRC = path.join(import.meta.dirname, '..', '..', 'src');

/** A masker that holds its bytes for a quarter of a second, so a shell that does not wait for it loses them every
 * time instead of by a race. */
const slowMasker = (dir: string): string => {
  const file = path.join(dir, 'slow-masker.mjs');
  fs.writeFileSync(file, [
    'let text = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => { text += chunk; });',
    'process.stdin.on("end", () => { setTimeout(() => process.stdout.write(text.split("sekret").join("[secret PROBE]")), 250); });',
  ].join('\n'));
  return file;
};

/** The reader the rewrite calls, standing in for `secret-env.ts`: it prints the export lines for one live grant. */
const stubReader = (dir: string, masker: string): string => {
  const file = path.join(dir, 'reader.ts');
  fs.writeFileSync(file, [
    `import { exportLines } from ${JSON.stringify(path.join(SRC, 'integrations', 'claude', 'secret-socket.ts'))};`,
    `process.stdout.write(exportLines({ env: { PROBE: 'sekret' } }, [process.execPath, ${JSON.stringify(masker)}]) + '\\n');`,
  ].join('\n'));
  return file;
};

/** Run one rewritten command the way the harness does: read stdout and stderr while it runs, stop at its exit. */
const runAtExit = (script: string, extraEnv: Record<string, string> = {}): Promise<string> => new Promise((resolve) => {
  const child = spawn('bash', ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...extraEnv } });
  let out = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { out += chunk; });
  child.stderr.on('data', (chunk: string) => { out += chunk; });
  child.on('exit', () => {
    child.stdout.destroy();
    child.stderr.destroy();
    // A harness has stopped reading by now. Bytes that reach it later are the defect, so give them time to arrive.
    setTimeout(() => resolve(out), 600);
  });
});

const withDir = async (body: (dir: string) => Promise<void>): Promise<void> => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-mask-'));
  try {
    await body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

describe('a rewritten command with a live grant', { skip: process.platform === 'win32' }, () => {
  it('shows its output, masked, when the harness stops reading at the shell exit', () => withDir(async (dir) => {
    const reader = stubReader(dir, slowMasker(dir));
    const script = rewrite('printf "hello sekret world\\n"', reader, 'token', [process.execPath, reader]);
    const out = await runAtExit(script);
    assert.match(out, /hello \[secret PROBE\] world/, `the masked output is missing: ${JSON.stringify(out)}`);
    assert.ok(!out.includes('sekret'), `the value reached the harness: ${JSON.stringify(out)}`);
  }));

  it('leaves no copy of the raw output that another user could read when the shell is killed', () => withDir(async (dir) => {
    const tmp = path.join(dir, 'tmp');
    fs.mkdirSync(tmp);
    const reader = stubReader(dir, slowMasker(dir));
    const script = rewrite('printf "sekret\\n"; kill -9 $$', reader, 'token', [process.execPath, reader]);
    await runAtExit(script, { TMPDIR: tmp });
    for (const name of fs.readdirSync(tmp)) {
      const mode = fs.statSync(path.join(tmp, name)).mode & 0o777;
      assert.equal(mode & 0o077, 0, `${name} lets another user read the command's raw output, mode ${mode.toString(8)}`);
    }
  }));

  it('shows its output and its status when the command exits itself', () => withDir(async (dir) => {
    const reader = stubReader(dir, slowMasker(dir));
    const script = rewrite('printf "before sekret\\n"; exit 3', reader, 'token', [process.execPath, reader]);
    const out = await runAtExit(script);
    assert.match(out, /before \[secret PROBE\]/, `the output is missing: ${JSON.stringify(out)}`);
    assert.match(out, /Exit code 3/, `the status line is missing: ${JSON.stringify(out)}`);
  }));
});
