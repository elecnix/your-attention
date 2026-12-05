// The folder Claude Code keeps its own files in: its configuration, the transcripts it writes of each session, and the
// agent handles its identity plugin writes. `CLAUDE_CONFIG_DIR` moves that folder, and every reader here takes the path
// from this one place, so a reader cannot look somewhere the harness no longer writes.
import os from 'node:os';
import path from 'node:path';

/** Claude Code's folder on this machine: `CLAUDE_CONFIG_DIR` when the person set it, and `<home>/.claude` otherwise. */
export function claudeConfigDir(home: string = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const set = env['CLAUDE_CONFIG_DIR']?.trim();
  return set || path.join(home, '.claude');
}
