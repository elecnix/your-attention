import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { COOKIE, createHandler } from '../../src/core/http.ts';
import { DEFAULT_GUIDANCE, Inbox } from '../../src/core/inbox.ts';
import { MemoryStorage } from '../../src/core/storage.ts';

async function setup() {
  const inbox = new Inbox(new MemoryStorage());
  const handle = createHandler(inbox, { heartbeatMs: 50 });
  const owner = (await inbox.createToken('page', 'owner')).secret;
  const agent = (await inbox.createToken('agents', 'agent')).secret;
  const call = (method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    handle(new Request(`http://inbox.test${path}`, {
      method,
      headers: { ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}), ...opts.headers },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }));
  return { inbox, call, owner, agent };
}

describe('http', () => {
  it('refuses an agent token at each outbox route, and changes nothing', async () => {
    const { inbox, call, owner, agent } = await setup();
    const sent = (await (await call('POST', '/v1/send', { token: owner, body: { agent: 'run-6', text: 'Rerun the report' } })).json()) as { id: string };
    const before = JSON.stringify(inbox.summaryState().sent);
    assert.equal((await call('GET', '/v1/outbox', { token: agent })).status, 403);
    assert.equal((await call('POST', `/v1/outbox/${sent.id}/forward`, { token: agent, body: { to: 'first-mate' } })).status, 403);
    assert.equal((await call('POST', `/v1/outbox/${sent.id}/handle`, { token: agent, body: { outcome: 'Done.' } })).status, 403);
    assert.equal(JSON.stringify(inbox.summaryState().sent), before);
    assert.equal((await call('GET', '/v1/outbox', { token: owner })).status, 200);
  });


  it('serves no file links on a build without local files, such as the hosted inbox', async () => {
    const { call, owner, agent } = await setup();
    await call('POST', '/v1/cards', { token: agent, body: { id: 'f1', agent: 's1', title: 'q', origin: { host: 'laptop' }, text: 'See file:///tmp/a.txt' } });
    assert.equal((await call('GET', `/v1/cards/f1/file?path=${encodeURIComponent('/tmp/a.txt')}`, { token: owner })).status, 404);
    assert.equal(((await (await call('GET', '/v1/cards/f1', { token: owner })).json()) as { card: { localFiles?: boolean } }).card.localFiles, undefined);
  });

  it('answers info without a token', async () => {
    const { call } = await setup();
    const res = await call('GET', '/v1/info');
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { protocol: number }).protocol, 1);
  });

  it('names the kind of inbox in its info: your own unless the platform says hosted', async () => {
    const { call } = await setup();
    assert.equal(((await (await call('GET', '/v1/info')).json()) as { kind?: unknown }).kind, 'own');
    const hosted = createHandler(new Inbox(new MemoryStorage(), Date.now, undefined, { kind: 'hosted' }), { heartbeatMs: 50 });
    assert.equal(((await (await hosted(new Request('http://inbox.test/v1/info'))).json()) as { kind?: unknown }).kind, 'hosted');
  });

  it('refuses every other route without a token', async () => {
    const { call } = await setup();
    for (const [m, p] of [['GET', '/v1/state'], ['POST', '/v1/cards'], ['GET', '/v1/stream?agent=x'], ['GET', '/v1/search?q=x']] as const) {
      assert.equal((await call(m, p)).status, 401, `${m} ${p}`);
    }
  });

  it('keeps agents out of owner routes', async () => {
    const { call, agent } = await setup();
    assert.equal((await call('GET', '/v1/state', { token: agent })).status, 403);
    await call('POST', '/v1/cards', { token: agent, body: { id: 'c1', agent: 's1', title: 'q' } });
    assert.equal((await call('POST', '/v1/cards/c1/answer', { token: agent, body: {} })).status, 403);
  });

  it('posts, answers and acknowledges a card', async () => {
    const { call, agent, owner } = await setup();
    const posted = await call('POST', '/v1/cards', { token: agent, body: { id: 'c1', agent: 's1', title: 'q', options: [{ id: 'o1', label: 'Yes' }] } });
    assert.equal(posted.status, 201);
    assert.equal((await call('POST', '/v1/cards/c1/answer', { token: owner, body: { values: { choice: 'o1' } } })).status, 200);
    const acked = await call('POST', '/v1/cards/c1/ack', { token: agent, body: {} });
    assert.ok(((await acked.json()) as { readAt: number }).readAt);
  });

  it('never returns the id of the token that posted a card', async () => {
    const { call, agent } = await setup();
    const bodies = [
      await call('POST', '/v1/cards', { token: agent, body: { id: 'c1', agent: 's1', title: 'q' } }),
      await call('GET', '/v1/cards/c1', { token: agent }),
      await call('GET', '/v1/cards', { token: agent }),
      await call('POST', '/v1/cards/c1/claim', { token: agent, body: { agent: 's2' } }),
      await call('POST', '/v1/cards/c1/close', { token: agent, body: { kind: 'retracted', outcome: 'x' } }),
    ];
    for (const res of bodies) assert.doesNotMatch(await res.text(), /"token"/, res.url);
  });

  it('returns the error status from the inbox', async () => {
    const { call, agent } = await setup();
    assert.equal((await call('POST', '/v1/cards', { token: agent, body: { agent: 's1' } })).status, 400);
    assert.equal((await call('GET', '/v1/cards/missing', { token: agent })).status, 404);
  });

  it('signs a page in with a cookie, and requires the CSRF header on writes', async () => {
    const { call, owner, agent } = await setup();
    assert.equal((await call('POST', '/v1/login', { body: { token: agent } })).status, 401, 'an agent token cannot sign in a page');
    const login = await call('POST', '/v1/login', { body: { token: owner } });
    const setCookie = login.headers.get('set-cookie') ?? '';
    assert.match(setCookie, /HttpOnly; SameSite=Strict/);
    const cookie = `${COOKIE}=${encodeURIComponent(owner)}`;
    assert.equal((await call('GET', '/v1/state', { headers: { cookie } })).status, 200);
    await call('POST', '/v1/cards', { token: agent, body: { id: 'c1', agent: 's1', title: 'q' } });
    assert.equal((await call('POST', '/v1/cards/c1/answer', { headers: { cookie }, body: {} })).status, 403);
    assert.equal((await call('POST', '/v1/cards/c1/answer', { headers: { cookie, 'x-your-attention': '1' }, body: {} })).status, 200);
  });

  it('streams an answer to the agent as a server-sent event', async () => {
    const { call, agent, owner } = await setup();
    await call('POST', '/v1/cards', { token: agent, body: { id: 'c1', agent: 's1', title: 'q' } });
    const res = await call('GET', '/v1/stream?agent=s1', { token: agent });
    assert.equal(res.headers.get('content-type'), 'text/event-stream');
    const reader = res.body!.getReader();
    await call('POST', '/v1/cards/c1/answer', { token: owner, body: { comment: 'go' } });
    let text = '';
    while (!text.includes('event: answer')) text += new TextDecoder().decode((await reader.read()).value);
    assert.match(text, /"comment":"go"/);
    await reader.cancel();
  });

  it('runs the pairing flow over http', async () => {
    const { call, owner } = await setup();
    const res = await call('POST', '/v1/pair', { body: { name: 'ci runner' } });
    const { id, code } = (await res.json()) as { id: string; code: string };
    assert.match(code, /^\d{6}$/);
    await call('POST', `/v1/cards/pair-${id}/answer`, { token: owner, body: { values: { choice: 'approve' } } });
    const done = (await (await call('GET', `/v1/pair/${id}`)).json()) as { token: string };
    assert.equal((await call('GET', '/v1/dead-letters', { token: done.token })).status, 200);
  });
});

describe('http routes for the card model', () => {
  it('patches a card, labels it, and serves its image', async () => {
    const { call, agent } = await setup();
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const posted = (await (await call('POST', '/v1/cards', { token: agent, body: { id: 'c1', agent: 's1', title: 'q', text: 'old', attachments: [{ src: png, alt: 'x' }] } })).json()) as { attachments: { id: string }[] };
    const patched = (await (await call('POST', '/v1/cards/c1/patch', { token: agent, body: { edits: [{ old: 'old', new: 'new' }] } })).json()) as { text: string };
    assert.equal(patched.text, 'new');
    assert.equal((await call('POST', '/v1/cards/c1/patch', { token: agent, body: { edits: [{ old: 'gone', new: 'x' }] } })).status, 409);
    assert.equal(((await (await call('POST', '/v1/cards/c1/status', { token: agent, body: { status: 'testing' } })).json()) as { status: string }).status, 'testing');
    const img = await call('GET', `/v1/attachments/${posted.attachments[0]!.id}`, { token: agent });
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
    assert.match(img.headers.get('content-security-policy') ?? '', /^sandbox/);
    assert.match(img.headers.get('content-disposition') ?? '', /^inline/);
  });

  it('looks up the cards a text links to in one request, cleared ones included', async () => {
    const { call, owner, agent } = await setup();
    await call('POST', '/v1/cards', { token: agent, body: { id: 'done', agent: 's1', title: 'Deploy to staging?', text: 'The fix passes its tests.' } });
    await call('POST', '/v1/cards', { token: agent, body: { id: 'open', agent: 's1', title: 'Promote to prod?' } });
    await call('POST', '/v1/cards/done/close', { token: agent, body: { kind: 'resolved', outcome: 'Deployed.' } });
    assert.equal((await call('POST', '/v1/archive', { token: owner, headers: { 'x-your-attention': '1' } })).status, 200);
    const res = await call('GET', '/v1/cards?ids=done,open,never', { token: owner });
    assert.equal(res.status, 200);
    const { cards } = (await res.json()) as { cards: Record<string, { title: string; preview?: string; archivedAt?: number }> };
    assert.deepEqual(Object.keys(cards).sort(), ['done', 'open']);
    assert.equal(cards['done']!.title, 'Deploy to staging?');
    assert.equal(cards['done']!.preview, 'The fix passes its tests.');
    assert.equal(typeof cards['done']!.archivedAt, 'number');
    assert.equal(cards['open']!.archivedAt, undefined);
    // One request names at most 20 ids, as many as a card's text links.
    const many = Array.from({ length: 21 }, (_, i) => `c${i}`).join(',');
    assert.equal((await call('GET', `/v1/cards?ids=${many}`, { token: owner })).status, 400);
  });

  it('serves an HTML file in place, sandboxed so its scripts never run', async () => {
    const { call, agent } = await setup();
    const html = `data:text/html;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`;
    const posted = (await (await call('POST', '/v1/cards', { token: agent, body: { id: 'c2', agent: 's1', title: 'q', attachments: [{ src: html, name: 'page.html' }] } })).json()) as { attachments: { id: string; type: string }[] };
    assert.equal(posted.attachments[0]!.type, 'text/html');
    const res = await call('GET', `/v1/attachments/${posted.attachments[0]!.id}`, { token: agent });
    assert.equal(res.headers.get('content-type'), 'text/html');
    assert.match(res.headers.get('content-disposition') ?? '', /^inline/);
    assert.match(res.headers.get('content-security-policy') ?? '', /^sandbox; default-src 'none'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  });

  it('types a file posted as octet-stream by its name, and serves one already stored that way by its name', async () => {
    const { call, agent } = await setup();
    const html = `data:application/octet-stream;base64,${Buffer.from('<h1>report</h1>').toString('base64')}`;
    const posted = (await (await call('POST', '/v1/cards', { token: agent, body: { id: 'c3', agent: 's1', title: 'q', attachments: [{ src: html, name: 'report.html' }] } })).json()) as { attachments: { id: string; type: string }[] };
    assert.equal(posted.attachments[0]!.type, 'text/html');
    const res = await call('GET', `/v1/attachments/${posted.attachments[0]!.id}`, { token: agent });
    assert.equal(res.headers.get('content-type'), 'text/html');
    assert.match(res.headers.get('content-disposition') ?? '', /^inline/);
  });

  it('serves a file type no browser renders as a download', async () => {
    const { call, agent } = await setup();
    const zip = `data:application/zip;base64,${Buffer.from('PK').toString('base64')}`;
    const posted = (await (await call('POST', '/v1/cards', { token: agent, body: { id: 'c4', agent: 's1', title: 'q', attachments: [{ src: zip, name: 'logs.zip' }] } })).json()) as { attachments: { id: string }[] };
    const res = await call('GET', `/v1/attachments/${posted.attachments[0]!.id}`, { token: agent });
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.match(res.headers.get('content-disposition') ?? '', /^attachment; filename\*=UTF-8''logs\.zip/);
  });

  it('saves templates, changes priority levels, proposes guidance, and keeps settings for the owner', async () => {
    const { call, agent, owner } = await setup();
    assert.equal((await call('POST', '/v1/templates', { token: agent, body: { name: 't1', source: 'root = Card([])', agent: 'claude:writer' } })).status, 201);
    const kept = (await (await call('GET', '/v1/templates/t1', { token: agent })).json()) as { versions: { agent?: string }[] };
    assert.equal(kept.versions.length, 1);
    assert.equal(kept.versions[0]!.agent, 'claude:writer', 'the version names the agent that saved it, so the page can show it');
    // A client that sends a number for the id gets it read as text, as name and source are, rather than a record that is no string.
    assert.equal((await call('POST', '/v1/widgets', { token: agent, body: { name: 'w1', source: 'root = Card([])', agent: 42 } })).status, 201);
    const widget = (await (await call('GET', '/v1/widgets/w1', { token: agent })).json()) as { versions: { agent?: string }[] };
    assert.equal(widget.versions[0]!.agent, '42');
    const absent = (await (await call('POST', '/v1/templates', { token: agent, body: { name: 't2', source: 'root = Card([])', agent: null } })).json()) as { versions: { agent?: string }[] };
    assert.equal(absent.versions[0]!.agent, undefined, 'a null id is no agent, not the text null');
    const levels = [{ id: 'now', label: 'Now', definition: '' }, { id: 'later', label: 'Later', definition: '' }];
    const proposed = await call('PUT', '/v1/priorities', { token: agent, body: levels });
    assert.equal(proposed.status, 202, 'an agent proposes, and the person approves');
    assert.equal(((await (await call('GET', '/v1/priorities', { token: agent })).json()) as unknown[]).length, 3, 'nothing changes before approval');
    const card = ((await proposed.json()) as { proposed: { id: string } }).proposed;
    await call('POST', `/v1/cards/${card.id}/answer`, { token: owner, body: { values: { choice: 'approve' } } });
    assert.equal(((await (await call('GET', '/v1/priorities', { token: agent })).json()) as unknown[]).length, 2);
    const guidance = await call('POST', '/v1/guidance', { token: agent, body: { text: 'Show diffs.', message: 'Adds the diff rule.', agent: 's1' } });
    assert.equal(guidance.status, 201);
    const broadcast = ((await guidance.json()) as { broadcast: { from?: string }; token?: string });
    assert.equal(broadcast.broadcast.from, 's1', 'the card records the agent that proposed the text');
    assert.equal(broadcast.token, undefined);
    assert.equal((await call('PUT', '/v1/settings', { token: agent, body: { allowHtml: true } })).status, 403);
    assert.equal(((await (await call('PUT', '/v1/settings', { token: owner, body: { allowHtml: true } })).json()) as { allowHtml: boolean }).allowHtml, true);
    // Group by and the pins are the owner's settings too: the state is the owner's route, and an agent changes neither.
    assert.equal((await call('PUT', '/v1/settings', { token: agent, body: { groupBy: 'agent', pins: [['topic', 'billing']] } })).status, 403);
    const saved = (await (await call('PUT', '/v1/settings', { token: owner, body: { groupBy: 'tag:topic', pins: [['topic', 'billing']] } })).json()) as { groupBy: string; pins: [string, string][] };
    assert.deepEqual([saved.groupBy, saved.pins], ['tag:topic', [['topic', 'billing']]]);
    assert.deepEqual(((await (await call('GET', '/v1/state', { token: owner })).json()) as { settings: { groupBy?: string; pins?: [string, string][] } }).settings, { allowHtml: true, maxTagChars: 64, resume: 'answer', groupBy: 'tag:topic', pins: [['topic', 'billing']] });
    assert.equal((await call('PUT', '/v1/settings', { token: owner, body: { groupBy: 'week' } })).status, 400);
  });

  it('takes an agent pin from the settings route, and refuses one that names no agent', async () => {
    const { call, owner } = await setup();
    const saved = (await (await call('PUT', '/v1/settings', { token: owner, body: { pins: [['topic', 'billing'], { agent: 's1' }] } })).json()) as { pins: unknown[] };
    assert.deepEqual(saved.pins, [['topic', 'billing'], { agent: 's1' }]);
    // The state carries the pins to every page, so the pair an inbox stored and the agent a newer client pins both arrive.
    assert.deepEqual(((await (await call('GET', '/v1/state', { token: owner })).json()) as { settings: { pins?: unknown } }).settings.pins, [['topic', 'billing'], { agent: 's1' }]);
    assert.equal((await call('PUT', '/v1/settings', { token: owner, body: { pinAdd: [{ agent: '' }] } })).status, 400);
    assert.equal((await call('PUT', '/v1/settings', { token: owner, body: { pins: [{ agent: 'x'.repeat(81) }] } })).status, 400);
    assert.equal((await call('PUT', '/v1/settings', { token: owner, body: { pins: [['topic']] } })).status, 400);
  });

  it('takes a guidance proposal that carries the widget catalog, and keeps it out of the text', async () => {
    const { call, agent, inbox } = await setup();
    const catalog = inbox.widgetCatalog();
    assert.ok(catalog, 'the inbox lists the built-in widgets');
    const text = 'Show diffs.';
    const proposed = await call('POST', '/v1/guidance', { token: agent, body: { text: `${text}\n\n${catalog}`, message: 'Adds the diff rule.' } });
    assert.equal(proposed.status, 201);
    assert.equal(((await proposed.json()) as { broadcast: { text: string } }).broadcast.text, text, 'the card keeps the text alone');
    const read = ((await (await call('GET', '/v1/guidance', { token: agent })).json()) as { text: string; version: number; widgets?: string });
    assert.equal(read.text, DEFAULT_GUIDANCE, 'nothing changes before the person approves');
    assert.ok(read.widgets?.includes('- mermaid:'), 'the catalog arrives once, in its own field');
  });
});

describe('message ids from review', () => {
  it('applies one of several simultaneous copies, and answers the others with the result or a retry', async () => {
    const { call, agent, inbox } = await setup();
    const send = () => call('POST', '/v1/cards', { token: agent, body: { agent: 's1', title: 'Same message at once' }, headers: { 'x-message-id': 'simultaneous-1' } });
    const all = await Promise.all([send(), send(), send(), send()]);
    for (const r of all) assert.ok([201, 409].includes(r.status), String(r.status));
    assert.equal(inbox.listCards({ token: 'x', role: 'owner' }).results.filter((c) => c.card.title === 'Same message at once').length, 1);
    const again = await send();
    assert.equal(again.headers.get('x-message-id-replayed'), '1');
  });
});

describe('limits a hosted inbox needs', () => {
  it('refuses a large body before it reads all of it, with a smaller limit on routes open without a token', async () => {
    const { call, agent } = await setup();
    assert.equal((await call('POST', '/v1/pair', { body: { name: 'x'.repeat(5000) } })).status, 413);
    assert.equal((await call('POST', '/v1/login', { headers: { 'content-length': '999999' }, body: {} })).status, 413);
    assert.equal((await call('POST', '/v1/templates', { token: agent, body: { name: 't', source: 'x'.repeat(1_100_000) } })).status, 413);
  });

  it('answers 507 to writes on a full inbox, and still takes the ones that free space', async () => {
    const inbox = new Inbox(new MemoryStorage(), Date.now, undefined, { storageLimitBytes: 3000 });
    inbox.saveTemplate('plan', 'root = Card([TextContent({{goal}})])');
    const handle = createHandler(inbox);
    const owner = (await inbox.createToken('page', 'owner')).secret;
    const call = (method: string, path: string, body?: unknown) => handle(new Request(`http://inbox.test${path}`, { method, headers: { authorization: `Bearer ${owner}` }, body: body === undefined ? undefined : JSON.stringify(body) }));
    assert.equal((await call('POST', '/v1/cards', { id: 'big', agent: 'a', title: 'q', text: 'x'.repeat(4000) })).status, 201);
    assert.equal((await call('POST', '/v1/cards', { agent: 'a', title: 'one more' })).status, 507);
    assert.equal((await call('POST', '/v1/pair', { name: 'x' })).status, 507);
    // The reply route writes nothing, so a full inbox still tells a stale client that replies are gone.
    assert.equal((await call('POST', '/v1/cards/big/reply', { text: 'x' })).status, 410);
    // Acknowledging a return frees its live row, so a full inbox takes that write: a notice it refused could never be
    // cleared, and every connection of the agent would hear it again.
    const returnedCard = inbox.getCard('big');
    assert.equal((await call('POST', '/v1/cards/big/ack', { notice: 'returned', at: returnedCard.closed?.at ?? 0 })).status, 404);
    // So does the preview, which fills a version for the page to see and keeps none of it.
    const preview = await call('POST', '/v1/preview', { card: { title: 'q', template: { name: 'plan', version: 1, vars: { goal: 'ship it' } } } });
    assert.equal(preview.status, 200);
    assert.match(((await preview.json()) as { body: string }).body, /TextContent\("ship it"\)/);
    // A link preview stays in memory, so a full inbox answers that too.
    assert.equal((await call('POST', '/v1/previews', { links: [] })).status, 200);
    assert.equal((await call('POST', '/v1/reset', { confirm: 'reset' })).status, 200);
    assert.equal((await call('POST', '/v1/cards', { agent: 'a', title: 'room again' })).status, 201);
  });

  it('serves no streams or long-polls when streams are off', async () => {
    const inbox = new Inbox(new MemoryStorage());
    const handle = createHandler(inbox, { streams: false });
    const owner = (await inbox.createToken('page', 'owner')).secret;
    for (const path of ['/v1/events', '/v1/stream?agent=a', '/v1/poll?agent=a']) {
      assert.equal((await handle(new Request(`http://inbox.test${path}`, { headers: { authorization: `Bearer ${owner}` } }))).status, 410, path);
    }
  });
});

describe('signing a phone in', () => {
  it('turns a sign-in code into a cookie once, and only the owner gets codes', async () => {
    const { call, owner, agent } = await setup();
    assert.equal((await call('POST', '/v1/sign-in-codes', { token: agent })).status, 403);
    const { code } = (await (await call('POST', '/v1/sign-in-codes', { token: owner })).json()) as { code: string };
    const first = await call('POST', '/v1/login', { body: { code } });
    assert.equal(first.status, 200);
    const cookie = (first.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    assert.notEqual(cookie, `${COOKIE}=${encodeURIComponent(owner)}`, 'the phone gets its own token');
    assert.equal((await call('GET', '/v1/state', { headers: { cookie } })).status, 200);
    assert.equal((await call('POST', '/v1/login', { body: { code } })).status, 401);
  });
});

describe('signing a device in with a typed code', () => {
  it('takes the short code at POST /v1/login, and answers 429 with retry-after once wrong codes pile up', async () => {
    const { call, owner } = await setup();
    const { short } = (await (await call('POST', '/v1/sign-in-codes', { token: owner })).json()) as { short: string };
    assert.match(short, /^[2-9A-HJKMNP-Z]{8}$/);
    assert.equal((await call('POST', '/v1/login', { body: { code: `${short.slice(0, 4)}-${short.slice(4)}` } })).status, 200);
    assert.equal((await call('POST', '/v1/login', { body: { code: short } })).status, 401, 'a used code');
    let last: Response | undefined;
    for (let i = 0; i < 11; i++) last = await call('POST', '/v1/login', { body: { code: 'ZZZZZZZZ' } });
    assert.equal(last!.status, 429);
    assert.ok(Number(last!.headers.get('retry-after')) > 0);
    assert.match(((await last!.json()) as { error: string }).error, /try again in/);
  });
});

describe('network addresses', () => {
  it('tells the owner where a phone on the network reaches the inbox, and nobody else', async () => {
    const inbox = new Inbox(new MemoryStorage());
    const handle = createHandler(inbox, { networkAddresses: () => ['http://laptop.local:4815', 'http://192.168.1.20:4815'] });
    const owner = (await inbox.createToken('page', 'owner')).secret;
    const agent = (await inbox.createToken('a', 'agent')).secret;
    const get = (token: string) => handle(new Request('http://inbox.test/v1/addresses', { headers: { authorization: `Bearer ${token}` } }));
    assert.deepEqual(await (await get(owner)).json(), { addresses: ['http://laptop.local:4815', 'http://192.168.1.20:4815'] });
    assert.equal((await get(agent)).status, 403);
  });

  it('focuses a session link for the owner only, and refuses an address that is not one', async () => {
    const inbox = new Inbox(new MemoryStorage());
    const focused: string[] = [];
    const handle = createHandler(inbox, { focusSession: async (href) => { focused.push(href); } });
    const owner = (await inbox.createToken('page', 'owner')).secret;
    const agent = (await inbox.createToken('agents', 'agent')).secret;
    const post = (token: string, href: string) => handle(new Request('http://inbox.test/v1/focus', {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ href }),
    }));
    assert.equal((await post(owner, 'https://herdr.invalid/v1/tab/w1:t2')).status, 200);
    assert.equal((await post(owner, 'https://example.com/')).status, 400);
    const nullBody = await handle(new Request('http://inbox.test/v1/focus', { method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' }, body: 'null' }));
    assert.equal(nullBody.status, 400);
    assert.equal((await post(agent, 'https://herdr.invalid/v1/tab/w1:t2')).status, 403);
    assert.deepEqual(focused, ['https://herdr.invalid/v1/tab/w1:t2']);
    const hosted = createHandler(inbox);
    const res = await hosted(new Request('http://inbox.test/v1/focus', {
      method: 'POST', headers: { authorization: `Bearer ${owner}`, 'content-type': 'application/json' }, body: JSON.stringify({ href: 'https://herdr.invalid/v1/tab/w1:t2' }),
    }));
    assert.equal(res.status, 501);
  });
});

describe('a client from before the paged search', () => {
  // A session that started before the paged reply went out still maps over the array, so the old address keeps its
  // old answer. The exact addresses below are the ones that client and the triage service send.
  it('answers the old search address with the plain array of cards it maps over', async () => {
    const { call, agent, owner } = await setup();
    await call('POST', '/v1/cards', { token: agent, body: { id: 'old-1', agent: 's1', title: 'Deploy the build' } });
    await call('POST', '/v1/cards/old-1/answer', { token: owner, body: { comment: 'ship it' } });
    const reply = (await (await call('GET', '/v1/search?q=deploy&limit=20&answered=1', { token: agent })).json()) as unknown;
    assert.ok(Array.isArray(reply), `the old client maps over this reply, and got ${JSON.stringify(reply).slice(0, 80)}`);
    const hits = reply as { card: { id: string }; answer?: { comment: string } }[];
    assert.deepEqual(hits.map((h) => h.card.id), ['old-1']);
    assert.equal(hits[0]?.answer?.comment, 'ship it');
  });

  it('answers a search with no options with the same array, as the triage service sends it', async () => {
    const { call, agent } = await setup();
    await call('POST', '/v1/cards', { token: agent, body: { id: 'old-2', agent: 's1', title: 'Roll the cache' } });
    const reply = (await (await call('GET', '/v1/search?q=cache', { token: agent })).json()) as unknown;
    assert.ok(Array.isArray(reply), 'a bare word search still answers the array');
    assert.equal((reply as { card: { id: string } }[])[0]?.card.id, 'old-2');
  });

  it('answers the cards listing with the plain array of cards and states', async () => {
    const { call, agent } = await setup();
    await call('POST', '/v1/cards', { token: agent, body: { id: 'old-3', agent: 's1', title: 'q' } });
    const reply = (await (await call('GET', '/v1/cards', { token: agent })).json()) as unknown;
    assert.ok(Array.isArray(reply), 'the old list call reads .some over this reply');
    assert.equal((reply as { card: { id: string }; state: string }[])[0]?.state, 'open');
  });

  it('answers the new client with the paged reply, which announces itself', async () => {
    const { call, agent } = await setup();
    await call('POST', '/v1/cards', { token: agent, body: { id: 'new-1', agent: 's1', title: 'Deploy the build' } });
    const search = (await (await call('GET', '/v1/search?q=deploy&format=page', { token: agent })).json()) as { results?: { card: { id: string } }[] };
    assert.equal(search.results?.[0]?.card.id, 'new-1');
    const list = (await (await call('GET', '/v1/cards?format=page', { token: agent })).json()) as { results?: { card: { id: string } }[] };
    assert.equal(list.results?.[0]?.card.id, 'new-1');
    // A filter only the new client sends picks the new reply too, so state and tags never need the marker.
    const filtered = (await (await call('GET', '/v1/search?state=open', { token: agent })).json()) as { results?: unknown[] };
    assert.ok(Array.isArray(filtered.results), 'a filter picks the paged reply');
  });
});
