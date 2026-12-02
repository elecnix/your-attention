// The workspace a herdr pane sits in, read ahead of the moment a session reports where it runs: herdr answers over a
// child process, and a connection builds its origin synchronously every 20 seconds.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { workspaceWatch } from '../../src/integrations/herdr/place.ts';
import type { Herdr } from '../../src/integrations/herdr/blocked.ts';

/** herdr, as the three calls herdrPlace makes answer: a pane, its tab, and its workspace, each with a label. */
const herdr = (workspace: string, calls: string[] = []): Herdr => (...args) => {
  calls.push(args.join(' '));
  const [kind, verb, flag, id] = args;
  if (kind === 'pane' && verb === 'current') return Promise.resolve(JSON.stringify({ result: { pane: { tab_id: 't1', workspace_id: 'w1' } } }));
  if (kind === 'tab' && verb === 'get') return Promise.resolve(JSON.stringify({ result: { tab: { label: `${id}-tab` } } }));
  if (kind === 'workspace' && verb === 'get') return Promise.resolve(JSON.stringify({ result: { workspace: { label: workspace } } }));
  return Promise.reject(new Error(`herdr answered nothing for ${flag} ${id}`));
};

const settle = () => new Promise((done) => setTimeout(done, 5));

describe('the workspace of a pane, read ahead of the origin that carries it', () => {
  it('answers nothing until herdr has, then the label the workspace shows', async () => {
    const calls: string[] = [];
    const of = workspaceWatch('w3:p2', herdr('Devex', calls), 0);
    assert.equal(of(), undefined, 'an origin built before the first answer names no workspace');
    await settle();
    assert.equal(of(), 'Devex');
    assert.deepEqual(calls.slice(0, 3), ['pane current --pane w3:p2', 'tab get t1', 'workspace get w1']);
  });

  it('reads again when asked after its interval, so a session the person moves is grouped where it runs now', async () => {
    let label = 'Devex';
    const calls: string[] = [];
    const flipping: Herdr = (...args) => {
      const base = herdr(label, calls);
      return base(...args);
    };
    const of = workspaceWatch('w3:p2', flipping, 0);
    await settle();
    assert.equal(of(), 'Devex');
    label = 'Docs';
    await settle();
    assert.equal(of(), 'Docs', 'the workspace the pane sits in now, not the one it started in');
  });

  it('answers nothing for a pane herdr cannot place, and never throws at the origin that reads it', async () => {
    const broken: Herdr = () => Promise.reject(new Error('herdr is down'));
    const down = workspaceWatch('w3:p2', broken, 0);
    await settle();
    assert.equal(down(), undefined);
    // A pane herdr knows, in a tab or workspace it cannot read, is no place either.
    const once: Herdr = (...args) => (args[0] === 'pane' ? herdr('Devex')(...args) : Promise.reject(new Error('gone')));
    const watched = workspaceWatch('w3:p2', once, 60_000);
    await settle();
    assert.equal(watched(), undefined);
  });

  it('asks herdr nothing without a pane, so a session outside herdr costs no child process', async () => {
    const calls: string[] = [];
    const of = workspaceWatch(undefined, herdr('Devex', calls), 0);
    await settle();
    assert.equal(of(), undefined);
    assert.deepEqual(calls, []);
  });
});
