// `your-attention secret`: the secret sources of this computer, the folders and passphrases of the age source, and the
// secrets the person has granted to agents. The source commands change files in the home folder and a running `serve`
// reads them again when it starts; `list`, `forget` and `expire` talk to the inbox as the person.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ownerConfig, Client } from '../client.ts';
import { parseCommand, usageError } from '../cli-usage.ts';
import { terminal } from '../node/pin-prompt.ts';
import { decryptWithPassphrase, passphraseRefusal } from './age.ts';
import { ageDirs, isPassphraseFile } from './age-source.ts';
import {
  ensureIdentity, envelopePath, envelopeRecipients, folderPath, identityPath, isRecipient, migrateIdentity, readIdentity,
  readRecovery, recipientOf, recoveryPath, resealEnvelopes, shortRecipient, writeEnvelope, writeRecovery,
} from './identity.ts';
import type { GuardedIdentity, Migration } from './identity.ts';
import { moduleFile } from './node-source.ts';
import { BUILTINS, editableEntries, instanceName, loadSecretSources, originFolder, readSourceEntries, writeSourceEntries } from './registry.ts';
import type { SourceEntry } from './source.ts';

const COMMAND = 'secret';
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/i;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** A path as the person wrote it in their home folder, with ~ in front. */
const tilde = (p: string): string => (p === os.homedir() || p.startsWith(`${os.homedir()}${path.sep}`) ? `~${p.slice(os.homedir().length)}` : p);

/** An origin as the list shows it: a folder of this computer as a path, with ~ for the home folder. */
function shownOrigin(origin: string | undefined): string {
  if (!origin) return '';
  try { return tilde(originFolder(origin)); } catch { return origin; }
}

/** Rows in columns, two spaces apart, under an indent. */
function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? '').length)));
  return rows.map((r) => `  ${r.map((c, i) => c.padEnd(widths[i] ?? 0)).join('  ')}`.trimEnd()).join('\n');
}

async function listSources(home: string): Promise<void> {
  const instance = instanceName();
  const entries = readSourceEntries(home);
  const sources = loadSecretSources({ home, instance, log: () => {} });
  try {
    const listed = await sources.list();
    const rows = listed.map((s) => {
      const entry = entries.find((e) => e.name === s.name);
      const form = s.builtin ? 'built-in' : entry?.form ?? (entry ? 'node' : '');
      const where = s.builtin ? ageDirs(entry?.settings ?? {}).map(tilde).join(', ') : shownOrigin(entry?.origin);
      return [s.name, form, s.status, s.status === 'ready' ? where : s.reason ?? ''];
    });
    console.log(`Secret sources on ${instance}, from ${tilde(path.join(home, 'sources.jsonl'))}\n\n${table([['NAME', 'FORM', 'STATUS', 'FROM, OR WHY NOT'], ...rows])}`);
  } finally {
    sources.close();
  }
}

/** The status of one source right after a change, as one sentence. */
async function statusOf(home: string, name: string): Promise<string> {
  const sources = loadSecretSources({ home, instance: instanceName(), log: () => {} });
  try {
    const s = (await sources.list()).find((l) => l.name === name);
    if (!s) return '';
    return s.status === 'ready' ? `${name} is ready.` : `${name} is ${s.status}: ${s.reason ?? 'no reason given'}.`;
  } finally {
    sources.close();
  }
}

async function addSource(home: string, origin: string | undefined, values: { name?: string; form?: string; command?: string }): Promise<void> {
  if (!origin) usageError(COMMAND, 'source add needs the file:// address of a folder');
  if (/^(github:|https?:)/i.test(origin)) {
    fail(`Installing a source from GitHub or an https address comes in a later version. Clone or download it, then add its folder with a file:// address, such as ${new URL('file:///home/me/your-attention-secret-dev').href}.`);
  }
  let folder: string;
  try {
    folder = originFolder(origin);
  } catch {
    fail(`Give the source as a file:// address, such as ${pathToFileURL(path.resolve(origin)).href}.`);
  }
  if (!fs.existsSync(folder)) fail(`Nothing is at ${folder}.`);
  const form = values.form ?? (values.command ? 'stdio' : 'node');
  if (form !== 'node' && form !== 'stdio') usageError(COMMAND, `--form takes node or stdio, not ${form}`);
  if (form === 'stdio' && !values.command) usageError(COMMAND, 'a stdio source needs --command, the executable to start in its folder');
  if (form === 'node' && values.command) usageError(COMMAND, '--command goes with --form stdio');
  const name = values.name ?? path.basename(folder).replace(/^your-attention-secret-/, '');
  if (!NAME.test(name)) fail(`${name} is not a name a source can take: use letters, digits, - and _, up to 40 characters, with --name.`);
  if (BUILTINS.some((b) => b.name === name)) fail(`${name} is the name of a built-in source. Choose another with --name.`);
  const entries = editable(home);
  if (entries.some((e) => e.name === name)) fail(`A source is already named ${name}. Remove it first, or choose another name with --name.`);
  if (form === 'node') {
    try { moduleFile(folder); } catch (e) { fail(`The node source cannot load: ${(e as Error).message}.`); }
  }
  const entry: SourceEntry = { kind: 'secret', name, form, origin: new URL(origin).href, ...(form === 'stdio' ? { command: values.command!.trim().split(/\s+/) } : {}) };
  writeSourceEntries(home, [...entries, entry]);
  console.log(`Added the ${form} source ${name}. ${await statusOf(home, name)}`);
}

function removeSource(home: string, name: string | undefined): void {
  if (!name) usageError(COMMAND, 'source remove needs the name of a source');
  if (BUILTINS.some((b) => b.name === name)) fail(`${name} is built in, so it cannot be removed. It is off while it has no folder: remove its folders with \`your-attention secret age dir remove <dir>\`.`);
  const entries = editable(home);
  if (!entries.some((e) => e.name === name)) fail(`No source is named ${name}. \`your-attention secret source list\` lists them.`);
  writeSourceEntries(home, entries.filter((e) => e.name !== name));
  console.log(`Removed the source ${name}. Its folder is as it was.`);
}

/** The entries of sources.jsonl for a change, or a stop with the sentence that names a line that doesn't parse. */
function editable(home: string): SourceEntry[] {
  try { return editableEntries(home); } catch (e) { fail((e as Error).message); }
}

/** The age source's folders, from an entries file that a change may rewrite. */
const ageDirsToChange = (home: string): string[] => ageDirs(editable(home).find((e) => e.builtin && e.name === 'age')?.settings ?? {});

/** Change the age source's folders, keeping the rest of its entry. */
function setAgeDirs(home: string, change: (dirs: string[]) => string[]): void {
  const entries = editable(home);
  const current = entries.find((e) => e.builtin && e.name === 'age');
  const settings = { ...current?.settings, dirs: change(ageDirs(current?.settings ?? {})) };
  const entry: SourceEntry = { kind: 'secret', name: 'age', builtin: true, settings };
  writeSourceEntries(home, current ? entries.map((e) => (e === current ? entry : e)) : [entry, ...entries]);
}

/** The age files of a folder that were encrypted with a passphrase. */
function passphraseFiles(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort().filter((f) => f.endsWith('.age')).map((f) => path.join(dir, f)).filter((f) => {
      try { return isPassphraseFile(f); } catch { return false; }
    });
  } catch {
    return [];
  }
}

/** Stop with a sentence unless `folder` is a folder this user can open. A stat refused with EACCES or ENOTDIR is that too. */
function requireFolder(folder: string): void {
  let isFolder = false;
  try {
    isFolder = fs.statSync(folder).isDirectory();
    if (isFolder) fs.accessSync(folder, fs.constants.R_OK | fs.constants.X_OK);
  } catch {
    isFolder = false;
  }
  if (!isFolder) fail(`${folder} is not a folder this user can read.`);
}

async function addAgeDir(home: string, dir: string | undefined): Promise<void> {
  if (!dir) usageError(COMMAND, 'age dir add needs a folder');
  const folder = folderPath(dir);
  requireFolder(folder);
  // Before the identity: a file this command can't rewrite stops it with nothing made.
  editable(home);
  let identity: GuardedIdentity;
  try { identity = await ensureIdentity(home); } catch (e) { fail((e as Error).message); }
  setAgeDirs(home, (dirs) => (dirs.includes(folder) ? dirs : [...dirs, folder]));
  const recovery = readRecovery(home);
  const lines = [
    `The age source reads the *.age files of ${tilde(folder)}.`,
    `Its identity is ${tilde(identityPath(home))}: a Secure Enclave key that asks for a fingerprint each time it opens an envelope.`,
    recovery.length === 0
      ? `No recovery recipient is set, so an envelope written now would be lost with this computer. Make a key where it can stay offline with \`age-keygen -o recovery.txt\`, keep that file off this computer, and run \`your-attention secret age recovery add --from recovery.txt\`.`
      : `Each envelope is also encrypted to ${recovery.length} recovery recipient${recovery.length === 1 ? '' : 's'} in ${tilde(recoveryPath(home))}, so a lost computer is not a lost vault.`,
  ];
  if (passphraseFiles(folder).length > 0 && !fs.existsSync(envelopePath(home, folder))) {
    lines.push(`Some files there are encrypted with a passphrase. Give it once with \`your-attention secret age passphrase ${tilde(folder)}\`, which reads it on stdin.`);
  }
  console.log(lines.join('\n'));
}

function removeAgeDir(home: string, dir: string | undefined): void {
  if (!dir) usageError(COMMAND, 'age dir remove needs a folder');
  const folder = folderPath(dir);
  if (!ageDirsToChange(home).includes(folder)) fail(`The age source does not read ${folder}.`);
  setAgeDirs(home, (dirs) => dirs.filter((d) => d !== folder));
  fs.rmSync(envelopePath(home, folder), { force: true });
  console.log(`The age source no longer reads ${tilde(folder)}. Its files are as they were.`);
}

/** The passphrase, from a terminal without echo, or from a pipe without its last line break. Never from argv. */
async function readPassphrase(dir: string): Promise<string> {
  if (process.stdin.isTTY) {
    const t = terminal();
    try { return await t.askHidden(`Passphrase for ${tilde(dir)}: `); } finally { t.close(); }
  }
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function setPassphrase(home: string, dir: string | undefined): Promise<void> {
  if (!dir) usageError(COMMAND, 'age passphrase needs a folder');
  const folder = folderPath(dir);
  requireFolder(folder);
  const passphrase = await readPassphrase(folder);
  if (!passphrase) fail('No passphrase came on stdin, so nothing changed.');
  // Try it on one file first, so a typo never lands in the envelope.
  const [probe] = passphraseFiles(folder);
  if (probe) {
    const refusal = await passphraseRefusal().catch((e: Error) => e.message);
    if (refusal) fail(`${refusal} Nothing changed.`);
    try { await decryptWithPassphrase(probe, passphrase); } catch { fail(`That passphrase does not open ${tilde(probe)}, so nothing changed.`); }
  }
  try { await writeEnvelope(home, folder, passphrase); } catch (e) { fail((e as Error).message); }
  const reads = ageDirs(readSourceEntries(home).find((e) => e.builtin && e.name === 'age')?.settings ?? {}).includes(folder);
  const recovery = readRecovery(home);
  console.log(`Kept the passphrase of ${tilde(folder)} in ${tilde(envelopePath(home, folder))}, encrypted to the Secure Enclave key and to ${recovery.length} recovery recipient${recovery.length === 1 ? '' : 's'}.${reads ? '' : ` Add the folder with \`your-attention secret age dir add ${tilde(folder)}\` so the age source reads it.`}`);
}

/** Move a plaintext identity to a Secure Enclave key, in the one line that says what it moved. */
async function migrateAgeIdentity(home: string): Promise<void> {
  let moved: Migration;
  try { moved = await migrateIdentity(home, { folders: ageDirsToChange(home) }); } catch (e) { fail((e as Error).message); }
  const parts = [`${moved.rewritten} envelope${moved.rewritten === 1 ? '' : 's'}`];
  if (moved.files > 0) parts.push(`${moved.files} file${moved.files === 1 ? '' : 's'}`);
  console.log(`Moved the identity to a Secure Enclave key at ${tilde(moved.identity.file)}, which asks for a fingerprint, and rewrote ${parts.join(' and ')} to it and to ${moved.recovery} recovery recipient${moved.recovery === 1 ? '' : 's'}. The plaintext key is gone.`);
}

function listRecovery(home: string): void {
  const recipients = readRecovery(home);
  if (recipients.length === 0) {
    console.log(`No recovery recipient is set, so an envelope opens only with this computer's Secure Enclave key. Make a key where it can stay offline with \`age-keygen -o recovery.txt\`, keep that file off this computer, and run \`your-attention secret age recovery add --from recovery.txt\`.`);
    return;
  }
  console.log(`Recovery recipients, which every envelope is encrypted to as well, from ${tilde(recoveryPath(home))}:\n\n${recipients.map((r) => `  ${r}`).join('\n')}`);
}

/** The identity a rewrite of the envelopes reads with, or undefined while the identity is not yet a Secure Enclave key. */
function guardedNow(home: string): GuardedIdentity | undefined {
  try { return readIdentity(identityPath(home)); } catch { return undefined; }
}

async function addRecovery(home: string, values: { recipient?: string; from?: string }): Promise<void> {
  let recipient = values.recipient;
  if (values.from) {
    if (recipient) usageError(COMMAND, 'age recovery add takes a recipient or --from an identity file, not both');
    try { recipient = await recipientOf(values.from); } catch (e) { fail((e as Error).message); }
  }
  if (!recipient) usageError(COMMAND, 'age recovery add needs a recipient (age1…), or --from an identity file');
  if (!isRecipient(recipient)) fail(`${recipient} is not an age recipient: one starts with age1, such as age1tag1q….`);
  const identity = guardedNow(home);
  if (identity && recipient === identity.recipient) {
    fail(`${shortRecipient(recipient)} is this computer's own Secure Enclave key, so it recovers nothing this computer cannot open itself. Give a key that stays off this computer.`);
  }
  const previous = readRecovery(home);
  const next = [...new Set([...previous, recipient])];
  const listed = previous.includes(recipient);
  const said = listed ? `${shortRecipient(recipient)} was already a recovery recipient` : `Added the recovery recipient ${shortRecipient(recipient)}`;
  if (!identity) {
    // No Secure Enclave key yet, so no envelope can be rewritten: a migration reads the old key and does that.
    writeRecovery(home, next);
    console.log(`${said}. ${fs.existsSync(identityPath(home)) ? 'The envelopes are rewritten by `your-attention secret age migrate`, which moves the plaintext identity to a Secure Enclave key.' : 'Every envelope this computer writes is encrypted to it as well.'}`);
    return;
  }
  // The envelopes move first and the list second, so a tap that never comes leaves both as they were.
  let rewritten: number;
  try { rewritten = await resealEnvelopes(home, [...new Set([identity.recipient, ...next])], { readWith: identity.file }); }
  catch (e) {
    fail(`Nothing changed: the envelopes were not rewritten (${(e as Error).message}), so ${shortRecipient(recipient)} ${listed ? 'is still a recovery recipient' : 'is not a recovery recipient'}.`);
  }
  writeRecovery(home, next);
  console.log(rewritten === 0
    ? `${said}. There was no envelope to rewrite yet.`
    : `${said}, and rewrote ${rewritten} envelope${rewritten === 1 ? '' : 's'} to it. Each rewrite opened an envelope with the Secure Enclave key, so each asked for a fingerprint.`);
}

async function removeRecovery(home: string, recipient: string | undefined): Promise<void> {
  if (!recipient) usageError(COMMAND, 'age recovery remove needs a recipient');
  const previous = readRecovery(home);
  if (!previous.includes(recipient)) fail(`${recipient} is not a recovery recipient. \`your-attention secret age recovery list\` lists them.`);
  const next = previous.filter((r) => r !== recipient);
  const identity = guardedNow(home);
  let rewritten = 0;
  if (identity) {
    // The envelopes move first and the list second, so a tap that never comes leaves both as they were.
    try { rewritten = await resealEnvelopes(home, [...new Set([identity.recipient, ...next])], { readWith: identity.file }); }
    catch (e) { fail(`Nothing changed: the envelopes were not rewritten (${(e as Error).message}), so ${shortRecipient(recipient)} is still a recovery recipient.`); }
  }
  writeRecovery(home, next);
  if (!identity) {
    console.log(`Removed the recovery recipient ${shortRecipient(recipient)} from the list. The envelopes still open with it, and rewriting them takes \`your-attention secret age migrate\` with at least one recovery recipient in the list.`);
    return;
  }
  console.log(`Removed the recovery recipient ${shortRecipient(recipient)}, and rewrote ${rewritten} envelope${rewritten === 1 ? '' : 's'} without it.${next.length === 0 ? ` The envelopes now open only with this computer's Secure Enclave key: a lost computer loses them.` : ''}`);
}

/** The inbox this machine paired with as owner, or a stop that says how to pair. */
function owner(): Client {
  const config = ownerConfig();
  if (!config) fail('No inbox runs on this machine and none is paired as owner. Pair it with `your-attention pair <url> --role owner`, or start an inbox with `your-attention start`.');
  return new Client(config);
}

/** A time as a command writes it: ISO 8601, or a span such as 30m, 12h or 7d from now. */
function parseWhen(text: string): number {
  const span = /^(\d+)([mhd])$/.exec(text);
  if (span) return Date.now() + Number(span[1]) * (span[2] === 'm' ? 60_000 : span[2] === 'h' ? 3_600_000 : 86_400_000);
  const at = Date.parse(text);
  if (Number.isFinite(at)) return at;
  fail(`${text} is not a time: write 2026-12-01T09:00:00Z, or a span such as 30m, 12h or 7d`);
}

/** A time as the list shows it: the minute, in UTC. */
const at = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + 'Z';

async function listSecrets(agent: string | undefined): Promise<void> {
  const { secrets } = await owner().secrets(agent);
  if (!secrets.length) {
    console.log(agent ? `${agent} holds no secret.` : 'No agent holds a secret.');
    return;
  }
  const rows = secrets.map((s) => [s.id, s.name, s.agent, at(s.receivedAt), s.state === 'live' ? `until ${at(s.expiresAt)}` : `${s.state} ${s.endedAt === undefined ? '' : at(s.endedAt)}`]);
  console.log(table([['ID', 'NAME', 'AGENT', 'RECEIVED', 'STATE'], ...rows]));
  const live = secrets.filter((s) => s.state === 'live').length;
  console.log(`\n${live} live, ${secrets.length - live} ended. \`your-attention secret forget <id>\` ends one now.`);
}

async function forgetSecret(id: string | undefined): Promise<void> {
  if (!id) usageError(COMMAND, 'forget needs the id of a secret');
  const { secret } = await owner().forgetSecret(id);
  console.log(`Forgot ${secret.name} (${secret.id}). ${secret.state === 'forgotten' ? 'The agent was told it ended, and the value is gone from the inbox.' : `It had already ended: ${secret.state}.`}`);
}

async function expireSecret(id: string | undefined, when: string | undefined): Promise<void> {
  if (!id || !when) usageError(COMMAND, 'expire needs the id of a secret and a time');
  const { secret } = await owner().expireSecret(id, parseWhen(when));
  console.log(`${secret.name} (${secret.id}) now ends at ${at(secret.expiresAt)}.`);
}

export async function secretCommand(args: string[], home: string): Promise<void> {
  const { values, positionals } = parseCommand(COMMAND, {
    args,
    allowPositionals: true,
    options: { name: { type: 'string' }, form: { type: 'string' }, command: { type: 'string' }, agent: { type: 'string' }, from: { type: 'string' } },
  });
  const [group, action, ...more] = positionals;
  const extra = (allowed: number): void => {
    if (more.length > allowed) usageError(COMMAND, `unexpected argument ${more[allowed]}`);
  };
  if (group === 'source') {
    if (action === 'list' || action === undefined) { extra(0); return listSources(home); }
    if (action === 'add') { extra(1); return addSource(home, more[0], values); }
    if (action === 'remove') { extra(1); return removeSource(home, more[0]); }
    usageError(COMMAND, `unknown subcommand source ${action}`);
  }
  // `action` holds the id for forget and expire, so only the arguments after it count against `extra`.
  if (group === 'list') {
    if (action !== undefined) usageError(COMMAND, 'list takes no argument; --agent names the agent');
    return listSecrets(values.agent);
  }
  if (group === 'forget') { extra(0); return forgetSecret(action); }
  if (group === 'expire') { extra(1); return expireSecret(action, more[0]); }
  if (group === 'age') {
    if (action === 'dir' && more[0] === 'add') { extra(2); return addAgeDir(home, more[1]); }
    if (action === 'dir' && more[0] === 'remove') { extra(2); return removeAgeDir(home, more[1]); }
    if (action === 'passphrase') {
      if (more.length > 1) usageError(COMMAND, 'age passphrase reads the passphrase on stdin, never as an argument');
      return setPassphrase(home, more[0]);
    }
    if (action === 'migrate') { extra(0); return migrateAgeIdentity(home); }
    if (action === 'recovery') {
      if (more[0] === 'list' || more[0] === undefined) { extra(1); return listRecovery(home); }
      if (more[0] === 'add') { extra(2); return addRecovery(home, { recipient: more[1], from: values.from }); }
      if (more[0] === 'remove') { extra(2); return removeRecovery(home, more[1]); }
      usageError(COMMAND, `unknown subcommand age recovery ${more[0]}`);
    }
    usageError(COMMAND, `unknown subcommand age ${[action, ...more].filter(Boolean).join(' ')}`);
  }
  usageError(COMMAND, group ? `unknown subcommand ${group}` : 'give list, forget, expire, source or age');
}
