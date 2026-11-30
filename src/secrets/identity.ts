// The local age identity: a Secure Enclave key that only a fingerprint releases, the offline recovery recipients kept
// beside it, and the envelopes that hold each folder's passphrase. An identity that opens without a fingerprint is
// refused, because any process of this account could read it and every secret it opens. SPEC.md#the-age-source holds
// the contract.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePrivate } from '../node/home.ts';
import { decryptWithIdentity, firstLine, run } from './age.ts';

/** The access control every identity this program makes asks for: the Secure Enclave wants a fingerprint, and a Mac
 * without a sensor asks for the login password instead. A key made with any weaker control is refused. */
export const ACCESS_CONTROL = 'any-biometry-or-passcode';

/** How long a decryption may wait for the tap. It matches the 30 seconds the inbox gives one source call, so the sheet
 * closes when the answer that asked for it gives up. */
export const TAP_TIMEOUT_MS = 30_000;

/** The identity of the local age source, and the recovery recipients that open its envelopes once this Mac is gone. */
export const identityPath = (home: string): string => path.join(home, 'age', 'identity.txt');
export const recoveryPath = (home: string): string => path.join(home, 'age', 'recovery.txt');
export const envelopesDir = (home: string): string => path.join(home, 'age', 'envelopes');

/** A folder as the settings name it, with `~/` read as the home folder. */
export function folderPath(dir: string): string {
  return path.resolve(dir === '~' ? os.homedir() : dir.startsWith('~/') ? path.join(os.homedir(), dir.slice(2)) : dir);
}

/** Where the passphrase of a folder is kept, encrypted to the identity and to each recovery recipient: one file per
 * folder, named by its path. */
export function envelopePath(home: string, dir: string): string {
  return path.join(envelopesDir(home), `${createHash('sha256').update(folderPath(dir)).digest('hex')}.age`);
}

export interface IdentityOptions {
  /** The Secure Enclave plugin, `age-plugin-se` on the PATH by default. */
  plugin?: string;
  /** The `age` binary, `age` on the PATH by default. */
  age?: string;
  /** The `age-keygen` binary, which reads the recipient out of a recovery identity file. */
  ageKeygen?: string;
}

/** An identity that lives in one file and whose key the hardware refuses to use until the person approves. */
export interface GuardedIdentity {
  file: string;
  /** The public half of the key, which encryption addresses. */
  recipient: string;
  /** How the Secure Enclave guards the key, as the plugin wrote it: `any biometry or passcode`. */
  accessControl: string;
}

/**
 * The key an identity file holds, when the hardware asks for a fingerprint before it uses it. Every other shape is
 * refused with the sentence that says what it is and how to replace it, since a key this account can use silently is
 * the hole the identity exists to close.
 */
export function readIdentity(file: string): GuardedIdentity {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new Error(`No age identity is at ${file}; \`your-attention secret age dir add <dir>\` makes one.`);
  }
  const keys = text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
  const control = /^# access control:[ \t]*(.*)$/m.exec(text)?.[1]?.trim() ?? '';
  const recipient = /^# public key:[ \t]*(.*)$/m.exec(text)?.[1]?.trim() ?? '';
  // A file can hold more than one identity, and age uses every one of them, so a plaintext line anywhere is a key age
  // would use without asking. For the same reason the file may hold one key and no more: the access control beside it
  // describes that key, and nothing here can read the control of a second one.
  if (/^AGE-SECRET-KEY-/m.test(text)) {
    throw new Error(`The age identity ${file} is a plaintext key, so any process of this account reads it and every secret it opens. Move it to a Secure Enclave key with \`your-attention secret age migrate\`.`);
  }
  if (keys.length > 1) {
    throw new Error(`The age identity ${file} holds ${keys.length} identities, and age uses each of them, so nothing here can tell how the hardware guards the others. Keep one Secure Enclave key in the file, made with \`age-plugin-se keygen --access-control=${ACCESS_CONTROL} --recipient-type=tag -o ${file}\`.`);
  }
  const key = keys[0];
  if (key?.startsWith('AGE-PLUGIN-SE-1')) {
    if (!control.toLowerCase().includes('biometry')) {
      throw new Error(`The age identity ${file} asks for ${control || 'no access control'}, so the Secure Enclave releases it without a fingerprint. Make one with \`age-plugin-se keygen --access-control=${ACCESS_CONTROL} --recipient-type=tag -o ${file}\`.`);
    }
    if (!recipient.toLowerCase().startsWith('age1')) {
      throw new Error(`The age identity ${file} names no recipient in a \`# public key:\` line, so it is not a key age-plugin-se made. Make one with \`age-plugin-se keygen --access-control=${ACCESS_CONTROL} --recipient-type=tag -o ${file}\`.`);
    }
    return { file, recipient, accessControl: control };
  }
  throw new Error(`The age identity ${file} is not a Secure Enclave key, so no fingerprint stands between this account and its secrets. Make one with \`age-plugin-se keygen --access-control=${ACCESS_CONTROL} --recipient-type=tag -o ${file}\`, or move a plaintext one with \`your-attention secret age migrate\`.`);
}

/**
 * Make a key beside the identity, so a keygen that fails leaves nothing at the identity's path, and answer it only when
 * the hardware guards it. A key an interrupted migration left behind is adopted, not made again.
 */
async function makeIdentity(home: string, options: IdentityOptions): Promise<GuardedIdentity> {
  const file = identityPath(home);
  const next = `${file}.next`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.existsSync(next)) return readIdentity(next);
  const plugin = options.plugin ?? 'age-plugin-se';
  let made: { code: number; stdout: string; stderr: string };
  try {
    made = await run(plugin, ['keygen', '-o', next, `--access-control=${ACCESS_CONTROL}`, '--recipient-type=tag']);
  } catch {
    throw new Error(`${plugin} is not installed, or not on the PATH, and the local age source needs a key the Secure Enclave guards. Install it with \`brew install age-plugin-se\`.`);
  }
  if (made.code !== 0) {
    fs.rmSync(next, { force: true });
    throw new Error(`${plugin} could not make a key, so this computer may have no Secure Enclave: ${firstLine(made.stderr) || `exit ${made.code}`}`);
  }
  fs.chmodSync(next, 0o600);
  try {
    return readIdentity(next);
  } catch (e) {
    fs.rmSync(next, { force: true });
    throw e;
  }
}

/**
 * The identity of the local age source, made with age-plugin-se the first time. It refuses a plaintext key rather than
 * reuse or overwrite it, and it leaves the key an interrupted migration wrote beside the identity alone: only a
 * migration knows whether the envelopes were rewritten to it.
 */
export async function ensureIdentity(home: string, options: IdentityOptions = {}): Promise<GuardedIdentity> {
  const file = identityPath(home);
  const next = `${file}.next`;
  if (fs.existsSync(file)) return readIdentity(file);
  const made = await makeIdentity(home, options);
  if (made.file === next) {
    fs.chmodSync(next, 0o600);
    fs.renameSync(next, file);
  }
  return { ...made, file };
}

/** The recovery recipients, in the order recovery.txt lists them. A file that is absent lists none. */
export function readRecovery(home: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(recoveryPath(home), 'utf8');
  } catch {
    return [];
  }
  return text.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
}

/** Replace recovery.txt. Each line is a public key, so reading this file reveals nothing without the key itself, which
 * stays off this computer. */
export function writeRecovery(home: string, recipients: string[]): void {
  writePrivate(recoveryPath(home), [
    '# The offline recovery recipients of the local age source. Every envelope is encrypted to each of them as well, so',
    '# a lost computer is not a lost vault. Keep the key itself on paper or a token, never on this computer.',
    ...[...new Set(recipients)],
    '',
  ].join('\n'));
}

/** A recipient as the commands show it: the type prefix and the first few characters, never the whole line. */
export const shortRecipient = (recipient: string): string => `${recipient.slice(0, 12)}…`;

/** The recipient of an age identity file, read with age-keygen so the key itself never leaves its file. */
export async function recipientOf(identityFile: string, ageKeygen = 'age-keygen'): Promise<string> {
  const shown = await run(ageKeygen, ['-y', identityFile]);
  if (shown.code !== 0) throw new Error(`age-keygen could not read a recipient from ${identityFile}: ${firstLine(shown.stderr) || `exit ${shown.code}`}`);
  return shown.stdout.trim();
}

/** Whether `text` is an age recipient, which age refuses anything else for. A plugin recipient carries a second `1`,
 * as `age1tag1…` does, so the bech32 alphabet here keeps the digit that separates the plugin's name. */
export function isRecipient(text: string): boolean {
  return /^age1[0-9ac-hj-np-z]+$/.test(text);
}

/** Every recipient an envelope is addressed to: the Secure Enclave key's, then the recovery ones. */
export function envelopeRecipients(home: string): string[] {
  const identity = readIdentity(identityPath(home));
  return [...new Set([identity.recipient, ...readRecovery(home)])];
}

/** Encrypt `passphrase` into `file` for each recipient, writing a file the caller renames once every one is written. */
async function seal(file: string, recipients: string[], passphrase: string, age = 'age'): Promise<void> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const made = await run(age, [...recipients.flatMap((r) => ['-r', r]), '-o', tmp], { input: passphrase });
  if (made.code !== 0) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`age could not write the envelope ${file}: ${firstLine(made.stderr) || `exit ${made.code}`}`);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/**
 * Keep a folder's passphrase in its envelope, encrypted to the Secure Enclave key and to each recovery recipient. The
 * passphrase never reaches argv or a file, and a vault that no offline key opens is refused rather than written.
 */
export async function writeEnvelope(home: string, dir: string, passphrase: string, options: IdentityOptions = {}): Promise<string> {
  const identity = await ensureIdentity(home, options);
  const recovery = readRecovery(home);
  if (recovery.length === 0) {
    throw new Error(`No recovery recipient is set, so an envelope written now would be lost with this computer. Make a key where it can stay offline with \`age-keygen -o recovery.txt\`, keep that file off this computer, and run \`your-attention secret age recovery add --from recovery.txt\`.`);
  }
  const file = envelopePath(home, dir);
  await seal(file, [...new Set([identity.recipient, ...recovery])], passphrase, options.age);
  return file;
}

/** Whether an age file already carries a stanza for a Secure Enclave tag recipient, which is the shape this program
 * writes. An envelope in that shape was rewritten by a migration that stopped before it finished. */
function hasTagStanza(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(4096);
    return /^-> p256tag /m.test(buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('latin1'));
  } finally {
    fs.closeSync(fd);
  }
}

export interface ResealOptions extends IdentityOptions {
  /** The identity that opens the envelopes as they are: a guarded one, or the plaintext key a migration is replacing. */
  readWith: string;
  /** Leave an envelope that a stopped migration already rewrote, since the key that is being replaced cannot open it. */
  skipSealed?: boolean;
  /** How long each decryption may wait for the tap. */
  tapTimeoutMs?: number;
}

/**
 * Rewrite every envelope so that each of `recipients` opens it, and move them all in once every one is written. Each
 * envelope is opened with `readWith`, so with a Secure Enclave key this asks for one tap per envelope.
 */
export async function resealEnvelopes(home: string, recipients: string[], options: ResealOptions): Promise<number> {
  let names: string[];
  try {
    names = fs.readdirSync(envelopesDir(home)).filter((f) => f.endsWith('.age')).sort();
  } catch (e) {
    // A folder that does not exist yet holds no envelope. Any other failure hides envelopes, and a migration that
    // missed them would strand them.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw new Error(`The age source cannot list ${envelopesDir(home)}: ${(e as Error).message}`);
  }
  const written: [next: string, file: string][] = [];
  try {
    for (const name of names) {
      const file = path.join(envelopesDir(home), name);
      if (options.skipSealed && hasTagStanza(file)) continue;
      const passphrase = await decryptWithIdentity(file, options.readWith, { age: options.age, timeoutMs: options.tapTimeoutMs ?? TAP_TIMEOUT_MS });
      const next = `${file}.next`;
      await seal(next, recipients, passphrase, options.age);
      written.push([next, file]);
    }
  } catch (e) {
    // Nothing has moved yet, so the envelopes still open with the key they had.
    for (const [next] of written) fs.rmSync(next, { force: true });
    throw e;
  }
  for (const [next, file] of written) fs.renameSync(next, file);
  return written.length;
}

export interface Migration {
  identity: GuardedIdentity;
  /** How many envelopes the move rewrote. */
  rewritten: number;
  /** How many folder files the move rewrote in place, because the old identity opened them. */
  files: number;
  /** How many recovery recipients the envelopes were written for. */
  recovery: number;
}

export interface MigrationOptions extends IdentityOptions {
  /** The folders the age source reads, whose files the old identity may hold directly rather than in an envelope. */
  folders?: string[];
}

/**
 * Encrypt each `*.age` file in `folders` to `recipients`, when `readWith` opens it, and leave the rest alone. A file
 * another key wrote stays as it was, and so does a passphrase file, whose passphrase lives in its folder's envelope.
 */
async function rekeyFiles(folders: string[], recipients: string[], readWith: string, age?: string): Promise<number> {
  let count = 0;
  for (const dir of new Set(folders)) {
    let names: string[];
    try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.age') && !f.startsWith('.')).sort(); } catch { continue; }
    for (const name of names) {
      const file = path.join(dir, name);
      if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
      let value: string;
      try { value = await decryptWithIdentity(file, readWith, { age }); } catch { continue; }
      await seal(file, recipients, value, age);
      count += 1;
    }
  }
  return count;
}

/**
 * Move the identity to a Secure Enclave key: make the key, rewrite every envelope to it and to the recovery recipients,
 * and put the key in place last, so the plaintext key opens every envelope until the hardware can. Nothing moves unless
 * every envelope was rewritten.
 */
export async function migrateIdentity(home: string, options: MigrationOptions = {}): Promise<Migration> {
  const file = identityPath(home);
  if (!fs.existsSync(file)) throw new Error(`There is no age identity at ${file} to move.`);
  let guarded: GuardedIdentity | undefined;
  try {
    guarded = readIdentity(file);
  } catch {
    guarded = undefined;
  }
  if (guarded) {
    throw new Error(`The age identity ${file} is already a Secure Enclave key, so there is nothing to move. \`your-attention secret age recovery add\` rewrites the envelopes to another recovery recipient.`);
  }
  const recovery = readRecovery(home);
  if (recovery.length === 0) {
    throw new Error(`No recovery recipient is set, and an envelope rewritten now would be lost with this computer. Make a key where it can stay offline (\`age-keygen -o recovery.txt\`), then run \`your-attention secret age recovery add --from recovery.txt\`, and run this again.`);
  }
  const made = await makeIdentity(home, options);
  const recipients = [...new Set([made.recipient, ...recovery])];
  // The envelopes and the files the old key holds come first, and the key itself moves in last, so a run that stops
  // early leaves the old key able to open everything it has not rewritten.
  const rewritten = await resealEnvelopes(home, recipients, { readWith: file, skipSealed: true, age: options.age });
  const files = await rekeyFiles(options.folders ?? [], recipients, file, options.age);
  fs.chmodSync(made.file, 0o600);
  fs.renameSync(made.file, file);
  return { identity: { ...made, file }, rewritten, files, recovery: recovery.length };
}
