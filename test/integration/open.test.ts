// `your-attention open` hands this machine's browser an address where the page is a secure context, so a secret field
// can seal its answer with crypto.subtle. That is the loopback name for an inbox bound to every interface, and the
// address the inbox published for one bound to a single interface, which nothing reaches on loopback.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ROOT, startServe, stopAndRemove } from './harness.ts';

const CLI = ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts')];

/** A home for one command, and an opener in place of the platform's that records the address it receives. */
function sandbox(): { home: string; env: NodeJS.ProcessEnv; record: string; path: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-open-'));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: path.join(home, '.your-attention') };
  // A test may not write anything into this machine's own configuration, and the address it opens must not stray there either.
  delete env['XDG_CONFIG_HOME'];
  const bin = path.join(home, 'bin');
  const record = path.join(home, 'opened');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['xdg-open', 'open']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s' "$1" > '${record}'\n`, { mode: 0o755 });
  return { home, env: { ...env, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}` }, record, path: bin };
}

const opened = (record: string): string => fs.readFileSync(record, 'utf8');

const lanOf = (): string | undefined => Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

describe('your-attention open', () => {
  it('opens the loopback name when the inbox is bound to every interface', { skip: process.platform === 'win32' }, async (t) => {
    const { home, env, record } = sandbox();
    // A published network address is what made the page insecure: the file names the address another machine opens.
    const { child, url } = await startServe(env, home, { host: '0.0.0.0' });
    try {
      if (/^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]):/.test(url)) { t.skip(`this machine has no network address of its own, so ${url} is already loopback`); return; }
      // The file records the host the socket bound, which is what says whether the loopback of that port is this inbox.
      assert.equal((JSON.parse(fs.readFileSync(path.join(env['YOUR_ATTENTION_HOME']!, 'server.json'), 'utf8')) as { host?: string }).host, '0.0.0.0');
      const run = spawnSync(process.execPath, [...CLI, 'open'], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      const address = opened(record);
      assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/#signin=/, `open handed the browser ${address}, which is not a secure context`);
      const at = async (base: string) => ((await (await fetch(`${base}/v1/info`)).json()) as { id?: string }).id;
      assert.equal(await at(new URL(address).origin), await at(url));
    } finally {
      await stopAndRemove(child, home);
    }
  });

  it('keeps the published address, and says why, when the file records no host', { skip: process.platform === 'win32' }, async (t) => {
    const { home, env, record } = sandbox();
    const { child, url } = await startServe(env, home, { host: '0.0.0.0' });
    try {
      if (/^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]):/.test(url)) { t.skip(`this machine has no network address of its own, so ${url} is already loopback`); return; }
      // A file an inbox wrote before it recorded its host says nothing about the socket, so the command cannot tell a
      // wildcard bind from one bound to a single interface, and it keeps the address the file published.
      const file = path.join(env['YOUR_ATTENTION_HOME']!, 'server.json');
      const written = JSON.parse(fs.readFileSync(file, 'utf8')) as { url: string; port: number; pid: number };
      fs.writeFileSync(file, JSON.stringify({ url: written.url, port: written.port, pid: written.pid }));
      const run = spawnSync(process.execPath, [...CLI, 'open'], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stderr, /records no host/);
      assert.ok(opened(record).startsWith(`${url}/#signin=`), `open handed the browser ${opened(record)}, not the published address`);
    } finally {
      await stopAndRemove(child, home);
    }
  });

  it('reaches a :: bind on the IPv4 loopback, which is what it hands out', { skip: process.platform === 'win32' }, async (t) => {
    const { home, env, record } = sandbox();
    // The default bind is `::`, which takes IPv4 as well unless the machine binds IPv6 alone, and SPEC.md says so.
    const { child, url } = await startServe(env, home, { host: '::' });
    try {
      const file = JSON.parse(fs.readFileSync(path.join(env['YOUR_ATTENTION_HOME']!, 'server.json'), 'utf8')) as { host?: string; port?: number };
      if (file.host !== '::') { t.skip(`this machine bound ${String(file.host)}, so there is no :: socket to reach`); return; }
      // The literal the command hands out answers the same inbox, which is the assumption the address rests on.
      const idOf = async (base: string) => ((await (await fetch(`${base}/v1/info`)).json()) as { id?: string }).id;
      assert.equal(await idOf(`http://127.0.0.1:${file.port}`), await idOf(url));
      const run = spawnSync(process.execPath, [...CLI, 'open'], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.match(opened(record), new RegExp(`^http://127\\.0\\.0\\.1:${file.port}/#signin=`));
    } finally {
      await stopAndRemove(child, home);
    }
  });

  it('keeps the published address when the inbox is bound to one interface', { skip: process.platform === 'win32' ? 'no network interface to bind here' : false }, async (t) => {
    const lan = lanOf();
    if (!lan) { t.skip('this machine has no network address to bind to'); return; }
    const { home, env, record } = sandbox();
    // Nothing answers on loopback for this inbox, so a browser there would reach no page at all.
    const { child, url } = await startServe(env, home, { host: lan });
    try {
      assert.match(url, new RegExp(`^http://${lan.replace(/\./g, '\\.')}:\\d+$`));
      const run = spawnSync(process.execPath, [...CLI, 'open'], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.ok(opened(record).startsWith(`${url}/#signin=`), `open handed the browser ${opened(record)}, which is not the address the inbox published`);
    } finally {
      await stopAndRemove(child, home);
    }
  });
});
