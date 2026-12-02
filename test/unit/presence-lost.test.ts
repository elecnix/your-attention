// A session reports that its own channel stopped, so the person reads a lost channel rather than an agent that is away.
// Only the session that served the row may say so: another token must not mark a healthy agent lost.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, type Caller } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';

/** An inbox whose clock stands still, so the assertions read the stored row and nothing else. */
function setup() {
  let t = 1_000_000;
  const inbox = new Inbox(new MemoryStorage(), () => t);
  const serving: Caller = { token: 'tok-serving', role: 'agent' };
  const other: Caller = { token: 'tok-other', role: 'agent' };
  return { inbox, serving, other, advance: (ms: number) => { t += ms; } };
}

describe('a lost channel', () => {
  it('belongs to the session that served the row, and a stranger gets 403', () => {
    const { inbox, serving, other } = setup();
    const stop = inbox.connect(serving, 'claude:mine', () => {});
    stop();
    // The stream ended, and its session says the channel is gone for good.
    const row = inbox.reportLost(serving, 'claude:mine', "the inbox refused this session's stream 8 times (HTTP 404)");
    assert.equal(row.lost?.why, "the inbox refused this session's stream 8 times (HTTP 404)");
    assert.equal(row.online, false);
    // Another token cannot mark that agent lost: that is the spoof this test names.
    assert.throws(() => inbox.reportLost(other, 'claude:mine', 'not my channel'), (e: { status?: number }) => e.status === 403);
  });

  it('needs a row, and a live connection as the agent reports it too', () => {
    const { inbox, serving, other } = setup();
    assert.throws(() => inbox.reportLost(serving, 'claude:unknown', 'nothing'), (e: { status?: number }) => e.status === 404);
    const stop = inbox.connect(serving, 'claude:live', () => {});
    try {
      assert.equal(inbox.reportLost(serving, 'claude:live', 'the socket died').lost?.why, 'the socket died');
    } finally {
      stop();
    }
    // A row a stranger never served, and never connected to, refuses that stranger.
    assert.throws(() => inbox.reportLost(other, 'claude:live', 'not yours'), (e: { status?: number }) => e.status === 403);
  });

  it('refuses a row that carries no token, which an inbox from an earlier version keeps until its agent reconnects', () => {
    // The row an earlier inbox stored has no token, so the old guard let any token report it lost.
    const store = new MemoryStorage();
    store.put('presence', 'claude:old', { agent: 'claude:old', online: false, lastSeen: 1 });
    const inbox = new Inbox(store, () => 1_000_000);
    const stranger: Caller = { token: 'tok-other', role: 'agent' };
    assert.throws(() => inbox.reportLost(stranger, 'claude:old', 'not my channel'), (e: { status?: number }) => e.status === 403);
    // The session that connects as that agent may report it, which is the live-connection half of the guard.
    const serving: Caller = { token: 'tok-serving', role: 'agent' };
    const stop = inbox.connect(serving, 'claude:old', () => {});
    try {
      assert.equal(inbox.reportLost(serving, 'claude:old', 'the stream died').lost?.why, 'the stream died');
    } finally {
      stop();
    }
  });
});
