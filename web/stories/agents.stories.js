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
      card({ id: 'a1', agent: 'claude:demo', title: 'Deploy the preview to staging?', origin: { harness: 'claude-code', name: 'storage', cwd: '/home/nicolas/Source/acme/api' }, createdAt: NOW - 2 * MINUTE }),
      card({ id: 'a2', agent: 'pi:5f2a', title: 'Which region goes first?', origin: { harness: 'pi', name: 'release', cwd: '/home/nicolas/Source/acme/release' }, createdAt: NOW - 3 * HOUR }),
      card({ id: 'a3', agent: 'cli:nightly', title: 'The nightly deploy finished.', origin: { harness: 'cli', name: 'nightly', cwd: '/srv/deploy' }, createdAt: NOW - 26 * HOUR }),
    ],
    presence: {
      'claude:demo': { agent: 'claude:demo', online: true, lastSeen: NOW, origin: { name: 'storage', herdrPane: 'w7:p2' } },
      'cli:nightly': { agent: 'cli:nightly', online: true, lastSeen: NOW },
      'pi:5f2a': { agent: 'pi:5f2a', online: false, lastSeen: NOW - 3 * HOUR },
    },
  };
}

// A story opens the section, since nothing clicks in a story. Its search starts empty, so the list shows the two agents
// that are online, the connected one first, and the pin of the second reads unpinned. The agent away waits for a search.
export const AllAgentsExpanded = { render: () => mount(h(AllAgents, { state: state(), open: true })) };

// The section as the column shows it most of the time: one line, with how many agents are online now.
export const AllAgentsFolded = { render: () => mount(h(AllAgents, { state: state() })) };
