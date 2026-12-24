// A file that another process writes. A shell creates the file a redirect names before the command writes to it, so a
// test that reads the file as soon as it exists can read an empty text.
import fs from 'node:fs';

/** The text of `file` once it ends with a line end. The writer must end what it writes with one. */
export async function wholeLine(file: string, ms = 5000): Promise<string> {
  const end = Date.now() + ms;
  for (;;) {
    let text: string | undefined;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    if (text?.endsWith('\n')) return text;
    if (Date.now() >= end) throw new Error(`no whole line arrived in ${file} within ${ms} ms: ${text === undefined ? 'there is no file' : `it holds ${JSON.stringify(text)}`}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The process id that `echo` wrote to `file`. Never 0, which `process.kill` takes as the caller's own process group. */
export async function wholePid(file: string, ms = 5000): Promise<number> {
  const text = await wholeLine(file, ms);
  if (!/^[1-9]\d*\n$/.test(text)) throw new Error(`${file} holds ${JSON.stringify(text)}, not one process id`);
  return Number(text);
}
