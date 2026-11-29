// Which `bash` pi runs, and whether this process can serve the reader that a rewritten command starts.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { canRunReader, whoRunsBash } from '../../src/integrations/pi/secret-shell.ts';

describe('the bash tool of a pi session', () => {
  it('says pi runs this extension\'s bash when the registration pi reports is its own', () => {
    const mine = '/home/me/.pi/agent/git/github.com/elecnix/your-attention/src/integrations/pi/extension.ts';
    assert.equal(whoRunsBash([
      { name: 'bash', sourceInfo: { path: mine } },
      { name: 'card_post', sourceInfo: { path: mine } },
    ]), 'ours');
  });

  it('names another extension when it registered bash first, since that is the one pi runs', () => {
    assert.equal(whoRunsBash([
      { name: 'bash', sourceInfo: { path: '/home/me/.pi/agent/git/github.com/elecnix/pi-bg-tasks/src/tools/bash.ts' } },
      { name: 'card_post', sourceInfo: { path: '/home/me/.pi/agent/git/github.com/elecnix/your-attention/src/integrations/pi/extension.ts' } },
    ]), 'another');
  });

  it('says it cannot tell when pi reports no source, so the caller keeps the tool it registered', () => {
    assert.equal(whoRunsBash([{ name: 'bash' }, { name: 'card_post' }]), 'unknown');
    assert.equal(whoRunsBash([{ name: 'bash', sourceInfo: { path: 'builtin:bash' } }, { name: 'card_post' }]), 'unknown');
    assert.equal(whoRunsBash([]), 'unknown');
  });
});

describe('the runtime a rewritten command starts', () => {
  it('runs the reader under a Node or Bun that strips types', () => {
    assert.equal(canRunReader('/usr/local/bin/node'), true);
    assert.equal(canRunReader('C:\\Program Files\\nodejs\\node.exe'), true);
    assert.equal(canRunReader('/Users/me/.bun/bin/bun'), true);
  });

  it('cannot under the standalone executable a package manager builds, which would run pi again', () => {
    assert.equal(canRunReader('/Users/me/.local/bin/pi'), false);
    assert.equal(canRunReader(''), false);
    assert.equal(canRunReader('/Applications/Other.app/Contents/MacOS/pi-node'), false);
  });
});
