// The reference spawner's own rules, which the inbox cannot check: it starts a session only for the person, on a host
// it serves, from a transcript it finds, and a key it saw again returns its first outcome.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { handleStart, which, type StartDeps, type Step } from '../../examples/spawner/spawner.ts';
import type { StartFrame } from '../../src/core/types.ts';

const frame = (change: Partial<StartFrame> = {}): StartFrame => ({
  type: 'start', id: 's_1', key: 'c1:c1', card: 'c1', agent: 'claude:8d93', harness: 'claude', session: '8d93', host: 'hawthorne',
  origin: { cwd: import.meta.dirname }, by: 'person', why: 'command', at: 1, ...change,
});

function deps(change: Partial<StartDeps> = {}) {
  const launched: string[][] = [];
  const records = new Map<string, { id: string; steps: Step[] }>();
  const d: StartDeps = {
    hosts: ['hawthorne'],
    self: 'hawthorne',
    harnesses: ['claude', 'pi'],
    transcript: (harness, session) => (session === '8d93' ? { cwd: '/work' } : undefined),
    live: () => false,
    launch: async (name, cwd, argv) => { launched.push([name, cwd, ...argv]); return `tmux:${name}`; },
    recall: (key) => records.get(key),
    remember: (key, id, steps) => { records.set(key, { id, steps }); },
    ...change,
  };
  return { d, launched, records };
}

const types = (steps: Record<string, unknown>[]) => steps.map((s) => s['type']);

describe('the reference spawner', () => {
  it('accepts, resumes the session in tmux, and reports where it runs', async () => {
    const { d, launched } = deps();
    const steps = await handleStart(frame(), d, () => {});
    assert.deepEqual(types(steps), ['start-accepted', 'start-started']);
    assert.equal(steps[1]?.['place'], 'tmux:ya-8d93');
    assert.deepEqual(launched, [['ya-8d93', import.meta.dirname, 'claude', '--resume', '8d93']]);
  });

  it('resumes a pi session by its id', async () => {
    const { d, launched } = deps();
    await handleStart(frame({ harness: 'pi', agent: 'pi:8d93' }), d, () => {});
    assert.deepEqual(launched[0]?.slice(2), ['pi', '--session', '8d93']);
  });

  it('returns its first outcome for a key it saw again, and starts nothing', async () => {
    const { d, launched } = deps();
    const first = await handleStart(frame(), d, () => {});
    const again = await handleStart(frame(), d, () => {});
    assert.deepEqual(again, first);
    assert.equal(launched.length, 1);
  });

  it('refuses a request not from the person, for a host it does not serve, or for a session id it cannot use', async () => {
    for (const f of [frame({ by: 'agent' as 'person' }), frame({ host: 'vandenberg', key: 'k2' }), frame({ session: '../etc', key: 'k3' })]) {
      const { d, launched } = deps();
      const steps = await handleStart(f, d, () => {});
      assert.deepEqual(steps.map((s) => [s['type'], s['reason']]), [['start-refused', 'not allowed']]);
      assert.equal(launched.length, 0);
    }
  });

  it('refuses with the reason the protocol names: no transcript, no harness, or a copy already running', async () => {
    assert.equal((await handleStart(frame({ session: 'unknown' }), deps().d, () => {}))[0]?.['reason'], 'no such agent');
    assert.equal((await handleStart(frame({ harness: 'opencode' }), deps().d, () => {}))[0]?.['reason'], 'harness missing');
    assert.equal((await handleStart(frame(), deps({ live: () => true }).d, () => {}))[0]?.['reason'], 'already live');
  });

  it('refuses a harness name that only the prototype of its table has, without throwing', async () => {
    for (const harness of ['__proto__', 'constructor', 'toString']) {
      const steps = await handleStart(frame({ harness, key: harness }), deps().d, () => {});
      assert.deepEqual(steps.map((s) => [s['type'], s['reason']]), [['start-refused', 'harness missing']]);
    }
  });

  it('launches once for two frames of one key that arrive before the first step, and both get its outcome', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const { d, launched } = deps({ live: async () => { await gate; return false; } });
    const first = handleStart(frame(), d, () => {});
    const second = handleStart(frame({ id: 's_2' }), d, () => {});
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(launched.length, 1);
    assert.deepEqual(types(a), ['start-accepted', 'start-started']);
    assert.deepEqual(types(b), types(a));
    assert.deepEqual(b.map((s) => s['id']), ['s_2', 's_2']);
  });

  it('finds a harness on Windows by the extensions PATHEXT lists, where a file has no execute bit', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-which-'));
    try {
      fs.writeFileSync(path.join(dir, 'claude.cmd'), '@exit /b 0\r\n');
      fs.writeFileSync(path.join(dir, 'pi'), '', { mode: 0o644 });
      const win = { PATH: `C:\\nowhere;${dir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      assert.equal(which('claude', win, 'win32'), path.join(dir, 'claude.cmd'));
      assert.equal(which('pi', win, 'win32'), undefined, 'a name with no PATHEXT extension is not a command there');
      // Windows has no execute bit to take away, so the POSIX rule is checked where it exists.
      if (process.platform === 'win32') return;
      const posix = { PATH: `/nowhere:${dir}` };
      assert.equal(which('pi', posix, 'linux'), undefined, 'a file without the execute bit is not a command');
      fs.chmodSync(path.join(dir, 'pi'), 0o755);
      assert.equal(which('pi', posix, 'linux'), path.join(dir, 'pi'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a launch that failed after it accepted', async () => {
    const { d } = deps({ launch: async () => { throw new Error('tmux exited with code 1'); } });
    const steps = await handleStart(frame(), d, () => {});
    assert.deepEqual(types(steps), ['start-accepted', 'start-failed']);
    assert.match(String(steps[1]?.['detail']), /code 1/);
  });
});
