// Checks a home for the plaintext secret files that #193 removed, and exits 1 when it finds one.
//
// Usage: node scripts/check-secret-files.ts [--home DIR] [--root DIR]
//
// `--home` is the home to check, and it defaults to the inbox this machine serves: `YOUR_ATTENTION_HOME`, or
// `~/.your-attention`. `--root` is the repository whose test suite names the agent ids that a fixture is recognised by,
// and it defaults to this one. The report never shows what a file holds, because the check never opens one.
//
// It runs three ways: as `npm run check:secrets`, on the real home, which is the sweep that keeps a stale file from
// living here; at the end of `scripts/node-test.ts`, on the temporary home the suite ran with, which fails a test that
// writes into a home that is not temporary; and in `test/browser/teardown.ts`, after the browser suite, on both homes.
import path from 'node:path';
import { check, homeOf } from './secret-files.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

function usage(message: string): never {
  console.error(`check-secret-files: ${message}\nusage: check-secret-files.ts [--home DIR] [--root DIR]`);
  process.exit(2);
}

const argv = process.argv.slice(2);
let home = homeOf();
let root = ROOT;
for (let i = 0; i < argv.length; i += 1) {
  const flag = argv[i];
  const value = argv[i + 1];
  if (flag === '--home' || flag === '--root') {
    if (value === undefined || value.startsWith('--')) usage(`${flag} needs a directory`);
    if (flag === '--home') home = path.resolve(value);
    else root = path.resolve(value);
    i += 1;
  } else if (flag === '--help' || flag === '-h') {
    console.log('usage: check-secret-files.ts [--home DIR] [--root DIR]\n\nFails when a plaintext secret file sits in a home that no live grant names: a leftover of the layout #193 removed, or a test that wrote into a home that is not temporary. It reads every file of the home but the secrets folder, which it lists by name alone, fails the key of a sealed inbox in any file but client.json and owner.json, fails a pairing file at a mode other than 600 whether or not it holds a key yet, and names a file it cannot read. Its report holds paths and reasons only.');
    process.exit(0);
  } else usage(`${flag} is not a flag this check takes`);
}

const result = check(home, root);
for (const line of result.lines) console.error(line);
process.exit(result.stale.length === 0 ? 0 : 1);
