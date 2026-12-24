// `your-attention open` hands this machine's browser an address where the page is a secure context, so a secret field
// can seal its answer with crypto.subtle. That is the loopback name for an inbox bound to every interface, and the
// address the inbox published for one bound to a single interface, which nothing reaches on loopback.
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fakeBrowser, type FakeBrowser } from './fake-browser.ts';
import { ROOT, startServe, stopAndRemove, until } from './harness.ts';

const CLI = ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts')];

/** A home for one command, and a browser in place of the platform's. */
function sandbox(): { home: string; env: NodeJS.ProcessEnv; browser: FakeBrowser } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-open-'));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: path.join(home, '.your-attention') };
  // A test may not write anything into this machine's own configuration, and the address it opens must not stray there either.
  delete env['XDG_CONFIG_HOME'];
  const bin = path.join(home, 'bin');
  const browser = fakeBrowser(bin);
  return { home, env: { ...env, PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}` }, browser };
}

/** The address the browser reached, after the check that the sign-in code stayed out of the opener's arguments. */
const opened = (browser: FakeBrowser): string => {
  assert.doesNotMatch(browser.args() ?? '', /signin=/, 'the sign-in code is in the arguments of the opener');
  return browser.reached() ?? '';
};

/** Run a command without blocking this process, which has to answer the stub a test hands the command. */
const runAsync = (env: NodeJS.ProcessEnv, ...args: string[]): Promise<{ status: number; stdout: string; stderr: string }> => new Promise((resolve) => {
  execFile(process.execPath, [...CLI, ...args], { env, encoding: 'utf8', timeout: 20_000 }, (err, stdout, stderr) => resolve({ status: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr }));
});

const lanOf = (): string | undefined => Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

describe('your-attention open', () => {
  it('opens the loopback name when the inbox is bound to every interface', { skip: process.platform === 'win32' }, async (t) => {
    const { home, env, browser } = sandbox();
    // A published network address is what made the page insecure: the file names the address another machine opens.
    const { child, url } = await startServe(env, home, { host: '0.0.0.0' });
    try {
      if (/^https?:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\]):/.test(url)) { t.skip(`this machine has no network address of its own, so ${url} is already loopback`); return; }
      // The file records the host the socket bound, which is what says whether the loopback of that port is this inbox.
      assert.equal((JSON.parse(fs.readFileSync(path.join(env['YOUR_ATTENTION_HOME']!, 'server.json'), 'utf8')) as { host?: string }).host, '0.0.0.0');
      const run = spawnSync(process.execPath, [...CLI, 'open'], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      const address = opened(browser);
      assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/#signin=/, `open handed the browser ${address}, which is not a secure context`);
      const at = async (base: string) => ((await (await fetch(`${base}/v1/info`)).json()) as { id?: string }).id;
      assert.equal(await at(new URL(address).origin), await at(url));
    } finally {
      await stopAndRemove(child, home);
    }
  });

  it('keeps the published address, and says why, when the file records no host', { skip: process.platform === 'win32' }, async (t) => {
    const { home, env, browser } = sandbox();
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
      assert.ok(opened(browser).startsWith(`${url}/#signin=`), `open handed the browser ${opened(browser)}, not the published address`);
    } finally {
      await stopAndRemove(child, home);
    }
  });

  it('reaches a :: bind on the IPv4 loopback, which is what it hands out', { skip: process.platform === 'win32' }, async (t) => {
    const { home, env, browser } = sandbox();
    // `serve` asks for a dual-stack socket when it binds `::`, so the IPv4 loopback reaches the same inbox.
    const { child, url } = await startServe(env, home, { host: '::' });
    try {
      const file = JSON.parse(fs.readFileSync(path.join(env['YOUR_ATTENTION_HOME']!, 'server.json'), 'utf8')) as { host?: string; port?: number };
      if (file.host !== '::') { t.skip(`this machine bound ${String(file.host)}, so there is no :: socket to reach`); return; }
      // The literal the command hands out answers the same inbox, which is the assumption the address rests on.
      const idOf = async (base: string) => ((await (await fetch(`${base}/v1/info`)).json()) as { id?: string }).id;
      assert.equal(await idOf(`http://127.0.0.1:${file.port}`), await idOf(url));
      const run = spawnSync(process.execPath, [...CLI, 'open'], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.match(opened(browser), new RegExp(`^http://127\\.0\\.0\\.1:${file.port}/#signin=`));
    } finally {
      await stopAndRemove(child, home);
    }
  });

  it('says nothing about a host on a machine that runs no inbox', { skip: process.platform === 'win32' }, async (t) => {
    const lan = lanOf();
    if (!lan) { t.skip('this machine has no network address to serve on'); return; }
    const { home, env, browser } = sandbox();
    // An inbox paired as owner on a machine that runs none: nothing writes server.json here, and the page it opens
    // belongs to the inbox it paired with, so a note about a local file's host would be about nothing.
    const http = await import('node:http');
    const stub = http.createServer((q, r) => {
      q.resume();
      if (q.url === '/v1/sign-in-codes') { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ code: 'paired-code' })); return; }
      r.writeHead(404); r.end('{}');
    });
    await new Promise<void>((resolve) => stub.listen(0, lan, resolve));
    const port = (stub.address() as { port: number }).port;
    try {
      fs.mkdirSync(env['YOUR_ATTENTION_HOME']!, { recursive: true });
      fs.writeFileSync(path.join(env['YOUR_ATTENTION_HOME']!, 'owner.json'), JSON.stringify({ url: `http://${lan}:${port}`, token: 'owner-token-of-the-paired-inbox' }));
      const run = await runAsync(env, 'open');
      assert.equal(run.status, 0, run.stderr);
      assert.doesNotMatch(run.stderr, /records no host/);
      assert.ok(opened(browser).startsWith(`http://${lan}:${port}/#signin=paired-code`), opened(browser));
    } finally {
      stub.closeAllConnections();
      await new Promise<void>((resolve) => stub.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // A browser whose connection is not this user's, as one behind a relay is, hears it from the terminal at once, and
  // not when the minute ends. A second loopback address stands in for it, which only Linux has without setup.
  it('says at once that a browser cannot be verified, and how to sign in instead', { skip: process.platform !== 'linux' ? 'needs a second loopback address' : false }, async () => {
    const { home, env } = sandbox();
    for (const name of ['xdg-open', 'open']) fs.writeFileSync(path.join(home, 'bin', name), `#!/bin/sh\ncurl --silent --noproxy '*' --interface 127.0.0.2 --output /dev/null "$1"\n`, { mode: 0o755 });
    const { child } = await startServe(env, home);
    const open = spawn(process.execPath, [...CLI, 'open'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    try {
      let stderr = '';
      open.stderr.on('data', (d) => { stderr += d; });
      await until(() => (stderr.includes('\n') ? true : undefined), 15_000, 'the refusal on stderr');
      assert.match(stderr, /could not be verified as yours.*press Ctrl\+C and run `your-attention open --link`/);
      assert.equal(open.exitCode, null, 'the command still waits for a browser of this user');
    } finally {
      open.kill();
      await stopAndRemove(child, home);
    }
  });

  it('says that a browser took the sign-in link, and prints no address', { skip: process.platform === 'win32' }, async () => {
    const { home, env } = sandbox();
    const { child } = await startServe(env, home);
    try {
      const run = await runAsync(env, 'open');
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, 'A browser took the sign-in link.\n');
    } finally {
      await stopAndRemove(child, home);
    }
  });

  it('says what it could not confirm when the minute ends, and exits 1', { skip: process.platform === 'win32' }, async () => {
    const { home, env } = sandbox();
    // A browser that starts and never connects.
    for (const name of ['xdg-open', 'open']) fs.writeFileSync(path.join(home, 'bin', name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const { child } = await startServe(env, home);
    try {
      // The minute is shortened by code the test loads into the command, which no setting of the command can do.
      const shorter = 'data:text/javascript,const real = globalThis.setTimeout; globalThis.setTimeout = (run, ms, ...rest) => real(run, ms === 60000 ? 500 : ms, ...rest);';
      const run = await new Promise<{ status: number; stderr: string }>((resolve) => {
        execFile(process.execPath, ['--import', shorter, ...CLI, 'open'], { env, encoding: 'utf8', timeout: 20_000 }, (err, _stdout, stderr) => resolve({ status: err ? Number((err as { code?: number }).code ?? -1) : 0, stderr }));
      });
      assert.equal(run.status, 1, run.stderr);
      assert.equal(run.stderr, 'Could not confirm that a browser took the sign-in link within a minute. Run `your-attention open --link` and open the link it prints.\n');
    } finally {
      await stopAndRemove(child, home);
    }
  });

  it('keeps the published address when the inbox is bound to one interface', { skip: process.platform === 'win32' ? 'no network interface to bind here' : false }, async (t) => {
    const lan = lanOf();
    if (!lan) { t.skip('this machine has no network address to bind to'); return; }
    const { home, env, browser } = sandbox();
    // Nothing answers on loopback for this inbox, so a browser there would reach no page at all.
    const { child, url } = await startServe(env, home, { host: lan });
    try {
      assert.match(url, new RegExp(`^http://${lan.replace(/\./g, '\\.')}:\\d+$`));
      const run = spawnSync(process.execPath, [...CLI, 'open'], { env, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      assert.ok(opened(browser).startsWith(`${url}/#signin=`), `open handed the browser ${opened(browser)}, which is not the address the inbox published`);
    } finally {
      await stopAndRemove(child, home);
    }
  });
});
