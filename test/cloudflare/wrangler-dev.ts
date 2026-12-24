// What the tests that run the hosted build on `wrangler dev` share: how to run wrangler, its environment, and how
// to start it.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
/** Wrangler's command line, which `process.execPath` runs directly. A shell would join the arguments with spaces and
 * split a value that holds one, such as an invite's count and moment, and only a `.cmd` needs a shell at all. */
const WRANGLER_ENTRY = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' };

/** Wrangler's command line, through Node and never a shell, so every argument arrives as it was given. */
export const runWrangler = (args: string[], opts: { cwd?: string } = {}) => spawnSync(process.execPath, [WRANGLER_ENTRY, ...args], { cwd: opts.cwd ?? ROOT, env, encoding: 'utf8' });

/** Start wrangler, as a command a test talks to and then stops. */
export const startWrangler = (args: string[], opts: { cwd?: string } = {}): ChildProcess => spawn(process.execPath, [WRANGLER_ENTRY, ...args], { cwd: opts.cwd ?? ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });

/** A request to an inbox at `base`, signed in with the bearer token, as a client sends it. */
export const bearer = (base: string, token: string) => (method: string, route: string, body?: unknown): Promise<Response> =>
  fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-your-attention': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });

/** Whether a process has ended, by itself or by a signal, which leaves its exitCode null. */
const ended = (p: ChildProcess): boolean => p.exitCode !== null || p.signalCode !== null;

/** Wait until wrangler says it is ready, and answer with the address it listens on. Fails at once when its process
 * has ended. */
export async function untilReady(dev: ChildProcess, output: () => string): Promise<string> {
  const end = Date.now() + 90_000;
  for (;;) {
    // The character after the port is there too, so a chunk that stops inside the number is no address yet. Wrangler
    // colors the address when FORCE_COLOR is set, as Playwright sets it, so the colors come off first.
    const ready = /Ready on (http:\/\/127\.0\.0\.1:\d+)(?=\D)/.exec(stripVTControlCharacters(output()));
    if (ready) return ready[1]!;
    if (Date.now() > end || ended(dev)) throw new Error(`wrangler dev did not start:\n${output()}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** The hosted build on wrangler dev, on the storage folder it is given, once it answers. `vars` are more `--var`
 * values. `output` is what wrangler has printed, and `stop` waits for it to exit, so another one can start on the same
 * storage, at another address.
 *
 * Both ports are 0, so the system picks each one as it is bound. A port chosen ahead of the bind can be taken in
 * between, and wrangler then fails to start (#682). The inspector needs its own 0: wrangler otherwise looks for a free
 * port from 9229 up, and binds it later. */
export async function startHosted(persist: string, vars: string[] = []): Promise<{ base: string; output: () => string; stop: () => Promise<void> }> {
  let out = '';
  const dev = startWrangler(['dev', '--local', '--ip', '127.0.0.1', '--port', '0', '--inspector-port', '0', '--var', 'MODE:hosted', '--var', 'INBOX_ID_SECRET:test-address-key', ...vars.flatMap((v) => ['--var', v]), '--persist-to', persist, '--show-interactive-dev-session=false']);
  dev.stdout?.on('data', (d) => { out += String(d); });
  dev.stderr?.on('data', (d) => { out += String(d); });
  const output = (): string => out;
  const stop = async (): Promise<void> => {
    if (ended(dev)) return;
    const gone = new Promise((r) => dev.once('exit', r));
    // On Windows, wrangler starts workerd as a process of its own, and closing wrangler alone leaves that one holding
    // the storage. `taskkill /T` ends the whole tree there.
    if (process.platform === 'win32' && dev.pid) spawnSync('taskkill', ['/pid', String(dev.pid), '/T', '/F'], { stdio: 'ignore' });
    else dev.kill();
    await gone;
  };
  try {
    return { base: await untilReady(dev, output), output, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

/** Add an invite code to the KV of a storage folder, as the operator does with `wrangler kv key put`. */
export function seedInvite(persist: string, code: string, uses: number): void {
  const seed = runWrangler(['kv', 'key', 'put', `invite:${code}`, `${uses} 2099-01-01T00:00:00Z`, '--binding', 'INVITES', '--local', '--persist-to', persist]);
  if (seed.status !== 0) throw new Error(`the invite was not stored: ${seed.stderr}`);
}
