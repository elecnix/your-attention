// Runs the example triage agent as its own process against a real inbox, on a machine where vale is missing: what the
// person sees on each card, the one card about the check, and a card whose check a restart interrupts.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Card } from '../../src/core/types.ts';
import { start, until, type Harness } from './harness.ts';

const AGENT = path.resolve(import.meta.dirname, '../../examples/triage-agent/triage-agent.ts');
let h: Harness;
let running: ChildProcess | undefined;
let output = '';
before(async () => { h = await start(); });
after(async () => { await stopAgent(); await h.stop(); });

/** Start the agent with this vale and a classifier that passes each card, and wait until it is connected. The short
 * limits leave each card a deadline of 12 seconds, which is time for one more try. */
async function startAgent(vale: string[]): Promise<void> {
  // A case that failed before its own stop leaves an agent running.
  await stopAgent();
  const classifier = path.join(h.home, 'classifier.mjs');
  fs.writeFileSync(classifier, "process.stdout.write(JSON.stringify({ verdict: 'COMPLETE', rationale: 'It states the goal.' }));");
  const config = path.join(h.home, 'triage.json');
  fs.writeFileSync(config, JSON.stringify({ vale, classifier: [process.execPath, classifier], valeTimeoutMs: 1500, classifierTimeoutMs: 1000, prStatus: false, stateFile: path.join(h.home, 'triage-state.json'), logFile: path.join(h.home, 'rulings.jsonl') }));
  const env: NodeJS.ProcessEnv = { ...process.env, YOUR_ATTENTION_HOME: h.home };
  delete env['YOUR_ATTENTION_URL'];
  delete env['YOUR_ATTENTION_TOKEN'];
  output = '';
  running = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', AGENT, '--config', config], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  running.stderr!.on('data', (d) => { output += String(d); });
  await until(() => output.includes('connected to'), 20_000, () => `the agent never connected: ${output}`);
}
async function stopAgent(): Promise<void> {
  if (!running || running.exitCode !== null || running.signalCode !== null) return;
  running.kill('SIGTERM');
  await once(running, 'exit');
}
const post = async (id: string): Promise<void> => { assert.equal((await h.postAsAgent({ id, agent: 's1', title: `Rename flag ${id}`, text: 'The old name says nothing about the export.' })).status, 201); };
const triaged = async (id: string): Promise<Card> => { let c: Card | undefined; await until(async () => { c = await h.card(id); return c?.triage?.state === 'passed'; }, 20_000, () => `${id} never passed: ${JSON.stringify(c?.triage)} ${output}`); return c!; };
const outages = async (): Promise<Card[]> => ((await h.stored()) as { cards: Card[] }).cards.filter((c) => c.agent === 'triage-example');

describe('the example triage agent without vale', () => {
  it('marks each card, and posts one card about vale after the third', async () => {
    // A pairing that spells the address of this inbox another way doesn't keep the card about vale from it.
    const pairing = path.join(h.home, 'client.json');
    fs.writeFileSync(pairing, JSON.stringify({ url: `${h.server.url}/`, token: 'a-pairing-of-this-machine' }));
    await startAgent([path.join(h.home, 'no-such-vale')]);
    for (const id of ['one', 'two', 'three']) await post(id);
    for (const id of ['one', 'two', 'three']) assert.equal((await triaged(id)).triage?.reason, 'Every check that ran passed the card. Vale failed to run, so triage checked this card without it.');
    await until(async () => (await outages()).length === 1, 5000, () => `no card about vale: ${output}`);
    const [about] = await outages();
    assert.match(about!.title, /^Vale cannot run/);
    assert.match(about!.text!, /ENOENT/);
    // Triage lets its own card through on the code it carries, though vale is still missing.
    assert.equal((await triaged(about!.id)).triage?.bypass, true);
    await post('four');
    await triaged('four');
    await stopAgent();
    await startAgent([path.join(h.home, 'no-such-vale')]);
    await post('five');
    await triaged('five');
    assert.equal((await outages()).length, 1);
    await stopAgent();
    fs.rmSync(pairing);
  });

  it('leaves a card waiting when it stops during the check, and checks it after the restart', async () => {
    const slow = path.join(h.home, 'slow-vale.mjs');
    fs.writeFileSync(slow, 'setTimeout(() => {}, 30_000);');
    await startAgent([process.execPath, slow]);
    await post('six');
    await until(() => h.server.inbox.getCard('six').triage?.state === 'pending', 5000, 'six is being checked');
    await new Promise((r) => setTimeout(r, 300));
    await stopAgent();
    assert.equal((await h.card('six'))?.triage?.state, 'pending', output);
    const quick = path.join(h.home, 'quick-vale.mjs');
    fs.writeFileSync(quick, "process.stdout.write('{}');");
    await startAgent([process.execPath, quick]);
    assert.equal((await triaged('six')).triage?.reason, 'Every check that ran passed the card.');
  });
});
