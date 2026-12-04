// The whole page, on a stand-in inbox: fetch and EventSource answer from fixtures.
import { App } from '../app.js';
import { h } from '../env.js';
import { PNG, card } from './render.js';
import { SEVERAL, accessCard } from './access.js';
import { BUILTIN_WIDGETS, expandWidgets } from '../../src/core/widgets.ts';

export default { title: 'Page' };

function fakeInbox(state) {
  window.fetch = async (url, init) => {
    const path = String(url);
    if (path.endsWith('v1/state')) return Response.json(state);
    // This stand-in serves no page socket, so the page listens on the faked event stream.
    if (/v1\/ws$/.test(path)) return new Response('{}', { status: 404 });
    // The state sends summaries, and the page fetches the whole card it opens. The fixtures are whole cards already.
    const one = /v1\/cards\/([^/?]+)$/.exec(path);
    if (one && !(init && init.method)) {
      const c = state.cards.find((x) => x.id === decodeURIComponent(one[1]));
      // The reply carries the secrets this agent holds at its root, as GET /v1/cards/<id> does, and `secrets` maps a
      // card id to its list so a card whose agent holds none answers without one.
      const secrets = state.secrets && state.secrets[c ? c.id : ''];
      const replaces = state.replaces && state.replaces[c ? c.id : ''];
      // `starts` maps a card id to the start view GET /v1/cards/<id> carries, for the line under the presence pill.
      const start = state.starts && state.starts[c ? c.id : ''];
      return c ? Response.json({ card: c, answer: state.answers[c.id], state: state.states[c.id], rev: c.rev, ...(secrets ? { secrets } : {}), ...(replaces ? { replaces } : {}), ...(start ? { start } : {}) }) : new Response('{}', { status: 404 });
    }
    // Each change the page sends, for a test to read.
    if (init && init.method) { (window.__posted = window.__posted || []).push({ path, body: init.body ? JSON.parse(init.body) : undefined }); return Response.json({ ok: true }); }
    return Response.json({});
  };
  window.EventSource = class {
    constructor() {
      this.listeners = {};
      setTimeout(() => { this.onopen && this.onopen(); (this.listeners.beat || []).forEach((f) => f({ data: '{}' })); }, 10);
      this.timer = setInterval(() => (this.listeners.beat || []).forEach((f) => f({ data: '{}' })), 1000);
    }
    addEventListener(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); }
    close() { clearInterval(this.timer); }
  };
}

function page(list, extra = {}) {
  // The page fetches a whole card when its summary's rev changes, so each fixture has one.
  const cards = list.map((c) => ({ rev: 1, ...c }));
  const states = Object.fromEntries(cards.map((c) => [c.id, c.state || 'open']));
  fakeInbox({ cards, answers: extra.answers || {}, presence: extra.presence || { 'claude:demo': { agent: 'claude:demo', online: true, lastSeen: Date.now() } }, states, priorities: {}, levels: [{ id: 'now', label: 'Decide now', definition: '' }, { id: 'soon', label: 'Decide soon', definition: '' }, { id: 'later', label: 'Can wait', definition: '' }], settings: { allowHtml: false, ...(extra.settings || {}) }, guidance: { text: '', version: 1 }, secrets: extra.secrets || {}, replaces: extra.replaces || {}, starts: extra.starts || {} });
  try { localStorage.clear(); } catch {}
  const root = document.createElement('div');
  window.__OpenUI.createRoot(root).render(h(App));
  return root;
}

export const Queue = {
  render: () => page([
    card({ id: 'q1', title: 'Store sessions in SQLite or Postgres?', text: 'The laptop build needs one file.', recommendation: 'SQLite.', options: [{ id: 'o1', label: 'SQLite' }, { id: 'o2', label: 'Postgres' }], origin: { harness: 'claude-code', host: 'laptop', name: 'storage' }, tags: { topic: 'storage', repo: 'acme/api' } }),
    card({ id: 'q2', title: 'Which layout?', priority: 'soon', agent: 'pi:demo', attachments: [{ url: PNG, name: 'a.png', type: 'image/png', alt: 'A' }], status: 'waiting on CI' }),
    card({ id: 'q3', title: 'api-tests is waiting for you', kind: 'blocked', deliver: 'none', screen: 'Allow this command?\n❯ 1. Yes' }),
    card({ id: 'q4', title: 'Rename the retry flag?', priority: 'later' }),
  ]),
};

export const AgentOffline = {
  render: () => page([card({ id: 'off', title: 'Deploy now?', options: [{ id: 'y', label: 'Yes' }] })], { presence: { 'claude:demo': { agent: 'claude:demo', online: false, lastSeen: Date.now() - 600000 } } }),
};

// A session that started without a channels option that names this plugin: the card says so in place of listening.
/** A card whose agent's presence row carries `row`, for a pill. */
function presenceStory(id, row) {
  return { render: () => page([card({ id, title: 'Deploy now?', options: [{ id: 'y', label: 'Yes' }] })], { presence: { 'claude:demo': { agent: 'claude:demo', lastSeen: Date.now(), ...row } } }) };
}
export const ChannelOff = presenceStory('channel-off', { online: true, channelOff: true });

export const NothingWaiting = { render: () => page([]) };

// The line under the presence pill of a session with no connection, at each moment of a start and for each failure
// (docs/spawners.md). The clock reads 14:02 for the request and 13:40 for the spawner that left.
const at = (hhmm) => { const d = new Date(); const [hh, mm] = hhmm.split(':'); d.setHours(Number(hh), Number(mm), 0, 0); return d.getTime(); };
const away = { 'claude:demo': { agent: 'claude:demo', online: false, lastSeen: Date.now() - 600000 } };
const spawnerOn = { connected: true, connectedAt: at('09:00') };
const spawnerOff = { connected: false, connectedAt: at('09:00'), leftAt: at('13:40') };
const step = (type, hhmm, more = {}) => ({ type, at: at(hhmm), spawner: 'sp1', ...more });
const request = (more) => ({ id: 's_1', key: 'start:1', seq: 1, card: 'start', agent: 'claude:demo', harness: 'claude', session: 'demo', host: 'hawthorne', by: 'person', why: 'answer', at: at('14:02'), state: 'sent', sentAt: at('14:02'), frames: [], ...more });
const answered = { start: { version: 1, savedAt: at('14:02'), deliveredAt: null, readAt: null, forcedAt: null, values: { choice: 'y' }, comment: '' } };
function startStory(start, opts = {}) {
  const view = { online: !!opts.online, resume: 'answer', host: 'hawthorne', candidate: spawnerOn, ...start };
  // A card with a saved answer reads `answered`, as the inbox derives it, so the page draws it where an answered card goes.
  const withAnswer = opts.answered !== false && !!(start.request || opts.answered);
  return page([card({ id: 'start', title: 'Deploy now?', options: [{ id: 'y', label: 'Yes' }], origin: { harness: 'claude', session: 'demo', host: 'hawthorne', name: 'deploy' }, ...(withAnswer ? { state: 'answered' } : {}) })], {
    presence: opts.presence || away, starts: { start: view }, ...(withAnswer ? { answers: answered } : {}),
  });
}

export const StartBeforeAnswer = { render: () => startStory({}) };
export const StartOnCommand = { render: () => startStory({ resume: 'command' }) };
export const StartOff = { render: () => startStory({ resume: 'off' }) };
export const StartNoHarness = { render: () => startStory({ candidate: undefined, harness: 'pi', harnessMissing: true }) };
export const StartNoSpawner = { render: () => startStory({ candidate: undefined }) };
export const StartNoSpawnerAfterAnswer = { render: () => startStory({ candidate: undefined }, { answered: true }) };
export const StartWaitsForSpawner = { render: () => startStory({ request: request({ state: 'stored', sentAt: undefined }), spawner: spawnerOff, candidate: spawnerOff }) };
export const StartAsked = { render: () => startStory({ request: request({}), spawner: spawnerOn }) };
export const StartAccepted = { render: () => startStory({ request: request({ state: 'accepted', last: step('start-accepted', '14:02') }), spawner: spawnerOn }) };
export const StartQueued = { render: () => startStory({ request: request({ state: 'queued', last: step('start-queued', '14:02', { position: 2, reason: 'machine busy' }) }), spawner: spawnerOn }) };
export const StartStarted = { render: () => startStory({ request: request({ state: 'started', last: step('start-started', '14:03', { place: 'w1:p3' }) }), spawner: spawnerOn }) };
export const StartConnected = { render: () => startStory({ request: request({ state: 'connected', last: step('start-started', '14:03', { place: 'w1:p3' }), connectedAt: at('14:04') }), spawner: spawnerOn }, { online: true, presence: { 'claude:demo': { agent: 'claude:demo', online: true, lastSeen: Date.now() } } }) };
export const StartRefused = { render: () => startStory({ request: request({ state: 'refused', last: step('start-refused', '14:02', { reason: 'transcript gone' }) }), spawner: spawnerOn }) };
export const StartFailed = { render: () => startStory({ request: request({ state: 'failed', last: step('start-failed', '14:03', { reason: 'harness exited', detail: 'the harness exited with code 1' }) }), spawner: spawnerOn }) };
/** A request the alarm ended in `state` after `last`, with the miss it wrote at `hhmm`. */
const missed = (state, last, reason, hhmm) => ({ render: () => startStory({ request: request({ state, ...(last ? { last } : {}), miss: { reason, at: at(hhmm) } }), spawner: spawnerOn }) });
export const StartUnacknowledged = missed('sent', undefined, 'unacknowledged', '14:03');
export const StartStalled = missed('expired', step('start-accepted', '14:02'), 'stalled', '14:07');
export const StartUnconnected = missed('unconnected', step('start-started', '14:03'), 'unconnected', '14:06');
export const StartQueuedExpired = missed('expired', step('start-queued', '14:02', { position: 1 }), 'expired', '14:02');
export const StartExpired = { render: () => startStory({ request: request({ state: 'expired', sentAt: undefined, miss: { reason: 'expired', at: at('13:40') } }), spawner: spawnerOff, candidate: spawnerOff }) };

// A consultation of the session is open: it connects as the same agent and never takes the answer.
export const Consultation = presenceStory('consulted', { online: false, consulting: true });

// A card that asks for two secrets, on the whole page: Send answer posts each field's value to the stand-in inbox.
export const SecretAccessCard = {
  render: () => page([card({ id: 'access', title: 'Two secrets for the deploy', ...accessCard([...SEVERAL, { name: 'DEPLOY_TOKEN', candidates: [] }]) })]),
};

// The same request on a card its agent closed: the field keeps the decline, which sends no value, and says why the rest
// of it is gone.
export const SecretAccessClosedCard = {
  render: () => page([card({ id: 'access-closed', title: 'Two secrets for the deploy', state: 'closed', closed: { kind: 'self-answered', outcome: 'Deployed with the staging key.', at: Date.now() - 60_000 }, ...accessCard(SEVERAL) })]),
};

// The same request on a card whose answer goes to no stream: the field says a value there would reach no session, and
// keeps the decline, which sends none.
export const SecretAccessNowhereCard = {
  render: () => page([card({ id: 'access-nowhere', title: 'Two secrets for the deploy', deliver: 'none', ...accessCard(SEVERAL) })]),
};

// The secrets the agent of a card already holds, as GET /v1/cards/<id> lists them at the root of its reply: one from a
// source on the laptop, and one the person typed on a card the queue no longer shows.
const HELD_ON_PAGE = (() => {
  const now = Date.now();
  return [
    { id: 'held-1', agent: 'claude:demo', name: 'OLLAMA_API_KEY', card: 'setup', field: 'OLLAMA_API_KEY', receivedAt: now - 3 * 24 * 3600_000, expiresAt: now + 5 * 24 * 3600_000, ceiling: now + 30 * 24 * 3600_000, opens: 2, lastOpenedAt: now - 3600_000, scope: 'agent', source: { name: 'age', instance: 'laptop', candidate: '/home/me/.secrets/ollama.age' }, case: 'K7Q2', state: 'live' },
    { id: 'held-2', agent: 'claude:demo', name: 'DATABASE_URL', card: 'held', field: 'DATABASE_URL', receivedAt: now - 2 * 3600_000, expiresAt: now + 90 * 60_000, ceiling: now + 24 * 3600_000, opens: 0, scope: 'session', case: 'M4TR', state: 'live' },
  ];
})();
// A card that waits for an answer while its agent holds two secrets from cards before it: unchecking one sends its id
// as `revokeSecrets` with the answer. The card after it belongs to the same agent, which holds nothing for it, so it
// draws no such list.
export const SecretHoldingsCard = {
  render: () => page([
    card({ id: 'held', title: 'Deploy the new build?', text: 'The migration ran and the tests pass. Deploying restarts the service for about a second.', options: [{ id: 'yes', label: 'Deploy now' }, { id: 'no', label: 'Wait for Monday' }] }),
    card({ id: 'plain', title: 'Rename the retry flag?' }),
  ], { secrets: { held: HELD_ON_PAGE } }),
};
// A card that asks for a name its agent already holds from an earlier card: the reply names the record a value sent here
// would replace, and the page says so above the form rather than leaving the person to learn it from the agent's command.
const secretWidget = BUILTIN_WIDGETS.find((w) => w.name === 'secret').versions[0];
const passphraseBody = expandWidgets([
  'root = Card([intro, key])',
  'intro = TextContent("The vault keeps the management key encrypted with this passphrase.")',
  `key = widget secret ${JSON.stringify({ name: 'VAULT_PASSPHRASE', purpose: 'the openrouter management key', publicKey: JSON.stringify({ kty: 'RSA', n: 'AQAB', e: 'AQAB' }) })}`,
].join('\n'), () => ({ name: 'secret', ...secretWidget })).body;
const HELD_PASSPHRASE = (() => {
  const now = Date.now();
  return { id: 'held-pass', agent: 'claude:demo', name: 'VAULT_PASSPHRASE', card: 'terraform', field: 'VAULT_PASSPHRASE', receivedAt: now - 45 * 60_000, expiresAt: now + 15 * 60_000, ceiling: now + 15 * 60_000, opens: 1, scope: 'session', case: 'P8XK', state: 'live' };
})();
export const SecretReplacesCard = {
  render: () => page([
    card({ id: 'ask', title: 'Passphrase for the openrouter management key?', body: passphraseBody, secrets: ['VAULT_PASSPHRASE'] }),
    card({ id: 'terraform', state: 'answered', title: 'Passphrase for the terraform apply?', text: 'The vault keeps the terraform configuration encrypted with this passphrase.' }),
  ], { replaces: { ask: [{ field: 'VAULT_PASSPHRASE', secret: HELD_PASSPHRASE }] } }),
};
// The same card where its agent holds nothing under that name: no record to replace, so nothing says there is one.
export const SecretNoReplaceCard = {
  render: () => page([card({ id: 'ask', title: 'Passphrase for the openrouter management key?', body: passphraseBody, secrets: ['VAULT_PASSPHRASE'] })]),
};

// The same list on a card already answered: read-only, with a Forget button per row that ends the record on the spot.
export const SecretHoldingsAnsweredCard = {
  render: () => page([
    card({ id: 'held', state: 'answered', title: 'Deploy the new build?', options: [{ id: 'yes', label: 'Deploy now' }, { id: 'no', label: 'Wait for Monday' }] }),
  ], { secrets: { held: HELD_ON_PAGE }, answers: { held: { values: { choice: 'yes' }, comment: '', savedAt: Date.now() - 3600_000 } } }),
};
