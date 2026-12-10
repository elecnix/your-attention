import fs from 'node:fs';

/** Make the folder with mode 0700, or check that the one already there is a real folder of this user, never a link,
 * and bring it back to 0700, so nobody else can enter it. The seal key store and the Claude Code secret socket both
 * keep their files in one. */
export function privateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a folder`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}
