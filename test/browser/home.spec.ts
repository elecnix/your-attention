// The run's home is temporary, and it is the same folder for every spec, so nothing a spec resolves for itself can
// reach `~/.your-attention`. #275 found 218 fixture files there on one machine and 119 on another, every one of them a
// secret a spec answered into the real home because the suite had none of its own.
import { expect, test } from '@playwright/test';
import os from 'node:os';
import path from 'node:path';
import { homeDir } from '../../src/node/home.ts';

test('the run gives every spec a temporary home, never the real one', () => {
  expect(process.env['YOUR_ATTENTION_BROWSER_HOME']).toBeTruthy();
  expect(path.resolve(homeDir())).toBe(path.resolve(process.env['YOUR_ATTENTION_BROWSER_HOME']!));
  expect(path.resolve(homeDir()).startsWith(path.resolve(os.tmpdir()))).toBe(true);
  expect(path.resolve(homeDir())).not.toBe(path.join(os.homedir(), '.your-attention'));
});
