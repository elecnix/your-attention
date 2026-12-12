// `your-attention tui` on a real inbox, in a pseudo-terminal: keys and mouse reports go in, the screen comes out,
// and the agent receives the answer the page would send.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { Client } from '../../src/client.ts';
import { newSealKeys, openSealed } from '../../src/core/sealed.ts';
import type { NewCard, Sealed } from '../../src/core/types.ts';
import { orStillRunning, start, until, type Harness } from './harness.ts';
import { startTui, type Tui } from './tui-pty.ts';

// A stand-in for herdr that records each command, so a session link in a test never reaches a real herdr.
const herdrDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-tui-herdr-'));
const herdrCalls = path.join(herdrDir, 'calls');
fs.writeFileSync(path.join(herdrDir, 'herdr'), `#!/bin/sh\necho "$*" >> '${herdrCalls}'\necho '{}'\n`, { mode: 0o755 });
process.env['HERDR_BIN_PATH'] = path.join(herdrDir, 'herdr');

let h: Harness;
let agent: Client;
const running: Tui[] = [];
const tui = (opts: Partial<Parameters<typeof startTui>[0]> = {}): Tui => {
  const t = startTui({ url: h.server.url, token: h.server.ownerToken, ...opts });
  running.push(t);
  return t;
};
/** Answers for one agent, as they arrive. */
const listen = (id: string) => {
  const { events, stop } = h.listen(agent, id);
  return { answer: () => until(() => events.find((e) => e.type === 'answer'), 8000), stop };
};
const post = (c: NewCard) => agent.post(c);
/** An inbox of its own whose cards carry topic tags, and a device whose runs share one home, so Group by and the
 * collapsed groups outlive a run. `done` removes the home and stops the inbox. */
async function foldDevice(cards: NewCard[]) {
  const own = await start();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ya-tui-fold-'));
  const done = async () => { fs.rmSync(home, { recursive: true, force: true }); await own.stop(); };
  const run = () => { const t = startTui({ url: own.server.url, token: own.server.ownerToken, env: { YOUR_ATTENTION_HOME: home } }); running.push(t); return t; };
  try {
    const ownAgent = new Client({ url: own.server.url, token: own.agentToken });
    for (const c of cards) await ownAgent.post(c);
  } catch (e) {
    await done();
    throw e;
  }
  return { own, run, done };
}
/** An inbox with one card and two connected agents, so the picker of Forward and Hand over lists one row. */
async function passDevice(name: string) {
  const own = await start();
  const ownAgent = new Client({ url: own.server.url, token: own.agentToken });
  const open = (id: string) => {
    const { events, stop } = own.listen(ownAgent, id);
    return { events, stop, answer: () => until(() => events.find((e) => e.type === 'answer'), 8000) };
  };
  const writer = open(`s-${name}-writer`);
  const heir = open(`s-${name}-heir`);
  const done = async () => { writer.stop(); heir.stop(); await own.stop(); };
  try {
    await ownAgent.post({ id: name, agent: `s-${name}-writer`, title: 'Which database?', priority: 'now', options: [{ id: 'o1', label: 'SQLite' }, { id: 'o2', label: 'Postgres' }] });
  } catch (e) {
    await done();
    throw e;
  }
  const run = (url = own.server.url) => { const t = startTui({ url, token: own.server.ownerToken }); running.push(t); return t; };
  return { writer, heir, run, done, url: own.server.url };
}
// The list pane is 34 columns wide at 100 columns, and the card pane starts after the border.
const listOf = (t: Tui) => t.vt.lines().map((l) => l.slice(0, 34)).join('\n');
const paneOf = (t: Tui) => t.vt.lines().map((l) => l.slice(35)).join('\n');

/** A proxy in front of the inbox. `route` decides what happens to each plain request: it may call `forward` now, later,
 * or not at all. Everything else, the page socket too, goes through as it came. */
async function proxyTo(target: string, route: (req: http.IncomingMessage, res: http.ServerResponse, forward: () => void) => void) {
  // A socket that upgraded leaves the server's connections, so close() ends each one itself.
  const upgraded = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const forward = () => {
      const up = http.request(`${target}${req.url}`, { method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
      up.on('error', () => res.destroy());
      req.pipe(up);
    };
    route(req, res, forward);
  });
  server.on('upgrade', (req, socket, head) => {
    const u = new URL(target);
    const up = net.connect(Number(u.port), u.hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(`${lines.join('\r\n')}\r\n\r\n`);
      up.write(head);
      socket.pipe(up).pipe(socket);
    });
    upgraded.add(socket as net.Socket).add(up);
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => {
      for (const sock of upgraded) sock.destroy();
      server.closeAllConnections();
      server.close(() => r());
    }),
  };
}

/** A proxy that holds GET /v1/cards/<id> for the cards in `held` until `release`, so a test can act on a card whose
 * fields have not loaded. */
async function slowCards(target: string, held: string[]) {
  const waiting: (() => void)[] = [];
  let released = false;
  const proxy = await proxyTo(target, (req, _res, forward) => {
    const id = /^\/v1\/cards\/([^/?]+)$/.exec(req.url ?? '')?.[1];
    if (req.method === 'GET' && id && held.includes(decodeURIComponent(id)) && !released) waiting.push(forward);
    else forward();
  });
  return { ...proxy, release: () => { released = true; for (const f of waiting.splice(0)) f(); } };
}

/** A proxy that keeps back each PUT /v1/settings until `releaseNewest`, which sends the newest one it keeps to the inbox.
 * Writes in flight together then reach the inbox in the reverse of the order the client sent them. */
async function heldWrites(target: string) {
  const kept: (() => void)[] = [];
  const proxy = await proxyTo(target, (req, _res, forward) => {
    if (req.method === 'PUT' && req.url === '/v1/settings') kept.push(forward);
    else forward();
  });
  return { ...proxy, kept: () => kept.length, releaseNewest: () => kept.pop()?.(), release: () => { for (const f of kept.splice(0)) f(); } };
}

/** A proxy that, after `hold`, asks the inbox for each GET /v1/state at once and keeps the answer back until
 * `release`. The client then receives states the inbox built before the client's later writes, in a set order. */
async function staleStates(target: string) {
  const kept: { status: number; headers: http.IncomingHttpHeaders; body: Buffer; res: http.ServerResponse }[] = [];
  let holding = false;
  const proxy = await proxyTo(target, (req, res, forward) => {
    if (!holding || req.method !== 'GET' || req.url !== '/v1/state') { forward(); return; }
    http.get(`${target}${req.url}`, { headers: req.headers }, (r) => {
      const chunks: Buffer[] = [];
      r.on('data', (c: Buffer) => chunks.push(c));
      r.on('end', () => kept.push({ status: r.statusCode ?? 502, headers: r.headers, body: Buffer.concat(chunks), res }));
    }).on('error', () => res.destroy());
  });
  const send = (k: (typeof kept)[number]) => { k.res.writeHead(k.status, k.headers); k.res.end(k.body); };
  return {
    ...proxy,
    hold: () => { holding = true; },
    kept: () => kept.length,
    // Release every state held so far, and let the ones after them through: a client that is waiting on one state reads
    // the next only once it has it, so a release of part of them leaves the rest waiting for ever.
    release: () => { holding = false; for (const k of kept.splice(0)) send(k); },
  };
}

before(async () => {
  h = await start();
  agent = new Client({ url: h.server.url, token: h.agentToken });
});
// A test that fails stops before its own cleanup, so each one's clients stop here, and a failure never leaves a process behind.
afterEach(async () => {
  for (const t of running.splice(0)) await t.stop();
});
after(async () => {
  await h.stop();
  fs.rmSync(herdrDir, { recursive: true, force: true });
});

describe('your-attention tui', () => {
  it('answers a card from the keyboard, and the agent gets the values the page sends', async () => {
    await post({ id: 'kb', agent: 's-kb', title: 'Which database?', priority: 'now', options: [{ id: 'o1', label: 'SQLite' }, { id: 'o2', label: 'Postgres' }] });
    const ev = listen('s-kb');
    const t = tui();
    await t.waitFor('Which database?');
    await t.waitFor('( ) Postgres');
    t.send('\r');
    t.send('\x1b[B');
    t.send(' ');
    await t.waitFor('(•) Postgres');
    t.send('\t');
    t.send('after the release');
    await t.waitFor('after the release');
    t.send('\x13');
    const a = await ev.answer();
    assert.ok(a.type === 'answer');
    assert.deepEqual(a.answer.values, { choice: 'o2' });
    assert.equal(a.answer.comment, 'after the release');
    ev.stop();
    await t.stop();
  });

  it('answers a body form with the mouse: a click opens the card, picks the fields and sends', async () => {
    const body = 'root = Card([f])\nf = Form("f", b, [c1, c2])\nb = Buttons([])\nc1 = FormControl("Merge #12?", RadioGroup("merge12", [RadioItem("Merge it", "", "yes"), RadioItem("Wait", "", "no")]))\nc2 = FormControl("Checks", CheckBoxGroup("checks", [CheckBoxItem("Rerun CI", "", "ci"), CheckBoxItem("Ask a reviewer", "", "review")]))';
    await post({ id: 'mouse', agent: 's-mouse', title: 'Mouse card', priority: 'later', body });
    const ev = listen('s-mouse');
    const t = tui();
    const row = await t.waitFor('Mouse card');
    t.click(row.x + 2, row.y);
    t.click((await t.waitFor('Merge it')).x, (await t.waitFor('Merge it')).y);
    await t.waitFor('(•) Merge it');
    const ci = await t.waitFor('Rerun CI');
    t.click(ci.x, ci.y);
    await t.waitFor('[x] Rerun CI');
    const send = await t.waitFor('[ Send answer ]');
    t.click(send.x + 3, send.y);
    const a = await ev.answer();
    assert.ok(a.type === 'answer');
    assert.deepEqual(a.answer.values, { merge12: 'yes', checks: { ci: true, review: false } });
    ev.stop();
    await t.stop();
  });

  it('forwards a card with its answer: the agent that asked gets it, and the one picked gets a copy', async () => {
    const d = await passDevice('fw');
    try {
      const t = d.run();
      await t.waitFor('( ) Postgres');
      t.send('\r \t');
      t.send('after the release');
      await t.waitFor('after the release');
      const button = await t.waitFor('[ Forward ]');
      t.click(button.x + 3, button.y);
      await t.waitFor('Your answers go with the card.');
      // Enter before a pick sends nothing.
      t.send('\r');
      await t.waitFor('Pick an agent with');
      t.send('\x1b[B');
      await t.waitFor('(•) s-fw-heir');
      t.send('Your turn.\r');
      const a = await d.writer.answer();
      assert.ok(a.type === 'answer');
      assert.deepEqual(a.answer.values, { choice: 'o1' });
      assert.equal(a.answer.comment, 'after the release');
      const copy = await until(() => d.heir.events.find((e) => e.type === 'card'), 8000);
      assert.ok(copy.type === 'card');
      assert.deepEqual(copy.answered?.answer.values, { choice: 'o1' });
      assert.match(copy.card.text ?? '', /Your turn\./);
      await t.waitFor('Sent a copy to s-fw-heir, with your answers.');
      await t.stop();
    } finally {
      await d.done();
    }
  });

  it('hands a card over with its answer, which the agent that asked never receives', async () => {
    const d = await passDevice('ho');
    try {
      const t = d.run();
      await t.waitFor('( ) Postgres');
      t.send('\r ');
      await t.waitFor('(•) SQLite');
      const button = await t.waitFor('[ Hand over ]');
      t.click(button.x + 3, button.y);
      await t.waitFor('Your answers go with the card to');
      const row = await t.waitFor('( ) s-ho-heir');
      t.click(row.x, row.y);
      await t.waitFor('(•) s-ho-heir');
      t.send('\r');
      const a = await d.heir.answer();
      assert.ok(a.type === 'answer');
      assert.deepEqual(a.answer.values, { choice: 'o1' });
      await t.waitFor('Handed over to s-ho-heir, with your answers.');
      await until(() => d.writer.events.find((e) => e.type === 'handed-over'), 8000);
      assert.equal(d.writer.events.some((e) => e.type === 'answer'), false);
      await t.stop();
    } finally {
      await d.done();
    }
  });

  it('sends one forward for two Enters before the inbox replies', async () => {
    const d = await passDevice('tw');
    const posts: (() => void)[] = [];
    const proxy = await proxyTo(d.url, (req, _res, forward) => {
      if (req.method === 'POST' && req.url?.endsWith('/forward')) posts.push(forward);
      else forward();
    });
    try {
      const t = d.run(proxy.url);
      await t.waitFor('( ) Postgres');
      const button = await t.waitFor('[ Forward ]');
      t.click(button.x + 3, button.y);
      await t.waitFor('( ) s-tw-heir');
      t.send('\x1b[B');
      await t.waitFor('(•) s-tw-heir');
      t.send('\r');
      await t.waitFor('Sending…');
      // The inbox has not replied yet. Escape comes after the second Enter, so its effect shows the Enter was read.
      t.send('\r');
      t.send('\x1b');
      await t.waitFor('[ Forward ]');
      await until(() => !t.vt.lines().join('\n').includes('Sending…') || undefined, 8000);
      assert.equal(posts.length, 1);
      posts[0]!();
      await until(() => d.heir.events.find((e) => e.type === 'card'), 8000);
      await t.stop();
    } finally {
      await proxy.close();
      await d.done();
    }
  });

  it('sends with Ctrl+Enter as the kitty keyboard protocol and modifyOtherKeys report it', async () => {
    await post({ id: 'ce1', agent: 's-ce', title: 'Ctrl Enter one', priority: 'now', options: [{ id: 'y', label: 'Yes' }] });
    const ev = listen('s-ce');
    const t = tui();
    await t.waitFor('Ctrl Enter one');
    // The list shows a card before its fields load, and Enter on a card that has not loaded does nothing.
    await t.waitFor('( ) Yes');
    t.send('\r ');
    await t.waitFor('(•) Yes');
    t.send('\x1b[13;5u');
    const a = await ev.answer();
    assert.ok(a.type === 'answer' && a.answer.card === 'ce1');
    await post({ id: 'ce2', agent: 's-ce2', title: 'Ctrl Enter two', priority: 'now', options: [{ id: 'y', label: 'Yes' }] });
    const ev2 = listen('s-ce2');
    // The answer opens the next card, and Enter goes to its first field.
    await t.waitFor('Ctrl Enter two new');
    await t.waitFor('( ) Yes');
    t.send('\r ');
    await t.waitFor('(•) Yes');
    t.send('\x1b[27;5;13~');
    const b = await ev2.answer();
    assert.ok(b.type === 'answer' && b.answer.card === 'ce2');
    ev.stop();
    ev2.stop();
    await t.stop();
  });

  it('seals a secret in the client, so the inbox stores only what the agent key opens, and never shows the value', async () => {
    const keys = await newSealKeys();
    const body = `root = Card([key])\nkey = widget secret ${JSON.stringify({ name: 'DEPLOY_KEY', publicKey: JSON.stringify(keys.publicKey) })}`;
    await post({ id: 'secret', agent: 's-secret', title: 'The deploy key', priority: 'now', body });
    const ev = listen('s-secret');
    const t = tui();
    const row = await t.waitFor('The deploy key');
    t.click(row.x, row.y);
    await t.waitFor('[ Send answer ]');
    t.send('\r');
    t.send('sk-test-123');
    await t.waitFor('•••••••••••');
    assert.equal(t.vt.text().includes('sk-test-123'), false);
    t.send('\x13');
    const a = await ev.answer();
    assert.ok(a.type === 'answer');
    assert.equal(await openSealed(keys.privateKey, a.answer.values['DEPLOY_KEY'] as Sealed), 'sk-test-123');
    ev.stop();
    await t.stop();
  });

  it('asks for the PIN of a locked inbox, never shows it, and answers with the unlock token after', async () => {
    const own = await start();
    try {
      // The inbox refuses a PIN sent as it is, so the unlock below works only with the key the terminal derives.
      await own.server.inbox.pin.set('2468');
      // An owner token that is not the laptop's file, like a sign-in link's, needs the PIN.
      const { secret } = await own.server.inbox.createToken('tui test', 'owner');
      const ownAgent = new Client({ url: own.server.url, token: own.agentToken });
      await ownAgent.post({ id: 'locked', agent: 's-locked', title: 'Behind the PIN', priority: 'now', options: [{ id: 'y', label: 'Yes' }] });
      const { events, stop } = own.listen(ownAgent, 's-locked');
      const t = startTui({ url: own.server.url, token: secret });
      running.push(t);
      await t.waitFor('This inbox is locked. Type its PIN:');
      t.send('1111\r');
      await t.waitFor('Wrong PIN. 4 tries left.');
      t.send('2468\r');
      await t.waitFor('Behind the PIN');
      await t.waitFor('( ) Yes');
      t.send('\r ');
      await t.waitFor('(•) Yes');
      t.send('\x13');
      const a = await until(() => events.find((e) => e.type === 'answer'), 8000);
      assert.ok(a.type === 'answer' && a.answer.values['choice'] === 'y');
      assert.equal(t.vt.raw.includes('2468'), false, 'the PIN never reaches the screen');
      stop();
      await t.stop();
    } finally {
      await own.stop();
    }
  });

  it('enters a card once its fields load, after Enter while it loaded', async () => {
    await post({ id: 'late', agent: 's-late', title: 'Late fields', priority: 'now', options: [{ id: 'y', label: 'Yes' }] });
    const proxy = await slowCards(h.server.url, ['late']);
    try {
      const t = tui({ url: proxy.url });
      await t.waitFor('Loading Late fields…');
      t.send('\r');
      await t.waitFor('Loading the card…');
      proxy.release();
      await t.waitFor('( ) Yes');
      // In the list, Space enters the card. Only a field that has focus picks.
      t.send(' ');
      await t.waitFor('(•) Yes');
    } finally {
      await proxy.close();
      await agent.close('late', 'retracted', 'test over');
    }
  });

  it('drops a waiting Enter when the person moves to another card first', async () => {
    await post({ id: 'wait1', agent: 's-wait', title: 'Wait first', priority: 'now', options: [{ id: 'y', label: 'Yes' }] });
    await post({ id: 'wait2', agent: 's-wait2', title: 'Wait second', priority: 'now', options: [{ id: 'y', label: 'Yes' }] });
    const proxy = await slowCards(h.server.url, ['wait1', 'wait2']);
    try {
      const t = tui({ url: proxy.url });
      const row = await t.waitFor('Wait first');
      t.click(row.x, row.y);
      await t.waitFor('Loading Wait first…');
      t.send('\r');
      await t.waitFor('Loading the card…');
      t.send('j');
      await t.waitFor('Loading Wait second…');
      proxy.release();
      await t.waitFor('( ) Yes');
      await t.waitFor('↑↓ cards');
    } finally {
      await proxy.close();
      for (const id of ['wait1', 'wait2']) await agent.close(id, 'retracted', 'test over');
    }
  });

  it('shows a new card and a card that follows it live, without a restart', async () => {
    const t = tui();
    await t.waitFor('Your attention');
    await t.waitFor('Inbox connected');
    await post({ id: 'live', agent: 's-live', title: 'Arrived while open', priority: 'now', text: 'Posted after the client started.' });
    await t.waitFor('Arrived while open');
    await t.waitFor('new');
    await post({ id: 'live-next', agent: 's-live', title: 'The follow-up card', priority: 'now', follows: 'live' });
    await t.waitFor('The follow-up card');
    await t.stop();
  });

  it('reads Group by and the pins from the inbox, shows a pinned group at the top, and saves both back', async () => {
    // The search card goes first, so an unpinned queue would show its group first: only the pin moves billing above it.
    await post({ id: 'pin-c', agent: 's-pin', title: 'Search index', priority: 'now', tags: { topic: 'search' } });
    await post({ id: 'pin-a', agent: 's-pin', title: 'Invoice fix', priority: 'now', tags: { topic: 'billing' } });
    await post({ id: 'pin-b', agent: 's-pin', title: 'Refund charge', priority: 'soon', tags: { topic: 'billing' } });
    // The settings a page saved: this client groups the same way, and shows the pinned value first.
    h.server.inbox.setSettings({ groupBy: 'tag:topic', pins: [['topic', 'billing']] });
    const t = tui();
    await t.waitFor('topic: billing (2)');
    const text = t.vt.text();
    assert.ok(text.indexOf('topic: billing (2)') < text.indexOf('search (1)'), 'the pinned group comes first');
    // Open a pinned card, so p has a value to unpin. The title then shows in the list and in the card pane.
    const row = await t.waitFor('Invoice fix');
    t.click(row.x + 2, row.y);
    await until(() => (t.vt.text().split('Invoice fix').length > 2 ? true : undefined));
    // p unpins the open card's value of the tag the queue groups by, and the inbox keeps it.
    t.send('p');
    await t.waitFor('Unpinned topic: billing.');
    await until(() => (h.server.inbox.settings().pins?.length === 0 ? true : undefined));
    // g saves the next grouping in the inbox, which is how the page and this client stay together.
    t.send('g');
    await t.waitFor('Group by nothing.');
    await until(() => (h.server.inbox.settings().groupBy === 'none' ? true : undefined));
    t.send('g');
    await t.waitFor('Group by priority.');
    await until(() => (h.server.inbox.settings().groupBy === 'priority' ? true : undefined));
    h.server.inbox.setSettings({ groupBy: 'none' });
    for (const id of ['pin-a', 'pin-b', 'pin-c']) await agent.close(id, 'retracted', 'test over');
    await t.stop();
  });

  it('keeps a Group by key when a state the inbox built before that key arrives after it', async () => {
    await post({ id: 'stale-a', agent: 's-stale', title: 'Grouped by topic', priority: 'now', tags: { topic: 'search' } });
    h.server.inbox.setSettings({ groupBy: 'tag:topic', pins: [] });
    const proxy = await staleStates(h.server.url);
    try {
      const t = tui({ url: proxy.url });
      await t.waitFor('Group by topic');
      // From here the proxy keeps each state back. A new card makes the client ask for one, which the inbox builds now,
      // with Group by still at topic.
      proxy.hold();
      // Another page saves the same grouping while the proxy holds, so the client reads a state that this test's card is
      // not in. That state waits too, and a release that takes the first one it kept hands the person a screen without
      // the card. A presence change does the same thing on a loaded machine, which is how this test used to fail without
      // anyone posting anything unusual.
      await h.owner('PUT', '/v1/settings', { groupBy: 'tag:topic' });
      await until(() => (proxy.kept() > 0 ? true : undefined));
      await post({ id: 'stale-b', agent: 's-stale', title: 'Posted before the key', priority: 'now' });
      t.send('g');
      await t.waitFor('Group by nothing.');
      await until(() => (h.server.inbox.settings().groupBy === 'none' ? true : undefined));
      // The states built before the key arrive after it. The client shows the new card, and keeps the key's grouping.
      proxy.release();
      // A fact the client records, so a screen that a loaded machine lags cannot be mistaken for a state the client never
      // received: the state carrying the card reached it, and that state did not reset the grouping.
      const applied = await until(() => t.events().find((e) => e.event === 'state' && (e.arrived as string[] | undefined)?.includes('stale-b')), 8000);
      assert.equal(applied.groupBy, 'none', 'the state the inbox built before the key reset the grouping');
      await t.waitFor('Posted before');
      t.send('g');
      await t.waitFor('Group by priority.');
      await until(() => (h.server.inbox.settings().groupBy === 'priority' ? true : undefined));
      await t.stop();
    } finally {
      proxy.release();
      await proxy.close();
      h.server.inbox.setSettings({ groupBy: 'none' });
      for (const id of ['stale-a', 'stale-b']) await agent.close(id, 'retracted', 'test over');
    }
  });

  it('sends Group by keys to the inbox one at a time, so the inbox keeps the last key', async () => {
    await post({ id: 'serial-a', agent: 's-serial', title: 'Pressed three times', priority: 'now', tags: { topic: 'search' } });
    h.server.inbox.setSettings({ groupBy: 'none', pins: [] });
    const proxy = await heldWrites(h.server.url);
    try {
      const t = tui({ url: proxy.url });
      await t.waitFor('Pressed three times');
      // Group by nothing, priority, agent, last modified, then the topic tag.
      for (let i = 0; i < 4; i++) t.send('g');
      await t.waitFor('Group by topic.');
      // A client that sends the four writes at once has all four kept here. They then reach the inbox newest first.
      await until(() => (proxy.kept() === 4 ? true : undefined), 1000).catch(() => {});
      await until(() => {
        proxy.releaseNewest();
        return h.server.inbox.settings().groupBy === 'tag:topic' && proxy.kept() === 0 ? true : undefined;
      });
      // The client reads the state after its last write, which must still say topic.
      await new Promise((r) => setTimeout(r, 300));
      proxy.release();
      assert.equal(h.server.inbox.settings().groupBy, 'tag:topic');
      await t.waitFor('Group by topic  (g)');
      await t.stop();
    } finally {
      proxy.release();
      await proxy.close();
      h.server.inbox.setSettings({ groupBy: 'none' });
      await agent.close('serial-a', 'retracted', 'test over');
    }
  });

  it('p pins the agent of the open card under an agent grouping, and pins it out again', async () => {
    await post({ id: 'apin-a', agent: 's-alpha', title: 'Alpha needs a decision', priority: 'now' });
    await post({ id: 'apin-b', agent: 's-beta', title: 'Beta needs a decision', priority: 'soon' });
    // Group by agent, as a page saved it: the alpha card ranks first, so only a pin moves beta above it.
    h.server.inbox.setSettings({ groupBy: 'agent', pins: [] });
    const t = tui();
    await t.waitFor('s-alpha (1)');
    assert.ok(t.vt.text().indexOf('s-alpha (1)') < t.vt.text().indexOf('s-beta (1)'), 'the alpha group comes first before the pin');
    // Open the beta card, whose agent p pins, and its group heads the queue.
    const row = await t.waitFor('Beta needs a decision');
    t.click(row.x + 2, row.y);
    await until(() => (t.vt.text().split('Beta needs a decision').length > 2 ? true : undefined));
    t.send('p');
    await t.waitFor('Pinned agent s-beta to the top.');
    await until(() => (h.server.inbox.settings().pins?.length === 1 ? true : undefined));
    assert.deepEqual(h.server.inbox.settings().pins, [{ agent: 's-beta' }]);
    await until(() => (t.vt.text().indexOf('s-beta (1)') < t.vt.text().indexOf('s-alpha (1)') ? true : undefined));
    // p again unpins the agent, and the grouping's own order comes back.
    t.send('p');
    await t.waitFor('Unpinned agent s-beta.');
    await until(() => (h.server.inbox.settings().pins?.length === 0 ? true : undefined));
    await until(() => (t.vt.text().indexOf('s-alpha (1)') < t.vt.text().indexOf('s-beta (1)') ? true : undefined));
    h.server.inbox.setSettings({ groupBy: 'none' });
    for (const id of ['apin-a', 'apin-b']) await agent.close(id, 'retracted', 'test over');
    await t.stop();
  });

  // The stand-in for herdr is a shell script, which Windows does not run.
  it('opens a herdr session link through the inbox, which focuses that tab', { skip: process.platform === 'win32' }, async () => {
    await post({ id: 'link', agent: 's-link', title: 'Look at the release agent', priority: 'now', text: 'See [the release agent](https://herdr.invalid/v1/tab/w7:t3).' });
    const t = tui();
    const row = await t.waitFor('Look at the release');
    t.click(row.x, row.y);
    await t.waitFor('Look at the release agent');
    const link = await t.waitFor('the release agent.');
    t.click(link.x + 2, link.y);
    await until(() => (fs.existsSync(herdrCalls) && fs.readFileSync(herdrCalls, 'utf8').includes('tab focus w7:t3')) || undefined);
    await t.waitFor('Opened in herdr');
    await t.stop();
  });

  it('draws without color under NO_COLOR, and keeps a symbol, a word and inverse video for each state', async () => {
    const t = tui({ env: { NO_COLOR: '1', COLORTERM: 'truecolor' }, cols: 80, rows: 30 });
    await t.waitFor('Waiting for you');
    await new Promise((r) => setTimeout(r, 300));
    const colors = [...t.vt.raw.matchAll(/\x1b\[([\d;]*)m/g)].flatMap((m) => m[1]!.split(';').map(Number)).filter((n) => (n >= 30 && n <= 49) || (n >= 90 && n <= 107));
    assert.deepEqual(colors, []);
    const marker = t.vt.find('▶ ');
    assert.ok(marker, t.vt.text());
    assert.equal(t.vt.cell(marker.x, marker.y)?.inverse, true);
    assert.match(t.vt.text(), /[◉●↩] (now|soon|later) /);
    await t.stop();
  });

  it('fits a narrow pane of 80 columns with the list and the card side by side, and ASCII symbols with --ascii', async () => {
    const t = tui({ cols: 80, rows: 30, args: ['--ascii'] });
    await t.waitFor('Waiting for you');
    const lines = t.vt.lines();
    assert.ok(lines.every((l) => l.length <= 80));
    assert.ok(lines.some((l) => /^> [@<*] (now|soon|later)/.test(l)), t.vt.text());
    assert.ok(lines.some((l) => l.includes('|')), 'the panes have a border between them');
    await t.stop();
  });

  it('puts the terminal back on quit and when the process is stopped', async () => {
    const t = tui();
    await t.waitFor('Waiting for you');
    assert.ok(t.vt.modes.has(1049) && t.vt.modes.has(1006) && t.vt.modes.has(2004));
    t.send('q');
    await until(() => (t.vt.modes.has(1049) ? undefined : true));
    assert.equal(t.vt.modes.has(1000) || t.vt.modes.has(1006) || t.vt.modes.has(2004) || t.vt.modes.has(1004), false);
    // Windows has no signal a process can catch for this, so only the quit half runs there.
    if (process.platform === 'win32') return;
    const u = tui();
    await u.waitFor('Waiting for you');
    const pid = (u.events().find((e) => e.event === 'start') as { pid?: number } | undefined)?.pid;
    assert.ok(pid);
    process.kill(pid, 'SIGTERM');
    await until(() => (u.vt.modes.has(1049) ? undefined : true));
    assert.equal(u.vt.modes.has(1006), false);
  });

  it('paints 200 cards fast, and writes only what changed after a keypress', async () => {
    for (let i = 0; i < 200; i++) await post({ id: `bulk-${i}`, agent: `s-bulk-${i % 9}`, title: `Bulk card ${i}`, priority: ['now', 'soon', 'later'][i % 3], text: `Card ${i} with **bold** text.`, options: [{ id: 'a', label: 'Yes' }, { id: 'b', label: 'No' }] });
    const t = tui();
    await t.waitFor('Bulk card');
    const paint = await until(() => t.events().find((e) => e.event === 'first-paint'));
    // The process start counts: Node, the modules and the first state request. Machines in CI are slower, so the
    // bound here is loose; README.md gives the time on a laptop.
    assert.ok(paint.ms < 1500, `first paint at ${paint.ms} ms`);
    assert.ok(Number(paint['cards']) >= 200);
    const before = t.events().filter((e) => e.event === 'frame').length;
    t.send('j');
    await until(() => (t.events().filter((e) => e.event === 'frame').length > before ? true : undefined));
    const frame = t.events().filter((e) => e.event === 'frame').at(-1)!;
    assert.ok(Number(frame['bytes']) < Number(paint['bytes']), `a keypress wrote ${frame['bytes']} bytes, the first paint ${paint['bytes']}`);
    await t.stop();
  });

  it('collapses a group with a key or a click, skips over its cards, and keeps it collapsed on the next run', async () => {
    const { run, done } = await foldDevice([
      { id: 'fold-b1', agent: 's-fold', title: 'Billing one', priority: 'now', tags: { topic: 'billing' } },
      { id: 'fold-b2', agent: 's-fold', title: 'Billing two', priority: 'now', tags: { topic: 'billing' } },
      { id: 'fold-s1', agent: 's-fold', title: 'Search one', priority: 'later', tags: { topic: 'search' } },
    ]);
    try {
      const t = run();
      await t.waitFor('Billing one');
      // Group by nothing, priority, agent, last modified, then the topic tags.
      for (let i = 0; i < 4; i++) t.send('g');
      await t.waitFor('▾ billing (2)');
      // x collapses the group of the open card, which is the first billing card.
      t.send('x');
      await t.waitFor('▸ billing (2)');
      assert.equal(listOf(t).includes('Billing two'), false, 'the collapsed group hides its cards');
      assert.ok(paneOf(t).includes('Billing one'), 'the card on screen stays on screen');
      // Skip for now passes over the collapsed group's cards.
      t.send('\x0e');
      await until(() => (paneOf(t).includes('Search one') ? true : undefined));
      assert.equal(listOf(t).includes('Billing two'), false);
      await t.stop();

      // A second run on the same device loads the collapsed group again.
      const u = run();
      // Group by is the inbox's setting, so the second run starts on the same grouping, and only the collapsed
      // group comes from this device.
      await u.waitFor('▸ billing (2)');
      // The queue passes over the muted group's cards: Skip for now opens the card after them.
      u.send('\x0e');
      await until(() => (paneOf(u).includes('Search one') ? true : undefined));
      // A click on the heading opens the group again.
      const head = await u.waitFor('▸ billing (2)');
      u.click(head.x + 2, head.y);
      await u.waitFor('▾ billing (2)');
      await until(() => (listOf(u).includes('Billing one') ? true : undefined));
      await u.stop();
    } finally {
      await done();
    }
  });

  it('keeps the Group by the person reached when they quit right after the last g, pressed back to back or one per redraw', async () => {
    const { own, run, done } = await foldDevice([
      { id: 'quit-b1', agent: 's-quit', title: 'Billing one', priority: 'now', tags: { topic: 'billing' } },
      { id: 'quit-s1', agent: 's-quit', title: 'Search one', priority: 'later', tags: { topic: 'search' } },
    ]);
    // Group by nothing, priority, agent, last modified, then the topic tags. Each press writes Group by to the inbox,
    // one write after the other, and q follows the fourth press in the same read, before any of those writes answers.
    // Ending the input after the keys lets the client exit on its own, so `exited` is the client's own end.
    const modes: [string, (t: Tui) => Promise<void>][] = [
      ['back to back', async (t) => { t.send('ggggq'); t.child.stdin!.end(); }],
      ['one per redraw', async (t) => {
        for (const label of ['priority', 'agent', 'last modified']) { t.send('g'); await t.waitFor(`Group by ${label}`); }
        t.send('gq');
        t.child.stdin!.end();
      }],
    ];
    try {
      for (const [mode, press] of modes) {
        await own.owner('PUT', '/v1/settings', { groupBy: 'none' });
        const t = run();
        await t.waitFor('Billing one');
        await press(t);
        assert.equal(await orStillRunning(t.exited, 8000), 0, `${mode}: q quits`);
        assert.equal(own.server.inbox.settings().groupBy, 'tag:topic', `${mode}: the inbox keeps the last Group by`);
        await t.stop();
        // The next run reads Group by from the inbox, so it opens on the topic grouping.
        const u = run();
        await u.waitFor('▾ billing (1)');
        await u.stop();
      }
    } finally {
      await done();
    }
  });
});
