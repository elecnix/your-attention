// `your-attention open` has to tell the platform's opener where to go, and a process's arguments show in the process
// list. So the opener gets a one-time address on this computer instead of the sign-in link, and the one request for
// it is answered with a redirect to the link.
//
// The one-time address is in the opener's arguments too. Its random path therefore keeps nothing from a reader of the
// process list: the check of who holds the other end of each connection does that. An answer goes to a connection of
// this user alone, and to none the check cannot tell, except inside WSL, as `linuxOwner` says.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** Whether the client end of a connection from 127.0.0.1:`peer` to 127.0.0.1:`port` belongs to this user. It answers
 * false for another user's, and for one it cannot tell, except inside WSL, as `linuxOwner` says. It knows a
 * connection by its two ports, so the caller asks only about a client whose address is 127.0.0.1. */
export type OwnerCheck = (peer: number, port: number) => Promise<boolean>;

/** `sent` once a browser has the link. `unchecked` when this computer cannot tell whose a connection is, `unopened`
 * when the opener failed, `refused` when only connections that could not be verified asked, and `unfetched` when
 * none asked. */
export type HandOff = 'sent' | 'unchecked' | 'unopened' | 'refused' | 'unfetched';

/** How long the address waits for the browser. A browser that is running asks at once, and a first start takes some
 * seconds, more for a sandboxed one that unpacks itself after an update. A minute covers that, and the sign-in code
 * behind the address lasts five. */
export const WAIT_MS = 60_000;
/** How long past the time limit a redirect on its way may take to close. */
const CLOSE_GRACE_MS = 1_000;

/** Run a tool the check asks, and give its lines only when it ended by itself, in time, with status 0, and ended its
 * last line. Anything else gives nothing, which refuses: output cut short can name another process or user. */
const run = (file: string, args: string[], timeout: number): Promise<{ lines: string[]; pid: number | undefined } | undefined> => new Promise((resolve) => {
  const child = execFile(file, args, { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
    // A tool that caught the signal of the time limit reports no error, so `killed` is asked too.
    resolve(!err && !child.killed && (out === '' || out.endsWith('\n')) ? { lines: out.split(/\r?\n/).slice(0, -1), pid: child.pid } : undefined);
  });
});

/** Each line read by `read`, or nothing at all when one line has no shape the reader knows. */
function whole<T>(lines: string[], read: (line: string) => T | undefined): T[] | undefined {
  const rows = lines.map(read);
  return rows.includes(undefined) ? undefined : (rows as T[]);
}

/** One address of /proc/net/tcp or tcp6 for 127.0.0.1, in the kernel's byte order, with the IPv4-mapped form a
 * dual-stack socket has. */
const procAddresses = (port: number, littleEndian: boolean): string[] => {
  const ip = littleEndian ? '0100007F' : '7F000001';
  const mapped = `0000000000000000${littleEndian ? 'FFFF0000' : '0000FFFF'}${ip}`;
  const hex = port.toString(16).toUpperCase().padStart(4, '0');
  return [`${ip}:${hex}`, `${mapped}:${hex}`];
};

/** The state and uid of each client socket /proc/net/tcp shows for the connection. */
function procSockets(table: string, peer: number, port: number, littleEndian = os.endianness() === 'LE'): { state: string; uid: string }[] {
  const from = procAddresses(peer, littleEndian);
  const to = procAddresses(port, littleEndian);
  return table.split('\n').map((line) => line.trim().split(/\s+/)).filter((c) => from.includes(c[1] ?? '') && to.includes(c[2] ?? '')).map((c) => ({ state: c[3] ?? '', uid: c[7] ?? '' }));
}

/** Whether /proc/net/tcp shows the established client socket, and shows it as `uid`'s. A closed socket has state 06
 * and uid 0, so only state 01 counts. */
export function ownedInProcTable(table: string, peer: number, port: number, uid: number, littleEndian?: boolean): boolean {
  const owners = procSockets(table, peer, port, littleEndian).filter((s) => s.state === '01');
  return owners.length > 0 && owners.every((s) => s.uid === String(uid));
}

/** Whether this is WSL, by the entry WSL registers to run Windows programs
 * (https://wsl.dev/technical-documentation/interop/). Only root can register one, unlike an environment variable,
 * which anything can set. A browser on the Windows side needs that entry to start. */
export function insideWsl(binfmt = '/proc/sys/fs/binfmt_misc'): boolean {
  return fs.existsSync(path.join(binfmt, 'WSLInterop'));
}

/** The Linux answer, from the tables, this user, and whether this is WSL.
 *
 * A browser on the Windows side of WSL has no socket of its own here. In the default NAT mode, WSL's relay connects
 * for it: RunLocalHostRelay in https://github.com/microsoft/WSL/blob/master/src/linux/init/localhost.cpp, which sets
 * no user, so its socket is root's. That uid is read from the source, not observed. In the mirrored mode there may be
 * no socket at all. So inside WSL a connection with no owner, or root's, is answered: the one-time address alone
 * guards it, which is weaker than the check of the owner. A socket of any other user is refused, in every state,
 * since one that has stopped sending can still read. */
export function linuxOwner(peer: number, port: number, from: { wsl: boolean; uid: number; table: () => string; littleEndian?: boolean; overflowUid?: () => string }): boolean {
  // A command that runs as the overflow user cannot tell its own sockets from those of every user the kernel does not
  // name. Not knowing which uid that is, whether the read fails or gives no number, refuses too.
  let unnamed: string;
  try { unnamed = (from.overflowUid ?? overflowUid)().trim(); } catch { return false; }
  if (!/^\d+$/.test(unnamed) || String(from.uid) === unnamed) return false;
  const table = from.table();
  if (!from.wsl) return ownedInProcTable(table, peer, port, from.uid, from.littleEndian);
  // This process holds its own end of the connection, so a table that lacks that row was not read whole.
  if (procSockets(table, port, peer, from.littleEndian).length === 0) return false;
  return procSockets(table, peer, port, from.littleEndian).every((s) => s.uid === String(from.uid) || s.uid === '0');
}

/** The uid the kernel shows for a user it cannot name in this user namespace. */
const overflowUid = (): string => fs.readFileSync('/proc/sys/kernel/overflowuid', 'utf8');

/** The IPv4 and IPv6 tables. A read that fails throws, which refuses: read as an empty table, it would say that no
 * user holds a connection. A kernel without IPv6 has no tcp6. */
export function readTables(dir = '/proc/net'): string {
  const read = (file: string): string => fs.readFileSync(path.join(dir, file), 'utf8');
  let v6 = '';
  try { v6 = read('tcp6'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  return `${read('tcp')}\n${v6}`;
}

const linux: OwnerCheck = async (peer, port) => {
  const wsl = insideWsl();
  const owns = (): boolean => linuxOwner(peer, port, { wsl, uid: process.getuid!(), table: readTables });
  // The kernel writes these tables as they are read, so one read can miss a row. Where a missing row refuses, a
  // refusal is read again. Inside WSL a missing row is accepted, so every read has to agree there.
  return wsl ? [owns(), owns(), owns()].every(Boolean) : owns() || owns() || owns();
};

/** A line of `lsof -Fn`: a process, a file, or a socket's name. */
const LSOF_LINE = /^(?:p\d+|f\w+|n(?:\*|[\d.]+|\[[\da-f:.]+\]):(?:\d+|\*)(?:->(?:[\d.]+|\[[\da-f:.]+\]):\d+)?)$/i;

/** lsof lists the sockets of `-u` alone, with `-a` to require both that and the port. */
export async function lsofOwner(peer: number, port: number, lsof = '/usr/sbin/lsof', timeout = 5_000): Promise<boolean> {
  const ran = await run(lsof, ['-a', '-u', String(process.getuid!()), '-nP', `-iTCP:${port}`, '-Fn'], timeout);
  const lines = ran && whole(ran.lines, (line) => (LSOF_LINE.test(line) ? line : undefined));
  return lines?.includes(`n127.0.0.1:${peer}->127.0.0.1:${port}`) ?? false;
}

/** The process netstat gives for the client end. Before its rows netstat prints blank lines, a title and the column
 * names, all translated, as the state column is, so none of those words is read. From the first row on, every line is a
 * row or blank. A socket that is closing has the process 0. */
export function pidInNetstat(lines: string[], peer: number, port: number): number | undefined {
  const first = lines.findIndex((line) => /^\s*TCP\s/.test(line));
  if (first < 0 || lines.slice(0, first).filter((line) => line.trim()).length > 2) return undefined;
  const rows = whole(lines.slice(first).filter((line) => line.trim()), (line) => {
    const row = /^\s*TCP\s+(\S+:\d+)\s+(\S+:\d+)\s+\S.*?\s+(\d+)\s*$/.exec(line);
    return row ? { local: row[1]!, remote: row[2]!, pid: Number(row[3]) } : undefined;
  });
  const pid = rows?.find((row) => row.local === `127.0.0.1:${peer}` && row.remote === `127.0.0.1:${port}`)?.pid;
  return pid ? pid : undefined;
}

export async function windowsOwner(peer: number, port: number, system = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32'), timeout = 5_000): Promise<boolean> {
  const netstat = await run(path.join(system, 'netstat.exe'), ['-ano', '-p', 'TCP'], timeout);
  const pid = netstat && pidInNetstat(netstat.lines, peer, port);
  if (!netstat || pid === undefined || pid === netstat.pid) return false;
  const user = `${process.env['USERDOMAIN'] ?? os.hostname()}\\${os.userInfo().username}`;
  // With both filters a row comes back only for this user's process. Otherwise the answer is a translated sentence,
  // which is no row, and so refuses.
  const tasklist = await run(path.join(system, 'tasklist.exe'), ['/FI', `PID eq ${pid}`, '/FI', `USERNAME eq ${user}`, '/FO', 'CSV', '/NH'], timeout);
  const pids = tasklist && whole(tasklist.lines.filter((line) => line.trim()), (line) => /^"[^"]*","(\d+)","[^"]*","\d+","[^"]*"$/.exec(line)?.[1]);
  // Neither tool this check started is the browser, whichever process id netstat gave.
  return !!tasklist && pid !== tasklist.pid && !!pids && pids.length > 0 && pids.every((found) => found === String(pid));
}

export const ownerCheck: OwnerCheck = (peer, port) => {
  const check = { linux, darwin: lsofOwner, win32: windowsOwner }[process.platform as 'linux'];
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
    let sent: http.ServerResponse | undefined;
    let done = false;
    const finish = (how: HandOff): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      close();
      resolve(how);
    };
    const written = (res: http.ServerResponse): HandOff => (res.writableFinished ? 'sent' : 'unfetched');
    // The time limit ends the wait in every case. A redirect on its way gets a moment more for its `close`, and if that
    // never comes, the answer is what is known by then.
    let timer = setTimeout(() => {
      if (!sent) return finish(refused ? 'refused' : 'unfetched');
      const res = sent;
      timer = setTimeout(() => finish(written(res)), CLOSE_GRACE_MS);
    }, waitMs);
    const answer = (res: http.ServerResponse, status: number, headers: Record<string, string>, body = ''): void => {
      res.writeHead(status, { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', connection: 'close', ...headers }).end(body);
    };
    server.on('request', (req, res) => {
      void (async () => {
        const wanted = (): boolean => !sent && req.method === 'GET' && req.url === secret && req.headers.host === `127.0.0.1:${port}`;
        if (!wanted()) return answer(res, 404, {});
        const owner = req.socket.remoteAddress === '127.0.0.1' && await owns(req.socket.remotePort!, port).catch(() => false);
        // A client that left during the check gets no answer, and the address stays for the next request.
        if (req.socket.destroyed) return;
        if (!owner) {
          if (!refused) onRefused();
          refused = true;
          return answer(res, 403, { 'content-type': 'text/plain; charset=utf-8' }, 'This browser could not be verified as yours. Run `your-attention open --link` and open the link it prints.\n');
        }
        // Another request may have been answered while the check ran.
        if (!wanted()) return answer(res, 404, {});
        // Behind an earlier answer on its connection, which closes it, a redirect is never written, and Node 22 never
        // closes that response either. So the address stays, and the wait goes on.
        if (!res.socket) return;
        sent = res;
        res.once('close', () => finish(written(res)));
        answer(res, 302, { location });
      })();
    });
    open(`http://127.0.0.1:${port}${secret}`, () => {
      if (!sent) finish('unopened');
    });
  });
}

/** What the terminal says at the first request it refuses, while the command still waits. */
export const REFUSED = 'A request for the sign-in link could not be verified as yours, and was refused. If that was your browser, press Ctrl+C and run `your-attention open --link`.';

/** What the terminal says when no browser got the link. */
export const HAND_OFF_ADVICE: Record<Exclude<HandOff, 'sent'>, string> = {
  unchecked: 'This computer cannot tell which user a local connection belongs to, so no browser was opened.',
  unopened: 'The browser could not be started.',
  refused: 'The request for the sign-in link could not be verified as yours, so it was refused.',
  unfetched: 'Could not confirm that a browser took the sign-in link within a minute.',
};
