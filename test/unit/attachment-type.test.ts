// The type of an attachment a card gives by URL: a stated type, the name's extension, or what the address answers.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Inbox, InboxError, type Caller } from '../../src/core/inbox.ts';
import { MemoryBlobs, MemoryStorage } from '../../src/core/storage.ts';
import type { Card } from '../../src/core/types.ts';
import { httpInbox } from './fixture.ts';
import { ATTACHMENT_PROBE_MS, isPrivateHost, statedAttachmentType } from '../../src/core/attachment-type.ts';

const agent: Caller = { token: 'ta', role: 'agent' };
const GH = 'https://github.com/user-attachments/assets/ecff16a5-3717-4add-9778-8394c8d2c64f';
const S3 = 'https://github-production-user-asset-6210df.s3.amazonaws.com/17873/724203667-ecff16a5.png?X-Amz-Signature=a';

/** An inbox whose outbound calls answer from `route`, and which records each request it made. */
function inboxWith(route: (url: string, init?: RequestInit) => Response | Promise<Response>, opts: { privateAddress?: (host: string) => Promise<boolean>; attachmentProbeMs?: number; probeFetch?: typeof globalThis.fetch } = {}) {
  const calls: { url: string; method: string }[] = [];
  const fetcher: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? 'GET' });
    return route(url, init);
  };
  const inbox = new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { fetch: fetcher, ...opts });
  return { inbox, calls };
}

const post = (inbox: Inbox, attachments: { src: string; name?: string; type?: string; alt?: string }[]) =>
  inbox.postCardWithFiles(agent, { agent: 's1', title: 'Look', attachments });

describe('an attachment type the agent states', () => {
  it('takes the stated type on a card the route posts, and refuses a made-up one with 400', async () => {
    const fetcher: typeof globalThis.fetch = async () => new Response(null, { headers: { 'content-type': 'image/png' } });
    const h = await httpInbox(new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { fetch: fetcher }));
    const card = await h.post(h.agentA, { id: 'stated', title: 'Look', attachments: [{ src: 'https://example.com/view/1', type: 'image/webp' }] });
    assert.deepEqual(card.attachments?.map((f) => f.type), ['image/webp']);
    assert.equal((await h.call('POST', '/v1/cards', { token: h.agentA, body: { agent: 's1', title: 'Look', attachments: [{ src: 'https://example.com/view/2', type: 'text/html' }] } })).status, 400);
  });

  it('takes an image type from the address on a card the route posts', async () => {
    const fetcher: typeof globalThis.fetch = async () => new Response(null, { headers: { 'content-type': 'image/png' } });
    const h = await httpInbox(new Inbox(new MemoryStorage(), Date.now, new MemoryBlobs(), { fetch: fetcher }));
    const card: Card = await h.post(h.agentA, { id: 'from-head', title: 'Look', attachments: [{ src: GH, alt: 'The layout' }] });
    assert.deepEqual(card.attachments?.map((f) => f.type), ['image/png']);
    const read = await (await h.call('GET', '/v1/cards/from-head', { token: h.agentA })).json() as { card: Card };
    assert.equal(read.card.attachments?.[0]?.type, 'image/png');
  });

  it('keeps a stated image type and a stated PDF, in the case the agent wrote it', async () => {
    const { inbox, calls } = inboxWith(() => { throw new Error('a stated type makes no request'); });
    const card = await post(inbox, [{ src: GH, type: 'image/png' }, { src: 'https://example.com/download/1', type: 'application/pdf' }]);
    assert.deepEqual(card.attachments?.map((f) => f.type), ['image/png', 'application/pdf']);
    assert.deepEqual(calls, []);
  });

  it('refuses a type that is not an image or a PDF, and names the attachment', async () => {
    const { inbox } = inboxWith(() => Response.json({}));
    for (const type of ['text/html', 'application/zip', 'image/svg+xml', 'image/png; charset=utf-8', 'image/x-icon', '']) {
      await assert.rejects(post(inbox, [{ src: 'https://example.com/a', type }]), (e: unknown) => e instanceof InboxError && e.status === 400, type);
      await assert.rejects(post(inbox, [{ src: 'https://example.com/a', type }]), /attachment 1: type/, type);
    }
  });

  it('takes the stated type over the extension the name gives', async () => {
    const { inbox } = inboxWith(() => { throw new Error('no request'); });
    const card = await post(inbox, [{ src: 'https://example.com/chart.png', name: 'chart.png', type: 'image/webp' }]);
    assert.equal(card.attachments?.[0]?.type, 'image/webp');
  });

  it('answers with the allowlist as a function a route and the tool share', () => {
    assert.equal(statedAttachmentType('IMAGE/PNG'), 'image/png');
    assert.equal(statedAttachmentType(' application/pdf '), 'application/pdf');
    for (const bad of ['image/svg+xml', 'text/plain', 'application/octet-stream', 42, null, undefined, 'image/png;charset=utf-8']) {
      assert.equal(statedAttachmentType(bad), undefined, JSON.stringify(bad));
    }
  });
});

describe('an attachment whose address has no extension', () => {
  it('takes an image type from the HEAD answer', async () => {
    const { inbox, calls } = inboxWith(() => new Response(null, { headers: { 'content-type': 'image/png' } }));
    const card = await post(inbox, [{ src: GH, alt: 'The layout' }]);
    assert.equal(card.attachments?.[0]?.type, 'image/png');
    assert.equal(card.attachments?.[0]?.name, 'ecff16a5-3717-4add-9778-8394c8d2c64f');
    assert.deepEqual(calls, [{ url: GH, method: 'HEAD' }]);
  });

  it('takes a PDF type from the HEAD answer', async () => {
    const { inbox } = inboxWith(() => new Response(null, { headers: { 'content-type': 'application/pdf' } }));
    assert.equal((await post(inbox, [{ src: 'https://example.com/download/9' }])).attachments?.[0]?.type, 'application/pdf');
  });

  it('follows one redirect and reads the type from a ranged GET when the address refuses a HEAD', async () => {
    // The shape of a GitHub user attachment: a 302 to S3, and a presigned address that answers a HEAD with 403.
    const { inbox, calls } = inboxWith((url, init) => {
      if (url === GH) return new Response(null, { status: 302, headers: { location: S3 } });
      if (init?.method === 'HEAD') return new Response('denied', { status: 403 });
      assert.equal(new Headers(init?.headers).get('range'), 'bytes=0-0');
      return new Response('x', { status: 206, headers: { 'content-type': 'image/png' } });
    });
    const card = await post(inbox, [{ src: GH }]);
    assert.equal(card.attachments?.[0]?.type, 'image/png');
    assert.deepEqual(calls, [{ url: GH, method: 'HEAD' }, { url: S3, method: 'HEAD' }, { url: S3, method: 'GET' }]);
  });

  it('follows a redirect the ranged GET answers with, as it follows the HEAD one', async () => {
    const { inbox, calls } = inboxWith((url, init) => {
      if (url !== GH) return new Response(null, { headers: { 'content-type': 'image/png' } });
      return init?.method === 'HEAD' ? new Response(null, { status: 405 }) : new Response(null, { status: 302, headers: { location: S3 } });
    });
    const card = await post(inbox, [{ src: GH }]);
    assert.equal(card.attachments?.[0]?.type, 'image/png');
    assert.deepEqual(calls, [{ url: GH, method: 'HEAD' }, { url: GH, method: 'GET' }, { url: S3, method: 'HEAD' }]);
  });

  it('stops following after the third redirect', async () => {
    let hop = 0;
    const { inbox, calls } = inboxWith((url) => (url.startsWith(GH) && hop++ < 9 ? new Response(null, { status: 302, headers: { location: `${GH}-${hop}` } }) : new Response(null, { headers: { 'content-type': 'image/png' } })));
    const card = await post(inbox, [{ src: GH }]);
    assert.equal(card.attachments?.[0]?.type, 'application/octet-stream');
    assert.equal(calls.length, 4);
  });

  it('keeps posting when the address never answers', async () => {
    const { inbox } = inboxWith(() => Promise.reject(new Error('getaddrinfo ENOTFOUND')));
    const card = await post(inbox, [{ src: GH, name: 'layout' }]);
    assert.equal(card.attachments?.[0]?.type, 'application/octet-stream');
  });

  it('keeps posting when the answer never comes in time', async () => {
    // Node unrefs the timer behind AbortSignal.timeout, so a stub that only the abort can settle holds the loop open
    // itself. Otherwise the test runner finds a pending promise and an empty loop, and cancels the suite.
    const { inbox, calls } = inboxWith((_url, init) => new Promise<Response>((_resolve, reject) => {
      const held = setTimeout(() => reject(new Error('the probe never aborted')), 1500);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(held);
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      });
    }), { attachmentProbeMs: 150 });
    const started = Date.now();
    const card = await post(inbox, [{ src: GH }]);
    assert.equal(card.attachments?.[0]?.type, 'application/octet-stream');
    assert.ok(Date.now() - started < 1500, 'the probe waited past its deadline');
    assert.equal(calls.length, 1);
  });

  it('gives a whole post one budget rather than one per attachment', () => {
    assert.ok(ATTACHMENT_PROBE_MS >= 500 && ATTACHMENT_PROBE_MS <= 5000, String(ATTACHMENT_PROBE_MS));
  });

  it('takes no type from an answer that is neither an image nor a PDF', async () => {
    const { inbox } = inboxWith(() => new Response(null, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
    assert.equal((await post(inbox, [{ src: GH }])).attachments?.[0]?.type, 'application/octet-stream');
  });

  it('makes no request for a name whose extension decides the type', async () => {
    const { inbox, calls } = inboxWith(() => { throw new Error('a known extension makes no request'); });
    const card = await post(inbox, [
      { src: 'https://example.com/files/1', name: 'shot.png' },
      { src: 'https://example.com/files/2.pdf' },
      { src: 'https://example.com/files/3', name: 'notes.md' },
    ]);
    assert.deepEqual(card.attachments?.map((f) => f.type), ['image/png', 'application/pdf', 'text/markdown']);
    assert.deepEqual(calls, []);
  });

  it('keeps the type it learned when the agent revises the card, without asking again', async () => {
    let answer: (() => Response) | undefined = () => new Response(null, { headers: { 'content-type': 'image/png' } });
    const { inbox, calls } = inboxWith(() => (answer ? answer() : Promise.reject(new Error('offline')) as never));
    const first = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'Look', attachments: [{ src: GH }] });
    assert.equal(first.attachments?.[0]?.type, 'image/png');
    answer = undefined;
    const next = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'Look again', attachments: [{ src: GH }] });
    assert.equal(next.attachments?.[0]?.type, 'image/png');
    assert.equal(calls.length, 1);
  });

  it('takes a type the agent states on a revision over the one the card already had', async () => {
    const { inbox } = inboxWith(() => new Response(null, { headers: { 'content-type': 'image/png' } }));
    const first = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'Look', attachments: [{ src: GH }] });
    assert.equal(first.attachments?.[0]?.type, 'image/png');
    const next = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'Look', attachments: [{ src: GH, type: 'application/pdf' }] });
    assert.equal(next.attachments?.[0]?.type, 'application/pdf');
  });

  it('calls an address through the fetch the platform pins, not the plain one', async () => {
    const { inbox } = inboxWith(() => { throw new Error('the plain fetch must not be called'); }, { probeFetch: async () => new Response(null, { headers: { 'content-type': 'image/gif' } }) });
    assert.equal((await post(inbox, [{ src: GH }])).attachments?.[0]?.type, 'image/gif');
  });

  it('bids one deadline for every attachment of a post, not one deadline each', async () => {
    // Ten addresses that never answer cost one wait of the post's budget, since the inbox asks them all at once.
    const hanging = (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const held = setTimeout(() => reject(new Error('the probe never aborted')), 1500);
      init?.signal?.addEventListener('abort', () => {
        clearTimeout(held);
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      });
    });
    const { inbox, calls } = inboxWith(hanging, { attachmentProbeMs: 150 });
    const started = Date.now();
    const card = await post(inbox, Array.from({ length: 9 }, (_v, i) => ({ src: `${GH}-${i}` })));
    const spent = Date.now() - started;
    assert.deepEqual(card.attachments?.map((f) => f.type), Array(9).fill('application/octet-stream'));
    assert.equal(calls.length, 9);
    assert.ok(spent < 600, `nine hanging addresses took ${spent} ms, which is more than one budget`);
  });

  it('leaves an address alone when its resolver never answers inside the budget', async () => {
    let resolved = 0;
    const { inbox, calls } = inboxWith(() => new Response(null, { headers: { 'content-type': 'image/png' } }), {
      attachmentProbeMs: 150,
      privateAddress: () => { resolved++; return new Promise<boolean>(() => {}); },
    });
    const started = Date.now();
    const card = await post(inbox, [{ src: GH }]);
    assert.equal(card.attachments?.[0]?.type, 'application/octet-stream');
    assert.equal(resolved, 1);
    assert.deepEqual(calls, []);
    assert.ok(Date.now() - started < 1500, 'the resolver held the post past its budget');
  });

  it('takes the type a revision gives the file a new name for, over the one the card kept', async () => {
    const { inbox, calls } = inboxWith(() => { throw new Error('a name that decides makes no request'); });
    const first = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'Look', attachments: [{ src: GH, name: 'shot.png' }] });
    assert.equal(first.attachments?.[0]?.type, 'image/png');
    const next = await inbox.postCardWithFiles(agent, { id: 'c1', agent: 's1', title: 'Look', attachments: [{ src: GH, name: 'report.pdf' }] });
    assert.equal(next.attachments?.[0]?.type, 'application/pdf');
    assert.deepEqual(calls, []);
  });

  it('refuses a stated type on a data: URL, whose address states its own', async () => {
    const { inbox } = inboxWith(() => { throw new Error('no request'); });
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    await assert.rejects(post(inbox, [{ src: png, name: 'a.png', type: 'image/png' }]), /states its own type/);
    assert.equal((await post(inbox, [{ src: png, name: 'a.png' }])).attachments?.[0]?.type, 'image/png');
  });

  it('asks once for two attachments of the same address', async () => {
    const { inbox, calls } = inboxWith(() => new Response(null, { headers: { 'content-type': 'image/png' } }));
    const card = await post(inbox, [{ src: GH }, { src: GH, alt: 'twice' }]);
    assert.deepEqual(card.attachments?.map((f) => f.type), ['image/png', 'image/png']);
    assert.equal(calls.length, 1);
  });
});

describe('an address the probe never calls', () => {
  const refused = (url: string) => new Response(null, { status: 302, headers: { location: url } });

  it('does not follow a redirect to a private address', async () => {
    for (const target of ['https://127.0.0.1/x.png', 'https://10.1.2.3/x', 'https://localhost/x', 'https://169.254.169.254/latest/meta-data', 'https://[::1]/x.png', 'http://example.com/x.png']) {
      const { inbox, calls } = inboxWith((url) => (url === GH ? refused(target) : new Response(null, { headers: { 'content-type': 'image/png' } })));
      const card = await post(inbox, [{ src: GH }]);
      assert.equal(card.attachments?.[0]?.type, 'application/octet-stream', target);
      assert.deepEqual(calls, [{ url: GH, method: 'HEAD' }], target);
    }
  });

  it('makes no request for an address that is itself private', async () => {
    for (const src of ['https://127.0.0.1/a', 'https://[::1]/a', 'https://inbox.local/a', 'https://metadata.internal/a', 'https://2130706433/a', 'https://0.0.0.0/a']) {
      const { inbox, calls } = inboxWith(() => new Response(null, { headers: { 'content-type': 'image/png' } }));
      const card = await post(inbox, [{ src }]);
      assert.equal(card.attachments?.[0]?.type, 'application/octet-stream', src);
      assert.deepEqual(calls, [], src);
    }
  });

  it('makes no request for a name that resolves to a private address', async () => {
    const { inbox, calls } = inboxWith(() => new Response(null, { headers: { 'content-type': 'image/png' } }), { privateAddress: async (host) => host === 'rebind.example.com' });
    const card = await post(inbox, [{ src: 'https://rebind.example.com/a' }, { src: 'https://public.example.com/a' }]);
    assert.deepEqual(card.attachments?.map((f) => f.type), ['application/octet-stream', 'image/png']);
    assert.deepEqual(calls, [{ url: 'https://public.example.com/a', method: 'HEAD' }]);
  });

  it('reads a literal address, so a name is not the only thing it checks', () => {
    for (const host of ['localhost', 'localhost.', 'a.localhost', 'inbox.local', 'x.internal', 'printer.home.arpa', 'intranet', '127.0.0.1', '127.1', '0.0.0.0', '[::1]', '[::]', '[fd00::1]', '[fe80::1]', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::ffff:127.0.0.1']) {
      assert.equal(isPrivateHost(host), true, host);
    }
    // An IPv4 address inside an IPv6 one reaches it, on a host that routes the prefix: 6to4, NAT64, Teredo.
    for (const host of ['[2002:7f00:1::]', '[2002:a00:1::]', '[2002:c0a8:101::]', '[2002:c0a8::1]', '[2002:a00::1]', '[2002:7f00::1]', '[2002::1]', '[64:ff9b::7f00:1]', '[64:ff9b::a00:1]', '[2001::1]', '[2001:db8::1]']) {
      assert.equal(isPrivateHost(host), true, host);
    }
    for (const host of ['example.com', 'github.com', '8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '[2606:4700::1]', '[2606:2800:220:1::]', '[2002:808:808::]', '[2001:4860:4860::8888]', 's3.amazonaws.com']) {
      assert.equal(isPrivateHost(host), false, host);
    }
  });
});
