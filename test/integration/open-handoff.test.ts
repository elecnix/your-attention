// The one-time address `your-attention open` gives the platform's opener: one redirect, to the user who ran it.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { handOff, insideWsl, linuxOwner, lsofOwner, ownedInProcTable, ownerCheck, pidInNetstat, readTables, windowsOwner, type OwnerCheck } from '../../src/node/open-handoff.ts';
import { fakeBrowser } from './fake-browser.ts';
import { until } from './harness.ts';

const run = promisify(execFile);
const TARGET = 'https://inbox.example/i/abc/#signin=one-time-code';

const get = (address: string, { method = 'GET', host }: { method?: string; host?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders }> => new Promise((resolve, reject) => {
  http.request(address, { method, agent: false, ...(host ? { headers: { host } } : {}) }, (res) => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers }));
  }).on('error', reject).end();
});

const yes: OwnerCheck = async () => true;
/** The overflow uid as Linux has it, for the tables a test writes, which every platform runs. */
const overflowUid = (): string => '65534\n';

/** One line of /proc/net/tcp, little-endian, for an established socket from 127.0.0.1:`local` to 127.0.0.1:`remote`. */
const row = (local: number, remote: number, uid: number): string => {
  const at = (port: number) => `0100007F:${port.toString(16).toUpperCase().padStart(4, '0')}`;
  return `0: ${at(local)} ${at(remote)} 01 0:0 0:0 0 ${uid} 0 1`;
};

/** Start a hand-off, and give its one-time address once the opener receives it. */
async function started(opts: Parameters<typeof handOff>[2] = {}): Promise<{ address: string; handed: ReturnType<typeof handOff>; failed: () => void }> {
  let take!: (v: { address: string; failed: () => void }) => void;
  const opened = new Promise<{ address: string; failed: () => void }>((resolve) => { take = resolve; });
  const handed = handOff(TARGET, (address, failed) => take({ address, failed }), opts);
  return { ...(await opened), handed };
}

describe('the address open gives the browser', () => {
  it('redirects one GET of its exact path, then closes', async () => {
    const { address, handed } = await started({ owns: yes });
    const url = new URL(address);
    assert.equal(url.hostname, '127.0.0.1');
    assert.ok(Buffer.from(url.pathname.slice(1), 'base64url').length >= 16, 'the path holds 128 random bits');
    assert.equal(address.includes('one-time-code'), false);
    assert.equal((await get(`${url.origin}/favicon.ico`)).status, 404);
    assert.equal((await get(`${address}?again`)).status, 404);
    assert.equal((await get(address, { method: 'HEAD' })).status, 404);
    assert.equal((await get(address, { method: 'POST' })).status, 404);
    assert.equal((await get(address, { host: 'rebound.example' })).status, 404);
    const res = await get(address);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, TARGET);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    assert.equal(await handed, 'sent');
    await assert.rejects(get(address), /ECONNREFUSED/);
  });

  it('refuses another user, and keeps waiting for this one', async () => {
    // The first answer is the check of the command's own connection, then another user's request, then this user's.
    const answers = [true, false, true];
    let told = 0;
    const { address, handed } = await started({ owns: async () => answers.shift()!, onRefused: () => { told++; } });
    const refused = await get(address);
    assert.equal(refused.status, 403);
    assert.equal(refused.headers.location, undefined);
    assert.equal(told, 1, 'the terminal hears of the refusal while the command still waits');
    assert.equal((await get(address)).headers.location, TARGET);
    assert.equal(await handed, 'sent');
  });

  it('refuses a connection the check cannot tell, and says so when its time ends', async () => {
    let calls = 0;
    const { address, handed } = await started({ owns: async () => { if (calls++) throw new Error('no table'); return true; }, waitMs: 1000 });
    assert.equal((await get(address)).status, 403);
    assert.equal(await handed, 'refused');
  });

  it('opens no browser where the check cannot run', async () => {
    let opens = 0;
    assert.equal(await handOff(TARGET, () => { opens++; }, { owns: async () => false }), 'unchecked');
    assert.equal(await handOff(TARGET, () => { opens++; }, { owns: async () => { throw new Error('no lsof'); } }), 'unchecked');
    assert.equal(opens, 0);
  });

  it('ends when nothing asks, and at once when the opener fails', async () => {
    const waiting = await started({ owns: yes, waitMs: 200 });
    assert.equal(await waiting.handed, 'unfetched');
    const failing = await started({ owns: yes });
    failing.failed();
    assert.equal(await failing.handed, 'unopened');
  });

  it('says sent when the time ends after the redirect went out', async (t: TestContext) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const end = http.ServerResponse.prototype.end;
    // The time limit ends right after the redirect is written, before the response has closed.
    t.mock.method(http.ServerResponse.prototype, 'end', function (this: http.ServerResponse, ...args: Parameters<typeof end>) {
      const res = end.apply(this, args);
      if (this.statusCode === 302) t.mock.timers.tick(1_000);
      return res;
    });
    const { address, handed } = await started({ owns: yes, waitMs: 1_000 });
    void get(address).catch(() => {});
    assert.equal(await handed, 'sent');
  });

  // No single event may be what ends the command: here the response's `close` is never emitted.
  for (const [written, expected] of [[true, 'sent'], [false, 'unfetched']] as const) {
    it(`ends with ${expected} when the redirect's response ${written ? 'is' : 'is not'} written and never closes`, { timeout: 15_000 }, async (t: TestContext) => {
      const { emit, end } = http.ServerResponse.prototype;
      t.mock.method(http.ServerResponse.prototype, 'emit', function (this: http.ServerResponse, ...args: Parameters<typeof emit>) {
        return this.statusCode === 302 && args[0] === 'close' ? false : emit.apply(this, args);
      });
      if (!written) {
        t.mock.method(http.ServerResponse.prototype, 'end', function (this: http.ServerResponse, ...args: Parameters<typeof end>) {
          return this.statusCode === 302 ? this : end.apply(this, args);
        });
      }
      const { address, handed } = await started({ owns: yes, waitMs: 2_000 });
      void get(address).catch(() => {});
      assert.equal(await handed, expected);
    });
  }

  // A redirect queued behind an earlier answer on the same connection never goes out, although its response closes.
  it('does not say sent when the redirect was queued and never written', async () => {
    const { address, handed } = await started({ owns: yes, waitMs: 500 });
    const { port, pathname, host } = new URL(address);
    const socket = net.connect(Number(port), '127.0.0.1');
    let reply = '';
    socket.on('error', () => {}).on('data', (d) => { reply += d; });
    await new Promise((resolve) => socket.once('connect', resolve));
    const ask = (at: string) => `GET ${at} HTTP/1.1\r\nHost: ${host}\r\n\r\n`;
    socket.write(ask('/favicon.ico') + ask(pathname));
    assert.equal(await handed, 'unfetched');
    assert.equal(reply.includes('one-time-code'), false);
    socket.destroy();
  });

  it('runs its stand-in browser from a folder whose name has a quote', { skip: process.platform === 'win32' ? 'the stand-in is a shell script' : false }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ya-it's-"));
    try {
      const browser = fakeBrowser(dir);
      const { address, handed } = await started({ owns: yes });
      await run(path.join(dir, 'xdg-open'), [address]);
      assert.equal(browser.reached(), TARGET);
      assert.equal(await handed, 'sent');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers a browser that first opened a spare connection, and closes that one', async () => {
    const { address, handed } = await started();
    const spare = net.connect(Number(new URL(address).port), '127.0.0.1');
    await new Promise((resolve) => spare.once('connect', resolve));
    const closed = new Promise((resolve) => spare.once('close', resolve));
    spare.on('error', () => {});
    assert.equal((await get(address)).headers.location, TARGET);
    assert.equal(await handed, 'sent');
    await closed;
  });

  it('accepts a request from this user, by the check of this platform', async (t: TestContext) => {
    let took = 0;
    const { address, handed } = await started({
      owns: async (peer, port) => {
        const from = performance.now();
        try { return await ownerCheck(peer, port); } finally { took = performance.now() - from; }
      },
    });
    const curl = process.platform === 'win32' ? path.join(process.env['SystemRoot']!, 'System32', 'curl.exe') : 'curl';
    const { stdout } = await run(curl, ['--silent', '--noproxy', '*', '--output', os.devNull, '--write-out', '%{http_code} %{redirect_url}', address]);
    t.diagnostic(`one owner check on ${process.platform} took ${took.toFixed(0)} ms`);
    assert.equal(stdout, `302 ${TARGET}`);
    assert.equal(await handed, 'sent');
  });

  // The check looks a connection up by 127.0.0.1 and its port, so an answer to any other address would rest on the row
  // of a different connection.
  it('refuses a request from another address, whose port this user also holds on 127.0.0.1', { skip: process.platform === 'darwin' ? 'macOS gives its loopback interface one address' : false }, async () => {
    const { address, handed } = await started();
    const port = Number(new URL(address).port);
    // A spare connection of this user, and a second one from another loopback address with the same port.
    const spare = net.connect({ port, host: '127.0.0.1', localAddress: '127.0.0.1' });
    spare.on('error', () => {});
    await new Promise((resolve) => spare.once('connect', resolve));
    const other = net.connect({ port, host: '127.0.0.1', localAddress: '127.0.0.2', localPort: spare.localPort! });
    const reply = await new Promise<string>((resolve, reject) => {
      let text = '';
      other.on('error', reject).on('data', (d) => { text += d; }).on('close', () => resolve(text));
      other.once('connect', () => other.write(`GET ${new URL(address).pathname} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`));
    });
    assert.match(reply, /^HTTP\/1\.1 403 /);
    assert.equal(reply.includes('one-time-code'), false);
    spare.destroy();
    assert.equal((await get(address)).status, 302);
    assert.equal(await handed, 'sent');
  });

  // A client that leaves while the check runs, which takes longest on macOS and Windows, hears no answer, so the
  // address stays for the next request.
  it('keeps the address for a browser that left while the check ran', async () => {
    let release!: () => void;
    let calls = 0;
    const held = new Promise<boolean>((resolve) => { release = () => resolve(true); });
    const { address, handed } = await started({ owns: async () => (++calls === 2 ? held : true), waitMs: 5_000 });
    const gone = net.connect(Number(new URL(address).port), '127.0.0.1');
    gone.on('error', () => {});
    await new Promise((resolve) => gone.once('connect', resolve));
    gone.write(`GET ${new URL(address).pathname} HTTP/1.1\r\nHost: ${new URL(address).host}\r\n\r\n`);
    await until(() => (calls === 2 ? true : undefined), 5_000, 'the check');
    gone.destroy();
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    assert.equal((await get(address)).headers.location, TARGET);
    assert.equal(await handed, 'sent');
  });

  // Inside WSL, a browser on the Windows side has no process of this user here: nothing holds the connection, or WSL's
  // relay does, which is root's. There the one-time address has to do. Anywhere else both are refused.
  for (const [where, wsl, owner, status] of [
    ['inside WSL, with no process on this side', true, undefined, 302],
    ['inside WSL, through the relay of root', true, 0, 302],
    ['inside WSL, from this user', true, 1000, 302],
    ['inside WSL, from another user', true, 1001, 403],
    ['on plain Linux, with no process on the connection', false, undefined, 403],
    ['on plain Linux, with root on the connection', false, 0, 403],
  ] as const) {
    it(`answers ${status} to a request ${where}`, async () => {
      let calls = 0;
      const { address, handed } = await started({
        owns: async (peer, port) => (calls++ === 0 ? true : linuxOwner(peer, port, { wsl, uid: 1000, table: () => `${row(port, peer, 1000)}\n${owner === undefined ? '' : row(peer, port, owner)}`, littleEndian: true, overflowUid })),
        waitMs: 300,
      });
      assert.equal((await get(address)).status, status);
      assert.equal(await handed, status === 302 ? 'sent' : 'refused');
    });
  }

  // Inside WSL a missing row is accepted, so only a read that shows this process's own end can say a row is missing.
  it('refuses inside WSL when the tables were not read', () => {
    const at = (table: () => string) => linuxOwner(40000, 5000, { wsl: true, uid: 1000, table, littleEndian: true, overflowUid });
    assert.equal(at(() => ''), false);
    assert.equal(at(() => row(40000, 5000, 0)), false, 'a table without the end this process holds');
    assert.equal(at(() => row(5000, 40000, 1000)), true);
  });

  it('fails a read of the tables rather than take it for an empty one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-proc-'));
    try {
      assert.throws(() => readTables(dir), /ENOENT/);
      fs.writeFileSync(path.join(dir, 'tcp'), 'rows');
      assert.equal(readTables(dir).trim(), 'rows', 'a kernel without IPv6 has no tcp6');
      fs.mkdirSync(path.join(dir, 'tcp6'));
      assert.throws(() => readTables(dir), /EISDIR/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // Another user could stop sending and keep reading, which leaves no established socket to find.
  it('refuses another user whose socket is half closed, inside WSL too', { skip: process.platform === 'linux' ? false : 'reads the tables of Linux' }, async () => {
    const server = net.createServer({ allowHalfOpen: true }, (c) => c.on('error', () => {}));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    const client = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    await new Promise((resolve) => client.once('connect', resolve));
    const peer = client.localPort!;
    client.end();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const table = () => fs.readFileSync('/proc/net/tcp', 'utf8');
    const someoneElse = process.getuid!() + 1;
    assert.equal(linuxOwner(peer, port, { wsl: true, uid: someoneElse, table }), false);
    assert.equal(linuxOwner(peer, port, { wsl: false, uid: process.getuid!(), table }), false, 'nor is a half closed socket proof on plain Linux');
    client.destroy();
    server.close();
  });

  it('takes WSL from the entry the system registers, never from a variable alone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-binfmt-'));
    const before = process.env['WSL_DISTRO_NAME'];
    process.env['WSL_DISTRO_NAME'] = 'Ubuntu';
    try {
      assert.equal(insideWsl(dir), false);
      fs.writeFileSync(path.join(dir, 'WSLInterop'), 'enabled');
      assert.equal(insideWsl(dir), true);
    } finally {
      if (before === undefined) delete process.env['WSL_DISTRO_NAME']; else process.env['WSL_DISTRO_NAME'] = before;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts the connection of a command that runs as root', () => {
    const table = () => `${row(5000, 40000, 0)}\n${row(40000, 5000, 0)}`;
    for (const wsl of [true, false]) assert.equal(linuxOwner(40000, 5000, { wsl, uid: 0, table, littleEndian: true, overflowUid }), true);
  });

  // Another user's request needs a second account, which a CI runner can give and a person's own machine must not.
  it('refuses a request from another user of this computer', { skip: process.platform === 'win32' ? 'the runner would need a new account' : false }, async (t: TestContext) => {
    if (!process.env['CI']) { t.skip('needs a second user account, which only a CI runner lends'); return; }
    try { execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore' }); } catch { t.skip('this runner has no sudo without a password'); return; }
    const { address, handed } = await started();
    const curl = ['--silent', '--noproxy', '*', '--output', os.devNull, '--write-out', '%{http_code}', address];
    assert.equal((await run('sudo', ['-n', '-u', 'nobody', 'curl', ...curl])).stdout, '403');
    assert.equal((await get(address)).status, 302);
    assert.equal(await handed, 'sent');
  });
});

// An owner the kernel cannot name reads as the overflow user, so a command that runs as that user cannot tell its own
// connections from any of theirs.
describe('a command that runs as the overflow user', () => {
  const table = (uid: number) => () => `${row(5000, 40000, uid)}\n${row(40000, 5000, uid)}`;
  for (const wsl of [false, true]) {
    it(`is refused${wsl ? ' inside WSL' : ''}, and so is one that cannot read which user that is`, () => {
      const at = (uid: number, unnamed: () => string) => linuxOwner(40000, 5000, { wsl, uid, table: table(uid), littleEndian: true, overflowUid: unnamed });
      assert.equal(at(65534, () => '65534\n'), false);
      assert.equal(at(1000, () => { throw new Error('ENOENT'); }), false);
      for (const garbled of ['', '\n', '655 34', 'x', '0xfffe', '-1']) assert.equal(at(65534, () => garbled), false, `read as ${JSON.stringify(garbled)}`);
      assert.equal(at(1000, () => '65534\n'), true);
    });
  }
});

describe('an lsof that did not finish', { skip: process.platform === 'win32' ? 'the stand-in is a shell script' : false }, () => {
  const stand = async (body: string, timeout = 5_000): Promise<boolean> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-lsof-'));
    const file = path.join(dir, 'lsof');
    fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    try { return await lsofOwner(40000, 50000, file, timeout); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const line = "printf 'n127.0.0.1:40000->127.0.0.1:50000\\n'";

  it('refuses, although it had printed the connection', async () => {
    assert.equal(await stand(`${line}\nexec sleep 5`, 200), false, 'timed out');
    assert.equal(await stand(`${line}\nkill -TERM $$`), false, 'ended by a signal');
    assert.equal(await stand(`${line}\nexec yes`), false, 'more output than is read');
    assert.equal(await lsofOwner(40000, 50000, '/nonexistent/lsof'), false, 'no tool');
    // A tool that takes the signal of the timeout and ends with status 0 was still stopped.
    assert.equal(await stand(`trap 'exit 0' TERM\n${line}\nsleep 5 &\nwait`, 200), false, 'stopped at the time limit');
  });

  it('refuses one that failed, or printed a line it does not know or did not end', async () => {
    assert.equal(await stand(`${line}\nexit 1`), false, 'a failing status');
    assert.equal(await stand(`${line}\nprintf 'n127.0'`), false, 'a cut line');
    assert.equal(await stand(`${line}\necho 'lsof: WARNING'`), false, 'a line of no known shape');
  });

  it('accepts the connection from one that ended cleanly', async () => {
    assert.equal(await stand(`echo p12\necho f3\necho 'n*:50000'\n${line}`), true);
  });
});

describe('a netstat or tasklist that did not finish', { skip: process.platform === 'win32' ? 'the stand-ins are shell scripts' : false }, () => {
  const head = "printf '\\r\\nAktive Verbindungen\\r\\n\\r\\n  Proto  Lokale Adresse  Remoteadresse  Status  PID\\r\\n'";
  const found = "printf '  TCP    127.0.0.1:40000    127.0.0.1:50000    HERGESTELLT    1234\\r\\n'";
  const mine = `printf '"browser.exe","1234","Console","1","12,345 K"\\r\\n'`;
  const netstat = `${head}\n${found}`;
  const stand = async (first: string, second: string, timeout = 5_000): Promise<boolean> => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-netstat-'));
    fs.writeFileSync(path.join(dir, 'netstat.exe'), `#!/bin/sh\n${first}\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'tasklist.exe'), `#!/bin/sh\n${second}\n`, { mode: 0o755 });
    try { return await windowsOwner(40000, 50000, dir, timeout); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };

  it('accepts the connection when both ended cleanly, in any language', async () => {
    assert.equal(await stand(netstat, mine), true);
  });

  // Cut inside its id, a row names another process, and that one can be this user's.
  for (const [how, end] of [['timed out', 'exec sleep 5'], ['was ended by a signal', 'kill -TERM $$'], ['failed', 'exit 1'], ['printed more than is read', 'exec yes'], ['ended without ending its line', 'exit 0']] as const) {
    it(`refuses when netstat ${how}`, async () => {
      const cut = `${head}\nprintf '  TCP    127.0.0.1:40000    127.0.0.1:50000    HERGESTELLT    1234'\n${end}`;
      assert.equal(await stand(cut, mine, how === 'timed out' ? 200 : 5_000), false);
    });
    it(`refuses when tasklist ${how}`, async () => {
      const cut = how === 'ended without ending its line' ? `printf '"browser.exe","1234","Console","1","12'\n${end}` : `${mine}\n${end}`;
      assert.equal(await stand(netstat, cut, how === 'timed out' ? 200 : 5_000), false);
    });
  }

  it('refuses a row or a line of no known shape', async () => {
    assert.equal(await stand(`${netstat}\nprintf '  TCP    127.0.0.1:1    1234\\r\\n'`, mine), false, 'a row that lacks columns');
    assert.equal(await stand(`${netstat}\necho 'something else'`, mine), false, 'a sentence among the rows');
    assert.equal(await stand(netstat, `${mine}\necho 'something else'`), false);
  });
});

describe('the owner of a connection, as the system reports it', () => {
  const line = (local: string, remote: string, state: string, uid: number) => `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 1 1`;
  // 127.0.0.1:40000 to 127.0.0.1:5000, and the server's end of the same connection, which is this user's.
  const server = line('0100007F:1388', '0100007F:9C40', '01', 1000);

  it('reads the client end of /proc/net/tcp, and refuses what it cannot tell', () => {
    const owned = (line: string) => ownedInProcTable(`${line}\n${server}`, 40000, 5000, 1000, true);
    assert.equal(owned(line('0100007F:9C40', '0100007F:1388', '01', 1000)), true);
    assert.equal(owned(line('0000000000000000FFFF00000100007F:9C40', '0000000000000000FFFF00000100007F:1388', '01', 1000)), true);
    assert.equal(owned(line('0100007F:9C40', '0100007F:1388', '01', 1001)), false, 'another user');
    assert.equal(owned(line('0100007F:9C40', '0100007F:1388', '06', 0)), false, 'a closed socket');
    assert.equal(owned(line('0100007F:9C41', '0100007F:1388', '01', 1000)), false, 'no row for the client');
    assert.equal(ownedInProcTable('', 40000, 5000, 1000, true), false);
  });

  it('reads the process of the client end from netstat, in any language', () => {
    const out = ['', 'Aktive Verbindungen', '', '  Proto  Lokale Adresse  Remoteadresse  Status  PID', '  TCP    127.0.0.1:5000     127.0.0.1:40000    HERGESTELLT     11', '  TCP    127.0.0.1:40000    127.0.0.1:5000     HERGESTELLT     22'];
    assert.equal(pidInNetstat(out, 40000, 5000), 22);
    assert.equal(pidInNetstat(out, 40001, 5000), undefined);
    assert.equal(pidInNetstat(['  TCP    127.0.0.1:40000    127.0.0.1:5000     TIME_WAIT       0'], 40000, 5000), undefined);
  });
});
