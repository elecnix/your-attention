// age files for the tests of src/secrets: encrypted to a recipient, or with a passphrase, which age takes on a file
// descriptor through age-plugin-batchpass when it has that plugin, and otherwise on the terminal `script` provides, the
// way the vault does.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hasBatchpass } from '../src/secrets/age.ts';

/** Whether a command is on the PATH. */
export const has = (command: string): boolean => spawnSync('sh', ['-c', `command -v ${command}`], { stdio: 'ignore' }).status === 0;

/** Encrypt the file `source` to a recipient: no terminal, so this is the shape an envelope has. */
export function encryptTo(recipient: string, source: string, out: string): void {
  const made = spawnSync('age', ['-r', recipient, '-o', out, source], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
}

/** Encrypt the file `source` with a passphrase: on descriptor 3 through age-plugin-batchpass when age has it, or typed
 * on the terminal `script` gives age. */
export function encryptWithPassphrase(source: string, out: string, passphrase: string): Promise<void> {
  if (hasBatchpass()) {
    return new Promise((resolve, reject) => {
      const { AGE_PASSPHRASE: _dropped, ...env } = process.env;
      const child = spawn('age', ['-e', '-j', 'batchpass', '-o', out, source], { stdio: ['ignore', 'ignore', 'pipe', 'pipe'], env: { ...env, AGE_PASSPHRASE_FD: '3' } });
      const stderr: Buffer[] = [];
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(Buffer.concat(stderr).toString('utf8')))));
      const fd3 = child.stdio[3];
      if (fd3 && 'end' in fd3) fd3.end(passphrase);
    });
  }
  const command = `age -p -o ${JSON.stringify(out)} ${JSON.stringify(source)}`;
  const argv = process.platform === 'darwin' ? ['-q', '/dev/null', 'sh', '-c', command] : ['-qec', command, '/dev/null'];
  return new Promise((resolve, reject) => {
    const child = spawn('script', argv, { stdio: ['pipe', 'ignore', 'pipe'] });
    const stderr: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(Buffer.concat(stderr).toString('utf8')))));
    child.stdin.end(`${passphrase}\n${passphrase}\n`);
  });
}

/** A new age identity, and its recipient. The tests use one as the Secure Enclave key's public half and one as the
 * offline recovery key, on a machine where no enclave can guard a key. */
export function makeAgeKey(dir: string): { file: string; recipient: string } {
  const file = path.join(dir, `age-key-${Math.random().toString(16).slice(2)}.txt`);
  const made = spawnSync('age-keygen', ['-o', file], { encoding: 'utf8' });
  assert.equal(made.status, 0, made.stderr);
  const shown = spawnSync('age-keygen', ['-y', file], { encoding: 'utf8' });
  assert.equal(shown.status, 0, shown.stderr);
  return { file, recipient: shown.stdout.trim() };
}

/** The bytes of a Secure Enclave identity, in the shape age-plugin-se writes. The body stands in for a key only the
 * hardware can use, and `recipient` is the public half: where there is no enclave, a test gives the recipient of a key
 * it holds, so encryption and the recovery path still run real age. */
export function guardedIdentityText(recipient: string, accessControl = 'any biometry or passcode'): string {
  return [
    '# created: 2026-11-30T00:00:00Z',
    `# access control: ${accessControl}`,
    `# public key: ${recipient}`,
    'AGE-PLUGIN-SE-1QJPQZSP3SGQNCVYP75XQYUNTXXQ7UVQTPSPKY6TYQSZZGHW42YCYSRQRWP6KYPZPQS02PE5UQSDU8E8MXUGTHQVJYSSP96608RWYQ2L7M9D2VP57PV7E7S2EEN6RFAXU7JGE2E6R08AG0TS6S6N25HJC9PRJSKFR8P5JCDE3XQYQCQMJDDHSYQGQXQRSCQNTWSPQZPPS9CXQYAMTQS59AWW35JXJN4VDMJPDT2C769XQT4EUYM5G80YFT9EJ7FSAHGJJM82KZMFPCWF4LL9NQPCVQF3XXQSPPYCQWRQZDDMQYQGZXQTSCQMTD9JQGYYNTKD3R3QKFJPE785TG4E3SV9DXQNSCQMJDDKSGGPVG9FDECN7GR2LD06ZLM358XCW0R7V5YE640DEL5PDYWMXL9N5GUCYYRQZV4JRZ0PS8GXQXCTRDSCNXVQGPSPK7CMTQYQSZVQFPSZX7ER9DSQSZQFSPYXQGMMNVAHQZQGPXQRSCQN0VYQSZQFSPQXQXMMTVSQSZQGSNGYW8',
    '',
  ].join('\n');
}

/** Put a Secure Enclave identity in a home, so a test needs no enclave to have one. */
export function writeGuardedIdentity(home: string, recipient: string, accessControl?: string): string {
  const file = path.join(home, 'age', 'identity.txt');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, guardedIdentityText(recipient, accessControl), { mode: 0o600 });
  return file;
}

/** A stand-in for age-plugin-se on a machine without a Secure Enclave: it records what it was asked, and writes the
 * identity the test gave it in the shape the real plugin writes. `askedIn(dir)` reads the record. */
export function standInPlugin(dir: string, recipient: string): string {
  fs.writeFileSync(path.join(dir, 'identity.fixture'), guardedIdentityText(recipient));
  const file = path.join(dir, 'age-plugin-se');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    '# Stands in for age-plugin-se where no Secure Enclave exists: it records what it was asked, and writes the identity',
    '# the test gave it, in the shape the real plugin writes.',
    `printf '%s\\n' "$*" >> '${path.join(dir, 'asked')}'`,
    'case "$1" in',
    '  keygen)',
    '    out=',
    '    while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift 2;; *) shift;; esac; done',
    `    cp '${path.join(dir, 'identity.fixture')}' "$out"`,
    '    ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });
  return file;
}

/** The calls a stand-in recorded, one line each. */
export function askedIn(dir: string): string[] {
  try {
    return fs.readFileSync(path.join(dir, 'asked'), 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** A stand-in for `age` in a test: it records the identity it was handed, and answers a decryption only for a Secure
 * Enclave identity, the way the plugin asks the hardware and refuses anything it cannot use. */
export function stubAge(dir: string, value: string, options: { echoSource?: boolean } = {}): string {
  const file = path.join(dir, 'age');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    '# Stands in for age in a test: it records each call, and answers a decryption only when the identity it was handed',
    '# is a Secure Enclave key.',
    `printf '%s\\n' "$*" >> '${path.join(dir, 'age-asked')}'`,
    'case "$1" in --version) echo "age 1.3.1"; exit 0;; esac',
    'identity=; source=',
    'while [ $# -gt 0 ]; do case "$1" in -i) identity=$2; shift 2;; *) source=$1; shift;; esac; done',
    'grep -q "^AGE-PLUGIN-SE-1" "$identity" 2>/dev/null || { echo "not a Secure Enclave identity, so nothing asks for a tap" >&2; exit 1; }',
    options.echoSource ? 'printf "%s\\n" "$source"' : `printf '%s\\n' '${value}'`,
    '',
  ].join('\n'), { mode: 0o755 });
  return file;
}

/** The calls the stand-in for `age` recorded, one line each. */
export function ageAskedIn(dir: string): string[] {
  try {
    return fs.readFileSync(path.join(dir, 'age-asked'), 'utf8').trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

/** Whether this computer can hand age a passphrase: through age-plugin-batchpass, or through a `script` that takes the
 * stdin this suite gives it. Node hands a child its `pipe` stdio as a socketpair, and macOS 27's BSD script calls
 * tcgetattr on it and fails, so a Mac without the plugin cannot take that path. A test of it skips with this answer
 * rather than failing for the platform. */
export function canTypePassphrase(): boolean {
  if (process.platform === 'win32') return false;
  if (hasBatchpass()) return true;
  if (!has('mkfifo')) return false;
  const argv = process.platform === 'darwin' ? ['-q', '/dev/null', 'sh', '-c', 'cat > /dev/null'] : ['-qec', 'cat > /dev/null', '/dev/null'];
  const child = spawnSync('script', argv, { input: 'probe\n', encoding: 'utf8' });
  return child.status === 0;
}

/** Why a passphrase test skips, or false when it runs. */
export const NO_PASSPHRASE: string | false = canTypePassphrase() ? false : 'this computer has neither age-plugin-batchpass nor a script that takes a passphrase from a pipe';

/** A stand-in for macOS 27's BSD `script`, which fails on a stdin that is a socket the way that one does: it calls
 * tcgetattr on its stdin, and only ENOTTY lets it go on, while a socket answers EOPNOTSUPP. Node hands a child its
 * `pipe` stdio as a socketpair, so this reproduces on Linux what a Mac with that `script` does (#334). Any other stdin
 * goes on to the real `script`. */
export function macosScript(dir: string): string {
  const real = spawnSync('sh', ['-c', 'command -v script'], { encoding: 'utf8' }).stdout.trim() || '/usr/bin/script';
  const file = path.join(dir, 'script');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    '# Stands in for macOS 27 script: tcgetattr on a socket stdin fails with EOPNOTSUPP, which it does not tolerate.',
    `printf '%s\\n' "$*" >> '${path.join(dir, 'script-asked')}'`,
    'if [ -S /dev/stdin ]; then echo "script: tcgetattr/ioctl: Operation not supported on socket" >&2; exit 1; fi',
    `exec '${real}' "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  return file;
}

/** A stand-in for age 1.3 or later with its age-plugin-batchpass beside it: `age -d -j batchpass FILE` reads the
 * passphrase from the descriptor that AGE_PASSPHRASE_FD names, as the plugin does, and prints `value` when it matches
 * `passphrase`. It records its arguments, and whether AGE_PASSPHRASE was set, so a test can tell that the passphrase
 * reached neither argv nor the environment. */
export function stubBatchpassAge(dir: string, value: string, passphrase: string): string {
  const plugin = path.join(dir, 'age-plugin-batchpass');
  fs.writeFileSync(plugin, '#!/bin/sh\n# Stands in for age-plugin-batchpass: the stand-in age reads the passphrase itself.\nexit 1\n', { mode: 0o755 });
  const file = path.join(dir, 'age');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    '# Stands in for age with age-plugin-batchpass: the passphrase comes from AGE_PASSPHRASE_FD, never from a terminal.',
    `printf '%s\\n' "$*" >> '${path.join(dir, 'age-asked')}'`,
    `[ -n "$AGE_PASSPHRASE" ] && printf 'AGE_PASSPHRASE was set\\n' >> '${path.join(dir, 'age-asked')}'`,
    'case "$*" in "-d -j batchpass "*) ;; *) echo "age: error: this stand-in only decrypts with -j batchpass" >&2; exit 1;; esac',
    '[ -n "$AGE_PASSPHRASE_FD" ] || { echo "age: error: either AGE_PASSPHRASE or AGE_PASSPHRASE_FD must be set" >&2; exit 1; }',
    'pass=$(cat <&"$AGE_PASSPHRASE_FD")',
    `[ "$pass" = '${passphrase}' ] || { echo "age: error: incorrect passphrase" >&2; exit 1; }`,
    `printf '%s' '${value}'`,
    '',
  ].join('\n'), { mode: 0o755 });
  return file;
}
