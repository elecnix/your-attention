// The folder the seal key store and the Claude Code secret socket keep their files in: mode 0700, this user's, never a link.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { privateDir } from '../../src/node/private-dir.ts';

describe('a private folder', () => {
  it('brings a folder the owner cannot write back to 0700', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs file modes that bind this user' : false }, () => {
    const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ya-private-'));
    try {
      const dir = path.join(base, 'keys');
      fs.mkdirSync(dir, { mode: 0o500 });
      fs.chmodSync(dir, 0o500);
      privateDir(dir);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    } finally {
      fs.chmodSync(path.join(base, 'keys'), 0o700);
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('refuses a link, so nothing is written where it leads', { skip: process.platform === 'win32' ? 'needs symlinks' : false }, () => {
    const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ya-private-'));
    try {
      fs.mkdirSync(path.join(base, 'elsewhere'));
      fs.symlinkSync(path.join(base, 'elsewhere'), path.join(base, 'keys'));
      assert.throws(() => privateDir(path.join(base, 'keys')), /is not a folder/);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
