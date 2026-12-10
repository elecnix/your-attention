// Reading an age file with no terminal prompt and no plaintext file.
//
// Two shapes, because the vault has two, and neither opens a terminal: an age file encrypted to a recipient opens with
// an identity file, which is how a store's passphrase can be kept in an envelope only this process can read; a
// passphrase-encrypted file opens through age-plugin-batchpass, which age 1.3 and later include, and which reads the
// passphrase from a file descriptor. The passphrase reaches age on that descriptor alone, never in argv, the
// environment or a file, and the plaintext comes back on stdout, so it never touches a file either.
//
// Without age 1.3 and the plugin, a passphrase file does not open at all, on any platform, and the sentence that says
// so names both and how to install them. The terminal `script` used to give age is gone: macOS 27's `script` refuses
// the socketpair Node gives a child for its stdin (#334).
import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';

export interface AgeOptions {
  /** How long a decryption may take before it is killed. Age is slow on purpose; a stuck one is a bug. */
  timeoutMs?: number;
  /** The environment age runs in. Its PATH is where age looks for age-plugin-batchpass. */
  env?: NodeJS.ProcessEnv;
  /** The `age` binary, for a machine that keeps it somewhere else. */
  age?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** The sentence for a computer that cannot open a passphrase file: what it needs, and how to install it. */
export const PASSPHRASE_NEEDS = 'Opening an age file encrypted with a passphrase needs age 1.3 or later and its age-plugin-batchpass on the PATH: install both with `brew install age` on macOS, or from the age-v1.4.0 archive for your platform at https://github.com/FiloSottile/age/releases on Linux, which holds both binaries.';

/**
 * Decrypt `source` with an identity file. No terminal is opened, so this cannot prompt: an identity file is the way
 * to keep a store's passphrase somewhere only the process that owns it can read.
 */
export async function decryptWithIdentity(source: string, identity: string, options: AgeOptions = {}): Promise<string> {
  const { code, stdout, stderr } = await run(options.age ?? 'age', ['-d', '-i', identity, source], {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    env: options.env ?? process.env,
  });
  if (code !== 0) throw new Error(`age could not decrypt ${source} with ${identity}: ${firstLine(stderr) || `exit ${code}`}`);
  // An identity that opens nothing still exits 0 on an empty file, so the value is checked rather than the code.
  if (stdout === '') throw new Error(`${source} decrypted to nothing`);
  return stdout;
}

/** Whether age-plugin-batchpass is on the PATH of `env`, where age looks for it. */
export function hasBatchpass(env: NodeJS.ProcessEnv = process.env): boolean {
  for (const dir of (env['PATH'] ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try { accessSync(path.join(dir, 'age-plugin-batchpass'), constants.X_OK); return true; } catch { /* not in this one */ }
  }
  return false;
}

/** The major and minor version `age --version` printed, as `v1.4.0` or `1.1.1` both read, or undefined. */
export function ageVersion(printed: string): [number, number] | undefined {
  const m = /(\d+)\.(\d+)\.\d+/.exec(printed);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

/** Why this computer cannot open a passphrase file, as PASSPHRASE_NEEDS says it, or undefined when it can. An age that
 * is not installed rejects with its own sentence instead, since nothing opens without age. */
export async function passphraseRefusal(options: AgeOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const { stdout } = await run(options.age ?? 'age', ['--version'], { env, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  const version = ageVersion(stdout);
  const recent = version !== undefined && (version[0] > 1 || (version[0] === 1 && version[1] >= 3));
  return recent && hasBatchpass(env) ? undefined : PASSPHRASE_NEEDS;
}

/**
 * Decrypt a passphrase-encrypted `source` through age-plugin-batchpass. The passphrase goes to age on descriptor 3,
 * which AGE_PASSPHRASE_FD names and which age leaves open for the plugin it starts; the plaintext comes back on stdout.
 * An inherited AGE_PASSPHRASE is dropped from age's environment, so the passphrase is never there, and because the
 * plugin refuses both at once.
 */
export async function decryptWithPassphrase(source: string, passphrase: string, options: AgeOptions = {}): Promise<string> {
  const refusal = await passphraseRefusal(options);
  if (refusal) throw new Error(refusal);
  const { AGE_PASSPHRASE: _dropped, ...env } = options.env ?? process.env;
  const { code, stdout, stderr } = await run(options.age ?? 'age', ['-d', '-j', 'batchpass', source], {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    env: { ...env, AGE_PASSPHRASE_FD: '3' },
    fd3: passphrase,
  });
  if (code !== 0) throw new Error(`age could not decrypt ${source}: ${firstLine(stderr) || `exit ${code}`}`);
  if (stdout === '') throw new Error(`${source} decrypted to nothing; the passphrase may be wrong`);
  return stdout;
}

interface RunResult { code: number; stdout: string; stderr: string }

/** Run a command to completion, collecting both streams, and kill it rather than hang a caller. `input`, when given,
 * goes to its stdin, and `fd3` to its descriptor 3, so a passphrase never reaches argv. A command that is not installed
 * rejects with a sentence. */
export function run(command: string, argv: string[], options: { timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string; fd3?: string } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const { input, fd3 } = options;
    const stdio: ('ignore' | 'pipe')[] = [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'];
    if (fd3 !== undefined) stdio.push('pipe');
    const child = spawn(command, argv, { env: options.env ?? process.env, stdio });
    if (input !== undefined) { child.stdin?.on('error', () => { /* the exit status says whether it worked */ }); child.stdin?.end(input); }
    const extra = fd3 === undefined ? undefined : child.stdio[3];
    if (fd3 !== undefined && extra && 'end' in extra) { extra.on('error', () => { /* the exit status says whether it worked */ }); extra.end(fd3); }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => child.kill(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new Error(`${command} is not installed, or not on the PATH`) : e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
  });
}

export const firstLine = (text: string): string => text.trim().split('\n')[0] ?? '';
