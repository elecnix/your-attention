// The check that fails a plaintext secret file in a home, proved with invented values only. #275 found 219 such files
// under one machine's `~/.your-attention/secrets/` and 123 under another's: leftovers of the layout #193 removed, and
// fixtures that a test answered into the real home. A check that reads no file is the point, so this suite writes a
// marker into a file and then asserts the report does not hold it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { SqliteStorage } from '../../src/adapters/sqlite.ts';
import type { SecretRecord } from '../../src/core/types.ts';
import { check, fileHolds, secretFiles, staleFiles } from '../../scripts/secret-files.ts';

const MARKER = 'invented-value-that-must-never-be-reported';

/** A home with the given files, each holding the marker, and the way to remove it. */
function home(files: string[], testFiles: Record<string, string> = {}): { home: string; root: string; done: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-secret-files-'));
  for (const file of files) {
    const full = path.join(dir, 'secrets', ...file.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, MARKER);
  }
  const root = path.join(dir, 'repo');
  fs.mkdirSync(path.join(root, 'test'), { recursive: true });
  for (const [file, text] of Object.entries(testFiles)) fs.writeFileSync(path.join(root, 'test', file), text);
  return { home: dir, root, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** The record of a grant the inbox holds live, or one that ended, written to the home's database as the inbox keeps it. */
function grant(home: string, record: Partial<SecretRecord> & Pick<SecretRecord, 'agent' | 'name' | 'card'>): void {
  const store = new SqliteStorage(path.join(home, 'inbox.sqlite'));
  try {
    const full: SecretRecord = {
      id: 's1', token: 't1', field: 'value', receivedAt: 1_000, expiresAt: 4_000, ceiling: 5_000, opens: 0,
      scope: 'session', case: 'c1', state: 'live', ...record,
    };
    store.put('secrets', full.id, full);
  } finally {
    store.close();
  }
}

describe('a plaintext secret file in a home', () => {
  it('fails under the layout #193 removed, and the report says the path and never what the file holds', () => {
    const { home: dir, root, done } = home(['claude_2f19801a/card-8f20ff50/WORKOS_STAFF_API_KEY', 'claude_2f19801a/HA_TOKEN']);
    try {
      const result = check(dir, root);
      assert.equal(result.stale.length, 2);
      assert.deepEqual(result.stale.map((s) => s.kind), ['pre-#193 leftover', 'pre-#193 leftover']);
      assert.deepEqual(result.stale.map((s) => s.file), ['secrets/claude_2f19801a/HA_TOKEN', 'secrets/claude_2f19801a/card-8f20ff50/WORKOS_STAFF_API_KEY']);
      assert.ok(!result.lines.join('\n').includes(MARKER), 'the report never holds a value');
      assert.ok(!JSON.stringify(result.stale).includes(MARKER), 'a finding never holds a value');
    } finally { done(); }
  });

  it('passes a file that a live grant names, and fails the same file once the grant expires', () => {
    const { home: dir, root, done } = home(['pi_01a2/card-33f3addc/LUKS_PASSPHRASE']);
    try {
      grant(dir, { agent: 'pi:01a2', name: 'LUKS_PASSPHRASE', card: '33f3addc', expiresAt: Date.now() + 60_000 });
      assert.equal(check(dir, root).stale.length, 0);
      const later = staleFiles(dir, { now: Date.now() + 120_000 });
      assert.equal(later.length, 1, 'a grant past its ceiling names nothing');
      assert.equal(later[0]?.kind, 'pre-#193 leftover');
    } finally { done(); }
  });

  it('recognises a test fixture by the agent ids the test suite uses', () => {
    const { home: dir, root, done } = home(['s-secret/card-6f8f3397/DEMO_TOKEN'], {
      'answering.spec.ts': "await askSecret(secrets, { agent: 's-secret', name: 'DEMO_TOKEN' });",
    });
    try {
      const result = check(dir, root);
      assert.equal(result.stale.length, 1);
      assert.equal(result.stale[0]?.kind, 'test fixture');
      assert.match(result.lines.join('\n'), /s-secret/);
    } finally { done(); }
  });

  // A pi session's agent id is `pi:01a2…`, and the layout #193 removed wrote the folder with `_` for `:` (agentFolder).
  it('recognises a fixture whose agent id holds a colon, which the old layout wrote with an underscore', () => {
    const { home: dir, root, done } = home(['pi_01a2/card-0a538243/LUKS_PASSPHRASE'], {
      'pi-extension.test.ts': "await h.postAsAgent({ id: 'x', agent: 'pi:01a2', title: 'Which schema?' });",
    });
    try {
      const result = check(dir, root);
      assert.equal(result.stale.length, 1);
      assert.equal(result.stale[0]?.kind, 'test fixture');
      assert.match(result.lines.join('\n'), /test fixture: secrets\/pi_01a2/);
    } finally { done(); }
  });

  it('fails a path no layout explains, rather than guessing which grant wrote it', () => {
    const { home: dir, root, done } = home(['one-name-only']);
    try {
      const result = check(dir, root);
      assert.equal(result.stale.length, 1);
      assert.equal(result.stale[0]?.kind, 'unknown layout');
    } finally { done(); }
  });

  it('answers nothing for a home with no secrets folder', () => {
    const { home: dir, root, done } = home([]);
    try {
      assert.deepEqual(secretFiles(dir), []);
      assert.equal(check(dir, root).stale.length, 0);
    } finally { done(); }
  });

  // Windows needs a privilege for a symlink, and the check never follows one on any system.
  it('lists a linked folder as one entry, and walks no further', { skip: process.platform === 'win32' ? 'a symlink needs a privilege that a test runner lacks' : false }, () => {
    const { home: dir, root, done } = home([]);
    try {
      const outside = path.join(dir, 'outside');
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, 'VALUE'), MARKER);
      fs.mkdirSync(path.join(dir, 'secrets', 'agent'), { recursive: true });
      fs.symlinkSync(outside, path.join(dir, 'secrets', 'agent', 'linked'));
      assert.deepEqual(secretFiles(dir).map((f) => f.file), ['secrets/agent/linked']);
      assert.equal(check(dir, root).stale.length, 1, 'the link is reported, and the file it points at is never read');
    } finally { done(); }
  });
});

describe('the inbox key in a home', () => {
  const KEY = 'K'.repeat(42) + 'g';
  const keyHome = (files: Record<string, string>, modes: Record<string, number> = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-key-files-'));
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text, { mode: modes[file] ?? 0o600 });
      fs.chmodSync(path.join(dir, file), modes[file] ?? 0o600);
    }
    return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
  };
  /** What the check reports for a home with these files, and their modes. */
  const checked = (files: Record<string, string>, modes: Record<string, number> = {}) => {
    const h = keyHome(files, modes);
    try { return check(h.dir); } finally { h.done(); }
  };
  const pairing = (file: string) => ({ [file]: JSON.stringify({ url: 'https://a', token: 't', key: KEY }) });

  it('passes a key that sits in client.json, mode 0600, and nowhere else', () => {
    assert.deepEqual(checked({ ...pairing('client.json'), 'claude-channel.log': 'connected\n' }).stale, []);
  });

  it('fails a key in a log a session wrote, and the report names the file, never the key', () => {
    const r = checked({ ...pairing('owner.json'), 'logs/pi-extension.log': `opened with ${KEY}\n` });
    assert.deepEqual(r.stale.map((s) => [s.file, s.kind]), [['logs/pi-extension.log', 'inbox key outside its pairing']]);
    assert.equal(r.lines.join('\n').includes(KEY), false);
  });

  it('finds a key in a file of any size, across the boundary of the parts it reads', () => {
    // The scan reads a file in parts, so a big log is read whole without holding it in memory, and a key that straddles
    // two parts is still found.
    const h = keyHome({ 'big.log': `${'x'.repeat(100)}${KEY}${'y'.repeat(100)}` });
    try {
      const file = path.join(h.dir, 'big.log');
      for (const part of [16, 50, 120, 1 << 20]) assert.equal(fileHolds(file, [KEY], part), true, `parts of ${part} bytes`);
      assert.equal(fileHolds(file, ['Z'.repeat(42) + 'A'], 16), false);
    } finally {
      h.done();
    }
  });

  it('never opens a file in the secrets folder, which the check only lists by name', () => {
    // A file there holding the key would be found only by reading it, so its absence from the key findings shows that
    // the scan did not open it.
    assert.deepEqual(checked({ ...pairing('client.json'), 'secrets/left-over': `x ${KEY} y` }).stale.filter((s) => s.kind === 'inbox key outside its pairing'), []);
  });

  it('finds the key of a pairing file that does not parse, so a copy of it in a log is still reported', () => {
    // The JSON is broken, but the 43 characters of the key are in it: the scan takes them from the text.
    const r = checked({ 'client.json': `{"url": "https://a", "token": "t", "key": "${KEY}",}`, 'logs/leak.log': `x ${KEY} y` });
    assert.deepEqual(r.stale.map((s) => [s.file, s.kind]), [['logs/leak.log', 'inbox key outside its pairing']]);
  });

  it('reports a keyless pairing file that other users can read, since the file holds the key once this machine pairs', { skip: process.platform === 'win32' ? 'mode bits do not stop this user from reading' : false }, () => {
    assert.deepEqual(checked({ 'client.json': JSON.stringify({ url: 'https://a', token: 't' }) }, { 'client.json': 0o644 }).stale.map((s) => [s.file, s.kind]), [['client.json', 'inbox key file mode']]);
  });

  it('reports a pairing file that does not parse and that other users can read, since it may hold the key', { skip: process.platform === 'win32' ? 'mode bits do not stop this user from reading' : false }, () => {
    assert.deepEqual(checked({ 'client.json': '{"url": "https://a", "token": "t",}' }, { 'client.json': 0o644 }).stale.map((s) => [s.file, s.kind]), [['client.json', 'inbox key file mode']]);
  });

  it('reports a file or a folder it cannot read, by path, and goes on with the rest', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'mode bits do not stop this user from reading' : false }, () => {
    const h = keyHome({ ...pairing('client.json'), 'locked.log': 'x', 'shut/inner.log': 'y', 'logs/leak.log': `with ${KEY}` });
    try {
      fs.chmodSync(path.join(h.dir, 'locked.log'), 0o000);
      fs.chmodSync(path.join(h.dir, 'shut'), 0o000);
      const r = check(h.dir);
      assert.deepEqual(r.stale.map((s) => [s.file, s.kind]).sort(), [['locked.log', 'unread by the key scan'], ['logs/leak.log', 'inbox key outside its pairing'], ['shut', 'unread by the key scan']]);
    } finally {
      fs.chmodSync(path.join(h.dir, 'shut'), 0o700);
      h.done();
    }
  });

  it('fails a pairing file that holds a key and that other users can read', { skip: process.platform === 'win32' }, () => {
    assert.deepEqual(checked(pairing('client.json'), { 'client.json': 0o644 }).stale.map((s) => [s.file, s.kind]), [['client.json', 'inbox key file mode']]);
  });
});

describe('the linear-key file of a home', () => {
  it('passes at mode 0600, and fails at a wider one without reading it', { skip: process.platform === 'win32' }, () => {
    const { home: dir, root, done } = home([]);
    try {
      const file = path.join(dir, 'linear-key');
      fs.writeFileSync(file, MARKER, { mode: 0o600 });
      assert.deepEqual(check(dir, root).stale, []);
      fs.chmodSync(file, 0o640);
      const result = check(dir, root);
      assert.deepEqual(result.stale.map((s) => [s.file, s.kind]), [['linear-key', 'linear key file mode']]);
      assert.match(result.lines.join('\n'), /only mode 600 keeps other users out/);
      assert.ok(!result.lines.join('\n').includes(MARKER), 'the report never holds a value');
    } finally { done(); }
  });
});
