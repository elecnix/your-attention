// The Claude Code channel asks an inactive session for a card at 2, 5 and 10 minutes of the schedule, timed from the
// stretch the Stop hook writes. A minute lasts 200 ms here, so the asks land at 400, 1000 and 2000 ms.
//
// test/unit/card-asks.test.ts proves the schedule to the millisecond on a fake clock. Here each ask also waits for the
// channel to list the session's cards over HTTP and for its notice to cross the MCP pipe, and a loaded runner holds either
// back for seconds: a Windows runner once delivered the 10 minute ask at 25. So every check bounds an ask from below,
// where a timer never fires early, and finds an ask that should not come by counting, never by an upper bound on time.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { connectChannel } from './channel-harness.ts';
import { callAt, start, until, type Harness } from './harness.ts';

const MINUTE = 200;
const SESSION = 'card-asks-1';
let h: Harness;
let mcp: McpClient;
const asks: number[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let file: string;
const write = (s: unknown) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(s)); };
const read = (): { since: number; asks: number; ours?: boolean } | undefined => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
};

/** The channel of this session, as Claude Code starts it. A restart makes a new one. */
const channel = (): Promise<McpClient> => connectChannel(h, SESSION, { YOUR_ATTENTION_REQUIRE_CARD: '1', YOUR_ATTENTION_CARD_ASK_MINUTE_MS: String(MINUTE) }, (note) => {
  if (note.content.includes('no open card')) asks.push(Date.now());
});

before(async () => {
  h = await start();
  file = path.join(h.home, 'claude', `${SESSION}.card-ask`);
  mcp = await channel();
});
after(async () => {
  await mcp.close();
  await h.stop();
});

/** The turn an ask started ends without a card, as the Stop hook records it. */
const askAnswered = () => { const s = read()!; assert.equal(s.ours, true, 'the ask marks the turn it starts'); write({ since: s.since, asks: s.asks }); };

describe('the channel asks an inactive session for a card', () => {
  it('asks at 2, 5 and 10 minutes from when the turn ended, then stops', async () => {
    asks.length = 0;
    const since = Date.now();
    write({ since, asks: 0 });
    // The first ask waits for the second minute, and its own time below says so. A test that measured the silence with
    // its own clock failed on a loaded runner, where a 300 ms sleep ran past the 400 ms the ask waits for.
    await until(() => asks.length === 1 || undefined, 5000);
    askAnswered();
    await until(() => asks.length === 2 || undefined, 5000);
    askAnswered();
    await until(() => asks.length === 3 || undefined, 5000);
    askAnswered();
    const minutes = asks.map((t) => (t - since) / MINUTE);
    assert.ok(minutes[0]! >= 2, `the first ask at 2 minutes, not ${minutes[0]}`);
    assert.ok(minutes[1]! >= 5, `the second ask at 5 minutes from the start, not ${minutes[1]}`);
    assert.ok(minutes[2]! >= 10, `the third ask at 10 minutes from the start, not ${minutes[2]}`);
    await sleep(MINUTE * 4);
    assert.equal(asks.length, 3, 'no fourth ask');
    fs.rmSync(file, { force: true });
  });

  it('marks the card the ask turn posts, and marks nothing from a turn the ask did not start', async () => {
    asks.length = 0;
    write({ since: Date.now(), asks: 0 });
    await until(() => asks.length === 1 || undefined, 5000);
    // The session answers the ask in the turn it started, and the card it posts carries the mark.
    const answered = await mcp.callTool({ name: 'card_post', arguments: { id: 'asked-card', title: 'Anything to report?', text: 'The inbox asked this session for a card.' } });
    assert.equal(answered.isError, undefined, JSON.stringify(answered.content));
    // A stretch with no ask behind it is a turn the session started for its own reason.
    write({ since: Date.now(), asks: 0 });
    const chosen = await mcp.callTool({ name: 'card_post', arguments: { id: 'chosen-card', title: 'Ship the fix?', text: 'This session chose to ask.' } });
    assert.equal(chosen.isError, undefined, JSON.stringify(chosen.content));
    const cards = h.server.inbox.state().cards as { id: string; asked?: boolean }[];
    assert.equal(cards.find((c) => c.id === 'asked-card')?.asked, true, 'the card the ask turn posted carries the mark');
    assert.equal(cards.find((c) => c.id === 'chosen-card')?.asked, undefined, 'a card the session chose to send carries none');
    // An open card of the session's own is what spares it an ask, so the next test needs these two closed.
    for (const id of ['asked-card', 'chosen-card']) {
      const closed = await callAt(h.server.url, h.agentToken, 'POST', `/v1/cards/${id}/close`, { kind: 'retracted', outcome: 'Posted only for this test.' });
      assert.equal(closed.status, 200);
    }
    fs.rmSync(file, { force: true });
  });

  it('cancels the asks when the person sends the session a card', async () => {
    asks.length = 0;
    write({ since: Date.now(), asks: 0 });
    await sleep(MINUTE);
    const res = await h.owner('POST', '/v1/send', { agent: `claude:${SESSION}`, text: 'Carry on with the migration.' });
    assert.equal(res.status, 201);
    await until(() => !fs.existsSync(file) || undefined);
    // A runner that held the test back past the 2 minute mark lets that ask out before the card arrives, so the check
    // counts from the moment the card ended the stretch, through its 5 and 10 minute marks.
    const before = asks.length;
    await sleep(MINUTE * 10);
    assert.equal(asks.length, before, 'no ask after the card the person sent');
    // The session showed the card, so it acknowledges it. Without that, the inbox sends the card again when the channel
    // restarts, and the card's arrival ends the stretch the restart below carries.
    const { id } = (await res.json()) as { id: string };
    assert.equal((await callAt(h.server.url, h.agentToken, 'POST', `/v1/send/${id}/ack`, { agent: `claude:${SESSION}` })).status, 200);
  });

  it('ends the stretch once the session holds an open card', async () => {
    asks.length = 0;
    // A card the session posted without the channel, such as from the CLI, is found when the ask comes due.
    const posted = await callAt(h.server.url, h.agentToken, 'POST', '/v1/cards', { id: 'asks-open', agent: `claude:${SESSION}`, title: 'Working on the migration' });
    assert.equal(posted.status, 201);
    write({ since: Date.now(), asks: 0 });
    await until(() => !fs.existsSync(file) || undefined, 5000);
    await sleep(MINUTE * 4);
    assert.equal(asks.length, 0, 'an open card is what the asks are for');
    await callAt(h.server.url, h.agentToken, 'POST', '/v1/cards/asks-open/close', { kind: 'retracted', outcome: 'Posted only for this test.' });
  });

  it('carries a stretch under way across a channel restart', async () => {
    asks.length = 0;
    await mcp.close();
    const since = Date.now() - MINUTE * 3;
    // The 2 minute ask went out before the restart.
    write({ since, asks: 1 });
    mcp = await channel();
    // A process can take longer to start than the schedule's shortened minutes: then the ask is overdue, and it goes out
    // as soon as the channel is up rather than waiting for the 10 minute mark.
    const ready = (Date.now() - since) / MINUTE;
    await until(() => asks.length === 1 || undefined, 5000);
    const minute = (asks[0]! - since) / MINUTE;
    assert.ok(minute >= 5, `the restarted channel asks at 5 minutes, or once it is up at ${ready}, not ${minute}`);
    // One ask covers every delay that passed: the 5 minute one, and the 10 minute one too on a slow start. The channel
    // counts them at its own instant and the harness records the ask a moment later, so an ask that lands within one
    // delay of a boundary can carry the count from either side of it.
    const passed = [2, 5, 10].filter((d) => d <= minute).length;
    const recorded = read()?.asks ?? -1;
    assert.ok(recorded === passed || recorded === passed - 1, `asks covers ${recorded} delays against ${passed} passed by ${minute}`);
    assert.equal(read()?.since, since);
    assert.equal(read()?.ours, true);
  });
});
