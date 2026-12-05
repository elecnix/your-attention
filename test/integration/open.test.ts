// `your-attention open` hands this machine's browser an address where the page is a secure context, so a secret field
// can seal its answer with crypto.subtle.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ROOT, startServe, stopAndRemove } from './harness.ts';

const CLI = ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts')];

describe('your-attention open', () => {
  it('opens a loopback address when the inbox runs on this machine', { skip: process.platform === 'win32' }, async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-open-'));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: path.join(home, '.your-attention') };
    // A test may not write anything into this machine's own configuration, and the address the test opens must not stray there either.
    delete env['XDG_CONFIG_HOME'];
    // The opener the platform's browsers go through, replaced by a script that records the address it was handed.
    const bin = path.join(home, 'bin');
    const record = path.join(home, 'opened');
    fs.mkdirSync(bin, { recursive: true });
    for (const name of ['xdg-open', 'open']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s' "$1" > '${record}'\n`, { mode: 0o755 });
    // An inbox bound to every interface publishes this machine's network address, which is the one that made the page insecure.
    const { child, url } = await startServe(env, home, { host: '0.0.0.0' });
    try {
      if (/^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]):/.test(url)) { t.skip(`this machine has no network address of its own, so ${url} is already loopback`); return; }
      const opened = spawnSync(process.execPath, [...CLI, 'open'], { env: { ...env, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}` }, encoding: 'utf8' });
      assert.equal(opened.status, 0, opened.stderr);
      const address = fs.readFileSync(record, 'utf8');
      assert.match(address, /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\/#signin=/, `open handed the browser ${address}, which is not a secure context`);
      // The address reaches the same inbox, so the sign-in code minted for it signs in here.
      const at = async (base: string) => ((await (await fetch(`${base}/v1/info`)).json()) as { id?: string }).id;
      assert.equal(await at(new URL(address).origin), await at(url));
    } finally {
      await stopAndRemove(child, home);
    }
  });
});
