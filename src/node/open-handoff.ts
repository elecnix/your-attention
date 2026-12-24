// `your-attention open` has to tell the platform's opener where to go, and a process's arguments show in the process
// list. So the opener gets a one-time address on this computer instead of the sign-in link, and the one request for
// it is answered with a redirect to the link.
//
// The one-time address is in the opener's arguments too. Its random path therefore keeps nothing from a reader of the
// process list: the check of who holds the other end of each connection does that. An answer goes to a connection of
// this user alone, and to none the check cannot tell.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** Whether the client end of a connection from 127.0.0.1:`peer` to 127.0.0.1:`port` belongs to this user. It answers
 * false for another user's, and for one it cannot tell. It knows a connection by its two ports, so the caller asks
 * only about a client whose address is 127.0.0.1. */
export type OwnerCheck = (peer: number, port: number) => Promise<boolean>;

/** `sent` once a browser has the link. `unchecked` when this computer cannot tell whose a connection is, `unopened`
 * when the opener failed, `refused` when only connections that could not be verified asked, and `unfetched` when
 * none asked. */
export type HandOff = 'sent' | 'unchecked' | 'unopened' | 'refused' | 'unfetched';

/** How long the address waits for the browser. A browser that is running asks at once, and a first start takes some
 * seconds, more for a sandboxed one that unpacks itself after an update. A minute covers that, and the sign-in code
 * behind the address lasts five. */
export const WAIT_MS = 60_000;

const run = (file: string, args: string[]): Promise<{ out: string; pid: number | undefined }> => new Promise((resolve) => {
  // lsof and tasklist report "nothing found" with a failing status on some systems, so the output alone decides.
  const child = execFile(file, args, { timeout: 5_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (_err, out) => resolve({ out, pid: child.pid }));
});

/** One address of /proc/net/tcp or tcp6 for 127.0.0.1, in the kernel's byte order, with the IPv4-mapped form a
 * dual-stack socket has. */
const procAddresses = (port: number, littleEndian: boolean): string[] => {
  const ip = littleEndian ? '0100007F' : '7F000001';
  const mapped = `0000000000000000${littleEndian ? 'FFFF0000' : '0000FFFF'}${ip}`;
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  return [`${ip}:${hex}`, `${mapped}:${hex}`];
};

/** Whether /proc/net/tcp shows the established client socket, and shows it as `uid`'s. A closed socket has state 06
 * and uid 0, so only state 01 counts. */
export function ownedInProcTable(table: string, peer: number, port: number, uid: number, littleEndian = os.endianness() === 'LE'): boolean {
  const from = procAddresses(peer, littleEndian);
  const to = procAddresses(port, littleEndian);
  const owners = table.split('\n').map((line) => line.trim().split(/\s+/)).filter((c) => from.includes(c[1] ?? '') && to.includes(c[2] ?? '') && c[3] === '01').map((c) => c[7]);
  return owners.length > 0 && owners.every((owner) => owner === String(uid));
}

const linux: OwnerCheck = async (peer, port) => {
  const read = (file: string): string => {
    try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
  };
  // The kernel writes these tables as they are read, so one read can miss a row. A refusal is therefore read again.
  for (let i = 0; i < 3; i++) {
    const table = `${read('/proc/net/tcp')}\n${read('/proc/net/tcp6')}`;
    if (ownedInProcTable(table, peer, port, process.getuid!())) return true;
  }
  return false;
};

/** lsof lists the sockets of `-u` alone, with `-a` to require both that and the port. */
const darwin: OwnerCheck = async (peer, port) => {
  const { out } = await run('/usr/sbin/lsof', ['-a', '-u', String(process.getuid!()), '-nP', `-iTCP:${port}`, '-Fn']);
  return out.split('\n').includes(`n127.0.0.1:${peer}->127.0.0.1:${port}`);
};

/** The process netstat gives for the client end. The state column is translated, so it is not read; a socket that is
 * closing has the process 0. */
export function pidInNetstat(out: string, peer: number, port: number): number | undefined {
  for (const line of out.split('\n')) {
    const c = line.trim().split(/\s+/);
    const pid = Number(c.at(-1));
    if (c[1] === `127.0.0.1:${peer}` && c[2] === `127.0.0.1:${port}` && Number.isInteger(pid) && pid > 0) return pid;
  }
  return undefined;
}

const win32: OwnerCheck = async (peer, port) => {
  const system = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
  const netstat = await run(path.join(system, 'netstat.exe'), ['-ano', '-p', 'TCP']);
  const pid = pidInNetstat(netstat.out, peer, port);
  if (pid === undefined || pid === netstat.pid) return false;
  const user = `${process.env['USERDOMAIN'] ?? os.hostname()}\\${os.userInfo().username}`;
  // With both filters a row comes back only for this user's process. Otherwise the answer is a translated sentence.
  const tasklist = await run(path.join(system, 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FI', `USERNAME eq ${user}`, '/FO', 'CSV', '/NH']);
  // Neither tool this check started is the browser, whichever process id netstat gave.
  return pid !== tasklist.pid && tasklist.out.includes(`","${pid}","`);
};

export const ownerCheck: OwnerCheck = (peer, port) => {
  const check = { linux, darwin, win32 }[process.platform as 'linux'];
  return check ? check(peer, port) : Promise.resolve(false);
};

/** Ask the check about a connection this process makes to itself, before anything depends on its answer. */
async function canCheck(port: number, owns: OwnerCheck): Promise<boolean> {
  const own = net.connect(port, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => own.once('connect', resolve).once('error', reject));
    return await owns(own.localPort!, port);
  } catch {
    return false;
  } finally {
    own.destroy();
  }
}

/** Give `open` a one-time address on this computer that leads to `target`, and wait for the browser to ask for it.
 * `open` calls `failed` when its opener did. */
export async function handOff(target: string, open: (address: string, failed: () => void) => void, { owns = ownerCheck, waitMs = WAIT_MS, onRefused = () => {} }: { owns?: OwnerCheck; waitMs?: number; onRefused?: () => void } = {}): Promise<HandOff> {
  const location = new URL(target).href;
  const secret = `/${randomBytes(16).toString('base64url')}`;
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  const close = (): void => {
    server.close();
    // A browser opens a spare connection that sends nothing, and it would keep this process running.
    server.closeAllConnections();
  };
  if (!(await canCheck(port, owns))) {
    close();
    return 'unchecked';
  }
  return new Promise<HandOff>((resolve) => {
    let refused = false;
    let sent = false;
    let done = false;
    const finish = (how: HandOff): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      close();
      resolve(how);
    };
    const timer = setTimeout(() => finish(refused ? 'refused' : 'unfetched'), waitMs);
    const answer = (res: http.ServerResponse, status: number, headers: Record<string, string>, body = ''): void => {
      res.writeHead(status, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close', ...headers }).end(body);
    };
    server.on('request', (req, res) => {
      void (async () => {
        const wanted = (): boolean => !sent && req.method === 'GET' && req.url === secret && req.headers.host === `127.0.0.1:${port}`;
        if (!wanted()) return answer(res, 404, {});
        const own = req.socket.remoteAddress === '127.0.0.1' && await owns(req.socket.remotePort!, port).catch(() => false);
        if (!own) {
          if (!refused) onRefused();
          refused = true;
          return answer(res, 403, { 'content-type': 'text/plain; charset=utf-8' }, 'This address could not tell that you are the user who ran `your-attention open`. Run `your-attention open --link` and open the link it prints.\n');
        }
        // Another request may have been answered while the check ran.
        if (!wanted()) return answer(res, 404, {});
        sent = true;
        res.once('close', () => finish('sent'));
        answer(res, 302, { location });
      })();
    });
    open(`http://127.0.0.1:${port}${secret}`, () => {
      if (!sent) finish('unopened');
    });
  });
}

/** What the terminal says when no browser got the link. */
export const HAND_OFF_ADVICE: Record<Exclude<HandOff, 'sent'>, string> = {
  unchecked: 'This computer cannot tell which user a local connection belongs to, so no browser was opened.',
  unopened: 'The browser could not be started.',
  refused: 'The request for the sign-in link could not be verified as yours, so it was refused.',
  unfetched: 'No browser asked for the sign-in link in time.',
};
