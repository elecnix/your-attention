// Runs Node as a child of a test, which reports to its own stdout. A test process passes NODE_TEST_CONTEXT to its
// children, and that variable makes a nested `node --test` report to the parent instead, so the child runs without it.
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

/** Run Node with these arguments in the repository's root. With `timeoutMs`, a child still running then is killed, and
 * the result's `signal` says so. */
export function nestedNode(args: string[], timeoutMs?: number): SpawnSyncReturns<string> {
  const env = { ...process.env, NODE_TEST_CONTEXT: undefined };
  const limit = timeoutMs === undefined ? {} : { timeout: timeoutMs, killSignal: 'SIGKILL' as const };
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { cwd: ROOT, encoding: 'utf8', env, ...limit });
}
