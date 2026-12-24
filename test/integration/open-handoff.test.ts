// The one-time address `your-attention open` gives the platform's opener: one redirect, to the user who ran it.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { handOff, ownedInProcTable, ownerCheck, pidInNetstat, type OwnerCheck } from '../../src/node/open-handoff.ts';

const run = promisify(execFile);
const TARGET = 'https://inbox.example/i/abc/#signin=one-time-code';

const get = (address: string, { method = 'GET', host }: { method?: string; host?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders }> => new Promise((resolve, reject) => {
  http.request(address, { method, agent: false, ...(host ? { headers: { host } } : {}) }, (res) => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers }));
  }).on('error', reject).end();
});

const yes: OwnerCheck = async () => true;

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
  it('refuses a request from another address, whose port this user also holds on 127.0.0.1', { skip: process.platform === 'darwin' ? 'macOS gives its loopback interface one address' : false }, async (t: TestContext) => {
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
    t.diagnostic(`refused 127.0.0.2:${spare.localPort}`);
  });

  // Another user's request needs a second account, which a CI runner can give and a person's own machine must not.
  it('refuses a request from another user of this computer', async (t: TestContext) => {
    if (!process.env['CI']) { t.skip('needs a second user account, which only a CI runner lends'); return; }
    if (process.platform !== 'win32') {
      try { execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore' }); } catch { t.skip('this runner has no sudo without a password'); return; }
    }
    const { address, handed } = await started();
    assert.equal(await statusAsAnotherUser(address), '403');
    assert.equal((await get(address)).status, 302);
    assert.equal(await handed, 'sent');
  });
});

async function statusAsAnotherUser(address: string): Promise<string> {
  const curl = ['--silent', '--noproxy', '*', '--output', process.platform === 'win32' ? 'NUL' : os.devNull, '--write-out', '%{http_code}', address];
  if (process.platform !== 'win32') return (await run('sudo', ['-n', '-u', 'nobody', 'curl', ...curl])).stdout;
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ya-other-')), 'status');
  const script = `
    $ErrorActionPreference = 'Stop'
    $password = ConvertTo-SecureString $env:YA_OTHER_PASSWORD -AsPlainText -Force
    New-LocalUser -Name yaother -Password $password | Out-Null
    try {
      $credential = [pscredential]::new("$env:COMPUTERNAME\\yaother", $password)
      Start-Process -FilePath "$env:SystemRoot\\System32\\curl.exe" -ArgumentList '${curl.map((a) => (a === '*' ? '"*"' : a)).join("','")}' -Credential $credential -WorkingDirectory 'C:\\' -RedirectStandardOutput '${out}' -Wait
    } finally { Remove-LocalUser -Name yaother }
  `;
  // A runner's own shell is PowerShell 7, and its module path stops Windows PowerShell from loading its modules.
  const env: NodeJS.ProcessEnv = { ...process.env, YA_OTHER_PASSWORD: `Ya1!${randomBytes(12).toString('base64url')}` };
  for (const name of Object.keys(env)) if (name.toLowerCase() === 'psmodulepath') delete env[name];
  await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { env });
  return fs.readFileSync(out, 'utf8');
}

describe('the owner of a connection, as the system reports it', () => {
  const row = (local: string, remote: string, state: string, uid: number) => `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 1 1`;
  // 127.0.0.1:40000 to 127.0.0.1:5000, and the server's end of the same connection, which is this user's.
  const server = row('0100007F:1388', '0100007F:9C40', '01', 1000);

  it('reads the client end of /proc/net/tcp, and refuses what it cannot tell', () => {
    const owned = (line: string) => ownedInProcTable(`${line}\n${server}`, 40000, 5000, 1000, true);
    assert.equal(owned(row('0100007F:9C40', '0100007F:1388', '01', 1000)), true);
    assert.equal(owned(row('0000000000000000FFFF00000100007F:9C40', '0000000000000000FFFF00000100007F:1388', '01', 1000)), true);
    assert.equal(owned(row('0100007F:9C40', '0100007F:1388', '01', 1001)), false, 'another user');
    assert.equal(owned(row('0100007F:9C40', '0100007F:1388', '06', 0)), false, 'a closed socket');
    assert.equal(owned(row('0100007F:9C41', '0100007F:1388', '01', 1000)), false, 'no row for the client');
    assert.equal(ownedInProcTable('', 40000, 5000, 1000, true), false);
  });

  it('reads the process of the client end from netstat, in any language', () => {
    const out = ['  TCP    127.0.0.1:5000     127.0.0.1:40000    HERGESTELLT     11', '  TCP    127.0.0.1:40000    127.0.0.1:5000     HERGESTELLT     22', ''].join('\r\n');
    assert.equal(pidInNetstat(out, 40000, 5000), 22);
    assert.equal(pidInNetstat(out, 40001, 5000), undefined);
    assert.equal(pidInNetstat('  TCP    127.0.0.1:40000    127.0.0.1:5000     TIME_WAIT       0', 40000, 5000), undefined);
  });
});
