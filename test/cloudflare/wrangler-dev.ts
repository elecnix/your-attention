// What the tests that run the hosted build on `wrangler dev` share: how to run wrangler, its environment, and a free port.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';

export const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const WRANGLER = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler');
/** Wrangler's command line, which `process.execPath` runs directly. A shell would join the arguments with spaces and
 * split a value that holds one, such as an invite's count and moment, and only a `.cmd` needs a shell at all. */
const WRANGLER_ENTRY = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
export const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' };

/** Wrangler's command line, through Node and never a shell, so every argument arrives as it was given. */
export const runWrangler = (args: string[], opts: { cwd?: string } = {}) => spawnSync(process.execPath, [WRANGLER_ENTRY, ...args], { cwd: opts.cwd ?? ROOT, env, encoding: 'utf8' });

/** Start wrangler, as a command a test talks to and then stops. */
export const startWrangler = (args: string[], opts: { cwd?: string } = {}): ChildProcess => spawn(process.execPath, [WRANGLER_ENTRY, ...args], { cwd: opts.cwd ?? ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });

/** A port nothing listens on, for one wrangler dev. */
export const freePort = (): Promise<number> => new Promise((r) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as net.AddressInfo).port; s.close(() => r(p)); });
});

/** A request to an inbox at `base`, signed in with the bearer token, as a client sends it. */
export const bearer = (base: string, token: string) => (method: string, route: string, body?: unknown): Promise<Response> =>
  fetch(`${base}${route}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-your-attention': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });

/** The hosted build on wrangler dev, on the storage folder it is given, once it answers. `stop` waits for it to exit, so
 * another one can start on the same storage. */
export async function startHosted(persist: string): Promise<{ base: string; stop: () => Promise<void> }> {
  const port = await freePort();
  let out = '';
  const dev = startWrangler(['dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--var', 'MODE:hosted', '--var', 'INBOX_ID_SECRET:test-address-key', '--persist-to', persist, '--show-interactive-dev-session=false']);
  dev.stdout?.on('data', (d) => { out += String(d); });
  dev.stderr?.on('data', (d) => { out += String(d); });
  const stop = async (): Promise<void> => {
    if (dev.exitCode !== null || dev.signalCode !== null) return;
    const gone = new Promise((r) => dev.once('exit', r));
    dev.kill();
    await gone;
  };
  const end = Date.now() + 90_000;
  while (!/Ready on/.test(out)) {
    if (Date.now() > end || dev.exitCode !== null) {
      await stop();
      throw new Error(`wrangler dev did not start:\n${out}`);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return { base: `http://127.0.0.1:${port}`, stop };
}

/** Add an invite code to the KV of a storage folder, as the operator does with `wrangler kv key put`. */
export function seedInvite(persist: string, code: string, uses: number): void {
  const seed = runWrangler(['kv', 'key', 'put', `invite:${code}`, `${uses} 2099-01-01T00:00:00Z`, '--binding', 'INVITES', '--local', '--persist-to', persist]);
  if (seed.status !== 0) throw new Error(`the invite was not stored: ${seed.stderr}`);
}
