// A stand-in for the platform's opener and the browser behind it: it records the arguments it was started with, which
// every user of a computer can read, and then follows the address it was handed, as a browser does, with curl.
import fs from 'node:fs';
import path from 'node:path';

export interface FakeBrowser {
  /** The arguments every start of the opener received, one per line, or undefined before the first. */
  args: () => string | undefined;
  /** The address the browser was sent on to, or undefined while none arrived. */
  reached: () => string | undefined;
  /** Forget what was recorded, for the next command. */
  forget: () => void;
}

/** Write `xdg-open` and `open` into `bin`, which goes first on the command's PATH. */
export function fakeBrowser(bin: string): FakeBrowser {
  const args = path.join(bin, 'opener-args');
  const reached = path.join(bin, 'reached');
  fs.mkdirSync(bin, { recursive: true });
  // A single quote in a shell's quoted word ends it, so each one is written as '\\''.
  const quoted = (file: string): string => `'${file.replaceAll("'", "'\\''")}'`;
  const script = `#!/bin/sh\nprintf '%s\\n' "$@" >> ${quoted(args)}\ncurl --silent --noproxy '*' --output /dev/null --write-out '%{redirect_url}' "$1" > ${quoted(`${reached}.part`)}\nmv ${quoted(`${reached}.part`)} ${quoted(reached)}\n`;
  for (const name of ['xdg-open', 'open']) fs.writeFileSync(path.join(bin, name), script, { mode: 0o755 });
  const read = (file: string): string | undefined => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined);
  return { args: () => read(args), reached: () => read(reached), forget: () => { for (const f of [args, reached]) fs.rmSync(f, { force: true }); } };
}
