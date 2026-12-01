// What the Claude Code channel can know, when it writes the answer, about how a granted value reaches a Bash command:
// the plugin's own hooks file, and whether a hook of the session has called the channel's socket.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { claudeDelivery, readPluginCarrier, type Heard } from '../../src/integrations/claude/carrier.ts';

const silent: Heard = { pre: false, post: false };

/** A plugin tree with `hooks` as hooks.json's `hooks` object, and a manifest at `version`. */
function plugin(hooks: Record<string, unknown> | undefined, version = '9.9.9'): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-plugin-'));
  fs.mkdirSync(path.join(root, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(root, '.claude-plugin'), { recursive: true });
  if (hooks) fs.writeFileSync(path.join(root, 'hooks', 'hooks.json'), JSON.stringify({ hooks }));
  fs.writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'your-attention', version }));
  return root;
}

const hook = (mode: string): { type: string; command: string; timeout: number } => ({ type: 'command', command: `node "\${CLAUDE_PLUGIN_ROOT}/bin/claude-plugin-runner.js" claude-hook ${mode}`, timeout: 10 });
const secretPre = { PreToolUse: [{ matcher: 'Bash', hooks: [hook('secret-pre')] }] };
const secretPost = { PostToolUse: [{ matcher: '*', hooks: [hook('secret-post')] }] };
const carrierHooks = { ...secretPre, ...secretPost };
/** The hooks of the plugin installed before #193: the AskUserQuestion ones alone. */
const askOnly = {
  PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [hook('ask-pre')] }],
  PostToolUse: [{ matcher: 'AskUserQuestion', hooks: [hook('ask-post')] }],
};

describe('reading the plugin that started the channel', () => {
  it('finds the version and both hooks that carry a granted value', () => {
    const root = plugin(carrierHooks, '1.2.3');
    assert.deepEqual(readPluginCarrier(root), { root, version: '1.2.3', registered: true });
  });

  it('reports a plugin whose hooks file registers neither, which is the plugin installed before #193', () => {
    const root = plugin(askOnly, '0.1.1');
    assert.deepEqual(readPluginCarrier(root), { root, version: '0.1.1', registered: false });
  });

  it('needs both hooks, so a plugin that masks every tool but never rewrites a Bash command carries nothing', () => {
    assert.equal(readPluginCarrier(plugin(secretPost, '1.0.0'))?.registered, false);
    assert.equal(readPluginCarrier(plugin(secretPre, '1.0.0'))?.registered, false);
    // secret-pre on another tool than Bash never reaches a command.
    assert.equal(readPluginCarrier(plugin({ PreToolUse: [{ matcher: 'Read', hooks: [hook('secret-pre')] }], ...secretPost }))?.registered, false);
    // secret-post behind a matcher that leaves a tool out leaves that tool's output unmasked.
    assert.equal(readPluginCarrier(plugin({ ...secretPre, PostToolUse: [{ matcher: 'Bash|Read', hooks: [hook('secret-post')] }] }))?.registered, false);
  });

  it('reads a hooks file that parses but has another shape as no hook, rather than throwing at the channel start', () => {
    // A plugin folder whose file writes a null entry, an entry that isn't an object, or a hook list as an object must
    // give `none`, never stop the channel: readPluginCarrier runs at module scope in channel.ts.
    const broken = {
      PreToolUse: [null, 'text', { matcher: 'Bash', hooks: { command: 'node x claude-hook secret-pre' } }, { matcher: 'Bash', hooks: [null, { command: 42 }] }],
      PostToolUse: 'not a list',
    } as unknown as Record<string, unknown>;
    const root = plugin(broken, '3.0.0');
    assert.deepEqual(readPluginCarrier(root), { root, version: '3.0.0', registered: false });
  });

  it('reports what it cannot read rather than guessing: no root, no hooks file, or a hooks file that is not JSON', () => {
    assert.equal(readPluginCarrier(undefined), undefined);
    assert.equal(readPluginCarrier(path.join(os.tmpdir(), 'ya-no-such-plugin')), undefined);
    const broken = plugin(carrierHooks);
    fs.writeFileSync(path.join(broken, 'hooks', 'hooks.json'), '{ not json');
    assert.equal(readPluginCarrier(broken), undefined);
    // A plugin with no manifest still says which hooks it registers.
    const bare = plugin(carrierHooks);
    fs.rmSync(path.join(bare, '.claude-plugin', 'plugin.json'));
    assert.deepEqual(readPluginCarrier(bare), { root: bare, registered: true });
  });
});

describe('the delivery the Claude Code channel states when a value is granted', () => {
  it('promises a command the value once a hook of this session has called in, not before', () => {
    const root = plugin(carrierHooks, '0.2.0');
    const carrier = readPluginCarrier(root);
    assert.deepEqual(claudeDelivery({ pre: true, post: false }, carrier), { state: 'environment' });
    assert.deepEqual(claudeDelivery({ pre: false, post: true }, carrier), { state: 'environment' }, 'secret-post runs on the card_post result, so the hooks of the session are alive');
    assert.equal(claudeDelivery(silent, carrier)?.state, 'unknown', 'the file registers the hooks and nothing ran them');
  });

  it('never promises a command the value when the plugin registers no hook to hand it on', () => {
    const root = plugin(askOnly, '0.1.1');
    const carrier = readPluginCarrier(root);
    const said = claudeDelivery(silent, carrier);
    assert.equal(said.state, 'none');
    // The sentence a model reads has to say that nothing carries it, and name the one action that changes that.
    assert.match(said.text ?? '', /version 0\.1\.1/);
    assert.match(said.text ?? '', /registers no secret-pre hook on Bash and no secret-post hook on every tool/);
    assert.match(said.text ?? '', /those hooks are what hand a granted value to a command/, 'the reason names what is missing');
    assert.match(said.text ?? '', /claude plugin update your-attention/);
    assert.match(said.text ?? '', /restart the session/);
  });

  it('does not promise on a live secret-post alone when the plugin registers no secret-pre, since masking never hands a value on', () => {
    const root = plugin(secretPost, '1.0.0');
    assert.equal(claudeDelivery({ pre: false, post: true }, readPluginCarrier(root))?.state, 'none');
  });

  it('says the plugin is missing when the channel knows no plugin, and that no hook called in', () => {
    const said = claudeDelivery(silent, undefined);
    assert.equal(said.state, 'none');
    assert.match(said.text ?? '', /cli plugin install your-attention|claude plugin install your-attention/);
  });

  it('takes a call from secret-pre over a plugin whose hooks file reads false, since the hook that rewrites a command ran', () => {
    assert.deepEqual(claudeDelivery({ pre: true, post: false }, readPluginCarrier(plugin(askOnly))), { state: 'environment' });
  });
});
