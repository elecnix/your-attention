// The helper that starts the hosted build for the other tests.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { startHosted, untilReady } from './wrangler-dev.ts';

describe('waiting for wrangler dev', () => {
  // A process that a signal ended has a signalCode, and its exitCode stays null.
  for (const [how, script] of [['exits', 'process.exit(1)'], ['is killed by a signal', "process.kill(process.pid, 'SIGKILL')"]] as const) {
    it(`fails at once when wrangler ${how}, with what it printed`, { timeout: 10_000 }, async () => {
      const dev = spawn(process.execPath, ['-e', script], { stdio: 'ignore' });
      await assert.rejects(untilReady(dev, () => 'its last words'), /did not start:\nits last words/);
    });
  }
});

describe('the address wrangler prints', () => {
  // Wrangler colors the address when FORCE_COLOR is set, as Playwright sets it for every test.
  it('is read from a colored line too', { timeout: 10_000 }, async () => {
    const dev = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
    const gone = setTimeout(() => dev.kill(), 2_000);
    try {
      assert.equal(await untilReady(dev, () => 'Ready on \x1b[32mhttp://127.0.0.1:41234\x1b[39m\n'), 'http://127.0.0.1:41234');
    } finally {
      clearTimeout(gone);
      dev.kill();
    }
  });
});

describe('starting wrangler dev', () => {
  // Another process can take any port this one lets go of before wrangler binds it. Here one always does (#682).
  it('serves the hosted build while every port the test lets go of is taken at once', { timeout: 120_000 }, async (t) => {
    const taken: net.Server[] = [];
    const close = net.Server.prototype.close;
    t.mock.method(net.Server.prototype, 'close', function (this: net.Server, done?: (e?: Error) => void) {
      const { port } = this.address() as net.AddressInfo;
      return close.call(this, () => { taken.push(net.createServer().listen(port, '127.0.0.1', () => done?.())); });
    });
    const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-wrangler-port-'));
    try {
      const dev = await startHosted(persist);
      try {
        assert.match(await (await fetch(`${dev.base}/`)).text(), /Create my inbox/);
      } finally {
        await dev.stop();
      }
    } finally {
      t.mock.restoreAll();
      for (const s of taken) s.close();
      fs.rmSync(persist, { recursive: true, force: true });
    }
  });
});
