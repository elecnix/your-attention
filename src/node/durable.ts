// Files a carrier keeps across a restart: written beside themselves, flushed, and renamed over the old one, so a crash
// leaves the old file or the new one and never a short one.
import fs from 'node:fs';
import path from 'node:path';

/** Write every byte. `writeSync` may write fewer than it was given, as when the disk fills partway, and the caller must
 * not rename or flush a short file as if it were whole. */
function writeAll(fd: number, text: string): void {
  const bytes = Buffer.from(text, 'utf8');
  let done = 0;
  while (done < bytes.length) done += fs.writeSync(fd, bytes, done, bytes.length - done);
}

/** Replace the whole file with `text`, mode 0600, flushed before this returns. */
export function rewrite(file: string, text: string): void {
  const temp = `${file}.tmp`;
  fs.rmSync(temp, { force: true });
  const fd = fs.openSync(temp, 'w', 0o600);
  try {
    writeAll(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
  flushFolder(file);
}

/** The new name is durable once the folder holding it is. A platform that cannot flush a folder keeps the file's own
 * flush alone, as it did before. */
function flushFolder(file: string): void {
  try {
    const dir = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } catch { /* no folder flush here */ }
}

/** Add one line to the end of the file, mode 0600, flushed before this returns. */
export function append(file: string, line: string): void {
  const created = !fs.existsSync(file);
  const fd = fs.openSync(file, 'a+', 0o600);
  try {
    // A crash can cut the last line short. Starting on a new line keeps the cut one from swallowing this one.
    const size = fs.fstatSync(fd).size;
    const last = size > 0 ? Buffer.alloc(1) : undefined;
    if (last) fs.readSync(fd, last, 0, 1, size - 1);
    writeAll(fd, last && last[0] !== 0x0a ? `\n${line}` : line);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (created) flushFolder(file);
}

/** The file's text, or nothing when it does not exist. */
export function readText(file: string): string {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { if ((e as { code?: string }).code !== 'ENOENT') throw e; return ''; }
}
