// A stand-in for herdr that records each command it gets, so a test reads the pane a click focused. It points
// HERDR_BIN_PATH at itself, which the inbox the test starts afterwards reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function herdrStandIn(): { focused: () => string[]; reset: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-herdr-'));
  const calls = path.join(dir, 'calls');
  const bin = path.join(dir, 'herdr');
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> '${calls}'\necho '{}'\n`, { mode: 0o755 });
  process.env['HERDR_BIN_PATH'] = bin;
  return {
    focused: () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []),
    reset: () => fs.rmSync(calls, { force: true }),
  };
}
