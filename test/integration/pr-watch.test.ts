// Runs the pull request watcher against a real inbox, with a stand-in for gh that reports one conflict.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import type { AgentEvent, Card } from '../../src/core/types.ts';
import { runPrWatch } from '../../src/extensions/pr-watch.ts';
import { start, until, type Harness } from './harness.ts';

let h: Harness;
const watchers: AbortController[] = [];
const stop = new AbortController();
let gh: string[] = [];
let dir = '';

before(async () => {
  h = await start();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-pr-watch-'));
  // A gh that answers `monitor … --once` with nothing, and a watch with one conflict after 200 ms, then stays open.
  const file = path.join(dir, 'gh.mjs');
  fs.writeFileSync(file, [
    "const args = process.argv.slice(2);",
    "const once = args.includes('--once');",
    "if (once) process.exit(0);",
    "process.stdout.write(JSON.stringify({ type: 'first-poll', pr_label: 'acme/api#42', message: 'Monitoring acme/api#42' }) + '\\n');",
    "setTimeout(() => {",
    "  process.stdout.write(JSON.stringify({ type: 'conflict', pr_label: 'acme/api#42', message: 'Merge conflicts detected on acme/api#42' }) + '\\n');",
    "}, 200);",
    "setInterval(() => {}, 1000);",
  ].join('\n'));
  gh = [process.execPath, file];
});
after(async () => {
  stop.abort();
  for (const w of watchers) w.abort();
  await h.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

const state = async () => (await h.stored()) as { cards: Card[]; states: Record<string, string> };
const extensionToken = (): string => fs.readFileSync(path.join(h.home, 'extension-token'), 'utf8').trim();

/** Start a watcher, and resolve once it has listed the cards waiting for the person, so the test can post one after that. */
async function watching(log: string[] = []): Promise<void> {
  const ctl = new AbortController();
  watchers.push(ctl);
  let listed: () => void = () => {};
  const ready = new Promise<void>((resolve) => { listed = resolve; });
  void runPrWatch({ url: h.server.url, token: extensionToken(), gh, log: (...a: unknown[]) => { log.push(a.map(String).join(' ')); if (/waiting for the person/.test(String(a[0]))) listed(); } }, ctl.signal);
  await ready;
}

describe('the pull request watcher', () => {
  it('sends a card back to its agent when its pull request gains a conflict', async () => {
    const agent = new Client({ url: h.server.url, token: h.agentToken });
    const got: AgentEvent[] = [];
    const s = new AbortController();
    void agent.stream('s1', (e) => { got.push(e); }, s.signal);
    await watching();
    await agent.post({ id: 'merge-it', agent: 's1', title: 'Merge the fix?', pullRequests: { owner: 'acme', repo: 'api', number: 42 } });
    await until(() => got.some((e) => e.type === 'returned'), 10_000);
    const back = got.find((e): e is Extract<AgentEvent, { type: 'returned' }> => e.type === 'returned');
    assert.equal(back?.by, 'pr-watch');
    assert.match(back?.reason ?? '', /acme\/api#42 now conflicts with its base branch/);
    assert.equal((await state()).cards.find((c) => c.id === 'merge-it')?.closed?.kind, 'returned');
    s.abort();
  });

  it('leaves a card the person answered alone, since its watch ends with the answer', async () => {
    const agent = new Client({ url: h.server.url, token: h.agentToken });
    const got: AgentEvent[] = [];
    const s = new AbortController();
    void agent.stream('s2', (e) => { got.push(e); }, s.signal);
    await watching();
    await agent.post({ id: 'answer-first', agent: 's2', title: 'Merge the fix?', pullRequests: { owner: 'acme', repo: 'api', number: 42 } });
    await h.owner('POST', '/v1/cards/answer-first/answer', { values: {}, comment: '' });
    await new Promise((r) => setTimeout(r, 1200));
    assert.deepEqual(got.filter((e) => e.type === 'returned'), []);
    assert.match((await state()).states['answer-first'] ?? '', /^(answered|delivered|read)$/, 'the answer stands, and the watcher changed nothing');
    s.abort();
  });
});
