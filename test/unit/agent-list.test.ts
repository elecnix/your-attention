// The Agents section of the page: who the inbox knows, how the search finds one of them, and how it reads each
// one's state.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Presence } from '../../src/core/types.ts';
import { agentList, searchAgents, visibleAgents, withPresence } from '../../web/agents.js';

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

type Cards = Parameters<typeof agentList>[0]['cards'];

/** GET /v1/state, cut to what the section reads: the card summaries, and presence. */
const state = (presence: Record<string, Presence>, cards: Cards = []) => ({ cards, presence });

/** A card summary, cut to the fields the section reads. */
const card = (agent: string, origin: { name?: string; cwd?: string }, createdAt = NOW - HOUR) =>
  ({ id: `c-${agent}`, agent, kind: 'ask', title: 'Deploy now?', priority: 'soon', deliver: 'stream', version: 1, createdAt, updatedAt: createdAt, origin, rev: 'r' }) as unknown as NonNullable<Cards>[number];

describe('the agents the section lists', () => {
  it('lists a connected agent with the name and the working directory its card reports', () => {
    const rows = agentList(state({ 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: NOW - HOUR } }, [card('claude:s1', { name: 'storage', cwd: '/home/nicolas/Source/acme/api' })]), NOW);
    assert.deepEqual(rows, [{
      id: 'claude:s1',
      name: 'storage',
      cwd: '/home/nicolas/Source/acme/api',
      pane: null,
      harness: null,
      host: null,
      online: true,
      lastSeen: null,
      channelOff: false,
      status: 'online',
      label: 'Connected now',
    }]);
  });

  it('shows an agent that went offline as offline, with when the inbox last saw it', () => {
    const rows = agentList(state({ 'pi:5f2a': { agent: 'pi:5f2a', online: false, lastSeen: NOW - 3 * HOUR } }, [card('pi:5f2a', { name: 'release' })]), NOW);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.online, false, 'an offline agent never reads as connected');
    assert.equal(rows[0]?.status, 'offline');
    assert.equal(rows[0]?.label, 'Last seen 3 h ago');
    assert.equal(rows[0]?.lastSeen, NOW - 3 * HOUR);
    assert.equal(rows[0]?.cwd, null, 'the inbox shows no directory it does not have');
  });

  it('lists an agent whose presence the inbox never kept, from its card, as never connected', () => {
    const rows = agentList(state({}, [card('cli:deploy', { name: 'deploy' })]), NOW);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, 'cli:deploy');
    assert.equal(rows[0]?.online, false);
    assert.equal(rows[0]?.status, 'unknown');
    assert.equal(rows[0]?.lastSeen, null);
    assert.equal(rows[0]?.label, 'Never connected');
  });

  it('says a connected session drops channel notifications, since a card pushed there reaches no model', () => {
    const rows = agentList(state({ 'claude:s2': { agent: 'claude:s2', online: true, lastSeen: NOW, channelOff: true } }), NOW);
    assert.equal(rows[0]?.channelOff, true);
    assert.equal(rows[0]?.label, 'Connected, but its session drops channel notifications');
  });

  it('puts the connected agents first, then the one seen most recently', () => {
    const rows = agentList(state({
      'a:old': { agent: 'a:old', online: false, lastSeen: NOW - 30 * HOUR },
      'b:recent': { agent: 'b:recent', online: false, lastSeen: NOW - HOUR },
      'c:away': { agent: 'c:away', online: false, lastSeen: NOW - 5 * HOUR },
      'd:here': { agent: 'd:here', online: true, lastSeen: NOW },
    }), NOW);
    assert.deepEqual(rows.map((r) => r.id), ['d:here', 'b:recent', 'c:away', 'a:old']);
  });

  it('leaves out the inbox\'s own system agent, which is no session to send a card to', () => {
    assert.deepEqual(agentList(state({ system: { agent: 'system', online: true, lastSeen: NOW } as Presence }), NOW), []);
  });

  it('names an agent by the session name its connection reported, before it has posted a card', () => {
    // The list of agents to send a card to reads the same name the guidance card's rows read: the one the presence
    // row carries. A session that has posted no card is most of the list, and its id says nothing about it.
    const rows = agentList(state({ 'pi:9c1': { agent: 'pi:9c1', online: true, lastSeen: NOW, origin: { harness: 'pi', session: '9c1', name: 'Rename the retry flag', host: 'laptop' } } }), NOW);
    assert.equal(rows[0]?.name, 'Rename the retry flag');
  });

  it('reads the name presence reports before the name of an older card', () => {
    const rows = agentList(state(
      { 'pi:9c2': { agent: 'pi:9c2', online: true, lastSeen: NOW, origin: { name: 'Ship the release' } } },
      [card('pi:9c2', { name: 'Rename the retry flag' })],
    ), NOW);
    assert.equal(rows[0]?.name, 'Ship the release');
  });

  it('names an agent by its id when no card reported a session name', () => {
    const rows = agentList(state({ 'pi:9c1': { agent: 'pi:9c1', online: true, lastSeen: NOW } }), NOW);
    assert.equal(rows[0]?.name, 'pi:9c1');
  });
});

describe('the agents the section shows', () => {
  // The list is where a card is sent, and only a connection takes one, so an empty search shows the agents online now.
  // The search reads every agent, offline ones included, so a session that left is still findable by name.
  const rows = agentList(state({
    'claude:here': { agent: 'claude:here', online: true, lastSeen: NOW, origin: { name: 'storage' } },
    'pi:here': { agent: 'pi:here', online: true, lastSeen: NOW, origin: { name: 'docs' } },
    'pi:gone': { agent: 'pi:gone', online: false, lastSeen: NOW - 3 * HOUR, origin: { name: 'release' } },
  }, [card('cli:never', { name: 'nightly' })]), NOW);
  const ids = (agents: ReturnType<typeof visibleAgents>) => agents.map((a) => a.id);

  it('lists only the connected agents while the search is empty', () => {
    assert.deepEqual(ids(visibleAgents(rows, '')), ['pi:here', 'claude:here']);
    assert.deepEqual(ids(visibleAgents(rows, '   ')), ['pi:here', 'claude:here'], 'a field of spaces is an empty search');
  });

  it('finds an offline agent through the search, which reads every agent the inbox knows', () => {
    assert.deepEqual(ids(visibleAgents(rows, 'release')), ['pi:gone']);
    assert.deepEqual(ids(visibleAgents(rows, 'nightly')), ['cli:never']);
  });

  it('finds a connected agent beside an offline one, in the order of the list', () => {
    assert.deepEqual(ids(visibleAgents(rows, 'pi:')), ['pi:here', 'pi:gone']);
  });

  it('shows no row while every agent is offline and the search is empty', () => {
    const away = rows.filter((a) => !a.online);
    assert.deepEqual(visibleAgents(away, ''), []);
  });

  it('keeps the row whose message field is open after that agent goes offline', () => {
    assert.deepEqual(ids(visibleAgents(rows, '', 'pi:gone')), ['pi:here', 'claude:here', 'pi:gone']);
    assert.deepEqual(ids(visibleAgents(rows, '', 'pi:here')), ['pi:here', 'claude:here'], 'a connected field keeps one row, never two');
    assert.deepEqual(ids(visibleAgents(rows, 'release', 'pi:gone')), ['pi:gone'], 'a search already reads the offline row');
    assert.deepEqual(ids(visibleAgents(rows, 'storage', 'pi:gone')), ['claude:here', 'pi:gone'], 'a search that does not name the open row keeps it anyway');
  });
});

describe('the agents a search finds', () => {
  // A fragment from the middle of a session name is what a person remembers, and the directory and the pane are the
  // other facts the panel shows beside that name.
  const rows = agentList(state({
    'pi:5f2a9c01': { agent: 'pi:5f2a9c01', online: true, lastSeen: NOW, origin: { herdrPane: 'w6P:p2' } },
    'claude:regal-6': { agent: 'claude:regal-6', online: true, lastSeen: NOW },
    'cli:nightly': { agent: 'cli:nightly', online: false, lastSeen: NOW - HOUR },
  }, [
    card('claude:regal-6', { name: 'regal-gopher-6', cwd: '/home/nicolas/Source/acme/api' }),
    card('cli:nightly', { name: 'nightly-deploy', cwd: '/srv/release' }, NOW - 2 * HOUR),
  ]), NOW);
  const ids = (agents: ReturnType<typeof searchAgents>) => agents.map((a) => a.id);

  it('finds an agent by a fragment from the middle of its session name', () => {
    assert.deepEqual(ids(searchAgents(rows, 'goph')), ['claude:regal-6']);
    assert.deepEqual(ids(searchAgents(rows, 'l-gop')), ['claude:regal-6']);
  });

  it('finds an agent by its working directory', () => {
    assert.deepEqual(ids(searchAgents(rows, 'acme/api')), ['claude:regal-6']);
    assert.deepEqual(ids(searchAgents(rows, 'srv/rel')), ['cli:nightly']);
  });

  it('finds an agent by its id and by the pane presence carries', () => {
    assert.deepEqual(ids(searchAgents(rows, '5f2a')), ['pi:5f2a9c01']);
    assert.deepEqual(ids(searchAgents(rows, 'w6p:p2')), ['pi:5f2a9c01']);
  });

  it('matches whatever the case of the search and of the name', () => {
    assert.deepEqual(ids(searchAgents(rows, 'GoPhEr')), ['claude:regal-6']);
    assert.deepEqual(ids(searchAgents(rows, 'NIGHTLY')), ['cli:nightly']);
  });

  it('finds no agent when no field carries the search', () => {
    assert.deepEqual(searchAgents(rows, 'kubernetes'), []);
  });

  it('keeps every agent in the order of the section while the search is empty', () => {
    assert.deepEqual(ids(searchAgents(rows, '')), ids(rows));
    assert.deepEqual(ids(searchAgents(rows, '   ')), ids(rows));
  });

  it('keeps the order of the section among the agents it finds', () => {
    assert.deepEqual(ids(searchAgents(rows, '/')), ['claude:regal-6', 'cli:nightly']);
  });
});

describe('the rows a search found', () => {
  it('join the state\'s presence under their own keys, and an empty find leaves it as it was', () => {
    const live = { 'pi:here': { agent: 'pi:here', online: true, lastSeen: NOW } } as Record<string, Presence>;
    assert.equal(withPresence(live, []), live, 'no row found sends the state\'s own record back');
    const gone = { agent: 'pi:gone', online: false, lastSeen: NOW - HOUR, origin: { name: 'release' } } as Presence;
    const rows = agentList({ cards: [], presence: withPresence(live, [gone]) }, NOW);
    assert.deepEqual(rows.map((r) => r.id), ['pi:here', 'pi:gone']);
    assert.equal(rows[1]?.name, 'release', 'the found row names its agent, though the state sent none');
    assert.equal(rows[1]?.label, 'Last seen 1 h ago');
  });

  it('never replaces a row the state sends, so an agent that reconnects while a query stands reads online', () => {
    const live = { 'pi:here': { agent: 'pi:here', online: true, lastSeen: NOW } } as Record<string, Presence>;
    const stale = { agent: 'pi:here', online: false, lastSeen: NOW - HOUR } as Presence;
    assert.equal(withPresence(live, [stale]), live, 'the state is the later read, and its row wins');
  });
});
