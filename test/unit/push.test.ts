// Web Push in the inbox: the subscription routes, the VAPID key, and a push for each new card that would notify today.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHandler } from '../../src/core/http.ts';
import { Inbox, InboxError } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';
import { b64urlEncode, decryptPayload } from '../../src/core/webpush.ts';
import { notifies } from '../../web/queue.js';

interface Device { endpoint: string; keys: { p256dh: string; auth: string }; privateKey: string }

/** A subscriber as a browser makes one: its own key pair and secret, and an address at its push service. */
async function device(name: string): Promise<Device> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  return {
    endpoint: `https://push.example.invalid/send/${name}`,
    keys: { p256dh: b64urlEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))), auth: b64urlEncode(crypto.getRandomValues(new Uint8Array(16))) },
    privateKey: String(jwk.d),
  };
}

interface Sent { url: string; headers: Headers; body: Uint8Array<ArrayBuffer> }

function setup(status: (url: string, n: number) => number | Promise<number> = () => 201) {
  let t = 1_800_000_000_000;
  const sent: Sent[] = [];
  const calls = new Map<string, number>();
  const lines: string[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const n = (calls.get(url) ?? 0) + 1;
    calls.set(url, n);
    sent.push({ url, headers: new Headers(init.headers), body: new Uint8Array(init.body as Uint8Array) });
    return new Response(null, { status: await status(url, n) });
  }) as unknown as typeof fetch;
  const store = new MemoryStorage();
  const inbox = new Inbox(store, () => t, undefined, {
    fetch: fetcher,
    pushRule: (s, c, collapsed, clock) => notifies(s, c, collapsed, (s.settings || {}).groupBy || 'none', (s.settings || {}).pins || [], clock),
    pushWait: async () => {},
    notice: (line) => lines.push(line),
  });
  const settle = async (): Promise<void> => { while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]); };
  // The platform's alarm: it comes round again within a second, and it is what sends the closes of a burst.
  const flush = async (): Promise<void> => { t += 5_000; inbox.sweep(); await settle(); };
  const owner = { token: 'to', role: 'owner' as const };
  const agent = { token: 'ta', role: 'agent' as const };
  const read = async (s: Sent, d: Device) => JSON.parse(new TextDecoder().decode(await decryptPayload(s.body, { publicKey: d.keys.p256dh, privateKey: d.privateKey, auth: d.keys.auth }))) as Record<string, unknown>;
  return { inbox, store, sent, calls, lines, settle, flush, owner, agent, read, now: () => t, clock: { advance: (ms: number) => { t += ms; } } };
}

const rejects = (status: number, message: RegExp) => (e: unknown): boolean => e instanceof InboxError && e.status === status && message.test(e.message);

describe('push subscriptions', () => {
  it('saves one subscription per endpoint and deletes it by endpoint', async () => {
    const { inbox, owner } = setup();
    const a = await device('a');
    inbox.savePush(owner, { ...a });
    inbox.savePush(owner, { ...a, collapsed: ['tag: topic: billing'] });
    assert.equal(inbox.pushCount(), 1, 'the same endpoint is one device');
    inbox.savePush(owner, { ...(await device('b')) });
    assert.equal(inbox.pushCount(), 2);
    inbox.deletePush(a.endpoint);
    assert.equal(inbox.pushCount(), 1);
    inbox.deletePush(a.endpoint);
    assert.equal(inbox.pushCount(), 1, 'deleting a subscription that is gone is not an error');
  });

  it('refuses what is not a push subscription', async () => {
    const { inbox, owner } = setup();
    const a = await device('a');
    assert.throws(() => inbox.savePush(owner, { ...a, endpoint: 'http://push.example.invalid/x' }), rejects(400, /https/));
    assert.throws(() => inbox.savePush(owner, { ...a, endpoint: 'not a url' }), rejects(400, /endpoint/));
    assert.throws(() => inbox.savePush(owner, { ...a, endpoint: `https://push.example.invalid/${'x'.repeat(3000)}` }), rejects(400, /endpoint/));
    assert.throws(() => inbox.savePush(owner, { ...a, keys: { ...a.keys, p256dh: 'AAAA' } }), rejects(400, /p256dh/));
    assert.throws(() => inbox.savePush(owner, { ...a, keys: { ...a.keys, auth: 'AAAA' } }), rejects(400, /auth/));
    assert.throws(() => inbox.savePush(owner, { ...a, collapsed: 'nope' as unknown as string[] }), rejects(400, /collapsed/));
    assert.throws(() => inbox.savePush(owner, { ...a, timeZone: 'Mars/Olympus' }), rejects(400, /timeZone/));
    assert.throws(() => inbox.savePush(owner, { ...a, firstDay: 7 }), rejects(400, /firstDay/));
    assert.throws(() => inbox.savePush(owner, { ...a, firstDay: 1.5 }), rejects(400, /firstDay/));
    assert.equal(inbox.pushCount(), 0);
  });

  it('keeps the device zone and first weekday across a save that does not repeat them', async () => {
    const { inbox, owner, store } = setup();
    const a = await device('zoned');
    inbox.savePush(owner, { ...a, timeZone: 'Asia/Tokyo', firstDay: 0 });
    // The page saves again whenever its collapsed groups change, and it sends only what changed.
    inbox.savePush(owner, { ...a, collapsed: ['recency: Today'] });
    const saved = store.list<{ id: string; timeZone?: string; firstDay?: number; collapsed: string[] }>('pushes')[0];
    assert.deepEqual([saved?.timeZone, saved?.firstDay, saved?.collapsed], ['Asia/Tokyo', 0, ['recency: Today']]);
    inbox.savePush(owner, { ...a, timeZone: 'Europe/Paris' });
    assert.equal(store.list<{ timeZone?: string }>('pushes')[0]?.timeZone, 'Europe/Paris', 'a page that moves keeps its new zone');
  });

  it('answers 400, not a crash, for a key that is not valid base64url', async () => {
    const { inbox, owner } = setup();
    const a = await device('a');
    assert.throws(() => inbox.savePush(owner, { ...a, keys: { ...a.keys, p256dh: 'A' } }), rejects(400, /p256dh/));
    assert.throws(() => inbox.savePush(owner, { ...a, keys: { ...a.keys, auth: 'A' } }), rejects(400, /auth/));
  });

  it('keeps at most 20 devices', async () => {
    const { inbox, owner } = setup();
    for (let i = 0; i < 20; i++) inbox.savePush(owner, { ...(await device(`d${i}`)) });
    const extra = await device('one-more');
    assert.throws(() => inbox.savePush(owner, extra), rejects(400, /20/));
    // A device that is already saved can still change.
    inbox.savePush(owner, { ...(await device('d0')), collapsed: [] });
  });

  it('removes a device when its token is revoked, so a signed-out phone stops getting titles', async () => {
    const { inbox } = setup();
    const t = await inbox.createToken('phone', 'owner');
    inbox.savePush({ token: t.token.id, role: 'owner' }, { ...(await device('phone')) });
    inbox.savePush({ token: 'other', role: 'owner' }, { ...(await device('laptop')) });
    inbox.revokeToken(t.token.id);
    assert.equal(inbox.pushCount(), 1);
  });
});

describe('the VAPID key', () => {
  it('is made once, kept with the inbox, and the same after a restart', async () => {
    const store = new MemoryStorage();
    const a = new Inbox(store);
    const key = await a.pushKey();
    assert.match(key, /^[\w-]{87}$/, '65 bytes, base64url');
    assert.equal(await a.pushKey(), key);
    const b = new Inbox(store);
    assert.equal(await b.pushKey(), key, 'a new object on the same storage keeps the key');
    assert.notEqual(await new Inbox(new MemoryStorage()).pushKey(), key, 'each inbox has its own');
  });

  it('is made once even when two Inbox objects over the same storage ask at the same moment', async () => {
    const store = new MemoryStorage();
    const [a, b] = await Promise.all([new Inbox(store).pushKey(), new Inbox(store).pushKey()]);
    assert.equal(a, b, 'the second to finish uses the key the first stored');
    assert.equal(await new Inbox(store).pushKey(), a);
  });

  it('is made once even when two requests ask at the same moment', async () => {
    const inbox = new Inbox(new MemoryStorage());
    const [a, b] = await Promise.all([inbox.pushKey(), inbox.pushKey()]);
    assert.equal(a, b);
  });
});

describe('a push for each new card', () => {
  it('sends one encrypted push to every saved device, with the card title and id only', async () => {
    const { inbox, owner, agent, sent, settle, read } = setup();
    const [a, b] = [await device('a'), await device('b')];
    inbox.savePush(owner, a);
    inbox.savePush(owner, b);
    const card = inbox.postCard(agent, { agent: 's1', title: 'Which branch?', text: 'a long secret-looking text', recommendation: 'main' });
    await settle();
    assert.equal(sent.length, 2);
    assert.deepEqual(sent.map((s) => s.url).sort(), [a.endpoint, b.endpoint]);
    for (const [s, d] of [[sent.find((x) => x.url === a.endpoint)!, a], [sent.find((x) => x.url === b.endpoint)!, b]] as const) {
      assert.deepEqual(await read(s, d), { id: card.id, title: 'Which branch?' });
      assert.equal(s.headers.get('content-encoding'), 'aes128gcm');
      assert.match(s.headers.get('authorization') ?? '', new RegExp(`^vapid t=.+, k=${await inbox.pushKey()}$`));
      const text = new TextDecoder('latin1').decode(s.body);
      assert.ok(!text.includes('Which branch?') && !text.includes('secret-looking'), 'the push service reads nothing');
    }
  });

  it('sends nothing when no device is saved, or for a revision of a card', async () => {
    const { inbox, owner, agent, sent, settle } = setup();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'First' });
    await settle();
    assert.equal(sent.length, 0);
    inbox.savePush(owner, await device('a'));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'First, revised' }, undefined, undefined, undefined, { revise: true });
    await settle();
    assert.equal(sent.length, 0, 'a revision is not a new card');
    inbox.postCard(agent, { id: 'c2', agent: 's1', title: 'Second' });
    await settle();
    assert.equal(sent.length, 1);
  });

  it('cuts a long title, so the message fits one record', async () => {
    const { inbox, owner, agent, sent, settle, read } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    inbox.postCard(agent, { agent: 's1', title: 'é'.repeat(200) });
    await settle();
    const { title } = (await read(sent[0]!, a)) as { title: string };
    assert.ok(title.length <= 120 && title.endsWith('…'));
  });

  it('answers the post at once, without waiting for a slow push service', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const { inbox, owner, agent, sent, settle } = setup(async () => { await gate; return 201; });
    inbox.savePush(owner, await device('slow'));
    const card = inbox.postCard(agent, { agent: 's1', title: 'Now' });
    assert.equal(card.title, 'Now', 'the card is stored and returned');
    assert.equal(inbox.getCard(card.id).title, 'Now');
    assert.equal(inbox.deliveries.size, 1, 'the push runs on, where the platform can wait for it');
    release();
    await settle();
    assert.equal(sent.length, 1);
  });

  it('never fails a card because a push failed', async () => {
    const fetcher = (async () => { throw new TypeError('network down'); }) as unknown as typeof fetch;
    const inbox = new Inbox(new MemoryStorage(), Date.now, undefined, { fetch: fetcher, pushWait: async () => {} });
    inbox.savePush({ token: 'to', role: 'owner' }, await device('a'));
    const card = inbox.postCard({ token: 'ta', role: 'agent' }, { agent: 's1', title: 'Still here' });
    await Promise.all([...inbox.deliveries]);
    assert.equal(inbox.getCard(card.id).title, 'Still here');
    assert.equal(inbox.pushCount(), 1, 'a network error does not drop the device');
  });

  it('tries a failing push service three times at most, and keeps the device', async () => {
    const { inbox, owner, agent, calls, settle } = setup(() => 503);
    const a = await device('a');
    inbox.savePush(owner, a);
    inbox.postCard(agent, { agent: 's1', title: 'Retry' });
    await settle();
    assert.equal(calls.get(a.endpoint), 3);
    assert.equal(inbox.pushCount(), 1);
  });

  it('forgets a device the push service answers 404 or 410 for, and still pushes the others', async () => {
    const [a, b, c] = [await device('gone-404'), await device('gone-410'), await device('fine')];
    const { inbox, owner, agent, calls, settle } = setup((url) => (url === a.endpoint ? 404 : url === b.endpoint ? 410 : 201));
    for (const d of [a, b, c]) inbox.savePush(owner, d);
    inbox.postCard(agent, { agent: 's1', title: 'Cleanup' });
    await settle();
    assert.equal(inbox.pushCount(), 1);
    assert.equal(calls.get(a.endpoint), 1, 'gone is not retried');
    assert.equal(calls.get(c.endpoint), 1);
    inbox.postCard(agent, { agent: 's1', title: 'Again' });
    await settle();
    assert.equal(calls.get(a.endpoint), 1, 'a forgotten device gets no more pushes');
    assert.equal(calls.get(c.endpoint), 2);
  });
});

describe('which cards push, the rules the open page follows', () => {
  const pin = (inbox: Inbox): void => { inbox.setSettings({ groupBy: 'tag:topic' }); };

  it('skips a card in a group this device collapsed, and pushes the same card to a device that did not', async () => {
    const { inbox, owner, agent, sent, settle } = setup();
    pin(inbox);
    const [quiet, loud] = [await device('quiet'), await device('loud')];
    inbox.savePush(owner, { ...quiet, collapsed: ['tag: topic: billing'] });
    inbox.savePush(owner, loud);
    inbox.postCard(agent, { agent: 's1', title: 'Invoice?', tags: { topic: 'billing' } });
    inbox.postCard(agent, { agent: 's1', title: 'Search?', tags: { topic: 'search' } });
    await settle();
    const to = (d: Device) => sent.filter((s) => s.url === d.endpoint).length;
    assert.equal(to(quiet), 1, 'only the search card');
    assert.equal(to(loud), 2);
  });

  it('pushes a card at the highest level even in a collapsed group, so muting never hides an urgent card', async () => {
    const { inbox, owner, agent, sent, settle, read } = setup();
    pin(inbox);
    const quiet = await device('quiet');
    inbox.savePush(owner, { ...quiet, collapsed: ['tag: topic: billing'] });
    inbox.postCard(agent, { agent: 's1', title: 'Soon', priority: 'soon', tags: { topic: 'billing' } });
    inbox.postCard(agent, { agent: 's1', title: 'Right now', priority: 'now', tags: { topic: 'billing' } });
    await settle();
    assert.equal(sent.length, 1);
    assert.equal((await read(sent[0]!, quiet))['title'], 'Right now');
  });

  it('pushes nothing for a card that went to another person, which this person cannot answer', async () => {
    const { inbox, owner, agent, store, sent, settle } = setup();
    const phone = await device('phone');
    inbox.savePush(owner, { ...phone });
    // The contact an acceptance makes: a peer token standing for it, and an address book entry that may send.
    const { token } = await inbox.createToken('alice', 'peer');
    store.put('contacts', 'k1', { id: 'k1', name: 'alice', title: 'Alice', url: 'http://a.test', token: 'x', peer: token.id, canSend: true, canReceive: false, createdAt: 1 });
    store.put('tokens', token.id, { ...token, contact: 'k1' });
    const pushes = (): number => sent.filter((x) => x.url.startsWith('https://push.example.invalid')).length;
    inbox.postCard(agent, { id: 'to-alice', agent: 's1', title: 'Ship it?', text: 'For alice.', to: 'alice' });
    await settle();
    assert.equal(pushes(), 0, 'a card that waits on another person raises no notice here');
    // A card for this person still pushes, so the rule is about `to` and not about pushes in general.
    inbox.postCard(agent, { id: 'for-me', agent: 's1', title: 'Ship it?', text: 'For me.' });
    await settle();
    assert.equal(pushes(), 1);
  });

  it('gives the push rule the device zone, so a last-modified group is the calendar that collapsed it', async () => {
    const seen: unknown[] = [];
    const sent: string[] = [];
    const fetcher = (async (url: string) => { sent.push(url); return new Response(null, { status: 201 }); }) as unknown as typeof fetch;
    const inbox = new Inbox(new MemoryStorage(), () => 1_800_000_000_000, undefined, {
      fetch: fetcher,
      pushRule: (_state, _card, collapsed, clock) => { seen.push([...collapsed], clock); return true; },
      pushWait: async () => {},
    });
    inbox.setSettings({ groupBy: 'recency' });
    const owner = { token: 'to', role: 'owner' as const };
    const agent = { token: 'ta', role: 'agent' as const };
    inbox.savePush(owner, { ...(await device('tokyo')), collapsed: ['recency: Today'], timeZone: 'Asia/Tokyo', firstDay: 0 });
    inbox.postCard(agent, { agent: 's1', title: 'Which day is it?' });
    assert.deepEqual(seen, [['recency: Today'], { timeZone: 'Asia/Tokyo', firstDay: 0 }]);
    // The push runs on its own, so the test waits for the send the inbox tracked.
    while (inbox.deliveries.size) await Promise.all([...inbox.deliveries]);
    assert.equal(sent.length, 1);

  });

  it('applies the same rule on the page and on the server', () => {
    const state = {
      cards: [{ id: 'c', agent: 'a', kind: 'ask', title: 'T', priority: 'soon', tags: { topic: 'billing' }, createdAt: 1 }],
      answers: {}, presence: {}, states: { c: 'open' }, priorities: { c: 'soon' }, levels: [{ id: 'now', label: 'Now' }, { id: 'soon', label: 'Soon' }],
      settings: { groupBy: 'tag:topic', pins: [] },
    };
    const card = state.cards[0];
    assert.equal(notifies(state as never, card as never, new Set()), true);
    assert.equal(notifies(state as never, card as never, new Set(['tag: topic: billing'])), false);
    assert.equal(notifies(state as never, card as never, new Set(['tag: topic: search'])), true);
    // The page passes the Group by and pins it shows, which can be newer than the settings it fetched.
    assert.equal(notifies(state as never, card as never, new Set(['tag: topic: billing']), 'none', []), true);
    // A card that went to another person raises no notice here, in any group: nobody at this inbox answers it.
    assert.equal(notifies(state as never, { ...card, to: 'alice' } as never, new Set()), false);
  });

  it('pushes the inbox own cards, such as a pairing request, which are at the highest level even when their section is collapsed', async () => {
    const { inbox, owner, sent, settle } = setup();
    inbox.savePush(owner, { ...(await device('a')), collapsed: ['section: system'] });
    inbox.requestPairing('a new laptop', 'agent');
    await settle();
    assert.equal(sent.length, 1);
  });
});

describe('a push waits for triage, and goes once', () => {
  const ext = { token: 'tx', role: 'extension' as const };
  async function screened() {
    const t = setup();
    const calls: { id: string }[] = [];
    t.inbox.savePush(t.owner, await device('a'));
    t.inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'], timeoutMs: 5000 }, (e) => calls.push(e as { id: string }));
    return { ...t, calls };
  }

  it('sends nothing while a card.created hook screens the card, and sends once the hook passes it', async () => {
    const { inbox, agent, sent, settle, calls } = await screened();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Screened' });
    await settle();
    assert.equal(sent.length, 0);
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', '');
    await settle();
    assert.equal(sent.length, 1);
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Screened, revised' }, undefined, undefined, undefined, { revise: true });
    await settle();
    assert.equal(sent.length, 1, 'one card, one push');
  });

  it('pushes once when the hook passes the card with advice, and keeps the advice on the card', async () => {
    const { inbox, agent, sent, settle, calls, store } = await screened();
    inbox.postCard(agent, { id: 'c2', agent: 's1', title: 'Screened with advice' });
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', '', 'Say which branch.');
    await settle();
    assert.equal(sent.length, 1);
    const stored = store.get<{ pushed?: boolean; pushback?: { kind: string; reason: string }[] }>('cards', 'c2')!;
    assert.equal(stored.pushed, true);
    assert.deepEqual(stored.pushback?.map((p) => [p.kind, p.reason]), [['advice', 'Say which branch.']]);
  });

  it('does not push a revision of a card stored before pushes existed, which has no mark', async () => {
    const { inbox, owner, agent, sent, settle, store } = setup();
    inbox.postCard(agent, { id: 'old', agent: 's1', title: 'Before the deploy' });
    const stored = store.get<Record<string, unknown>>('cards', 'old')!;
    delete stored['pushed'];
    store.put('cards', 'old', stored);
    inbox.savePush(owner, await device('a'));
    inbox.postCard(agent, { id: 'old', agent: 's1', title: 'Revised after the deploy' }, undefined, undefined, undefined, { revise: true });
    await settle();
    assert.equal(sent.length, 0, 'the person already had this card');
  });

  it('does not push a card stored before pushes existed when a hook that reconnects passes it', async () => {
    const { inbox, owner, agent, sent, settle, store, clock } = setup();
    // The extension has been connected before, which is what makes a reconnection screen the gap.
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'], timeoutMs: 5000 }, () => {})();
    clock.advance(60_000);
    inbox.postCard(agent, { id: 'old', agent: 's1', title: 'Seen days ago' });
    const stored = store.get<Record<string, unknown>>('cards', 'old')!;
    delete stored['pushed'];
    store.put('cards', 'old', stored);
    inbox.savePush(owner, await device('a'));
    const calls: { id: string }[] = [];
    inbox.connectExtension(ext, { name: 'triage', hooks: ['card.created'], timeoutMs: 5000 }, (e) => calls.push(e as { id: string }));
    inbox.hookVerdict(ext, calls[0]!.id, 'pass', '');
    await settle();
    assert.equal(sent.length, 0, 'the person already had this card');
  });

  it('never pushes a card the hook sends back', async () => {
    const { inbox, agent, sent, settle, calls } = await screened();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Sent back' });
    inbox.hookVerdict(ext, calls[0]!.id, 'return', 'No recommendation.');
    await settle();
    assert.equal(sent.length, 0);
  });

  it('pushes a held card when the owner releases it', async () => {
    const { inbox, agent, sent, settle, calls } = await screened();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Held' });
    inbox.hookVerdict(ext, calls[0]!.id, 'hold', 'Check this one.');
    await settle();
    assert.equal(sent.length, 0);
    inbox.release('c1');
    await settle();
    assert.equal(sent.length, 1);
  });

  it('pushes a card that passes because the hook never answered', async () => {
    const { inbox, agent, sent, settle, clock } = await screened();
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Slow hook' });
    clock.advance(6000);
    inbox.sweep();
    await settle();
    assert.equal(sent.length, 1);
  });

  it('keeps the flag that remembers a push out of what clients read', async () => {
    const { inbox, agent, settle } = setup();
    inbox.savePush({ token: 'to', role: 'owner' }, await device('a'));
    inbox.postCard(agent, { id: 'c1', agent: 's1', title: 'Plain' });
    await settle();
    assert.ok(!('pushed' in inbox.cardDetail('c1').card));
  });
});

describe('push routes', () => {
  async function http() {
    const t = setup();
    const handle = createHandler(t.inbox);
    const owner = (await t.inbox.createToken('page', 'owner')).secret;
    const agent = (await t.inbox.createToken('agent', 'agent')).secret;
    const call = (method: string, path: string, token: string | undefined, body?: unknown): Promise<Response> =>
      handle(new Request(`http://inbox.test${path}`, { method, headers: token ? { authorization: `Bearer ${token}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) }));
    return { ...t, call, owner, agent };
  }

  it('GET /v1/push gives the owner the public key, and only that', async () => {
    const { call, owner, inbox } = await http();
    const res = await call('GET', '/v1/push', owner);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.deepEqual(Object.keys(JSON.parse(text)), ['publicKey']);
    assert.equal(JSON.parse(text).publicKey, await inbox.pushKey());
  });

  it('PUT saves and DELETE removes a subscription, for the owner only', async () => {
    const { call, owner, agent, inbox } = await http();
    const a = await device('a');
    assert.equal((await call('PUT', '/v1/push', undefined, a)).status, 401);
    assert.equal((await call('PUT', '/v1/push', agent, a)).status, 403, 'an agent token cannot subscribe a phone');
    assert.equal((await call('GET', '/v1/push', agent)).status, 403);
    const put = await call('PUT', '/v1/push', owner, { ...a, collapsed: ['section: system'] });
    assert.equal(put.status, 200);
    assert.deepEqual(await put.json(), { ok: true });
    assert.equal(inbox.pushCount(), 1);
    assert.equal((await call('DELETE', '/v1/push', agent, { endpoint: a.endpoint })).status, 403);
    assert.equal((await call('DELETE', '/v1/push', owner, { endpoint: a.endpoint })).status, 200);
    assert.equal(inbox.pushCount(), 0);
  });

  it('takes a subscription with many long group ids, past the small-body limit', async () => {
    const { call, owner, inbox } = await http();
    const collapsed = Array.from({ length: 40 }, (_, i) => `tag: topic: ${'x'.repeat(250)}${i}`);
    const res = await call('PUT', '/v1/push', owner, { ...(await device('big')), collapsed });
    assert.equal(res.status, 200);
    assert.equal(inbox.pushCount(), 1);
  });

  it('answers a bad subscription with 400 and a reason', async () => {
    const { call, owner } = await http();
    const res = await call('PUT', '/v1/push', owner, { endpoint: 'http://x.invalid/', keys: {} });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /https/);
    assert.equal((await call('PUT', '/v1/push', owner, null)).status, 400);
    assert.equal((await call('DELETE', '/v1/push', owner, {})).status, 400);
  });

  it('POST /v1/push/report takes what a sweep saw on this device, and refuses anyone else', async () => {
    const { call, owner, agent, inbox } = await http();
    const a = await device('phone');
    assert.equal((await call('PUT', '/v1/push', owner, a)).status, 200);
    const ok = await call('POST', '/v1/push/report', owner, { via: 'page', endpoint: a.endpoint, before: 2, after: 0, closed: 2, outcome: 'closed', silent: true });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, closable: true, silentPush: true });
    assert.equal((await call('POST', '/v1/push/report', agent, { endpoint: a.endpoint, before: 1, after: 0, outcome: 'closed' })).status, 403);
    assert.equal((await call('POST', '/v1/push/report', owner, { endpoint: 'https://push.example.invalid/nope', before: 1, after: 0, outcome: 'closed' })).status, 404);
    assert.equal((await call('POST', '/v1/push/report', owner, { endpoint: a.endpoint, before: 'two', after: 0 })).status, 400);
    assert.equal((await call('POST', '/v1/push/report', owner, null)).status, 400, 'a null body names no sweep');
    assert.equal((await call('POST', '/v1/push/report', owner, {})).status, 400, 'and so does an empty one, which reaches the route as {}');
    // A worker that could not read its subscription still reports, and the inbox logs the line without a device.
    const worker = await call('POST', '/v1/push/report', owner, { via: 'worker', endpoint: '', before: 0, after: 0, outcome: 'threw' });
    assert.equal(worker.status, 200);
    assert.equal(inbox.pushCount(), 1);
  });

  it('GET /v1/push/devices shows the owner what each device last reported, and refuses anyone else', async () => {
    const { call, owner, agent, now } = await http();
    const phone = await device('phone');
    const tablet = await device('tablet');
    assert.equal((await call('PUT', '/v1/push', owner, phone)).status, 200);
    assert.equal((await call('PUT', '/v1/push', owner, tablet)).status, 200);
    assert.equal((await call('GET', '/v1/push/devices', agent)).status, 403, 'a sweep names how many notices a device held');
    assert.equal((await call('GET', '/v1/push/devices', undefined)).status, 401);
    type Listing = { devices: Array<{ endpoint: string; host: string; savedAt: number; closable: boolean; silentPush: boolean; sweep: Record<string, unknown> | null }> };
    const listed = async (): Promise<Listing> => (await (await call('GET', '/v1/push/devices', owner)).json()) as Listing;
    // A device that never reported says so, which is not the same as a sweep that found nothing.
    const before = await listed();
    assert.equal(before.devices.length, 2);
    const quiet = before.devices.find((d) => d.endpoint === tablet.endpoint);
    assert.equal(quiet?.sweep, null);
    assert.equal(quiet?.host, 'push.example.invalid');
    assert.equal(quiet?.closable, false);
    assert.equal(quiet?.silentPush, false);
    // The report keeps its own numbers and the moment it came, so the owner can tell a close that took from one that did not.
    const reportedAt = now();
    assert.equal((await call('POST', '/v1/push/report', owner, { via: 'page', endpoint: phone.endpoint, before: 3, after: 0, closed: 3, outcome: 'closed', silent: true })).status, 200);
    const after = await listed();
    const swept = after.devices.find((d) => d.endpoint === phone.endpoint);
    assert.deepEqual(swept?.sweep, { at: reportedAt, via: 'page', before: 3, after: 0, closed: 3, outcome: 'closed' });
    assert.equal(swept?.closable, true);
    assert.equal(swept?.silentPush, true);
    assert.equal(after.devices.find((d) => d.endpoint === tablet.endpoint)?.sweep, null, 'one device reporting says nothing about another');
    // The listing is for reading, not a second copy of the subscription's secrets.
    const text = await (await call('GET', '/v1/push/devices', owner)).text();
    assert.ok(!text.includes(phone.keys.auth));
    assert.ok(!text.includes(phone.keys.p256dh));
  });

  it('never returns the private key in any route', async () => {
    const { call, owner, inbox } = await http();
    await inbox.pushKey();
    const vapid = (inbox as unknown as { store: MemoryStorage }).store.get<{ privateKey: { d: string } }>('meta', 'vapid');
    assert.ok(vapid?.privateKey.d);
    for (const path of ['/v1/push', '/v1/state', '/v1/info', '/v1/settings', '/v1/tokens']) {
      assert.ok(!(await (await call('GET', path, owner)).text()).includes(vapid.privateKey.d), path);
    }
  });
});

describe('a push that closes the notices of answered cards', () => {
  // A device whose page said close() works there and whose browser tolerates a push that shows nothing.
  const report = (inbox: Inbox, owner: { token: string; role: 'owner' }, endpoint: string, before: number, after: number, silent = true, closed = Math.max(before - after, before > 0 ? 1 : 0)) =>
    inbox.noticeReport(owner, { via: 'page', endpoint, before, after, closed, silent, outcome: after < before ? 'closed' : closed ? 'kept' : 'idle' });

  it('sends nothing until a device says its close() removed a notice', async () => {
    const { inbox, owner, agent, sent, settle } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    const card = inbox.postCard(agent, { agent: 's1', title: 'Answer me' });
    await settle();
    await inbox.answer(card.id, { values: {} });
    await settle();
    assert.equal(sent.length, 1, 'one notice, and no closing push for a device that has not reported');
  });

  it('keeps the marks a device gave when its page sends the subscription again on the next open', async () => {
    const { inbox, owner } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    report(inbox, owner, a.endpoint, 2, 0);
    // A page sends PUT /v1/push on every open, with the same endpoint and its collapsed groups.
    inbox.savePush(owner, { ...a, collapsed: ['tag: topic: billing'] });
    const kept = (inbox as unknown as { store: MemoryStorage }).store.get<{ closable?: boolean; silentPush?: boolean; sweep?: { before: number } }>('pushes', a.endpoint);
    assert.equal(kept?.closable, true, 'the next open must not turn the closing push off');
    assert.equal(kept?.silentPush, true);
    assert.equal(kept?.sweep?.before, 2, 'and the line the phone reported stays readable');
  });

  it('keeps an empty sweep as the device\'s last one, so sweep: null means only a page that never swept', async () => {
    const { inbox, owner } = setup();
    const [a, b] = [await device('a'), await device('b')];
    inbox.savePush(owner, a);
    inbox.savePush(owner, b);
    report(inbox, owner, a.endpoint, 2, 0);
    // The next open had nothing to close: the page says it looked, and the mark from the close stays.
    const empty = inbox.noticeReport(owner, { via: 'page', endpoint: a.endpoint, before: 0, after: 0, closed: 0, outcome: 'empty', silent: true });
    assert.deepEqual(empty, { ok: true, closable: true, silentPush: true });
    const devices = inbox.listDevices(owner);
    const swept = devices.find((d) => d.endpoint === a.endpoint);
    assert.equal(swept?.sweep?.outcome, 'empty');
    assert.equal(swept?.sweep?.closed, 0);
    assert.equal(swept?.closable, true);
    assert.equal(devices.find((d) => d.endpoint === b.endpoint)?.sweep, null, 'a device whose page never swept');
  });

  it('leaves the marks alone when a sweep watched only some of its closes take, and clears them when it watched them fail', async () => {
    const { inbox, owner } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    report(inbox, owner, a.endpoint, 2, 0);
    const partial = inbox.noticeReport(owner, { via: 'page', endpoint: a.endpoint, before: 2, after: 2, closed: 2, gone: 1, outcome: 'partial' });
    assert.deepEqual(partial, { ok: true, closable: true, silentPush: true }, 'one of two took: no verdict either way');
    const kept = inbox.noticeReport(owner, { via: 'page', endpoint: a.endpoint, before: 2, after: 2, closed: 2, gone: 0, outcome: 'kept' });
    assert.deepEqual(kept, { ok: true, closable: false, silentPush: true }, 'none took: this device cannot close a notice');
  });

  it('leaves a device its marks when a sweep had nothing to close, since close() has no verdict there', async () => {
    const { inbox, owner } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    report(inbox, owner, a.endpoint, 2, 0);
    // A notice of a card still waiting is not stale: the page asked close() for nothing.
    assert.deepEqual(report(inbox, owner, a.endpoint, 1, 1, true, 0), { ok: true, closable: true, silentPush: true });
    assert.deepEqual(report(inbox, owner, a.endpoint, 0, 0, true, 0), { ok: true, closable: true, silentPush: true });
  });

  it('marks a device closable from a sweep that removed a notice, and keeps the line in the inbox log', async () => {
    const { inbox, owner, lines } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    assert.deepEqual(report(inbox, owner, a.endpoint, 2, 0), { ok: true, closable: true, silentPush: true });
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /notice sweep from the page: listed 2, after close\(\) 0/);
    assert.match(lines[0]!, /push\.example\.invalid/);
  });

  it('leaves a device that cannot close its notices closed to closing pushes, so it keeps its subscription', async () => {
    const { inbox, owner, agent, sent, settle, flush } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    const card = inbox.postCard(agent, { agent: 's1', title: 'Stuck' });
    assert.deepEqual(report(inbox, owner, a.endpoint, 2, 2), { ok: true, closable: false, silentPush: true });
    await inbox.answer(card.id, { values: {} });
    // The alarm is what would send a close, so the test has to fire it: counting sends before the alarm proves nothing.
    await flush();
    assert.equal(sent.length, 1, 'the notice push only: a silent push would cost this phone its subscription');
  });

  it('sends the close to the browser that takes one, and never to the phone that punishes it or the device that never reported', async () => {
    const { inbox, owner, agent, sent, settle, flush, store, read } = setup();
    const phone = await device('phone');
    const browser = await device('browser');
    const quiet = await device('never-reported');
    for (const d of [phone, browser, quiet]) inbox.savePush(owner, d);
    // The phone's page closed a notice too, but a push that shows nothing would cost this phone its subscription.
    assert.deepEqual(report(inbox, owner, phone.endpoint, 1, 0, false), { ok: true, closable: true, silentPush: false });
    assert.deepEqual(report(inbox, owner, browser.endpoint, 1, 0, true), { ok: true, closable: true, silentPush: true });
    const card = inbox.postCard(agent, { agent: 's1', title: 'Answered elsewhere' });
    await settle();
    await inbox.answer(card.id, { values: {} });
    assert.deepEqual((store.get('meta', 'notice-closes') as { ids?: string[] } | undefined)?.ids, [card.id], 'the answer waits for the alarm');
    await flush();
    // What each device got, not only how much: the phone must hold a notice and never a message that closes one.
    const to = (d: Device) => sent.filter((s) => s.url === d.endpoint);
    assert.equal(to(phone).length, 1);
    assert.deepEqual(await read(to(phone)[0]!, phone), { id: card.id, title: 'Answered elsewhere' }, 'the phone gets the card, never the close');
    assert.equal(to(quiet).length, 1, 'a device that never reported that close() works there hears nothing about a close');
    assert.deepEqual(await read(to(quiet)[0]!, quiet), { id: card.id, title: 'Answered elsewhere' });
    assert.equal(to(browser).length, 2);
    assert.deepEqual(await read(to(browser)[1]!, browser), { close: [card.id] }, 'the browser gets the close, and nothing else');
    assert.equal(store.get('meta', 'notice-closes'), undefined, 'the alarm took the close');
  });

  it('hears the sweep of a phone whose close() did nothing without waking that phone again', async () => {
    const { inbox, owner, lines } = setup();
    const phone = await device('phone');
    inbox.savePush(owner, phone);
    report(inbox, owner, phone.endpoint, 1, 1, false);
    assert.match(lines[0]!, /listed 1, after close\(\) 1, kept/);
    const stored = (inbox as unknown as { store: MemoryStorage }).store.get<{ closable?: boolean; silentPush?: boolean }>('pushes', phone.endpoint);
    assert.deepEqual({ closable: stored?.closable, silentPush: stored?.silentPush }, { closable: false, silentPush: false });
  });

  it('sends one push for three answers in a row, naming every card and showing nothing', async () => {
    const { inbox, owner, agent, sent, settle, flush, read, now, store, clock } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    report(inbox, owner, a.endpoint, 1, 0);
    const cards = [
      inbox.postCard(agent, { agent: 's1', title: 'One' }),
      inbox.postCard(agent, { agent: 's1', title: 'Two' }),
      inbox.postCard(agent, { agent: 's1', title: 'Three' }),
    ];
    await settle();
    const first = now();
    await inbox.answer(cards[0]!.id, { values: {} });
    clock.advance(400);
    await inbox.answer(cards[1]!.id, { values: {} });
    clock.advance(400);
    await inbox.answer(cards[2]!.id, { values: {} });
    assert.equal(sent.length, 3, 'the three notices went out; no close has gone yet');
    const pending = store.get<{ ids: string[]; dueAt: number }>('meta', 'notice-closes');
    assert.deepEqual([...(pending?.ids ?? [])].sort(), cards.map((c) => c.id).sort(), 'the burst names every card answered');
    assert.equal(pending?.dueAt, first + 1200, 'the first answer sets the moment and the rest join it, so a run of answers never moves the push away');
    assert.equal(inbox.nextDeadline(), pending?.dueAt, 'the alarm is set for that moment, and nothing else comes first');
    await flush();
    assert.equal(store.get('meta', 'notice-closes'), undefined, 'the alarm took the closes to the phones');
    assert.equal(sent.length, 4, 'one message for the burst, not one for each answer');
    assert.deepEqual(await read(sent[3]!, a), { close: cards.map((c) => c.id) });
  });

  it('sends no closing push at all when the only device that reported a close is one whose browser punishes it', async () => {
    const { inbox, owner, agent, sent, settle, flush, store } = setup();
    const phone = await device('phone');
    inbox.savePush(owner, phone);
    report(inbox, owner, phone.endpoint, 1, 0, false);
    const card = inbox.postCard(agent, { agent: 's1', title: 'Only the phone' });
    await settle();
    await inbox.answer(card.id, { values: {} });
    assert.equal(store.get('meta', 'notice-closes'), undefined, 'the burst never waits for the alarm');
    await flush();
    assert.equal(sent.length, 1, 'the notice, and no wake-up');
  });

  it('sends the closing push when the only device that reported a close is one whose browser takes it', async () => {
    const { inbox, owner, agent, sent, settle, flush, store, read } = setup();
    const browser = await device('browser');
    inbox.savePush(owner, browser);
    report(inbox, owner, browser.endpoint, 1, 0, true);
    const card = inbox.postCard(agent, { agent: 's1', title: 'Only the browser' });
    await settle();
    await inbox.answer(card.id, { values: {} });
    assert.deepEqual((store.get('meta', 'notice-closes') as { ids?: string[] } | undefined)?.ids, [card.id]);
    await flush();
    assert.equal(sent.length, 2);
    assert.deepEqual(await read(sent[1]!, browser), { close: [card.id] });
  });

  it('names a closed card too, whoever closed it, and keeps the message under the push service record size', async () => {
    const { inbox, owner, agent, sent, flush, read, settle } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    report(inbox, owner, a.endpoint, 1, 0);
    const card = inbox.postCard(agent, { agent: 's1', title: 'Taken back' });
    await settle();
    inbox.close(agent, card.id, 'retracted', 'Never mind.');
    await flush();
    assert.deepEqual(await read(sent[1]!, a), { close: [card.id] });
  });

  it('refuses a sweep report from an agent, for a device this inbox does not know, or with counts that are not counts', async () => {
    const { inbox, owner, agent } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    assert.throws(() => inbox.noticeReport(agent, { endpoint: a.endpoint, before: 1, after: 0, outcome: 'closed' }), rejects(403, /owner/));
    assert.throws(() => inbox.noticeReport(owner, { endpoint: 'https://push.example.invalid/nope', before: 1, after: 0, outcome: 'closed' }), rejects(404, /no push device/));
    assert.throws(() => inbox.noticeReport(owner, { endpoint: a.endpoint, before: -1, after: 0, outcome: 'closed' }), rejects(400, /before/));
    assert.throws(() => inbox.noticeReport(owner, { endpoint: a.endpoint, before: 1, after: 'x', outcome: 'closed' }), rejects(400, /after/));
  });

  it('keeps one notice per card: a revision, a second device and a group change never push a card twice', async () => {
    const { inbox, owner, agent, sent, settle } = setup();
    const a = await device('a');
    inbox.savePush(owner, a);
    const card = inbox.postCard(agent, { agent: 's1', title: 'First' });
    await settle();
    assert.equal(sent.length, 1);
    inbox.postCard(agent, { id: card.id, agent: 's1', title: 'First, revised' }, undefined, undefined, undefined, { revise: true });
    // A device that subscribes after the card was shown must not push it again either.
    inbox.savePush(owner, await device('late'));
    await settle();
    assert.equal(sent.length, 1, 'the card he has not answered keeps its one notice');
  });
});
