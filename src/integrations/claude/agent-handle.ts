// The handle an identity plugin gives a Claude Code session, such as `cc-keen-serval-92`, so a card can say which of
// the sessions started in one `main` checkout asks. Claude Code names a session after the last part of its working
// directory plus two characters, so every session in `main` carries the same `main-9c`.
// The plugin's SessionStart hook writes the handle to a file per session, and nothing else records it.
import fs from 'node:fs';
import path from 'node:path';
import { claudeConfigDir } from './config-dir.ts';

/** The folder the hook writes a session's handle into. `CLAUDE_AGENT_IDENTITY_DIR` moves it, as the plugin documents. */
function folder(): string {
  return process.env['CLAUDE_AGENT_IDENTITY_DIR']?.trim() || path.join(claudeConfigDir(), 'handles');
}

/**
 * The handle of `session`, or undefined when no identity plugin gave it one. It is read on each use, because a session
 * that started before this reader did still has the file its hook wrote, and a read costs one small file.
 */
export function agentHandle(session: string): string | undefined {
  if (!/^[\w-]+$/.test(session)) return undefined;
  try {
    const handle = fs.readFileSync(path.join(folder(), session), 'utf8').trim();
    return /^[\w-]{1,64}$/.test(handle) ? handle : undefined;
  } catch {
    return undefined;
  }
}
