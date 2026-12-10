// A folder that a test writes in and that is gone when the test ends, passed or failed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Runs `body` in a new folder under the system temp folder, then removes the folder. */
export function withTempDir(prefix: string, body: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    body(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
