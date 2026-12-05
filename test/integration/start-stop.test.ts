// `your-attention start` runs the inbox in the background, and `your-attention stop` ends it.
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ROOT, startServe, stopAndRemove } from './harness.ts';

const CLI = ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src/cli.ts')];

function sandbox() {
  // HOME moves too, so the test never finds or stops a real launchd or systemd service.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-stop-'));
  const inbox = path.join(home, '.your-attention');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, YOUR_ATTENTION_HOME: inbox };
  // The unit path comes from the home alone, and no test may write a unit into this machine's own config to prove it.
  delete env['XDG_CONFIG_HOME'];
  return { home, env, inbox };
}

/** A service manager that answers that the serve unit runs, and writes each call to a log instead of acting on it. */
function fakeServiceManager(home: string): { env: NodeJS.ProcessEnv; calls: () => string[] } {
  const bin = path.join(home, 'bin');
  const log = path.join(home, 'service-manager.log');
  fs.mkdirSync(bin, { recursive: true });
  for (const name of ['systemctl', 'launchctl']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${log}'\nexit 0\n`, { mode: 0o755 });
  }
  return {
    env: { PATH: `${bin}${path.delimiter}${process.env['PATH'] ?? ''}` },
    calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []),
  };
}

const unitStops = (call: string) => /^(systemctl .* stop|launchctl bootout) /.test(call);

describe('your-attention stop', () => {
  it('stops the running inbox, which exits cleanly and forgets its address', async () => {
    const { home, env, inbox } = sandbox();
    const { child: serve, url } = await startServe(env, home);
    const exited = new Promise<number | null>((r) => serve.once('exit', (code) => r(code)));
    try {
      const agent = fs.readFileSync(path.join(inbox, 'agent-token'), 'utf8').trim();
      assert.equal((await fetch(`${url}/v1/shutdown`, { method: 'POST', headers: { authorization: `Bearer ${agent}` } })).status, 403);
      const stop = spawnSync(process.execPath, [...CLI, 'stop'], { env, encoding: 'utf8' });
      assert.equal(stop.status, 0, stop.stderr);
      assert.match(stop.stdout, /Stopped the inbox/);
      assert.equal(await exited, 0);
      assert.equal(fs.existsSync(path.join(inbox, 'server.json')), false);
      await assert.rejects(fetch(`${url}/v1/info`));
    } finally {
      await stopAndRemove(serve, home);
    }
  });

  it('stops the inbox of its own home, and leaves a login service that runs on another home alone', { skip: process.platform !== 'darwin' && process.platform !== 'linux' }, async () => {
    const { home, env } = sandbox();
    const manager = fakeServiceManager(home);
    // The login service runs on the default home, so its unit records no YOUR_ATTENTION_HOME.
    const loginEnv: NodeJS.ProcessEnv = { ...env, ...manager.env };
    delete loginEnv['YOUR_ATTENTION_HOME'];
    const write = spawnSync(process.execPath, [...CLI, 'service', 'serve', '--write'], { env: loginEnv, encoding: 'utf8' });
    assert.equal(write.status, 0, write.stderr);
    const login = await startServe({ ...loginEnv, YOUR_ATTENTION_HOME: path.join(home, '.your-attention') }, home);
    const second = path.join(home, 'second');
    const secondEnv = { ...loginEnv, YOUR_ATTENTION_HOME: second };
    const other = await startServe(secondEnv, second);
    const exited = new Promise<number | null>((r) => other.child.once('exit', (code) => r(code)));
    try {
      const stop = spawnSync(process.execPath, [...CLI, 'stop'], { env: secondEnv, encoding: 'utf8' });
      assert.equal(stop.status, 0, stop.stderr);
      assert.match(stop.stdout, new RegExp(`Stopped the inbox on ${other.url}`));
      assert.equal(await exited, 0);
      assert.deepEqual(manager.calls().filter(unitStops), []);
      assert.equal(((await (await fetch(`${login.url}/v1/info`)).json()) as { name: string }).name, 'your-attention');
    } finally {
      await stopAndRemove(other.child, second);
      await stopAndRemove(login.child, home);
    }
  });

  it('stops the login service when it runs on this home', { skip: process.platform !== 'darwin' && process.platform !== 'linux' }, () => {
    const { home, env, inbox } = sandbox();
    const manager = fakeServiceManager(home);
    try {
      // Once with the unit on the default home and no YOUR_ATTENTION_HOME, once with the home named both times, by a
      // path that differs only in its spelling.
      const runs: [NodeJS.ProcessEnv, NodeJS.ProcessEnv][] = [
        [{ YOUR_ATTENTION_HOME: undefined }, { YOUR_ATTENTION_HOME: undefined }],
        [{ YOUR_ATTENTION_HOME: inbox }, { YOUR_ATTENTION_HOME: `${home}/./.your-attention/` }],
      ];
      for (const [unitHome, stopHome] of runs) {
        const unitEnv: NodeJS.ProcessEnv = { ...env, ...manager.env, ...unitHome };
        const stopEnv: NodeJS.ProcessEnv = { ...env, ...manager.env, ...stopHome };
        for (const e of [unitEnv, stopEnv]) if (e['YOUR_ATTENTION_HOME'] === undefined) delete e['YOUR_ATTENTION_HOME'];
        const before = manager.calls().filter(unitStops).length;
        assert.equal(spawnSync(process.execPath, [...CLI, 'service', 'serve', '--write'], { env: unitEnv, encoding: 'utf8' }).status, 0);
        const stop = spawnSync(process.execPath, [...CLI, 'stop'], { env: stopEnv, encoding: 'utf8' });
        assert.equal(stop.status, 0, stop.stderr);
        assert.match(stop.stdout, /Stopped the inbox service/);
        assert.equal(manager.calls().filter(unitStops).length, before + 1);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('starts the inbox in the background and returns to the shell, once', async () => {
    const { home, env, inbox } = sandbox();
    try {
      const start = spawnSync(process.execPath, [...CLI, 'start', '--port', '0', '--host', '127.0.0.1', '--no-mdns'], { env, encoding: 'utf8', timeout: 20_000 });
      assert.equal(start.status, 0, start.stderr);
      const { url } = JSON.parse(fs.readFileSync(path.join(inbox, 'server.json'), 'utf8')) as { url: string };
      assert.match(start.stdout, new RegExp(`Started the inbox on ${url}`));
      assert.equal(((await (await fetch(`${url}/v1/info`)).json()) as { name: string }).name, 'your-attention');
      const again = spawnSync(process.execPath, [...CLI, 'start', '--no-mdns'], { env, encoding: 'utf8', timeout: 20_000 });
      assert.equal(again.status, 0, again.stderr);
      assert.match(again.stdout, new RegExp(`already runs on ${url}`));
      assert.equal(spawnSync(process.execPath, [...CLI, 'stop'], { env, encoding: 'utf8' }).status, 0);
      await assert.rejects(fetch(`${url}/v1/info`));
    } finally {
      spawnSync(process.execPath, [...CLI, 'stop'], { env });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('shows why the inbox did not start', () => {
    const { home, env } = sandbox();
    try {
      const start = spawnSync(process.execPath, [...CLI, 'start', '--relay', 'ws://127.0.0.1:9/', '--relay-key-env', 'YA_NO_SUCH_KEY'], { env, encoding: 'utf8', timeout: 20_000 });
      assert.equal(start.status, 1);
      assert.match(start.stderr, /--relay needs the relay key/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('says so when no inbox runs', () => {
    const { home, env } = sandbox();
    try {
      const stop = spawnSync(process.execPath, [...CLI, 'stop'], { env, encoding: 'utf8' });
      assert.equal(stop.status, 1);
      assert.match(stop.stderr, /No inbox runs on this machine/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

// The other server runs in this process, so the CLI must run without blocking it.
const run = (args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number; stdout: string; stderr: string }> => new Promise((resolve) => {
  execFile(process.execPath, [...CLI, ...args], { env, encoding: 'utf8', timeout: 20_000 }, (err, stdout, stderr) => resolve({ status: err ? Number((err as { code?: number }).code ?? 1) : 0, stdout, stderr }));
});

describe('your-attention start next to another server', () => {
  it('refuses to start a second inbox when it cannot tell whether one already runs', async () => {
    const { home, env, inbox } = sandbox();
    const http = await import('node:http');
    // An inbox slower than the two seconds the probe allows: its address file may be a running inbox's own.
    const slow = http.createServer((_q, r) => {
      r.on('error', () => {});
      setTimeout(() => r.end('{}'), 5000).unref();
    });
    await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
    const port = (slow.address() as { port: number }).port;
    try {
      fs.mkdirSync(inbox, { recursive: true });
      fs.writeFileSync(path.join(inbox, 'server.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, port, pid: 1 }));
      const start = await run(['start', '--port', '0', '--host', '127.0.0.1', '--no-mdns'], env);
      assert.notEqual(start.status, 0, start.stdout);
      assert.match(start.stderr, /timed out after 2 seconds/);
      assert.match(start.stderr, /Could not tell whether an inbox already runs/);
      // Nothing was spawned: a second inbox would take the same home, and its log is where a spawn writes first.
      assert.equal(fs.existsSync(path.join(inbox, 'serve.log')), false);
      assert.ok(JSON.parse(fs.readFileSync(path.join(inbox, 'server.json'), 'utf8')).url.includes(String(port)));
    } finally {
      slow.closeAllConnections();
      await new Promise<void>((closed) => slow.close(() => closed()));
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('starts the inbox when the address file holds an address no server could listen at', async () => {
    const { home, env, inbox } = sandbox();
    try {
      fs.mkdirSync(inbox, { recursive: true });
      fs.writeFileSync(path.join(inbox, 'server.json'), JSON.stringify({ url: '127.0.0.1:4815', pid: 1 }));
      const start = await run(['start', '--port', '0', '--host', '127.0.0.1', '--no-mdns'], env);
      assert.equal(start.status, 0, start.stderr);
      assert.match(start.stdout, /Started the inbox/);
    } finally {
      await run(['stop'], env);
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('starts the inbox when its old address now belongs to a server that is not an inbox', async () => {
    const { home, env, inbox } = sandbox();
    const http = await import('node:http');
    const other = http.createServer((_q, r) => { r.writeHead(200, { 'content-type': 'text/html' }); r.end('<html></html>'); });
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const port = (other.address() as { port: number }).port;
    try {
      fs.mkdirSync(inbox, { recursive: true });
      fs.writeFileSync(path.join(inbox, 'server.json'), JSON.stringify({ url: `http://127.0.0.1:${port}`, port, pid: 1 }));
      const start = await run(['start', '--port', '0', '--host', '127.0.0.1', '--no-mdns'], env);
      assert.equal(start.status, 0, start.stderr);
      assert.match(start.stdout, /Started the inbox/);
    } finally {
      await run(['stop'], env);
      other.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
