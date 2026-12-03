// The Agents section of the page: who the inbox knows, how the search finds one of them, and how it reads each
// one's state.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Presence } from '../../src/core/types.ts';
import { agentGroups, agentList, searchAgents, visibleAgents, withPresence, workspaceNotice } from '../../web/agents.js';

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

type Cards = Parameters<typeof agentList>[0]['cards'];

/** GET /v1/state, cut to what the section reads: the card summaries, and presence. */
const state = (presence: Record<string, Presence>, cards: Cards = []) => ({ cards, presence });

/** A card summary, cut to the fields the section reads. */
const card = (agent: string, origin: { name?: string; cwd?: string; host?: string; herdrWorkspace?: string }, createdAt = NOW - HOUR) =>
  ({ id: `c-${agent}`, agent, kind: 'ask', title: 'Deploy now?', priority: 'soon', deliver: 'stream', version: 1, createdAt, updatedAt: createdAt, origin, rev: 'r' }) as unknown as NonNullable<Cards>[number];

describe('the agents the section lists', () => {
  it('lists a connected agent with the name and the working directory its card reports', () => {
    const rows = agentList(state({ 'claude:s1': { agent: 'claude:s1', online: true, lastSeen: NOW - HOUR } }, [card('claude:s1', { name: 'storage', cwd: '/home/nicolas/Source/acme/api' })]), NOW);
    assert.deepEqual(rows, [{
      id: 'claude:s1',
      name: 'storage',
      cwd: '/home/nicolas/Source/acme/api',
      pane: null,
      workspace: null,
      workspaceLabel: 'No herdr workspace',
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

  it('sorts a session that connects beside the others by its name, never above them', () => {
    // Alphabetical wins over connected-first, so a session that comes online does not move a row the person is about to
    // click, and neither does a session that leaves.
    const rows = agentList(state({
      'a:old': { agent: 'a:old', online: false, lastSeen: NOW - 30 * HOUR, origin: { name: 'alpha' } },
      'b:recent': { agent: 'b:recent', online: false, lastSeen: NOW - HOUR, origin: { name: 'bravo' } },
      'c:away': { agent: 'c:away', online: false, lastSeen: NOW - 5 * HOUR, origin: { name: 'charlie' } },
      'd:here': { agent: 'd:here', online: true, lastSeen: NOW, origin: { name: 'delta' } },
    }), NOW);
    assert.deepEqual(rows.map((r) => r.id), ['a:old', 'b:recent', 'c:away', 'd:here']);
    // The one that is connected still says so, and it sorts where its name puts it.
    assert.equal(rows[3]?.label, 'Connected now');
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
    assert.deepEqual(ids(visibleAgents(rows, '', 'pi:gone')), ['pi:here', 'pi:gone', 'claude:here']);
    assert.deepEqual(ids(visibleAgents(rows, '', 'pi:here')), ['pi:here', 'claude:here'], 'a connected field keeps one row, never two');
    assert.deepEqual(ids(visibleAgents(rows, 'release', 'pi:gone')), ['pi:gone'], 'a search already reads the offline row');
    assert.deepEqual(ids(visibleAgents(rows, 'storage', 'pi:gone')), ['pi:gone', 'claude:here'], 'a search that does not name the open row keeps it anyway');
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
    assert.deepEqual(ids(searchAgents(rows, '/')), ['cli:nightly', 'claude:regal-6']);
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

describe('the workspaces the section groups the agents by', () => {
  // The label a person reads for one workspace, on one machine: the group a session with no workspace joins is named
  // too, so every row sits under a heading.
  const at = (agent: string, name: string, workspace?: string, host = 'laptop') =>
    ({ agent, online: true, lastSeen: NOW, origin: { name, host, ...(workspace ? { herdrWorkspace: workspace } : {}) } }) as Presence;

  const rows = agentList(state({
    'claude:alpha': at('claude:alpha', 'alpha', 'main', 'hawthorne'),
    'pi:beta': at('pi:beta', 'beta', 'main', 'hawthorne'),
    'pi:zulu': at('pi:zulu', 'zulu', 'main', 'studio'),
    'claude:charlie': at('claude:charlie', 'charlie', 'api'),
    'claude:delta': at('claude:delta', 'delta', 'api'),
    'pi:echo': at('pi:echo', 'echo', 'release'),
    'cli:xray': at('cli:xray', 'xray'),
    'cli:yankee': at('cli:yankee', 'yankee'),
  }), NOW);

  it('sorts the workspaces by the label a person reads, and the agents of each one by name', () => {
    // A session that connects does not move above one that does, so the order reads the same every time it is drawn.
    assert.deepEqual(agentGroups(rows).map((g) => g.label), ['api', 'main on hawthorne', 'main on studio', 'No herdr workspace', 'release']);
    assert.deepEqual(agentGroups(rows).map((g) => g.agents.map((a) => a.name)), [
      ['charlie', 'delta'], ['alpha', 'beta'], ['zulu'], ['xray', 'yankee'], ['echo'],
    ]);
    assert.deepEqual(rows.map((a) => a.id), ['claude:charlie', 'claude:delta', 'claude:alpha', 'pi:beta', 'pi:zulu', 'cli:xray', 'cli:yankee', 'pi:echo']);
  });

  it('reads the workspace its presence row reports, before the one its newest card carried', () => {
    const carried = agentList(state(
      { 'pi:k1': { agent: 'pi:k1', online: true, lastSeen: NOW, origin: { name: 'one', host: 'laptop', herdrWorkspace: 'api' } } as Presence },
      [card('pi:k1', { name: 'one', herdrWorkspace: 'main' })],
    ), NOW);
    assert.equal(carried[0]?.workspace, 'api', 'the row a connection keeps is the later report');
    const fellBack = agentList(state(
      { 'pi:k2': { agent: 'pi:k2', online: false, lastSeen: NOW - HOUR, origin: { name: 'two', host: 'laptop' } } as Presence },
      [card('pi:k2', { name: 'two', herdrWorkspace: 'main' })],
    ), NOW);
    assert.equal(fellBack[0]?.workspace, 'main', 'a row that reports no workspace leaves the card to say where it ran');
    const newest = agentList(state({}, [
      card('cli:k3', { name: 'three', herdrWorkspace: 'old' }, NOW - 5 * HOUR),
      card('cli:k3', { name: 'three', herdrWorkspace: 'new' }, NOW - HOUR),
    ]), NOW);
    assert.equal(newest[0]?.workspace, 'new', 'the newest card that carried a workspace decides it');
  });

  it("reads a label two machines share with its host, and one machine's label alone", () => {
    const shared = agentList(state({
      'pi:one': { agent: 'pi:one', online: true, lastSeen: NOW, origin: { name: 'one', host: 'studio', herdrWorkspace: 'main' } } as Presence,
      'pi:two': { agent: 'pi:two', online: true, lastSeen: NOW, origin: { name: 'two', host: 'hawthorne', herdrWorkspace: 'main' } } as Presence,
      'pi:three': { agent: 'pi:three', online: true, lastSeen: NOW, origin: { name: 'three', host: 'laptop', herdrWorkspace: 'api' } } as Presence,
    }), NOW);
    assert.deepEqual(agentGroups(shared).map((g) => g.label), ['api', 'main on hawthorne', 'main on studio']);
  });

  it('keeps a workspace whose own name reads like a composed label apart from the workspace it imitates', () => {
    // One machine runs a workspace called `main on hawthorne`, and another a workspace called `main`: the labels read the
    // same, and one heading that holds both would send a message to the agents of two workspaces.
    const lookalike = agentList(state({
      'pi:one': { agent: 'pi:one', online: true, lastSeen: NOW, origin: { name: 'one', host: 'hawthorne', herdrWorkspace: 'main on hawthorne' } } as Presence,
      'pi:two': { agent: 'pi:two', online: true, lastSeen: NOW, origin: { name: 'two', host: 'hawthorne', herdrWorkspace: 'main' } } as Presence,
      'pi:three': { agent: 'pi:three', online: true, lastSeen: NOW, origin: { name: 'three', host: 'studio', herdrWorkspace: 'main' } } as Presence,
    }), NOW);
    const groups = agentGroups(lookalike);
    assert.equal(groups.length, 3, 'three workspaces draw three headings');
    assert.deepEqual(groups.map((g) => g.agents.map((a) => a.name)), [['two'], ['one'], ['three']]);
    assert.equal(new Set(groups.map((g) => g.label)).size, 3, 'each heading reads a label of its own');
    // Each heading of the pair names the machine beside the workspace it draws.
    assert.deepEqual(groups.map((g) => g.label).sort(), ['main · hawthorne', 'main on hawthorne · hawthorne', 'main on studio'].sort());
  });

  it('keeps every agent of one workspace in that workspace\'s group when two workspaces read alike', () => {
    // Two workspaces with one label, and names that interleave: a group joins the rows beside each other, so the list
    // sorts by the workspace and the machine before the name, and one workspace never draws two headings.
    const twin = agentList(state({
      'pi:alpha': { agent: 'pi:alpha', online: true, lastSeen: NOW, origin: { name: 'alpha', host: 'hawthorne', herdrWorkspace: 'main' } } as Presence,
      'pi:beta': { agent: 'pi:beta', online: true, lastSeen: NOW, origin: { name: 'beta', host: 'hawthorne', herdrWorkspace: 'main on hawthorne' } } as Presence,
      'pi:zulu': { agent: 'pi:zulu', online: true, lastSeen: NOW, origin: { name: 'zulu', host: 'hawthorne', herdrWorkspace: 'main' } } as Presence,
      'pi:yankee': { agent: 'pi:yankee', online: true, lastSeen: NOW, origin: { name: 'yankee', host: 'hawthorne', herdrWorkspace: 'main on hawthorne' } } as Presence,
      // `main` runs on a second machine, which is what makes its hawthorne heading read `main on hawthorne`.
      'pi:three': { agent: 'pi:three', online: true, lastSeen: NOW, origin: { name: 'three', host: 'studio', herdrWorkspace: 'main' } } as Presence,
    }), NOW);
    const groups = agentGroups(twin);
    assert.deepEqual(groups.map((g) => g.agents.map((a) => a.name)), [['alpha', 'zulu'], ['beta', 'yankee'], ['three']]);
    for (const g of groups) assert.equal(new Set(g.agents.map((a) => a.workspace)).size, 1, 'one group holds one workspace');
  });

  it('puts an agent whose session reported no workspace in the group named for that', () => {
    const none = agentList(state({ 'pi:loose': { agent: 'pi:loose', online: true, lastSeen: NOW, origin: { name: 'loose' } } as Presence }), NOW);
    assert.equal(none[0]?.workspace, null);
    assert.equal(none[0]?.workspaceLabel, 'No herdr workspace');
    assert.deepEqual(agentGroups(none), [{ key: 'No herdr workspace', workspace: null, label: 'No herdr workspace', agents: none }]);
  });

  it('sorts a machine a client sent as a number instead of throwing the whole list', () => {
    const odd = agentList(state({ 'pi:odd': { agent: 'pi:odd', online: true, lastSeen: NOW, origin: { name: 'odd', host: 7, herdrWorkspace: 'api' } } as unknown as Presence }), NOW);
    assert.equal(odd[0]?.host, '7');
    assert.equal(odd[0]?.workspaceLabel, 'api');
  });

  it('keeps the named group as it reads when a workspace is called No herdr workspace', () => {
    // A workspace can carry that name too, and the group of agents with none must not turn into `null · laptop`.
    const named = agentList(state({
      'pi:none': { agent: 'pi:none', online: true, lastSeen: NOW, origin: { name: 'none', host: 'laptop' } } as Presence,
      'pi:twin': { agent: 'pi:twin', online: true, lastSeen: NOW, origin: { name: 'twin', host: 'laptop', herdrWorkspace: 'No herdr workspace' } } as Presence,
    }), NOW);
    const groups = agentGroups(named);
    assert.equal(groups.length, 2);
    assert.deepEqual(groups.map((g) => g.label).sort(), ['No herdr workspace', 'No herdr workspace · laptop']);
  });

  it('groups a label a client sent as a number instead of throwing the whole list', () => {
    // The inbox cleans an origin to text, and a build or a client that did not still groups its row: the section draws for
    // every other agent rather than going blank over one label.
    const odd = agentList(state({ 'pi:odd': { agent: 'pi:odd', online: true, lastSeen: NOW, origin: { name: 'odd', host: 'laptop', herdrWorkspace: 5 } } as unknown as Presence }), NOW);
    assert.equal(odd[0]?.workspace, '5');
    assert.equal(odd[0]?.workspaceLabel, '5');
  });

  it('finds an agent by the workspace it runs in', () => {
    assert.deepEqual(searchAgents(rows, 'hawthorne').map((a) => a.id), ['claude:alpha', 'pi:beta']);
    assert.deepEqual(searchAgents(rows, 'release').map((a) => a.id), ['pi:echo']);
  });
});

describe('what a workspace selection sends and says', () => {
  const group = { key: 'api', workspace: 'api', label: 'api', agents: [
    { id: 'claude:charlie', name: 'charlie' },
    { id: 'claude:delta', name: 'delta' },
  ] as ReturnType<typeof agentList> };

  it('names every agent the choice resolved to, and says the cards went', () => {
    assert.equal(
      workspaceNotice('api', [{ name: 'charlie', deliveredAt: NOW }, { name: 'delta', deliveredAt: NOW }]),
      'Sent to 2 agents in api: charlie, delta. Their cards are on their streams now.',
    );
    assert.equal(
      workspaceNotice('api', [{ name: 'charlie', deliveredAt: NOW }]),
      'Sent to 1 agent in api: charlie. The card is on its stream now.',
    );
  });

  it('says which agent the card waits for, and which one it did not reach at all', () => {
    assert.equal(
      workspaceNotice('api', [{ name: 'charlie', deliveredAt: NOW }, { name: 'delta' }]),
      'Sent to 2 agents in api: charlie, delta. Waiting for delta: the card arrives when its session connects.',
    );
    assert.equal(
      workspaceNotice('api', [{ name: 'charlie', deliveredAt: NOW }, { name: 'delta', error: 'the inbox answered 500' }]),
      'Sent to 1 agent in api: charlie. The card did not go to delta: the inbox answered 500.',
    );
    assert.equal(
      workspaceNotice('api', [{ name: 'charlie', error: 'the inbox answered 500' }, { name: 'delta', error: 'the inbox answered 500' }]),
      'No card went to an agent in api. The card did not go to charlie: the inbox answered 500. The card did not go to delta: the inbox answered 500.',
    );
  });

  it('keeps the order of the group, so the sentence reads as the list does', () => {
    assert.equal(group.agents.map((a) => a.id).join(' '), 'claude:charlie claude:delta');
  });
});
