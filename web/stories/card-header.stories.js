// The open card's header in three rows: the card's state with its group of action icons, who sent it, and its own tags.
// Each story is one kind of card, so the icons it offers differ: a card from a herdr pane offers all three, a blocked
// card only Forward, a system card none, and a cleared card only Open session.
import { CardMarks, PresencePill } from '../card-marks.js';
import { CardHeader } from '../components.js';
import { ICONS, h } from '../env.js';
import { card, mount } from './render.js';

export default { title: 'Card header' };

const ORIGIN = { harness: 'claude-code', session: 's-demo', name: 'main-9c', handle: 'cc-keen-serval-92', host: 'hawthorne', cwd: '/home/someone/Source/your-attention/feat-518-card-header', herdrPane: 'w3:p2', herdrWorkspace: 'DevEx', herdrTab: 'ya-518' };
const state = (c) => ({ cards: [c], presence: { [c.agent]: { agent: c.agent, online: true, lastSeen: Date.now(), origin: c.origin } } });

// The focus toggle as the page draws it, which lives with the page's own state.
const focusToggle = h('button', { type: 'button', className: 'icon-btn focus-toggle', 'data-tip': 'Turn on focus mode', 'aria-label': 'Turn on focus mode', 'aria-pressed': false },
  h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS.focus.map((d) => h('path', { key: d, d }))));
const lead = h('span', { style: { display: 'contents' } },
  h('span', { className: 'prio now' }, 'Decide now'),
  h(CardMarks, { card: card({ version: 2, history: [{ version: 1, title: 'Which layout?', at: 0 }] }), loaded: { triage: { state: 'passed', by: 'triage' } } }));
const status = (pill) => pill && h(PresencePill, { pres: ['on', pill] });

const header = (c, opts) => mount(h(CardHeader, {
  card: c, state: state(c), lead, status: status(opts.pill ?? 'Connected'), focusToggle, onMoved: () => {},
  tags: { tags: c.tags, isPinned: () => false, onToggle: () => {}, agentPinned: false },
  ...opts,
}));
const open = () => {};

export const AllActions = {
  render: () => header(card({ title: 'Which header layout?', from: 'ya-design, the design owner', tags: { repo: 'your-attention', issue: '518' }, origin: ORIGIN }),
    { forwardable: true, movable: true, onOpenSession: open }),
};

// No stated `from`: the chip names the agent, and the page makes up no From line from its handle.
export const NoStatedFrom = {
  render: () => header(card({ title: 'Restart the worker?', tags: { repo: 'your-attention' }, origin: ORIGIN }),
    { forwardable: true, movable: true, onOpenSession: open }),
};

// A card with no tags of its own has no third row.
export const NoTags = {
  render: () => header(card({ title: 'Restart the worker?', from: 'the release agent', origin: ORIGIN }),
    { forwardable: true, movable: true, onOpenSession: open }),
};

// A blocked card keeps its own session, whose prompt takes the answer: it offers a forward alone.
export const Blocked = {
  render: () => header(card({ kind: 'blocked', deliver: 'none', title: 'api-tests is waiting for you', origin: ORIGIN }),
    { forwardable: true, movable: false, pill: 'Waiting on you' }),
};

// A system card takes no forward and no hand-over, and names the agent that asked for it.
export const System = {
  render: () => header(card({ kind: 'system', agent: 'system', proposedBy: 'claude:demo', title: 'Send new card guidance to agents?', origin: { harness: 'claude-code', name: 'Fix the guidance', host: 'laptop', cwd: '/src/app' } }),
    { forwardable: false, movable: false, pill: '' }),
};

// A cleared card is no longer the person's to move, and its session still opens.
export const Cleared = {
  render: () => header(card({ title: 'Rotate the key?', archivedAt: Date.now() - 3600_000, tags: { topic: 'security' }, origin: ORIGIN }),
    { forwardable: false, movable: false, onOpenSession: open, pill: '' }),
};
