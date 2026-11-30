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
      return c ? Response.json({ card: c, answer: state.answers[c.id], state: state.states[c.id], rev: c.rev, ...(secrets ? { secrets } : {}), ...(replaces ? { replaces } : {}) }) : new Response('{}', { status: 404 });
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
  fakeInbox({ cards, answers: extra.answers || {}, presence: extra.presence || { 'claude:demo': { agent: 'claude:demo', online: true, lastSeen: Date.now() } }, states, priorities: {}, levels: [{ id: 'now', label: 'Decide now', definition: '' }, { id: 'soon', label: 'Decide soon', definition: '' }, { id: 'later', label: 'Can wait', definition: '' }], settings: { allowHtml: false }, guidance: { text: '', version: 1 }, secrets: extra.secrets || {}, replaces: extra.replaces || {} });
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
export const ChannelOff = {
  render: () => page([card({ id: 'channel-off', title: 'Deploy now?', options: [{ id: 'y', label: 'Yes' }] })], { presence: { 'claude:demo': { agent: 'claude:demo', online: true, lastSeen: Date.now(), channelOff: true } } }),
};

export const NothingWaiting = { render: () => page([]) };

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
