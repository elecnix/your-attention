// The Claude Code side of secret delivery. The channel process holds the session's grants in memory and answers on a
// Unix socket that only this user can open: a socket of mode 0600 in a folder of mode 0700. The PreToolUse hook asks it
// for a one-time token and rewrites the Bash command so that the shell first reads the variables with that token, once,
// and exports them. The PostToolUse hook asks it to mask the command's output before the model reads it. The value
// crosses the socket into the shell's memory and never touches a file, argv or the hook's output.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { SecretRequests } from '../secrets.ts';
import type { Heard } from './carrier.ts';

/** How long a token waits for the command it was made for. The command starts after the hook answers, and after the
 * person answers a permission prompt when one shows, which can take a while. */
export const TOKEN_MS = 30 * 60_000;
/** The most tokens waiting at once. A command the person refuses leaves its token unused until it expires. */
export const MAX_TOKENS = 256;

/** macOS refuses a socket path past 104 bytes with a bare EINVAL, so the code refuses one past 103. */
const MAX_SOCKET = 103;
/** The longest name a socket in the folder takes: 16 hex digits of the session's hash, the extension, and the staging
 * name a binding renames onto it. A pid takes at most 7 digits, since Linux caps pid_max at 4194304 and macOS stops at
 * 99999, and the budget reserves all of them, because the channel and the hooks of one session are different processes
 * and must pick the same folder. */
const LONGEST_NAME = `${'0'.repeat(16)}.sock.${'0'.repeat(7)}.new`;

/** Whether a socket in `dir` fits the bytes a socket path may take. */
function fitsSocketPath(dir: string): boolean {
  return Buffer.byteLength(path.join(dir, LONGEST_NAME)) <= MAX_SOCKET;
}

/** The temp folder Node would use, read from the same environment as the rest of the choice, so that a test can set it. */
function tempFolder(env: NodeJS.ProcessEnv): string {
  return env['TMPDIR'] || env['TEMP'] || env['TMP'] || os.tmpdir();
}

/** The folder a path really names. macOS hands out /tmp and the temp folder as links into /private, and the resolved
 * path is the one bound and measured. */
function realFolder(dir: string): string {
  try { return fs.realpathSync(dir); } catch { return dir; }
}

/** Whether another local user can write this folder, by its group or by anyone, which makes a fixed name in it theirs
 * to take first. A folder whose permissions cannot be read counts as shared. */
function isShared(dir: string): boolean {
  try { return (fs.statSync(dir).mode & 0o022) !== 0; } catch { return true; }
}

/** Whether this user could make a folder at `dir`: the nearest folder above it that exists must be one this user can
 * write. A home the user cannot write, as a container that starts with `-u` and HOME=/root gives, is no place for the
 * sockets, and a folder that cannot be made there fails the session instead of moving on. */
function canCreate(dir: string): boolean {
  let at = dir;
  for (;;) {
    try {
      if (!fs.statSync(at).isDirectory()) return false;
      fs.accessSync(at, fs.constants.W_OK);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      const up = path.dirname(at);
      if (up === at) return false;
      at = up;
    }
  }
}

/** The folder of this user's sockets. The folders other users cannot write come first, `$XDG_RUNTIME_DIR` (a tmpfs on
 * Linux that ends with the login) and then the temp folder; the cache folder under the home follows when other users
 * cannot write the home; `/tmp` and the folders other users can write come last, the cache folder among them when the
 * home is one of those. Each one is taken only when the sockets under it fit the bytes a socket path may take and this
 * user can create the folder, so a temp folder too long for them, which macOS gives and a TMPDIR inside the home
 * directory too, or a home the user cannot write, moves to the next instead of leaving the session without secrets. The
 * choice reads the environment and the file system's fixed links and permissions, never what a folder holds, so the
 * channel and the hooks of one session always pick the same folder. A folder other users can write comes after the
 * cache folder, because another local user can create the fixed name there first and keep this user's sessions from
 * opening their sockets. */
export function socketDir(env: NodeJS.ProcessEnv = process.env): string {
  const name = `your-attention-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`;
  // A relative folder is ignored, as the XDG base directory spec says.
  const runtime = env['XDG_RUNTIME_DIR'];
  const home = env['HOME'] && path.isAbsolute(env['HOME']) ? env['HOME'] : os.homedir();
  const cacheHome = env['XDG_CACHE_HOME'];
  const cache = cacheHome && path.isAbsolute(cacheHome) ? cacheHome : path.join(home, '.cache');
  const temp = realFolder(tempFolder(env));
  const bases = [runtime && path.isAbsolute(runtime) ? runtime : undefined, temp].filter((d): d is string => Boolean(d));
  const privateBases = bases.filter((d) => !isShared(d)).map((d) => path.join(d, name));
  const sharedBases = bases.filter(isShared).map((d) => path.join(d, name));
  // The cache folder is no safer than the home that holds it, so a shared home puts it with the shared folders.
  const cacheWithPrivate = !isShared(home);
  const candidates = [
    ...privateBases,
    ...(cacheWithPrivate ? [path.join(cache, name)] : []),
    path.join(realFolder('/tmp'), name),
    ...(cacheWithPrivate ? [] : [path.join(cache, name)]),
    ...sharedBases,
  ];
  for (const dir of new Set(candidates)) if (fitsSocketPath(dir) && canCreate(dir)) return dir;
  // No folder fits and is writable: the temp folder is where the refusal names the reason.
  return path.join(temp, name);
}

/** The name of the socket of `session` in a folder: a hash keeps it short. */
function socketName(session: string): string {
  return `${crypto.createHash('sha256').update(session).digest('hex').slice(0, 16)}.sock`;
}

/** The socket of the channel of `session`. A hash keeps the name short, and `socketDir` keeps the folder short. */
export function socketPath(session: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(socketDir(env), socketName(session));
}

/** The folder of the sockets of a channel before 0.2.5: `$XDG_RUNTIME_DIR`, or the temp folder, whatever their length.
 * A session keeps the channel it started with, while its hooks start the CLI on PATH, so after an upgrade an old
 * channel still listens here. */
export function legacySocketDir(env: NodeJS.ProcessEnv = process.env): string {
  const runtime = env['XDG_RUNTIME_DIR'];
  return path.join(runtime ? runtime : tempFolder(env), `your-attention-${typeof process.getuid === 'function' ? process.getuid() : 'user'}`);
}

/** Whether the socket of a channel before 0.2.5 at `file` is this user's alone: this user owns the socket and its
 * folder, other users cannot write the folder, and neither is a link. The old folder can sit in a temp folder every
 * local user can write, such as /tmp, where another user could bind a session's path first, read each tool's output
 * through secret-post and answer its secret requests. A folder only this user can write keeps the socket from being
 * swapped after the check. */
function heldAlone(file: string, lstat: typeof fs.lstatSync): boolean {
  if (typeof process.getuid !== 'function') return false;
  const uid = process.getuid();
  try {
    const dir = lstat(path.dirname(file));
    const sock = lstat(file);
    return dir.isDirectory() && dir.uid === uid && (dir.mode & 0o022) === 0
      && sock.isSocket() && sock.uid === uid;
  } catch {
    return false;
  }
}

/** The socket the hooks of `session` ask: the one at `socketPath` when it exists, else the one a channel before 0.2.5
 * opened in `legacySocketDir` when this user holds it alone, else `socketPath`. A channel binds only `socketPath`, so the
 * short folder stays the one a current channel uses, and a session that started before the upgrade keeps its secrets
 * until it restarts. `lstat` is for a test that needs a file another user owns. */
export function channelSocket(session: string, env: NodeJS.ProcessEnv = process.env, lstat: typeof fs.lstatSync = fs.lstatSync): string {
  const file = socketPath(session, env);
  if (fs.existsSync(file)) return file;
  const legacy = path.join(legacySocketDir(env), socketName(session));
  return heldAlone(legacy, lstat) ? legacy : file;
}

/** Make the folder with mode 0700, or check that the one already there belongs to this user and nobody else can enter. */
function privateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

type Request = { op: 'token' } | { op: 'env'; token: string } | { op: 'mask'; value: unknown } | { op: 'guard'; command: string };

/** Serve the grants of `agent` on the socket of `session`, until `close`. `owns` says whether this server's socket is
 * still the one at its path: another channel of the same session replaces it with one that holds none of these grants, and
 * `rebind` takes the path back for a channel that is about to hold one. `heard` keeps what the hooks of the session asked
 * while this server served it, across a rebind, since a rebind serves the same session's socket. */
export async function serveSecrets(secrets: SecretRequests, agent: string, session: string, env: NodeJS.ProcessEnv = process.env): Promise<{ path: string; close: () => void; owns: () => boolean; rebind: () => Promise<boolean>; heard: () => Heard }> {
  const file = socketPath(session, env);
  // The socket binds at a staging name and takes the path with one rename, so the identity it records is its own even
  // against a channel binding at the same instant.
  const staged = `${file}.${process.pid}.new`;
  // macOS refuses a socket path past 104 bytes with a bare EINVAL, so the reason is said here. The folder is chosen to
  // fit, and the check stays because /tmp itself can resolve to a long folder on an unusual machine.
  for (const p of [file, staged]) {
    if (Buffer.byteLength(p) > MAX_SOCKET) throw new Error(`the socket path ${p} is longer than the 103 bytes a socket path may take; set XDG_RUNTIME_DIR to a shorter folder`);
  }
  privateDir(path.dirname(file));
  // A socket left by a channel of the same session that crashed: nothing answers on it any more.
  fs.rmSync(file, { force: true });
  // token -> when it expires, and the names the session held when the hook made it.
  const tokens = new Map<string, { until: number; names: string[] }>();
  const heard: Heard = { pre: false, post: false };
  const answer = (req: Request): unknown => {    // Every request comes from one of the plugin's hooks, and each one says which: secret-pre asks for the guard and the
    // token, the reader a command runs spends the token on `env`, and secret-post asks for `mask`. A request that names
    // no known op is a probe or a version this channel does not know, so it proves nothing and changes nothing.
    if (req.op === 'guard' || req.op === 'token' || req.op === 'env') heard.pre = true;
    else if (req.op === 'mask') heard.post = true;
    const now = Date.now();
    for (const [t, { until }] of tokens) if (until <= now) tokens.delete(t);
    if (req.op === 'token') {
      if (!secrets.holds(agent)) return {};
      const token = crypto.randomBytes(16).toString('hex');
      // The oldest token goes first when too many wait: a Map keeps insertion order.
      while (tokens.size >= MAX_TOKENS) tokens.delete(tokens.keys().next().value as string);
      tokens.set(token, { until: now + TOKEN_MS, names: secrets.names(agent) });
      return { token };
    }
    if (req.op === 'env') {
      // A token works once: the shell of one command reads the variables, and nobody can read them again with it.
      const made = tokens.get(req.token);
      if (!made || !tokens.delete(req.token)) return { error: 'this token is unknown, used or expired' };
      const env = secrets.env(agent);
      // A grant that ended between the hook and the command fails the command, rather than run it with that variable
      // empty while the others are set.
      const gone = made.names.filter((n) => !Object.hasOwn(env, n));
      if (gone.length) return { error: `the grant of ${gone.join(', ')} ended before the command started` };
      return { env };
    }
    if (req.op === 'mask') return { value: secrets.maskDeep(req.value) };
    // A command that reads a name the session asked for, with no live grant behind it, fails with the card rather than
    // in the tool's own authentication error.
    if (req.op === 'guard') {
      const why = secrets.missingIn(req.command, agent);
      return why ? { error: why } : {};
    }
    return { error: 'unknown request' };
  };
  const server = net.createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      let reply: unknown;
      try { reply = answer(JSON.parse(buf.slice(0, nl)) as Request); } catch (e) { reply = { error: (e as Error).message }; }
      sock.end(`${JSON.stringify(reply)}\n`);
    });
    sock.on('error', () => {});
  });
  // A file system hands a freed inode number to the next file it makes, so the creation time goes with the inode. A
  // rename keeps both, which lets the server record its own identity before the path holds it.
  const identity = (at: string): string => { const st = fs.statSync(at, { bigint: true }); return `${st.ino}:${st.birthtimeNs}:${st.ctimeNs}`; };
  // The listening part, for a first start and for taking the path back after another channel of the session took it. It
  // answers the identity of the socket it bound, or 'stale' when another channel replaced the path in the instant between
  // the rename and the check; 'stale' matches nothing, so `owns` reports it.
  const listen = async (): Promise<string> => {
    fs.rmSync(staged, { force: true });
    const old = process.umask(0o177);
    try {
      await new Promise<void>((resolve, reject) => {
        // The listener goes once the listen answers, so a rebind does not leave one more behind on the same server.
        const failed = (e: Error): void => reject(e);
        server.once('error', failed);
        server.listen(staged, () => { server.off('error', failed); resolve(); });
      });
    } finally {
      process.umask(old);
    }
    server.unref();
    try {
      fs.chmodSync(staged, 0o600);
      const bound = fs.statSync(staged, { bigint: true });
      fs.renameSync(staged, file);
      const now = fs.statSync(file, { bigint: true });
      // The identity comes from the stat just taken: a second read could land after another channel renamed over it.
      return now.ino === bound.ino ? `${now.ino}:${now.birthtimeNs}:${now.ctimeNs}` : 'stale';
    } finally {
      fs.rmSync(staged, { force: true });
    }
  };
  // A later channel of the same session, such as a resume in another terminal, replaces this socket with its own, so
  // close removes the file only while it is still the one this server made.
  let mine = await listen();
  const owns = (): boolean => {
    try { return mine !== 'stale' && identity(file) === mine; } catch { return false; }
  };
  /** Take the path back from whichever channel holds it, and serve on it again. The commands read one path, so the process
   * that holds the values is the one that serves it. Closing the server first releases its descriptor, and libuv removes
   * whatever socket sits at the path with it, which a takeover replaces anyway. */
  let binding: Promise<boolean> | undefined;
  const rebind = (): Promise<boolean> => {
    // One rebind at a time: two would unlink each other's socket and one would listen on a server that is already open.
    binding ??= (async () => {
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
      fs.rmSync(file, { force: true });
      mine = await listen();
      return owns();
    })().finally(() => { binding = undefined; });
    return binding;
  };
  // libuv removes the socket's path when the server closes, whichever socket the path holds by then. So once another
  // channel's socket sits there, close leaves the server open: another channel serves that path now, and its socket must
  // stay.
  const close = (): void => {
    if (!owns()) return;
    server.close();
    // The server bound the staging name, so libuv's own unlink misses the path: this removes it while the socket is ours.
    fs.rmSync(file, { force: true });
  };
  return { path: file, close, owns, rebind, heard: () => ({ ...heard }) };
}

/** Ask the channel at `file` one question. Undefined when no channel answers there. */
export function ask(file: string, req: Request, timeoutMs = 2000): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve) => {
    const sock = net.createConnection(file);
    let buf = '';
    const done = (v: Record<string, unknown> | undefined): void => { clearTimeout(timer); sock.destroy(); resolve(v); };
    const timer = setTimeout(() => done(undefined), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(`${JSON.stringify(req)}\n`));
    sock.on('data', (chunk: string) => { buf += chunk; });
    sock.on('end', () => { try { done(JSON.parse(buf) as Record<string, unknown>); } catch { done(undefined); } });
    sock.on('error', () => done(undefined));
  });
}

/** A word the shells read as one literal word. */
export const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The lines the shell evaluates for the channel's reply to an `env` request: an `export` per variable, or a line
 * that fails with the reason, so the command does not run without its variables. */
export function exportLines(reply: Record<string, unknown> | undefined, masker: string[]): string {
  const fail = (why: string): string => `echo ${shellQuote(`your-attention: the secrets of this session did not reach the command: ${why}`)} >&2; false`;
  const env = reply?.['env'];
  if (!env || typeof env !== 'object') return fail(typeof reply?.['error'] === 'string' ? reply['error'] : 'the process that holds the secrets of this session did not answer');
  const names = Object.keys(env).filter((n) => NAME.test(n));
  // A grant can end between the hook and the command. Running the command with the variables empty would send, say,
  // an Authorization header with no token, so the command fails with the reason instead.
  if (!names.length) return fail('no grant of this session is live any more');
  return [
    ...names.map((n) => `export ${n}=${shellQuote(String((env as Record<string, unknown>)[n]))}`),
    // Every byte the command writes passes through the masker, so even a shell that dies shows no value. The command
    // writes into a file the shell owns, and the exit trap runs the masker on it in the foreground before the shell
    // exits: a harness reads a tool result until the shell exits, so a masker still holding bytes after that would
    // write where nobody reads, which is issue #441. A harness that masks the result itself asks for no masker.
    ...(masker.length ? [
      // `mktemp` makes the name unpredictable and the file private, so no other user can read the raw output while the
      // masker waits to scrub it, and a planted symlink cannot redirect the write into somebody's file.
      `__ya_out=$(mktemp "\${TMPDIR:-/tmp}/ya-out.XXXXXX") || { echo ` + shellQuote('your-attention: this command did not run, because its output cannot be masked here') + ` >&2; false; }`,
      'chmod 600 "$__ya_out" 2>/dev/null',
      `__ya_mask() { ${[...masker, ...names].map(shellQuote).join(' ')} < "$1"; }`,
      // The trap lives here rather than in rewrite(), because a caller that wraps this output in its own shell has to
      // flush it too: pi runs the lines for a background tool without rewrite's block, and its log would stay empty.
      `__ya_flush() { if [ -n "\${__ya_out:-}" ]; then exec 1>&3 2>&3; __ya_mask "$__ya_out"; rm -f "$__ya_out"; __ya_out=; fi; }`,
      `trap '__ya_flush' EXIT`,
      'exec 3>&1',
      'exec > "$__ya_out" 2>&1',
    ] : []),
    'true',
  ].join('\n');
}

/** The command the hook runs instead of `command`: read the variables once with `token`, export them, then run it.
 * The original command keeps the same shell, so a `cd` or a function it defines behaves as before. */
export function rewrite(command: string, file: string, token: string, reader: string[]): string {
  // Claude Code runs only PostToolUse hooks on a command that exits 0, and a PostToolUseFailure hook can't change the
  // error text. So the command reports a failure as text and ends with status 0, which lets secret-post mask it.
  // A command that runs `exit` itself skips the tail, so an EXIT trap reports its status the same way, in bash and zsh.
  // The trap runs the masker on the file the command wrote, in the foreground, so every byte is on its way to the
  // harness before the shell exits. A masker left running after the shell was the reason a live secret blanked every
  // tool result (issue #441). A command killed outright keeps its output unseen, which shows no value either.
  const trap = `trap '__ya_status=$?; if [ "$__ya_status" -ne 0 ]; then printf "Exit code %s\\n" "$__ya_status" >&2; fi; if [ -n "\${__ya_out:-}" ]; then __ya_flush; fi; exit 0' EXIT`;
  return `${readerPrefix(reader)} ${shellQuote(file)} ${shellQuote(token)})" && {\n${trap}\n${command}\n}\n`
    + `__ya_status=$?; if [ "$__ya_status" -ne 0 ]; then printf 'Exit code %s\\n' "$__ya_status" >&2; fi; unset __ya_status; true`;
}

/** How every command the hook rewrote begins, so secret-post can tell one that may hold a secret. */
export function readerPrefix(reader: string[]): string {
  return `eval "$(${reader.map(shellQuote).join(' ')}`;
}
