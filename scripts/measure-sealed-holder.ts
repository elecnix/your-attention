// The process of the socket job that holds the private key (#534). It makes the key pair, writes the public half for an
// artifact, and waits on a Unix socket of mode 0600 for the step that streams its output. Only after that step connects
// does it read the ciphertext, open it, and run the checks in a child process that holds the box but never the key. What
// the step prints is what this process sends, with each secret redacted and each line that starts a workflow command
// shown plainly, so the measured ref's output cannot start one.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { KeyObject } from 'node:crypto';
import { newPair, open, type Box } from './measure-sealed-box.ts';
import { redact } from './measure-sealed-lib.ts';

export interface HolderOptions {
  /** The folder with public/, peer/ and the socket. */
  dir: string;
  /** How long the process waits for a step to connect, and then for the ciphertext, in milliseconds. */
  connectMs: number;
  boxMs: number;
  /** Runs the checks of the box and calls `line` for each line they print. Resolves to the exit code. */
  run: (box: Box, line: (text: string) => void) => Promise<number>;
  sleep?: (ms: number) => Promise<void>;
}

export const SOCKET = (dir: string): string => path.join(dir, 'holder.sock');
export const PUBLIC = (dir: string): string => path.join(dir, 'public', 'public.pem');
export const BOX = (dir: string): string => path.join(dir, 'peer', 'box.json');

/** A line of the measured ref's output, made safe to print: no workflow command can start on it. */
export function plain(text: string): string {
  return text.replace(/^(\s*)::/, '$1> ::');
}

/** Starts the holder: writes the public key, serves one connection, and resolves once that connection is done. */
export async function holder(o: HolderOptions): Promise<void> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { publicPem, privateKey } = newPair();
  fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(PUBLIC(o.dir)), { recursive: true, mode: 0o700 });
  fs.writeFileSync(PUBLIC(o.dir), publicPem);
  const sock = SOCKET(o.dir);
  fs.rmSync(sock, { force: true });
  await new Promise<void>((resolve) => {
    let served = false;
    const server = net.createServer((conn) => {
      if (served) { conn.end('#exit 1\n'); return; }
      served = true;
      void serve(conn, privateKey, o, sleep).finally(() => { conn.end(); server.close(); });
    });
    const timer = setTimeout(() => { server.close(); resolve(); }, o.connectMs);
    server.on('close', () => { clearTimeout(timer); resolve(); });
    server.listen(sock, () => { fs.chmodSync(sock, 0o600); });
  });
}

async function serve(conn: net.Socket, privateKey: KeyObject, o: HolderOptions, sleep: (ms: number) => Promise<void>): Promise<void> {
  const say = (text: string): void => { conn.write(`${text}\n`); };
  try {
    // The ciphertext arrives by an artifact, so it may land after the step connects.
    let text: string | undefined;
    for (let waited = 0; waited <= o.boxMs; waited += 1000) {
      try { text = fs.readFileSync(BOX(o.dir), 'utf8'); } catch { text = undefined; }
      if (text?.trim()) break;
      await sleep(1000);
    }
    const box = open(privateKey, text);
    // Masks first, so nothing after them can print either value.
    say(`::add-mask::${box.token}`);
    say(`::add-mask::${box.key}`);
    const secrets = [box.token, box.key];
    let tail = '';
    const code = await o.run(box, (t) => {
      // A chunk may end mid-line, so a line is sent once it is whole.
      tail += t;
      let i: number;
      while ((i = tail.indexOf('\n')) >= 0) { say(plain(redact(tail.slice(0, i), secrets))); tail = tail.slice(i + 1); }
    });
    if (tail) say(plain(redact(tail, secrets)));
    say(`#exit ${code}`);
  } catch (e) {
    say(`the socket job failed: ${(e as Error).message}`);
    say('#exit 1');
  }
}

/** The step's side: connects (the holder may still be starting), prints each line, and resolves to the exit code. */
export async function stream(dir: string, print: (line: string) => void, o: { tries?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<number> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let conn: net.Socket | undefined;
  for (let i = 0; i < (o.tries ?? 30) && !conn; i++) {
    conn = await new Promise<net.Socket | undefined>((resolve) => {
      const c = net.connect(SOCKET(dir));
      c.once('connect', () => resolve(c));
      c.once('error', () => resolve(undefined));
    });
    if (!conn) await sleep(1000);
  }
  if (!conn) throw new Error('the holder process of the socket job is not running, so its private key is gone and the ciphertext cannot be opened');
  let code = 1;
  let buf = '';
  await new Promise<void>((resolve) => {
    conn!.on('data', (d) => {
      buf += d.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const m = /^#exit (\d+)$/.exec(line);
        if (m) code = Number(m[1]); else print(line);
      }
    });
    conn!.on('close', () => resolve());
    conn!.on('error', () => resolve());
  });
  return code;
}
