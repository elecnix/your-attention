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

/** The folder of this user's sockets, the first candidate whose sockets fit a socket path: `$XDG_RUNTIME_DIR`, the temp
 * folder when other users cannot write it, the user's cache folder, /tmp, and a temp folder others can write. A folder
 * other users can write comes after the cache folder, because another local user can create the fixed name there first. */
export function secretsDir(env = process.env) {
  const name = `your-attention-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`;
  const real = (dir) => { try { return fs.realpathSync(dir); } catch { return dir; } };
  // A group-writable folder is as open to its members as /tmp is to everyone, and a folder whose permissions cannot be
  // read counts as shared.
  const shared = (dir) => { try { return (fs.statSync(dir).mode & 0o022) !== 0; } catch { return true; } };
  const runtime = env.XDG_RUNTIME_DIR;
  const home = env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  const cacheHome = env.XDG_CACHE_HOME;
  const cache = cacheHome && path.isAbsolute(cacheHome) ? cacheHome : path.join(home, '.cache');
  const fits = (dir) => Buffer.byteLength(path.join(dir, LONGEST_NAME)) <= MAX_SOCKET;
  // A home the user cannot write is no place for the sockets: the nearest folder above the candidate must be writable.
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
  const temp = real(env.TMPDIR || env.TEMP || env.TMP || os.tmpdir());
  const writable = shared(temp);
  const candidates = [runtime && path.isAbsolute(runtime) ? path.join(runtime, name) : undefined];
  if (!writable) candidates.push(path.join(temp, name));
  candidates.push(path.join(cache, name));
  const tmp = real('/tmp');
  candidates.push(path.join(tmp, name));
  if (writable && temp !== tmp) candidates.push(path.join(temp, name));
  for (const dir of candidates) if (dir && fits(dir) && makes(dir)) return dir;
  return path.join(temp, name);
}
