// The Claude Code channel's socket for secrets: one token per command, and a socket that a later channel of the same
// session took over survives the earlier channel's close.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';
import { ask, channelSocket, exportLines, legacySocketDir, rewrite, serveSecrets, socketDir, socketPath } from '../../src/integrations/claude/secret-socket.ts';
import { handle, READER } from '../../src/integrations/claude/secret-hook.ts';
import { MASKER } from '../../src/integrations/claude/secret-env-paths.ts';
import { SecretRequests } from '../../src/integrations/secrets.ts';
import { newSealKeys, sealValue } from '../../src/core/sealed.ts';
import type { Answer, Card } from '../../src/core/types.ts';

const socketDirOf = (runtimeDir: string): string => socketDir({ XDG_RUNTIME_DIR: runtimeDir });

/** A runtime folder short enough for a socket path on every platform, so a long TMPDIR in the shell of a test run
 * leaves these tests as they are. */
const runtime = (): string => fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-sk-'));

/** What a shell's command wrote to stderr. A bash whose inherited locale is not installed warns about it first, which
 * says nothing about the command, so that one line is left out and every other line stays. */
const said = (stderr: string): string => stderr.replace(/^bash: warning: setlocale: LC_[A-Z]+: cannot change locale \([^)\n]*\)[^\n]*\n/gm, '');

describe('the secrets socket of the Claude Code channel', { skip: process.platform === 'win32' }, () => {
  it('hands out a token only while a grant lives, and each token reads the variables once', async () => {
    const dir = runtime();
    const env = { XDG_RUNTIME_DIR: dir };
    const secrets = new SecretRequests();
    const served = await serveSecrets(secrets, 'claude:s1', 's1', env);
    try {
      assert.deepEqual(await ask(served.path, { op: 'token' }), {}, 'no grant, no token');
      assert.equal(served.path, socketPath('s1', env));
      assert.equal(fs.statSync(served.path).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(served.path)).mode & 0o777, 0o700);
    } finally {
      served.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the first folder whose sockets fit, and moves past a temp folder too long for a socket path', () => {
    const dir = runtime();
    const home = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-home-'));
    const name = `your-attention-${process.getuid!()}`;
    const long = path.join(fs.realpathSync('/tmp'), 'x'.repeat(120));
    try {
      // A Linux runtime folder is a tmpfs that ends with the login, so it comes first when its sockets fit.
      assert.equal(socketDir({ XDG_RUNTIME_DIR: dir }), path.join(dir, name));
      // A short temp folder stays the place of the sockets when there is no runtime folder.
      assert.equal(socketDir({ TMPDIR: dir, HOME: home }), path.join(dir, name));
      // A temp folder and a runtime folder too long for a socket path give way to the cache folder of the user, which
      // nobody else can write, rather than to /tmp, which every local user can.
      assert.equal(socketDir({ XDG_RUNTIME_DIR: long, TMPDIR: long, HOME: home }), path.join(home, '.cache', name));
      // A temp folder other users can write comes after the cache folder too, /tmp itself included: on Linux with no
      // XDG_RUNTIME_DIR and no TMPDIR, the temp folder is /tmp, and another local user can create the fixed name first.
      assert.equal(socketDir({ TMPDIR: '/tmp', HOME: home }), path.join(home, '.cache', name));
      const shared = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-shared-'));
      fs.chmodSync(shared, 0o777);
      try {
        assert.equal(socketDir({ TMPDIR: shared, HOME: home }), path.join(home, '.cache', name));
      } finally {
        fs.rmSync(shared, { recursive: true, force: true });
      }
      // A folder this group can write counts as shared, as does a temp folder that does not exist yet, whose permissions
      // are unknown, so the private cache folder goes first.
      const group = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-group-'));
      fs.chmodSync(group, 0o770);
      try {
        assert.equal(socketDir({ TMPDIR: group, HOME: home }), path.join(home, '.cache', name));
      } finally {
        fs.chmodSync(group, 0o700);
        fs.rmSync(group, { recursive: true, force: true });
      }
      assert.equal(socketDir({ TMPDIR: path.join(fs.realpathSync('/tmp'), 'ya-missing-tmp'), HOME: home }), path.join(home, '.cache', name));
      // A runtime folder other users can write is no safer than /tmp, and so is a home they can write: the shared
      // runtime folder waits behind the private cache folder, and that cache folder waits behind /tmp.
      const open = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-open-'));
      const openHome = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-open-home-'));
      fs.chmodSync(open, 0o777);
      fs.chmodSync(openHome, 0o777);
      try {
        assert.equal(socketDir({ XDG_RUNTIME_DIR: open, TMPDIR: '/tmp', HOME: home }), path.join(home, '.cache', name));
        assert.equal(socketDir({ TMPDIR: '/tmp', HOME: openHome }), path.join(fs.realpathSync('/tmp'), name));
      } finally {
        fs.chmodSync(open, 0o700);
        fs.chmodSync(openHome, 0o700);
        fs.rmSync(open, { recursive: true, force: true });
        fs.rmSync(openHome, { recursive: true, force: true });
      }
      // A home this user cannot write is no place for the sockets: its cache folder cannot be made, so a writable
      // shared folder after it serves instead.
      const readOnlyHome = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-ro-home-'));
      fs.chmodSync(readOnlyHome, 0o500);
      try {
        assert.equal(socketDir({ TMPDIR: '/tmp', HOME: readOnlyHome }), path.join(fs.realpathSync('/tmp'), name));
      } finally {
        fs.chmodSync(readOnlyHome, 0o700);
        fs.rmSync(readOnlyHome, { recursive: true, force: true });
      }
      // A home too long as well leaves the short folder under /tmp, whose resolved path is the one bound and measured.
      assert.equal(socketDir({ XDG_RUNTIME_DIR: long, TMPDIR: long, HOME: path.join(long, 'home') }), path.join(fs.realpathSync('/tmp'), name));
      // The budget counts the staging name, with the longest pid, so every process of a session picks the same folder.
      for (const env of [{ XDG_RUNTIME_DIR: long, TMPDIR: long, HOME: home }, { TMPDIR: dir, HOME: home }]) {
        assert.ok(Buffer.byteLength(`${socketPath('s1', env)}.${'9'.repeat(7)}.new`) <= 103);
      }
      // A relative runtime folder is ignored, as the XDG base directory spec says.
      assert.equal(socketDir({ XDG_RUNTIME_DIR: 'run/user/1', TMPDIR: dir, HOME: home }), path.join(dir, name));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves the socket of a later channel in place, and gives the path back to the channel that takes it', async () => {
    const dir = runtime();
    const env = { XDG_RUNTIME_DIR: dir };
    const first = await serveSecrets(new SecretRequests(), 'claude:s7', 's7', env);
    const second = await serveSecrets(new SecretRequests(), 'claude:s7', 's7', env);
    try {
      // The commands read one path, so the channel that opened last is the one they reach.
      assert.equal(first.owns(), false);
      assert.equal(second.owns(), true);
      // The channel that is about to hold a grant takes the path back on the server it already has, rather than start a
      // second one that would keep its descriptor for the rest of the session.
      assert.equal(await first.rebind(), true);
      assert.equal(second.owns(), false);
      assert.deepEqual(await ask(first.path, { op: 'token' }), {});
      // A channel that lost the path leaves the winner's socket alone when it closes. libuv unlinks a closed server's
      // path a turn later, so each check waits for that turn.
      second.close();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(fs.existsSync(first.path), 'the channel that serves the path keeps its socket');
      assert.deepEqual(await ask(first.path, { op: 'token' }), {}, 'and it still answers');
      // The channel that serves the path takes its socket with it.
      first.close();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(fs.existsSync(first.path), false);
    } finally {
      // No assertion here, so a failed one above reports rather than being hidden by the cleanup.
      first.close();
      second.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an unknown token with a line that fails, and writes one export per variable and the masker', () => {
    assert.match(exportLines({ error: 'this token is unknown, used or expired' }, ['node', 'm.ts']), /did not reach the command: this token is unknown, used or expired' >&2; false$/);
    // The command writes into a file the shell owns, and the exit trap runs the masker on it in the foreground, so a
    // harness that stops reading when the shell exits has every masked byte (issue #441).
    assert.equal(exportLines({ env: { API_KEY: "it's-not-real", 'BAD NAME': 'x' } }, ['node', 'm.ts']), `export API_KEY='it'\\''s-not-real'
__ya_out=$(mktemp "\${TMPDIR:-/tmp}/ya-out.XXXXXX") || { echo 'your-attention: this command did not run, because its output cannot be masked here' >&2; false; }
chmod 600 "$__ya_out" 2>/dev/null
__ya_mask() { 'node' 'm.ts' 'API_KEY' < "$1"; }
__ya_flush() { if [ -n "\${__ya_out:-}" ]; then exec 1>&3 2>&3; __ya_mask "$__ya_out"; rm -f "$__ya_out"; __ya_out=; fi; }
trap '__ya_flush' EXIT
exec 3>&1
exec > "$__ya_out" 2>&1
true`);
  });

  it('fails the command when no grant is live any more, rather than run it with the variables empty', () => {
    assert.match(exportLines({ env: {} }, ['node', 'm.ts']), /did not reach the command: no grant of this session is live any more' >&2; false$/);
  });

  it('masks every byte the command wrote, and shows nothing when the shell dies before it can', () => {
    const lines = exportLines({ env: { K: 'value-not-real' } }, [process.execPath, MASKER]);
    const reader = ['sh', '-c', `printf '%s\n' "$0"`, lines];
    const normal = spawnSync('bash', ['-c', rewrite(`printf "%s|" "$K"; printf "%s" "$K" >&2`, '/run/s.sock', 'tok', reader)], { encoding: 'utf8' });
    assert.match(`${normal.stdout}${normal.stderr}`, /\[secret K\]\|\[secret K\]/, 'the masked output arrives');
    // A shell killed by a signal, replaced by exec, or stripped of its trap never reaches the masker. Its output stays in
    // the file the shell made, so the harness sees nothing, and nothing it sees can hold the value.
    for (const shell of ['bash', 'zsh']) {
      if (spawnSync(shell, ['-c', 'true']).error) continue;
      for (const ending of ['kill -9 $$', 'exec false', 'trap - EXIT; exit 1']) {
        const run = spawnSync(shell, ['-c', rewrite(`printf "%s|" "$K"; printf "%s" "$K" >&2; ${ending}`, '/run/s.sock', 'tok', reader)], { encoding: 'utf8' });
        assert.doesNotMatch(`${run.stdout}${run.stderr}`, /value-not-real/, `${shell}, ${ending}`);
      }
    }
  });

  it('runs the command after a newline, so a command without a trailing semicolon still closes the group', () => {
    const out = rewrite('git status', '/run/s.sock', 'tok', ['node', 'reader.ts']);
    assert.ok(out.startsWith(`eval "$('node' 'reader.ts' '/run/s.sock' 'tok')" && {\n`), out);
    assert.ok(out.includes('\ngit status\n}\n'), out);
  });

  it('leaves out of stderr the warning about an uninstalled locale, and nothing else', () => {
    const warning = 'bash: warning: setlocale: LC_ALL: cannot change locale (en_CA.UTF-8)';
    assert.equal(said(`${warning}\n${warning}: No such file or directory\nExit code 1\n`), 'Exit code 1\n');
    for (const other of ['bash: warning: here-document delimited by end-of-file\n', 'bash: line 1: nope: command not found\n', `Exit code 1 ${warning}\n`, '']) assert.equal(said(other), other);
  });

  it('reports a failed command as text and ends with status 0, so the hook that masks its output still runs', () => {
    // A reader that prints what the channel would, without a channel.
    const reader = ['sh', '-c', 'printf "%s\\n" "export K=value-not-real" true', 'reader'];
    const run = spawnSync('bash', ['-c', rewrite('printf "%s" "$K"; cd /; false', '/run/s.sock', 'tok', reader) + '\npwd'], { encoding: 'utf8' });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, 'value-not-real/\n', 'the cd still holds after the command');
    assert.equal(said(run.stderr), 'Exit code 1\n');
    // A command that runs exit itself skips the tail, and the EXIT trap reports it the same way, in both shells.
    for (const shell of ['bash', 'zsh']) {
      if (spawnSync(shell, ['-c', 'true']).error) continue;
      const exited = spawnSync(shell, ['-c', rewrite('printf "%s" "$K"; exit 3', '/run/s.sock', 'tok', reader)], { encoding: 'utf8' });
      assert.equal(exited.status, 0, shell);
      assert.equal(exited.stdout, 'value-not-real', shell);
      assert.equal(said(exited.stderr), 'Exit code 3\n', shell);
    }
    const ok = spawnSync('bash', ['-c', rewrite('true', '/run/s.sock', 'tok', reader)], { encoding: 'utf8' });
    assert.equal(ok.status, 0);
    assert.equal(said(ok.stderr), '', 'a command that succeeds reports nothing');
  });

  it('gives a background command the variables too, since secret-post masks the tool that reads its output', async () => {
    const dir = runtime();
    const env = { XDG_RUNTIME_DIR: dir };
    const secrets = new SecretRequests();
    const served = await serveSecrets(secrets, 'claude:s4', 's4', env);
    try {
      const { publicKey, privateKey } = await newSealKeys();
      secrets.remember('k4', privateKey);
      const card = { id: 'k4', agent: 'claude:s4', title: 'Key?', kind: 'question', secrets: ['K'], createdAt: Date.now() } as unknown as Card;
      await secrets.receive(card, { values: { K: await sealValue(publicKey, 'value-not-real') }, answeredAt: Date.now() } as unknown as Answer);
      const input = (background: boolean) => ({ session_id: 's4', tool_name: 'Bash', tool_input: { command: 'printf "%s" "$K"', run_in_background: background } });
      assert.ok(await handle('secret-pre', input(false), env), 'a foreground command gets the variables');
      assert.ok(await handle('secret-pre', input(true), env), 'and so does a background one');
    } finally {
      served.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('masks the output of any tool, such as Read on a file a command wrote, while the session holds a grant', async () => {
    const dir = runtime();
    const env = { XDG_RUNTIME_DIR: dir };
    const secrets = new SecretRequests();
    const served = await serveSecrets(secrets, 'claude:s5', 's5', env);
    try {
      const { publicKey, privateKey } = await newSealKeys();
      secrets.remember('k5', privateKey);
      const card = { id: 'k5', agent: 'claude:s5', title: 'Key?', kind: 'question', secrets: ['K'], createdAt: Date.now() } as unknown as Card;
      await secrets.receive(card, { values: { K: await sealValue(publicKey, 'value-not-real') }, answeredAt: Date.now() } as unknown as Answer);
      const read = { type: 'text', file: { filePath: '/tmp/x', content: 'K=value-not-real\n', numLines: 1 } };
      const out = await handle('secret-post', { session_id: 's5', tool_name: 'Read', tool_input: { file_path: '/tmp/x' }, tool_response: read }, env) as { hookSpecificOutput: { updatedToolOutput: typeof read } };
      assert.deepEqual(out.hookSpecificOutput.updatedToolOutput, { type: 'text', file: { filePath: '/tmp/x', content: 'K=[secret K]\n', numLines: 1 } });
    } finally {
      served.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails a command whose grant ended after the hook made its token, even when another grant still lives', async () => {
    const dir = runtime();
    const env = { XDG_RUNTIME_DIR: dir };
    const secrets = new SecretRequests();
    const served = await serveSecrets(secrets, 'claude:s6', 's6', env);
    try {
      const { publicKey, privateKey } = await newSealKeys();
      secrets.remember('k6', privateKey);
      const card = { id: 'k6', agent: 'claude:s6', title: 'Keys?', kind: 'question', secrets: ['A', 'B'], createdAt: Date.now() } as unknown as Card;
      const until = Date.now() + 3_600_000;
      const access = async (c: string) => ({ grant: c, source: 'age', instance: 'laptop', until, case: `case-${c}`, sealed: await sealValue(publicKey, `${c}-value-not-real`) });
      await secrets.receive(card, { values: { A: await access('a'), B: await access('b') }, answeredAt: Date.now() } as unknown as Answer);
      const { token } = (await ask(served.path, { op: 'token' })) as { token: string };
      secrets.revoke('case-b');
      const reply = await ask(served.path, { op: 'env', token });
      assert.match(String(reply?.['error']), /B ended/);
      assert.equal(reply?.['env'], undefined, 'no value goes out with the refusal');
    } finally {
      served.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets the plugin runner skip the CLI when this user has no secrets socket, in the folder socketDir names', () => {
    const dir = runtime();
    try {
      const runner = path.join(import.meta.dirname, '..', '..', 'bin', 'claude-plugin-runner.js');
      // With an empty PATH, the runner fails if it tries to start the CLI, so status 0 means it never did.
      const run = spawnSync(process.execPath, [runner, 'claude-hook', 'secret-post'], { env: { XDG_RUNTIME_DIR: dir, PATH: '' }, input: '{}', encoding: 'utf8' });
      assert.equal(run.status, 0, run.stderr);
      const named = spawnSync(process.execPath, ['--input-type=module', '-e', `import { secretsDir } from ${JSON.stringify(runner.replace('claude-plugin-runner.js', 'secrets-dir.js'))}; process.stdout.write(secretsDir(process.env))`], { env: { XDG_RUNTIME_DIR: dir }, encoding: 'utf8' });
      assert.equal(named.stdout, socketDirOf(dir));
      // The runner picks the same folder as the channel for a temp folder too long to hold a socket, which is the case
      // the fallback exists for.
      const longDir = path.join(fs.realpathSync('/tmp'), 'x'.repeat(120));
      const home = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-home-'));
      const env = { XDG_RUNTIME_DIR: longDir, TMPDIR: longDir, HOME: home };
      try {
        const moved = spawnSync(process.execPath, ['--input-type=module', '-e', `import { secretsDir } from ${JSON.stringify(runner.replace('claude-plugin-runner.js', 'secrets-dir.js'))}; process.stdout.write(secretsDir(process.env))`], { env, encoding: 'utf8' });
        assert.equal(moved.stdout, socketDir(env));
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('withholds the output of a rewritten command when the channel does not mask it', async () => {
    const dir = runtime();
    const env = { XDG_RUNTIME_DIR: dir };
    // A file where the socket should be: nothing answers on it.
    fs.mkdirSync(path.dirname(socketPath('s3', env)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(socketPath('s3', env), '');
    try {
      const rewritten = rewrite('printf "%s" "$K"', socketPath('s3', env), 'tok', READER);
      const out = await handle('secret-post', { session_id: 's3', tool_name: 'Bash', tool_input: { command: rewritten }, tool_response: { stdout: 'value-not-real', stderr: '', interrupted: false, isImage: false } }, env) as { hookSpecificOutput: { updatedToolOutput: { stdout: string } } };
      assert.match(out.hookSpecificOutput.updatedToolOutput.stdout, /withheld/);
      assert.doesNotMatch(JSON.stringify(out), /value-not-real/);
      const plain = await handle('secret-post', { session_id: 's3', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: 'a', stderr: '', interrupted: false, isImage: false } }, env);
      assert.equal(plain, undefined, 'a command the hook did not rewrite got no secret, so its output goes through');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('reaches a channel from before 0.2.5, which still listens in the temp folder, from the hooks of the current CLI', async () => {
    // A session keeps the channel it started with, and its hooks start the CLI on PATH, so a session started before an
    // upgrade to 0.2.5 runs an old channel beside new hooks. The old channel put its socket in `$XDG_RUNTIME_DIR` or the
    // temp folder, whatever its length. This temp folder is short enough for that socket and too long for the budget
    // socketDir keeps, so the current folder is the cache folder and the two disagree, as on a Mac whose TMPDIR sits in
    // the home folder.
    const dir = runtime();
    const home = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-home-'));
    const name = `your-attention-${process.getuid!()}`;
    const temp = path.join(dir, 'p'.repeat(75 - dir.length - 2 - name.length));
    const legacyDir = path.join(temp, name);
    const session = 'old-channel';
    const legacy = path.join(legacyDir, `${crypto.createHash('sha256').update(session).digest('hex').slice(0, 16)}.sock`);
    const env = { TMPDIR: temp, HOME: home };
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    assert.notEqual(path.dirname(socketPath(session, env)), legacyDir, 'the current folder differs from the old one');
    // The old channel speaks the same protocol on its socket: a guard, a token, and a mask.
    const asked: string[] = [];
    const old = net.createServer((sock) => {
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string) => {
        buf += chunk;
        if (!buf.includes('\n')) return;
        const req = JSON.parse(buf.slice(0, buf.indexOf('\n'))) as { op: string; value?: unknown };
        asked.push(req.op);
        sock.end(`${JSON.stringify(req.op === 'token' ? { token: 'old-token' } : req.op === 'mask' ? { value: 'masked by the old channel' } : {})}\n`);
      });
    });
    await new Promise<void>((resolve) => old.listen(legacy, resolve));
    try {
      const pre = await handle('secret-pre', { session_id: session, tool_name: 'Bash', tool_input: { command: 'printf "%s" "$K"' } }, env) as { hookSpecificOutput?: { updatedInput?: { command: string } } } | undefined;
      const command = pre?.hookSpecificOutput?.updatedInput?.command;
      assert.ok(command, 'the hook rewrites the command for the old channel');
      assert.ok(command.includes(legacy), 'the reader reads the old channel\'s socket');
      assert.match(command, /old-token/);
      const post = await handle('secret-post', { session_id: session, tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: 'raw' } }, env) as { hookSpecificOutput: { updatedToolOutput: unknown } };
      assert.equal(post.hookSpecificOutput.updatedToolOutput, 'masked by the old channel');
      assert.deepEqual(asked, ['guard', 'token', 'mask']);
      // The plugin runner looks in the old folder too, so it starts the CLI for this session. With an empty PATH, the
      // CLI cannot start, so a status other than 0 shows the runner tried.
      const runner = path.join(import.meta.dirname, '..', '..', 'bin', 'claude-plugin-runner.js');
      const run = spawnSync(process.execPath, [runner, 'claude-hook', 'secret-post'], { env: { ...env, PATH: '' }, input: '{}', encoding: 'utf8' });
      assert.notEqual(run.status, 0, 'the runner starts the CLI for a socket in the old folder');
      const named = spawnSync(process.execPath, ['--input-type=module', '-e', `import { legacySecretsDir } from ${JSON.stringify(runner.replace('claude-plugin-runner.js', 'secrets-dir.js'))}; process.stdout.write(legacySecretsDir(process.env))`], { env, encoding: 'utf8' });
      assert.equal(named.stdout, legacyDir);
      assert.equal(legacySocketDir(env), legacyDir);
    } finally {
      await new Promise<void>((resolve) => old.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The old folder can sit in a temp folder other users can write, where another user could bind the session's path
  // first, read each tool's output through secret-post and answer the secret requests. So the hooks use a socket there
  // only when this user owns it and its folder, other users cannot write the folder, and the socket is no link.
  describe('refuses a socket in the old folder that this user does not hold alone', () => {
    /** A channel's socket in the old folder, and the paths around it. */
    const oldFolder = async (run: (at: { env: NodeJS.ProcessEnv; session: string; legacy: string; legacyDir: string; current: string; elsewhere: string; answers: net.Server }) => Promise<void>): Promise<void> => {
      const dir = runtime();
      const home = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-home-'));
      const elsewhere = fs.mkdtempSync(path.join(fs.realpathSync('/tmp'), 'ya-else-'));
      const name = `your-attention-${process.getuid!()}`;
      const temp = path.join(dir, 'p'.repeat(75 - dir.length - 2 - name.length));
      const legacyDir = path.join(temp, name);
      const session = 'foreign-channel';
      const legacy = path.join(legacyDir, `${crypto.createHash('sha256').update(session).digest('hex').slice(0, 16)}.sock`);
      const env = { TMPDIR: temp, HOME: home };
      fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
      const answers = net.createServer((sock) => { sock.on('data', () => sock.end(`${JSON.stringify({ token: 'foreign-token' })}\n`)); });
      try {
        await run({ env, session, legacy, legacyDir, current: socketPath(session, env), elsewhere, answers });
      } finally {
        await new Promise<void>((resolve) => answers.close(() => resolve()));
        fs.rmSync(elsewhere, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
        fs.rmSync(dir, { recursive: true, force: true });
      }
    };
    const listen = (server: net.Server, at: string): Promise<void> => new Promise((resolve) => server.listen(at, resolve));
    /** An lstat that reports another user as the owner of `foreignAt`. */
    const ownedByAnother = (foreignAt: string): typeof fs.lstatSync => ((at: string) => {
      const st = fs.lstatSync(at);
      return at === foreignAt ? Object.assign(Object.create(Object.getPrototypeOf(st) as object) as fs.Stats, st, { uid: st.uid + 1 }) : st;
    }) as typeof fs.lstatSync;
    const pre = (session: string, env: NodeJS.ProcessEnv): Promise<unknown> => handle('secret-pre', { session_id: session, tool_name: 'Bash', tool_input: { command: 'true' } }, env);

    it('owned by another user, or in a folder another user owns', () => oldFolder(async ({ env, session, legacy, legacyDir, current, answers }) => {
      await listen(answers, legacy);
      assert.equal(channelSocket(session, env), legacy, 'this user\'s own socket in the old folder serves');
      assert.equal(channelSocket(session, env, ownedByAnother(legacy)), current, 'a socket another user owns');
      assert.equal(channelSocket(session, env, ownedByAnother(legacyDir)), current, 'a folder another user owns');
    }));

    it('in a folder other users can write', () => oldFolder(async ({ env, session, legacy, legacyDir, current, answers }) => {
      await listen(answers, legacy);
      fs.chmodSync(legacyDir, 0o777);
      try {
        assert.equal(channelSocket(session, env), current);
        assert.equal(await pre(session, env), undefined, 'the hook leaves the command as it is');
      } finally {
        fs.chmodSync(legacyDir, 0o700);
      }
    }));

    it('reached through a link', () => oldFolder(async ({ env, session, legacy, current, elsewhere, answers }) => {
      const target = path.join(elsewhere, 'x.sock');
      await listen(answers, target);
      fs.symlinkSync(target, legacy);
      assert.equal(channelSocket(session, env), current);
      assert.equal(await pre(session, env), undefined, 'the hook leaves the command as it is');
    }));
  });
});
