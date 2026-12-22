// Restarting an inbox makes every connected client reconnect at once, so whatever a hello makes a client do, it makes the
// whole fleet do. These tests restart a real inbox under the clients people run, bundled from their release tags by
// scripts/released-client.sh, as well as under the client of this checkout.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import type { AgentEvent } from '../../src/core/types.ts';
import { serve, type RunningServer } from '../../src/node/server.ts';
import { until } from './harness.ts';

type ClientClass = typeof Client;
const released = async (version: string): Promise<ClientClass> =>
  ((await import(new URL(`../fixtures/released/client-${version}.mjs`, import.meta.url).href)) as { Client: ClientClass }).Client;

/** 0.2.12 is the newest release that reads `guidance` alone, and 0.2.14 the newest that also reads `guidanceWake`. */
const GENERATIONS: [string, () => Promise<ClientClass>][] = [
  ['0.2.12', () => released('0.2.12')],
  ['0.2.14', () => released('0.2.14')],
  ['this checkout', async () => Client],
];

let home: string;
let server: RunningServer;
let stops: AbortController[];
const boot = (port: number): Promise<RunningServer> => serve({ port, host: '127.0.0.1', home, mdns: false, watch: false, log: () => {}, telemetry: { url: 'http://127.0.0.1:9/v1/report', blocked: 'a test inbox sends nothing' } });

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'your-attention-'));
  stops = [];
  server = await boot(0);
});
afterEach(async () => {
  for (const s of stops) s.abort();
  await server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

const token = (): string => fs.readFileSync(path.join(home, 'agent-token'), 'utf8').trim();
const count = (events: AgentEvent[], type: AgentEvent['type']): number => events.filter((e) => e.type === type).length;

async function connect(Of: ClientClass, agent: string): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const ctl = new AbortController();
  stops.push(ctl);
  void new Of({ url: server.url, token: token() }).stream(agent, (e: AgentEvent) => { events.push(e); }, ctl.signal);
  await until(() => events.find((e) => e.type === 'hello'));
  return events;
}

async function approve(text: string, values: Record<string, unknown>): Promise<void> {
  const card = await new Client({ url: server.url, token: token() }).proposeGuidance(text, { message: 'Adds a rule.', agent: 'proposer' });
  const res = await fetch(`${server.url}/v1/cards/${card.id}/answer`, {
    method: 'POST',
    headers: { authorization: `Bearer ${server.ownerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ values: { choice: 'approve', ...values } }),
  });
  assert.equal(res.status, 200);
}

/** Restart the inbox on its port, and wait until every client has its new hello. */
async function restart(...fleets: AgentEvent[][]): Promise<void> {
  const port = Number(new URL(server.url).port);
  const before = fleets.map((f) => count(f, 'hello'));
  await server.close();
  server = await boot(port);
  await until(() => fleets.every((f, i) => count(f, 'hello') > before[i]!) || undefined, 20_000);
  // A client that fetches does so right after its hello, over the loopback.
  await new Promise((r) => setTimeout(r, 300));
}

for (const [name, load] of GENERATIONS) {
  describe(`an inbox restart under connected clients of ${name}`, () => {
    it('starts no turn after an approval that did not wake', async () => {
      const Of = await load();
      const ticked = await connect(Of, 's-ticked');
      const unticked = await connect(Of, 's-unticked');
      await approve('Attach a screenshot.', { agents: ['s-ticked'] });
      await restart(ticked, unticked);
      assert.deepEqual([count(ticked, 'guidance'), count(unticked, 'guidance')], [0, 0], 'guidance events, each of which starts a turn');
    });

    it('starts no turn in the agents a waking approval left out', async () => {
      const Of = await load();
      const ticked = await connect(Of, 's-ticked');
      const unticked = await connect(Of, 's-unticked');
      await approve('Attach a screenshot.', { agents: ['s-ticked'], wake: true });
      await until(() => ticked.find((e) => e.type === 'guidance'));
      await restart(ticked, unticked);
      assert.deepEqual([count(ticked, 'guidance'), count(unticked, 'guidance')], [1, 0], 'one event at the approval, and none from the restart');
    });
  });
}
