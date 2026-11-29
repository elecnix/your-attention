// End a command and everything it started: its process group on POSIX, with SIGKILL two seconds after SIGTERM, and its
// tree on Windows. A shell command that started a pipeline, and gh monitor with its own child, both need the group.
import { spawn } from 'node:child_process';

/** How long a process group has to end after SIGTERM before SIGKILL reaches it. */
const GRACE_MS = 2000;

export interface Spawned {
  pid?: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
}

export function endProcessTree(child: Spawned): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => child.kill());
    return;
  }
  const signal = (s: NodeJS.Signals): void => { try { process.kill(-pid, s); } catch { /* the group has already ended */ } };
  signal('SIGTERM');
  setTimeout(() => signal('SIGKILL'), GRACE_MS).unref();
}
