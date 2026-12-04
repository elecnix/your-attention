// The Agents section of the queue: who the inbox knows, folded away until the person opens it, with the search in
// its header and a send, a pin and a pane on each row.
import { AllAgents } from '../components.js';
import { h } from '../env.js';
import { card, mount } from './render.js';

export default { title: 'Agents' };

const NOW = Date.now();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** GET /v1/state, cut to what the section reads: the card summaries, and presence. */
function state() {
  return {
    cards: [
      card({ id: 'a1', agent: 'claude:demo', title: 'Deploy the preview to staging?', origin: { harness: 'claude-code', name: 'storage', cwd: '/home/nicolas/Source/acme/api', herdrWorkspace: 'api' }, createdAt: NOW - 2 * MINUTE }),
      card({ id: 'a2', agent: 'pi:5f2a', title: 'Which region goes first?', origin: { harness: 'pi', name: 'release', cwd: '/home/nicolas/Source/acme/release', herdrWorkspace: 'release' }, createdAt: NOW - 3 * HOUR }),
      card({ id: 'a3', agent: 'cli:nightly', title: 'The nightly deploy finished.', origin: { harness: 'cli', name: 'nightly', cwd: '/srv/deploy', herdrWorkspace: 'release' }, createdAt: NOW - 26 * HOUR }),
    ],
    presence: {
      'claude:demo': { agent: 'claude:demo', online: true, lastSeen: NOW, origin: { name: 'storage', host: 'laptop', herdrPane: 'w7:p2', herdrWorkspace: 'api' } },
      'claude:docs': { agent: 'claude:docs', online: true, lastSeen: NOW, origin: { name: 'docs', host: 'laptop', herdrPane: 'w7:p3', herdrWorkspace: 'api' } },
      'cli:nightly': { agent: 'cli:nightly', online: true, lastSeen: NOW, origin: { name: 'nightly', host: 'builder', herdrPane: 'w2:p1', herdrWorkspace: 'release' } },
      // A session that runs outside herdr, or reports no workspace, joins the group named for that.
      'opencode:loose': { agent: 'opencode:loose', online: true, lastSeen: NOW, origin: { name: 'chores', host: 'laptop' } },
      // A session whose connection named no workspace takes the one on its newest card, so a search shows this row under
      // release; the group named for a session with neither is `opencode:loose` above, which sorts with the rest.
      'pi:5f2a': { agent: 'pi:5f2a', online: false, lastSeen: NOW - 3 * HOUR },
    },
  };
}

// A story opens the section, since nothing clicks in a story. Its search starts empty, so the list shows the agents that
// are online now, grouped by the workspace each one runs in and alphabetical inside it, and the agent away waits for a
// search. The heading of a workspace sends one message to every agent in it.
export const AllAgentsExpanded = { render: () => mount(h(AllAgents, { state: state(), open: true })) };

// The section as the column shows it most of the time: one line, with how many agents are online now.
export const AllAgentsFolded = { render: () => mount(h(AllAgents, { state: state() })) };
