// Claude Code's folder: `CLAUDE_CONFIG_DIR` when the person set it, `<home>/.claude` otherwise. Every reader of its
// transcripts and handles takes the path from here, so none of them looks somewhere the harness no longer writes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { agentHandle } from '../../src/integrations/claude/agent-handle.ts';
import { claudeConfigDir } from '../../src/integrations/claude/config-dir.ts';
import { SessionName } from '../../src/integrations/claude/session-name.ts';

const made: string[] = [];
after(() => { for (const dir of made) fs.rmSync(dir, { recursive: true, force: true }); });

/** Run `f` with CLAUDE_CONFIG_DIR set, then put the environment back as it was. */
function withConfigDir(dir: string | undefined, f: () => void): void {
  const before = process.env['CLAUDE_CONFIG_DIR'];
  // The identity plugin's own folder moves a handle, and this test asks where the default one is read.
  const identity = process.env['CLAUDE_AGENT_IDENTITY_DIR'];
  delete process.env['CLAUDE_AGENT_IDENTITY_DIR'];
  if (dir === undefined) delete process.env['CLAUDE_CONFIG_DIR']; else process.env['CLAUDE_CONFIG_DIR'] = dir;
  try {
    f();
  } finally {
    if (before === undefined) delete process.env['CLAUDE_CONFIG_DIR']; else process.env['CLAUDE_CONFIG_DIR'] = before;
    if (identity !== undefined) process.env['CLAUDE_AGENT_IDENTITY_DIR'] = identity;
  }
}

/** A folder holding what Claude Code writes under its config folder: one transcript, and one session handle. */
function claudeFolder(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-config-'));
  made.push(dir);
  fs.mkdirSync(path.join(dir, 'projects', '-repo'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects', '-repo', 'sid-9.jsonl'), `${JSON.stringify({ type: 'ai-title', aiTitle: 'From the config dir' })}\n`);
  fs.mkdirSync(path.join(dir, 'handles'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'handles', 'sid-9'), 'cc-quiet-heron-12\n');
  return dir;
}

describe('Claude Code’s config folder', () => {
  it('is CLAUDE_CONFIG_DIR when it is set, and <home>/.claude otherwise', () => {
    assert.equal(claudeConfigDir('/Users/me', { CLAUDE_CONFIG_DIR: '/srv/claude' }), '/srv/claude');
    assert.equal(claudeConfigDir('/Users/me', { CLAUDE_CONFIG_DIR: '  /srv/claude  ' }), '/srv/claude');
    assert.equal(claudeConfigDir('/Users/me', {}), path.join('/Users/me', '.claude'));
    assert.equal(claudeConfigDir('/Users/me', { CLAUDE_CONFIG_DIR: '   ' }), path.join('/Users/me', '.claude'));
  });

  it('is where the session name and the agent handle are read from', () => {
    const dir = claudeFolder();
    withConfigDir(dir, () => {
      assert.equal(new SessionName('sid-9').read(), 'From the config dir');
      assert.equal(agentHandle('sid-9'), 'cc-quiet-heron-12');
    });
    // Without the variable both read the default folder, which holds nothing of this session.
    withConfigDir(undefined, () => {
      assert.equal(new SessionName('sid-9').read(), undefined);
      assert.equal(agentHandle('sid-9'), undefined);
    });
  });
});
