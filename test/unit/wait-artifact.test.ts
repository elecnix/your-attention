// scripts/wait-artifact.sh waits for an artifact of this workflow run (#534). A fake gh stands in for the REST API and the
// download, so the test needs no network. Windows runners have no bash on the path the script expects, so it skips there.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const SCRIPT = fileURLToPath(new URL('../../scripts/wait-artifact.sh', import.meta.url));

function fakeGh(appearsAfter: number): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-test-'));
  fs.writeFileSync(path.join(dir, 'gh'), `#!/usr/bin/env bash
if [ "$1" = api ]; then
  n=$(cat "$STATE" 2>/dev/null || echo 0); echo $((n+1)) > "$STATE"
  echo "$2" >> "$STATE.calls"
  if [ "$n" -ge ${appearsAfter} ]; then echo 1; else echo 0; fi
  exit 0
fi
if [ "$1" = run ] && [ "$2" = download ]; then
  while [ $# -gt 0 ]; do case "$1" in -D) dest="$2";; -n) name="$2";; esac; shift; done
  mkdir -p "$dest"; echo "$name" > "$dest/downloaded.txt"; exit 0
fi
exit 1
`, { mode: 0o755 });
  return { dir, env: { ...process.env, GH: path.join(dir, 'gh'), STATE: path.join(dir, 'state'), NAP: '0', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '77' } };
}

describe('wait-artifact.sh', { skip: process.platform === 'win32' }, () => {
  it('polls the artifacts of this run until the name shows, then downloads it', () => {
    const { dir, env } = fakeGh(2);
    const out = path.join(dir, 'out');
    const r = spawnSync('bash', [SCRIPT, 'socket-key-77', out, '1', 'socket'], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(out, 'downloaded.txt'), 'utf8').trim(), 'socket-key-77');
    const calls = fs.readFileSync(path.join(dir, 'state.calls'), 'utf8').trim().split('\n');
    assert.equal(calls.length, 3, 'two empty answers, then the artifact');
    assert.ok(calls.every((c) => c === 'repos/o/r/actions/runs/77/artifacts?name=socket-key-77'), calls.join());
  });
  it('fails with a sentence that names the artifact and the job when the deadline passes', () => {
    const { dir, env } = fakeGh(10_000);
    const r = spawnSync('bash', [SCRIPT, 'socket-box-77', path.join(dir, 'out'), '0', 'measure'], { env, encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /the measure job published no artifact named socket-box-77 within 0 minutes/);
    assert.ok(!fs.existsSync(path.join(dir, 'out')), 'nothing downloaded');
  });
  it('lists only live artifacts with a body, so an expired or empty one is no answer', () => {
    assert.match(fs.readFileSync(SCRIPT, 'utf8'), /select\(\.expired == false and \.size_in_bytes > 0\)/);
  });
});
