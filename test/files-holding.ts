// The search that proves a secret never reached the disk: every file under a folder whose bytes contain the value, and
// for a short value such as a one-time code, every file that holds it standing on its own. The tests of secrets and
// privileged actions, and scripts/prove-secret-sources.ts on a real inbox, share it.
import fs from 'node:fs';
import path from 'node:path';

/** A file's bytes, or undefined when it went between the listing and the read, as a SQLite journal does. */
function readIfThere(p: string): Buffer | undefined {
  try { return fs.readFileSync(p); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
}

/** Every file under `dir` whose bytes contain `value`. */
export function filesHolding(dir: string, value: string): string[] {
  const needle = Buffer.from(value);
  return filesWhere(dir, (bytes) => bytes.includes(needle));
}

/** Whether `value` stands on its own in `text`: a whole value, with no letter or digit touching it. A short number
 * searched this way cannot be a run inside a millisecond time, an id or a base64 secret, so a test that guards a
 * one-time code or a PIN does not fail at random on a branch that never touched it. */
export function standsAlone(text: string, value: string): boolean {
  return new RegExp(`(?<![0-9A-Za-z])${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![0-9A-Za-z])`).test(text);
}

/** Every file under `dir` that holds `value` standing on its own, as `standsAlone` decides it. This is the search for a
 * short value: the plain search for its bytes also matches a run inside a longer number or word. */
export function filesHoldingAlone(dir: string, value: string): string[] {
  // latin1 maps one byte to one character, so the digits of any encoding reach the pattern as they are stored.
  return filesWhere(dir, (bytes) => standsAlone(bytes.toString('latin1'), value));
}

/** Every file under `dir` that `holds` accepts. */
function filesWhere(dir: string, holds: (bytes: Buffer) => boolean): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const bytes = readIfThere(p);
        if (bytes !== undefined && holds(bytes)) out.push(p);
      }
    }
  };
  walk(dir);
  return out;
}
