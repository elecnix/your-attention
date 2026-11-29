import { defineConfig, devices } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A spec opens its own inbox in a folder of its own, and passes that folder to `serve`. This one covers the rest: the
// code a spec reaches that resolves a home for itself, such as a secret request answering into `homeDir()`. Without it
// that code falls back to `~/.your-attention`, which is how #275 found 218 fixture files in the real secrets folder on
// one machine and 119 on another.
//
// The runner loads this file in its own process before it starts a worker, so the folder made here reaches every worker,
// and `test/browser/teardown.ts` checks the same folder once the last spec has run. The marker says that this run made
// the folder: a worker that loads this file again keeps it, while a `YOUR_ATTENTION_HOME` that a person exported is
// replaced, so no run ever falls back to the real home.
const marker = 'YOUR_ATTENTION_BROWSER_HOME';
process.env[marker] ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ya-browser-home-'));
process.env['YOUR_ATTENTION_HOME'] = process.env[marker];

// Each spec file starts its own inbox, so the files run in parallel without sharing state.
export default defineConfig({
  testDir: 'test/browser',
  timeout: 30_000,
  fullyParallel: false,
  reporter: process.env['CI'] ? 'github' : 'list',
  globalTeardown: './test/browser/teardown.ts',
  use: { trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
