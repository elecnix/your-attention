// Which `bash` pi runs, and whether this process can serve the reader that a rewritten command starts.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canRunReader, whoRunsBash, type BashOwner, type ToolInfo } from '../../src/integrations/pi/secret-shell.ts';

const MINE = '/home/me/.pi/agent/git/github.com/elecnix/your-attention/src/integrations/pi/extension.ts';
/** Another extension's entry, such as the one that registers `bash` first on an operator's machine. */
const THEIRS = '/home/me/.pi/agent/git/github.com/elecnix/pi-bg-tasks/index.ts';

describe('the bash tool of a pi session', () => {
  it('names the extension pi runs bash from, and admits when pi cannot say', () => {
    const cases: [string, ToolInfo[], BashOwner][] = [
      ['its own registration', [{ name: 'bash', sourceInfo: { path: MINE } }, { name: 'card_post', sourceInfo: { path: MINE } }], 'ours'],
      ['another extension that registered bash first, whose tool is then the one pi runs', [{ name: 'bash', sourceInfo: { path: THEIRS } }, { name: 'card_post', sourceInfo: { path: MINE } }], 'another'],
      ['a pi that reports no source, which keeps the tool it just registered', [{ name: 'bash' }, { name: 'card_post' }], 'unknown'],
      ['a built-in bash with no extension of its own in the list', [{ name: 'bash', sourceInfo: { path: 'builtin:bash' } }, { name: 'card_post' }], 'unknown'],
      ['a pi that lists no tools at all', [], 'unknown'],
    ];
    for (const [name, tools, want] of cases) assert.equal(whoRunsBash(tools), want, name);
  });
});

describe('the runtime a rewritten command starts', () => {
  it('runs the reader under a Node or Bun that strips types, and not under a compiled pi', () => {
    const cases: [string, boolean][] = [
      ['/usr/local/bin/node', true],
      ['C:\\Program Files\\nodejs\\node.exe', true],
      ['/Users/me/.bun/bin/bun', true],
      ['/Users/me/.local/bin/pi', false],
      ['', false],
      ['/Applications/Other.app/Contents/MacOS/pi-node', false],
    ];
    for (const [path, want] of cases) assert.equal(canRunReader(path), want, path);
  });
});
