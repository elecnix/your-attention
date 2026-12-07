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

/** The runtime folder when the sockets it gives fit a socket path, and the short folder of this user under /tmp
 * otherwise. The temp folder is never the place of the sockets: it is long on macOS, and a TMPDIR inside the home
 * directory pushes the socket past the bytes a socket path may take. */
export function secretsDir(env = process.env) {
  const name = `your-attention-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`;
  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime && path.isAbsolute(runtime)) {
    const dir = path.join(runtime, name);
    if (Buffer.byteLength(path.join(dir, LONGEST_NAME)) <= MAX_SOCKET) return dir;
  }
  try { return path.join(fs.realpathSync('/tmp'), name); } catch { /* a platform without /tmp, such as Windows */ }
  return path.join(os.tmpdir(), name);
}
