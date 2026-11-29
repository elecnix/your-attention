// After the browser suite: no plaintext secret file may sit in the home the run gave its processes, and none may have
// appeared in the real home.
//
// #275 found 218 fixture files under `~/.your-attention/secrets/` on this machine and 119 on another. Every one of them
// was a secret a browser spec answered into the home the suite fell back to, which was the real one, because nothing
// gave the run a home of its own. `playwright.config.ts` now gives it one, and this teardown is what proves it: a spec
// that reaches past that home adds a file to the real one, and the run turns red instead of leaving the file behind.
import type { FullConfig } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, homeOf } from '../../scripts/secret-files.ts';

export default async function teardown(_config: FullConfig): Promise<void> {
  const problems: string[] = [];
  const runHome = process.env['YOUR_ATTENTION_BROWSER_HOME'];
  // `playwright.config.ts` sets this before any worker starts, so it is the folder the run wrote into. A teardown with
  // no such folder is reporting on a run whose home it cannot name, and it says so rather than passing silently.
  if (runHome !== undefined && runHome.startsWith(os.tmpdir())) {
    const run = check(runHome);
    if (run.stale.length > 0) problems.push(...run.lines.map((line) => `${line}\n  a browser spec wrote it into the home the run was given, so it is not writing only into its own temporary folder`));
  } else {
    problems.push('the browser run has no temporary home in YOUR_ATTENTION_HOME, so this check cannot tell where a spec wrote');
  }
  // The real home is the one #275 found the fixtures in. A live grant excuses its file, and nothing else does.
  const real = homeOf({});
  if (path.resolve(real) !== path.resolve(runHome ?? '')) {
    const home = check(real);
    if (home.stale.length > 0) problems.push(...home.lines.map((line) => `${line}\n  the browser suite reaches the real home, so this file is a spec's`));
  }
  // The run's home holds an inbox of its own, and a fixture that a spec answered into it would sit there with the rest.
  // The folder goes whatever the check found, since the report above carries every path a reader needs.
  if (runHome !== undefined && runHome.startsWith(os.tmpdir())) fs.rmSync(runHome, { recursive: true, force: true });
  if (problems.length > 0) {
    throw new Error(`the browser suite left a plaintext secret file behind, in a home that is not temporary. The report holds paths, never a value:\n${problems.join('\n')}`);
  }
}
