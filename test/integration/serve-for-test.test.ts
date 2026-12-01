// The harness that starts `your-attention serve` for a test. When the inbox does not come up, the failure has to say why:
// the first test of a Windows run failed with a bare "timed out", and nothing it left said which step the inbox was on.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { serveForTest, startDeadline, until, type CliServer } from './harness.ts';

/** A module loaded ahead of the CLI that blocks the thread it starts on, so the inbox reaches its first write late.
 * The file URL keeps a space out of NODE_OPTIONS, which splits on one. */
function stallsFor(env: NodeJS.ProcessEnv, yaHome: string, ms: number): void {
  const stall = path.join(yaHome, 'stall.mjs');
  fs.mkdirSync(yaHome, { recursive: true });
  fs.writeFileSync(stall, `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms});\n`);
  env['NODE_OPTIONS'] = `--import=${pathToFileURL(stall).href}`;
}

describe('the deadline a starting inbox gets', () => {
  it('is generous when CI is set and tight on a laptop, and a test that sets startMs gets its own', () => {
    assert.equal(startDeadline(undefined, { CI: 'true' }).ms, 60_000, 'a shared runner starts an inbox more slowly than a laptop');
    assert.equal(startDeadline(undefined, { CI: '1' }).ms, 60_000);
    assert.equal(startDeadline(undefined, {}).ms, 5000, 'a laptop keeps the tight wait, so a hang shows in seconds');
    assert.equal(startDeadline(undefined, { CI: '' }).ms, 5000, 'an empty CI is not a CI run');
    assert.equal(startDeadline(undefined, { CI: 'false' }).ms, 5000);
    assert.deepEqual(startDeadline(1200, { CI: 'true' }), startDeadline(1200, {}), 'a test that exercises a short deadline keeps its own, whether or not CI is set');
    assert.equal(startDeadline(1200, { CI: 'true' }).ms, 1200);
    for (const [startMs, env] of [[undefined, { CI: 'true' }], [undefined, {}], [1200, {}]] as const) {
      const why = startDeadline(startMs, env).why;
      assert.ok(why.length > 20, `the deadline says why it is what it is: ${why}`);
      assert.doesNotMatch(why, /\.$/, 'the reason is a phrase the message completes');
    }
  });
});

describe('starting an inbox for a test', () => {
  it('fails at once with the exit code and what the inbox printed when it exits before it writes server.json', async () => {
    const started = Date.now();
    // A folder where the database file goes makes the store fail to open, so the inbox exits during its start.
    const failure = await serveForTest('ya-dies-', async (_env, yaHome) => { fs.mkdirSync(path.join(yaHome, 'inbox.sqlite'), { recursive: true }); })
      .then(() => undefined, (e: unknown) => e as Error);
    assert.ok(failure, 'the start fails');
    assert.match(failure.message, /your-attention serve exited with code 1 before it wrote .*server\.json/);
    assert.match(failure.message, /It printed: [\s\S]*unable to open database file/, 'the message carries what the inbox printed');
    assert.ok(Date.now() - started < 4000, `the failure comes when the inbox exits, not at the deadline: ${Date.now() - started} ms`);
  });

  it('names the file, the deadline and its reason, the running process and the files of its home when a live inbox writes no server.json', async () => {
    const failure = await serveForTest('ya-stalls-', (env, yaHome) => stallsFor(env, yaHome, 30_000), { startMs: 1000 })
      .then(() => undefined, (e: unknown) => e as Error);
    assert.ok(failure, 'the start fails');
    assert.match(failure.message, /your-attention serve wrote no .*server\.json in 1000 ms/);
    assert.match(failure.message, /startMs/, 'the message says the test asked for this deadline');
    assert.match(failure.message, /still running as pid \d+/);
    assert.match(failure.message, /The inbox's home .* does not exist|Its home holds/, 'the message says what the inbox left in its home');
  });

  it('lets a start that misses the laptop deadline finish inside the generous one CI gets', async () => {
    const started = Date.now();
    const saved = process.env['CI'];
    process.env['CI'] = 'true';
    let server: CliServer | undefined;
    try {
      server = await serveForTest('ya-slow-', (env, yaHome) => stallsFor(env, yaHome, 6000));
      const waited = Date.now() - started;
      assert.ok(waited > 5000, `the start took longer than the laptop deadline: ${waited} ms`);
      assert.match(server.read('server.json'), /"url"/, 'the inbox wrote its address');
      assert.equal(((await (await fetch(`${server.url}/v1/info`)).json()) as { name: string }).name, 'your-attention', 'the inbox answers');
    } finally {
      if (saved === undefined) delete process.env['CI']; else process.env['CI'] = saved;
      await server?.close();
    }
  });

  it('starts every server of the integration suite through the harness, which decides the deadline in one place', () => {
    const dir = import.meta.dirname;
    const own = fs.globSync('*.test.ts', { cwd: dir })
      .filter((file) => file !== path.basename(import.meta.filename))
      .filter((file) => fs.readFileSync(path.join(dir, file), 'utf8').includes("'serve', '--port'"));
    assert.deepEqual(own, [], 'a test that starts a server waits through startServe, so the next slow start is fixed everywhere at once');
  });
});

describe('waiting for a condition', () => {
  it('names what it waited for and for how long', async () => {
    const failure = await until(() => undefined, 100, 'the answer line').then(() => undefined, (e: unknown) => e as Error);
    assert.match(failure?.message ?? '', /timed out after \d+ ms of 100 ms waiting for the answer line/);
    const unnamed = await until((): undefined => undefined, 100).then(() => undefined, (e: unknown) => e as Error);
    assert.match(unnamed?.message ?? '', /timed out after \d+ ms of 100 ms waiting for \(\) => undefined/, 'an unnamed wait shows its check');
  });
});
