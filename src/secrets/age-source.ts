// The built-in age source. It reads the *.age files of the folders in its `dirs` setting, and opens each one with the
// instance's identity, or with the passphrase that the folder's envelope keeps encrypted to that identity. So a
// release asks for nothing but a fingerprint, and the folder's files stay as they are. SPEC.md#the-age-source holds
// the contract.
import fs from 'node:fs';
import path from 'node:path';
import { sealValue } from '../core/sealed.ts';
import type { SecretQuery, SourceCandidate } from '../core/secret-sources.ts';
import { decryptWithIdentity, decryptWithPassphrase, passphraseRefusal, run } from './age.ts';
import { TAP_TIMEOUT_MS, envelopePath, folderPath, identityPath, readIdentity } from './identity.ts';
import type { Detected, SecretSource } from './source.ts';

export interface AgeSourceOptions {
  home: string;
  settings: Record<string, unknown>;
  /** The `age` binary, `age` on the PATH by default. */
  age?: string;
  /** The Secure Enclave plugin, `age-plugin-se` on the PATH by default. */
  plugin?: string;
  /** How long a decryption may wait for the tap, 30 seconds by default. */
  tapTimeoutMs?: number;
  /** The environment age runs in, this process's by default. Its PATH is where age finds age-plugin-batchpass. */
  env?: NodeJS.ProcessEnv;
}

/** The folders of the settings, in order. */
export function ageDirs(settings: Record<string, unknown>): string[] {
  const dirs = settings['dirs'];
  return Array.isArray(dirs) ? dirs.filter((d): d is string => typeof d === 'string' && d !== '').map(folderPath) : [];
}

/** Whether an age file was encrypted with a passphrase, read from its header, in the binary or the armored form. */
export function isPassphraseFile(file: string): boolean {
  const fd = fs.openSync(file, 'r');
  let head: string;
  try {
    const buf = Buffer.alloc(4096);
    head = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, 0)).toString('latin1');
  } finally {
    fs.closeSync(fd);
  }
  const armor = /^-----BEGIN AGE ENCRYPTED FILE-----\r?\n([\s\S]*)/.exec(head);
  if (armor) head = Buffer.from((armor[1] ?? '').split(/-----END/)[0]!.replace(/\s+/g, ''), 'base64').toString('latin1');
  const header = head.split('\n---')[0] ?? '';
  return /\n-> scrypt /.test(header);
}

/** A name as a query and a file both write it, so DATABASE_URL finds database-url.age. */
const normal = (name: string): string => name.toLowerCase().replace(/[-.\s]/g, '_');

/** Whether the real path `file` is below the real path `folder`. A relative path compares the two, since a prefix test
 * would look for `//` under the root folder. */
export function isInside(folder: string, file: string): boolean {
  const rel = path.relative(folder, file);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Where `file` really is, when that is a regular file inside the real path of `dir`; `leaves` when a symlink takes it
 * outside the folder; undefined when there is no such file. */
function realInside(dir: string, file: string): string | 'leaves' | undefined {
  let real: string;
  let realDir: string;
  try { real = fs.realpathSync(file); realDir = fs.realpathSync(dir); } catch { return undefined; }
  if (!isInside(realDir, real)) return 'leaves';
  return fs.statSync(real, { throwIfNoEntry: false })?.isFile() ? real : undefined;
}

/** The file a candidate's id names, when it is an *.age file directly inside one of the folders, and nowhere else. `real`
 * is the path to open: a symlink is followed once, here, so the file the check passed is the file age reads. */
function findFile(dirs: string[], id: string): { dir: string; real: string } | undefined {
  if (!path.isAbsolute(id)) return undefined;
  const file = path.resolve(id);
  const dir = path.dirname(file);
  const name = path.basename(file);
  if (file !== id || !dirs.includes(dir) || !name.endsWith('.age') || name.startsWith('.')) return undefined;
  const real = realInside(dir, file);
  if (real === 'leaves') throw new Error(`The age source refuses ${id}: it is a link that leaves ${dir}.`);
  return real ? { dir, real } : undefined;
}

export function ageSource(options: AgeSourceOptions): SecretSource {
  const { home } = options;
  const age = options.age ?? 'age';
  const dirs = ageDirs(options.settings);
  const identity = identityPath(home);
  const tapTimeoutMs = options.tapTimeoutMs ?? TAP_TIMEOUT_MS;
  const env = options.env ?? process.env;

  return {
    async detect(): Promise<Detected> {
      // run rejects with "age is not installed, or not on the PATH" when there is no such command.
      try { await run(age, ['--version'], { env }); } catch (e) { return { status: 'off', reason: (e as Error).message }; }
      if (!fs.existsSync(identity)) return { status: 'off', reason: `no identity file at ${identity}; run \`your-attention secret age dir add <dir>\` to make one` };
      // A plaintext key, or one the Secure Enclave releases without a fingerprint, is refused here, with its sentence.
      try { readIdentity(identity); } catch (e) { return { status: 'off', reason: (e as Error).message }; }
      // The key is nothing without the plugin that drives the hardware, which is what asks for the fingerprint.
      try { await run(options.plugin ?? 'age-plugin-se', ['--help'], { env }); }
      catch { return { status: 'off', reason: 'age-plugin-se is not installed, or not on the PATH, so nothing can ask the Secure Enclave for the fingerprint that opens this identity' }; }
      if (dirs.length === 0) return { status: 'off', reason: 'no folder of age files is set; add one with `your-attention secret age dir add <dir>`' };
      if (!dirs.some((d) => fs.existsSync(d))) return { status: 'off', reason: `none of its folders exists: ${dirs.join(', ')}` };
      // A folder with a kept passphrase has files that open only through age-plugin-batchpass, so the list says so before
      // a card is answered. A vault encrypted to a recipient alone needs no plugin, and a passphrase file in a folder
      // without an envelope refuses at release with the same sentence.
      if (dirs.some((d) => fs.existsSync(envelopePath(home, d)))) {
        const refusal = await passphraseRefusal({ age, env });
        if (refusal) return { status: 'off', reason: refusal };
      }
      return { status: 'ready' };
    },

    async lookup(query: SecretQuery): Promise<SourceCandidate[]> {
      // An age file says nothing of a type or a host, so only a name finds one.
      if (!query.name || query.host || (query.type && query.type !== 'file')) return [];
      const wanted = normal(query.name);
      const found: SourceCandidate[] = [];
      // Each file is its own candidate, so two folders that hold openai.age give two, each named by its path.
      for (const dir of new Set(dirs)) {
        let names: string[];
        try { names = fs.readdirSync(dir).sort(); } catch { continue; }
        for (const f of names) {
          if (!f.endsWith('.age') || f.startsWith('.')) continue;
          const label = f.slice(0, -'.age'.length);
          if (normal(label) !== wanted) continue;
          const file = path.join(dir, f);
          // A link that leaves the folder is not one of its files, so it is not a candidate either.
          const real = realInside(dir, file);
          if (!real || real === 'leaves') continue;
          found.push({ id: file, label, type: 'file', store: dir, changedAt: Math.round(fs.statSync(real).mtimeMs) });
        }
      }
      return found;
    },

    async release(id, publicKey) {
      // The identity is read before age is asked to use it, so a plaintext key never reaches a decryption. A Secure
      // Enclave key makes age-plugin-se ask for the person's fingerprint, once per envelope.
      readIdentity(identity);
      const hit = findFile(dirs, id);
      if (!hit) throw new Error(`The age source has no age file at ${id} in its folders.`);
      let value: string;
      if (isPassphraseFile(hit.real)) {
        const envelope = envelopePath(home, hit.dir);
        if (!fs.existsSync(envelope)) throw new Error(`The age source has no passphrase for ${hit.dir}. Give it one with \`your-attention secret age passphrase ${hit.dir}\`.`);
        const passphrase = await decryptWithIdentity(envelope, identity, { age, env, timeoutMs: tapTimeoutMs });
        value = await decryptWithPassphrase(hit.real, passphrase, { age, env });
      } else {
        value = await decryptWithIdentity(hit.real, identity, { age, env, timeoutMs: tapTimeoutMs });
      }
      // A file written by `echo` ends with a newline, which no variable means to hold.
      return sealValue(publicKey, value.replace(/\r?\n$/, ''));
    },
  };
}
