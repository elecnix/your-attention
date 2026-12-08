// The folder of this user's secrets sockets, in plain JavaScript so the plugin runner can check it before it starts the
// CLI. src/integrations/claude/secret-socket.ts computes the same folder, and a unit test keeps the two in step.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** macOS refuses a socket path past 104 bytes, so 103 is the most a socket path may take. */
const MAX_SOCKET = 103;
/** The longest name a socket in the folder takes: 16 hex digits of the session's hash, the extension, and the staging
 * name a binding renames onto it, with the 7 digits of the longest pid. */
const LONGEST_NAME = `${'0'.repeat(16)}.sock.${'0'.repeat(7)}.new`;

/** The folder of this user's sockets. The folders other users cannot write come first, `$XDG_RUNTIME_DIR` and then the
 * temp folder; the cache folder under the home follows when other users cannot write the home; `/tmp` and the folders
 * other users can write come last, the cache folder among them when the home is one of those. A folder other users can
 * write comes after the cache folder, because another local user can create the fixed name there first. */
export function secretsDir(env = process.env) {
  const name = `your-attention-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`;
  const real = (dir) => { try { return fs.realpathSync(dir); } catch { return dir; } };
  // A folder that another local user can write, by its group or by anyone, is theirs to take a fixed name in first. A
  // folder whose permissions cannot be read counts as shared.
  const shared = (dir) => { try { return (fs.statSync(dir).mode & 0o022) !== 0; } catch { return true; } };
  const fits = (dir) => Buffer.byteLength(path.join(dir, LONGEST_NAME)) <= MAX_SOCKET;
  // The nearest folder above the candidate that exists must be one this user can write.
  const makes = (dir) => {
    let at = dir;
    for (;;) {
      try {
        if (!fs.statSync(at).isDirectory()) return false;
        fs.accessSync(at, fs.constants.W_OK);
        return true;
      } catch (e) {
        if (e.code !== 'ENOENT') return false;
        const up = path.dirname(at);
        if (up === at) return false;
        at = up;
      }
    }
  };
  const runtime = env.XDG_RUNTIME_DIR;
  const home = env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  const cacheHome = env.XDG_CACHE_HOME;
  const cache = cacheHome && path.isAbsolute(cacheHome) ? cacheHome : path.join(home, '.cache');
  const temp = real(env.TMPDIR || env.TEMP || env.TMP || os.tmpdir());
  const bases = [runtime && path.isAbsolute(runtime) ? runtime : undefined, temp].filter(Boolean);
  const privateBases = bases.filter((dir) => !shared(dir)).map((dir) => path.join(dir, name));
  const sharedBases = bases.filter(shared).map((dir) => path.join(dir, name));
  const cacheWithPrivate = !shared(home);
  const candidates = [
    ...privateBases,
    ...(cacheWithPrivate ? [path.join(cache, name)] : []),
    path.join(real('/tmp'), name),
    ...(cacheWithPrivate ? [] : [path.join(cache, name)]),
    ...sharedBases,
  ];
  for (const dir of new Set(candidates)) if (fits(dir) && makes(dir)) return dir;
  return path.join(temp, name);
}

/** The folder of the sockets of a channel before 0.2.5, which a session started before an upgrade still listens in:
 * `$XDG_RUNTIME_DIR`, or the temp folder. src/integrations/claude/secret-socket.ts names the same folder. */
export function legacySecretsDir(env = process.env) {
  const runtime = env.XDG_RUNTIME_DIR;
  return path.join(runtime ? runtime : env.TMPDIR || env.TEMP || env.TMP || os.tmpdir(), `your-attention-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`);
}
