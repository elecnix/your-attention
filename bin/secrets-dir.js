// The folder of this user's secrets sockets, in plain JavaScript so the plugin runner can check it before it starts the
// CLI. src/integrations/claude/secret-socket.ts computes the same folder, and a unit test keeps the two in step.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** macOS refuses a socket path past 104 bytes, so 103 is the most a socket path may take. */
const MAX_SOCKET = 103;
/** The longest name a socket in the folder takes: 16 hex digits of the session's hash, the extension, and the staging
 * name a binding renames onto it, with the 10 digits of the longest pid. */
const LONGEST_NAME = `${'0'.repeat(16)}.sock.${'0'.repeat(10)}.new`;

/** The folder of this user's sockets, the first candidate whose sockets fit a socket path: `$XDG_RUNTIME_DIR`, the temp
 * folder, the user's cache folder, and `/tmp` last because it is world-writable and another local user can create the
 * fixed name there first. */
export function secretsDir(env = process.env) {
  const name = `your-attention-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`;
  const runtime = env.XDG_RUNTIME_DIR;
  const home = env.HOME && path.isAbsolute(env.HOME) ? env.HOME : os.homedir();
  const cacheHome = env.XDG_CACHE_HOME;
  const cache = cacheHome && path.isAbsolute(cacheHome) ? cacheHome : path.join(home, '.cache');
  const temp = path.join(env.TMPDIR || env.TEMP || env.TMP || os.tmpdir(), name);
  const fits = (dir) => Buffer.byteLength(path.join(dir, LONGEST_NAME)) <= MAX_SOCKET;
  const candidates = [runtime && path.isAbsolute(runtime) ? path.join(runtime, name) : undefined, temp, path.join(cache, name)];
  try { candidates.push(path.join(fs.realpathSync('/tmp'), name)); } catch { /* a platform without /tmp, such as Windows */ }
  for (const dir of candidates) if (dir && fits(dir)) return dir;
  return temp;
}
