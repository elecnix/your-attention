// The gate that decides which device may hear about a close: both facts, and nothing else. One fact is that the page
// watched close() remove a notice there; the other is that the browser tolerates a push which shows none. A phone that
// punishes a silent push loses its subscription on the third, and a device that never reported is a guess.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, mayWakeForClose } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import { b64urlEncode } from '../../src/core/webpush.ts';

const owner = { token: 'to', role: 'owner' as const };

/** A subscription as a browser makes one: its own key pair and secret, and an address at its push service. */
async function device(name: string) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  return {
    endpoint: `https://push.example.invalid/send/${name}`,
    keys: {
      p256dh: b64urlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
      auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))),
    },
  };
}

/** An inbox with one saved device, whose page has reported nothing yet. */
async function inboxWithDevice(name: string): Promise<{ inbox: Inbox; owner: typeof owner; endpoint: string }> {
  const inbox = new Inbox(new MemoryStorage());
  const saved = await device(name);
  inbox.savePush(owner, saved);
  return { inbox, owner, endpoint: saved.endpoint };
}

describe('the gate that decides which device may hear about a close', () => {
  it('answers mayWakeForClose for exactly the pair of facts it requires', () => {
    const rows: [string, { closable?: boolean; silentPush?: boolean }, boolean][] = [
      ['both facts', { closable: true, silentPush: true }, true],
      ['a page that watched close() work, on a browser that punishes a silent push', { closable: true, silentPush: false }, false],
      ['a browser that takes one, on a page that never reported', { closable: false, silentPush: true }, false],
      ['neither fact', { closable: false, silentPush: false }, false],
      ['nothing reported at all', {}, false],
      ['marks left from a device that has since lost one', { closable: undefined, silentPush: true }, false],
    ];
    for (const [name, facts, expected] of rows) assert.equal(mayWakeForClose(facts), expected, name);
  });

  it('marks a device closable only when a sweep watched close() take what it asked for', async () => {
    const rows: [string, { outcome: string; closed: number; gone?: number }, boolean][] = [
      ['the closes took', { outcome: 'closed', closed: 2, gone: 2 }, true],
      ['the closes did nothing', { outcome: 'kept', closed: 2, gone: 0 }, false],
      ['some took and some did not', { outcome: 'partial', closed: 2, gone: 1 }, false],
      ['the page asked for nothing', { outcome: 'idle', closed: 0 }, false],
      ['the page listed nothing', { outcome: 'empty', closed: 0 }, false],
      ['the browser cannot list its notices', { outcome: 'no-api', closed: 0 }, false],
      ['the browser refused to list them', { outcome: 'threw', closed: 0 }, false],
    ];
    for (const [name, report, closable] of rows) {
      const { inbox, endpoint } = await inboxWithDevice(name.replace(/\W+/g, '-'));
      const answer = inbox.noticeReport(owner, { via: 'page', endpoint, before: 2, after: closable ? 0 : 2, silent: true, ...report });
      assert.equal(answer.closable, closable, name);
      assert.equal(answer.silentPush, true, `${name}: the browser fact stands on its own`);
      assert.equal(mayWakeForClose({ closable: answer.closable, silentPush: answer.silentPush }), closable, `${name}: the gate follows the mark`);
    }
  });

  it('takes the browser fact from the page alone, since a worker cannot know it', async () => {
    const { inbox, endpoint } = await inboxWithDevice('worker-report');
    // A worker's report carries no `silent`, and it must not invent one.
    const fromWorker = inbox.noticeReport(owner, { via: 'worker', endpoint, before: 1, after: 0, closed: 1, outcome: 'closed' });
    assert.equal(fromWorker.closable, true, 'the worker watched a close take');
    assert.equal(fromWorker.silentPush, false, 'and it says nothing about the browser, so the gate stays shut');
    assert.equal(mayWakeForClose({ closable: fromWorker.closable, silentPush: fromWorker.silentPush }), false);
    // Once the page says so, the same marks open the gate.
    const fromPage = inbox.noticeReport(owner, { via: 'page', endpoint, before: 1, after: 0, closed: 1, outcome: 'closed', silent: true });
    assert.deepEqual(fromPage, { ok: true, closable: true, silentPush: true });
    assert.equal(mayWakeForClose({ closable: fromPage.closable, silentPush: fromPage.silentPush }), true);
  });
});
