// Mockups for a send dialog reached from a pinned agent's header: the header's Send icon, and the large composer it
// opens. Nothing here is wired into the page. The stories draw the proposed control with the page's own components,
// classes and colors, so a reviewer judges it against the page it would join.
import { CardTags, CardView } from '../components.js';
import { ICONS, Icon, h } from '../env.js';
import { drawStrips, pastedImages } from '../paste-images.js';
import { card } from './render.js';

export default { title: 'Send dialog' };

const { React } = window.__OpenUI;

// The stylesheet of the two controls the product has not built: the Send icon of a pinned heading, and the larger
// frame of the dialog. Every other rule comes from web/style.css.
const CSS = 'web/stories/send-dialog.css';
if (!document.querySelector(`link[href="${CSS}"]`)) {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = CSS;
  document.head.append(link);
}

// The picture the person pastes: the annotated pane that asked for this dialog, at the size a paste carries.
const PASTED = 'web/stories/fixtures/annotated-pane.png';
const AGENT = 'rusty-buffalo-56';

const lucide = (paths) => h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, paths.map((p) => h('path', { key: p, d: p })));

/** The new control: a paper plane at the end of the pinned agent's name, as the person drew it. A click opens the
 * composer for that agent, so the icon names the agent it sends to. */
function SendIcon({ name = AGENT, on = false }) {
  return h('button', {
    type: 'button', className: `send-open${on ? ' hot' : ''}`, title: `Send ${name} a card`,
    'aria-label': `Send ${name} a card`, 'aria-haspopup': 'dialog', onClick: () => {},
  }, lucide(ICONS.delivered));
}

/** A heading the page draws: a triangle that folds the group and its name, with the controls the group offers at the
 * right. `action` holds the new Send icon, the move arrows and the pin, in that order. */
function Heading({ level, title, open = true, action }) {
  return h(level, { className: 'fold-heading' },
    h('button', { type: 'button', className: 'fold', 'aria-expanded': open },
      h('span', { className: 'fold-tri', 'aria-hidden': 'true' }, '▸'),
      h('span', { className: 'fold-name' }, title)),
    action);
}

/** A card line of the queue, as app.js draws one: the title, its priority while it waits, and the raised hand. */
function QueueCard({ title, priority = 'now', picked = false }) {
  return h('button', { type: 'button', className: `q${picked ? ' focus' : ''}` },
    h('span', { className: 't' }, title, h('span', { className: `prio small ${priority}` }, priority)),
    h(Icon, { name: 'open', tip: 'Waiting for you', cls: 's open' }));
}

/** The up and down arrows a pinned heading shows on hover, kept in sight here because a screenshot has no pointer. */
function MoveArrows({ up = false }) {
  return h('span', { className: 'pin-move shown' },
    h('button', { type: 'button', className: `pin-move-btn pm-up${up ? '' : ' pin-move-off'}`, 'aria-label': 'Move up' }, lucide(ICONS['arrow-up'])),
    h('button', { type: 'button', className: 'pin-move-btn pm-down', 'aria-label': 'Move down' }, lucide(ICONS['arrow-down'])));
}

/** The pin a pinned heading carries, lit because that group is pinned. */
function LitPin() {
  return h('button', { type: 'button', className: 'tag-pin on', 'aria-pressed': true, title: `Unpin agent ${AGENT}`, 'aria-label': `Unpin agent ${AGENT}` }, lucide(ICONS.pin));
}

/** The left column, as his picture shows it: Group by, the search, the folded All agents section, the pinned agent and
 * its empty line, then two topic groups. `send` places the new icon in the pinned heading. */
function Queue({ send = false, open = false, hot = false }) {
  const action = h(React.Fragment, null,
    send && h(SendIcon, { on: hot }),
    h(MoveArrows, null),
    h(LitPin, null));
  return h('nav', { className: 'queue mock-queue' },
    h('div', { className: 'queue-head' },
      h('label', { className: 'group-by' }, 'Group by ',
        h('select', { defaultValue: 'topic' }, h('option', { value: 'none' }, 'nothing'), h('option', { value: 'priority' }, 'priority'), h('option', { value: 'agent' }, 'agent'), h('option', { value: 'topic' }, 'topic'))),
      h('input', { type: 'search', className: 'search-field', placeholder: 'Search  ⌘K', 'aria-label': 'Search cards', readOnly: true })),
    Heading({ level: 'h2', title: 'All agents (523)', open: false }),
    Heading({ level: 'h3', title: AGENT, open, action }),
    h('div', { className: 'empty' }, 'Nothing waiting'),
    Heading({ level: 'h3', title: 'topic: deploy (2)', open: true }),
    h('div', { className: 'queue-cards' },
      h(QueueCard, { title: 'Ship the retry change?' }),
      h(QueueCard, { title: 'Which region first?', priority: 'soon' })),
    Heading({ level: 'h3', title: 'topic: storage (1)', open: true }),
    h('div', { className: 'queue-cards' }, h(QueueCard, { title: 'Move the bucket to eu-west?', priority: 'later' })));
}

const FOCUS_CARD = card({
  id: 'send-1', agent: `claude:${AGENT}`, title: 'Ship the retry change to main?', priority: 'now',
  origin: { harness: 'claude-code', name: AGENT, host: 'laptop', cwd: '~/src/api' },
  tags: { topic: 'deploy', repo: 'acme/api' },
  text: 'The retry patch passed the suite on the branch, and it touches one file. Shipping it needs a merge to main and a tag.',
  recommendation: 'Ship it now, so the run tonight picks up the fix.',
  options: [{ id: 'ship', label: 'Ship it' }, { id: 'hold', label: 'Hold until Monday' }],
});

/** A card in the focus pane, so the page behind the dialog reads as the inbox it is. The page draws the card's own
 * header around CardView, so the mockup draws the same meta row, chips and title. */
function FocusCard() {
  return h('main', null, h('div', { className: 'focus-card' },
    h('div', { className: 'meta' },
      h('span', { className: 'prio now' }, 'Decide now'),
      h('span', { className: 'pill small on' }, 'Listening'),
      h('span', { className: 'age' }, '2 min ago')),
    h(CardTags, { tags: FOCUS_CARD.tags, isPinned: () => false, onToggle: () => {}, agent: FOCUS_CARD.agent, name: AGENT, agentPinned: true }),
    h('div', { className: 'origin' }, `rusty-buffalo-56 · claude-code · laptop · ~/src/api`),
    h('h2', { className: 'card-title' }, FOCUS_CARD.title),
    h('p', { className: 'card-text' }, FOCUS_CARD.text),
    h(CardView, { draftKey: 'story:send', onAction: () => {}, card: FOCUS_CARD })));
}

/** The bar of the page, small enough to leave the column the subject. */
function Bar() {
  return h('div', { className: 'bar' }, h('div', { className: 'bar-inner' },
    h('h1', null, 'Your attention'),
    h('span', { className: 'pill status-pill on' }, h('span', { className: 'pill-text' }, 'Inbox connected'))));
}

/** The large composer: the dialog of the page's own send control at a size that takes a paragraph and an image. The
 * strip under the field is the page's own `data-pasted-strip`, filled by drawStrips, so an attachment draws exactly as
 * a pasted image draws on a card. */
function SendDialog({ text = '', attached = false }) {
  const ref = React.useRef(null);
  React.useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    // A failed attachment shows in the strip, as a refused paste does, rather than leaving the picture without it.
    if (attached) attach('story:send-dialog').catch((err) => noteInStrip(`The picture did not load: ${String(err.message || err)}`));
  }, []);
  return h('dialog', { ref, className: 'dialog-frame send-dialog send-dialog-lg', 'aria-labelledby': 'send-title' },
    h('h2', { id: 'send-title' }, `Send a card to ${AGENT}`),
    h('p', { className: 'muted' }, `Your message goes to ${AGENT}, and arrives as a card on that agent's stream.`),
    h('form', { className: 'agent-compose', onSubmit: (e) => e.preventDefault() },
      h('textarea', { rows: 9, 'aria-label': 'Message', defaultValue: text, placeholder: `Message to ${AGENT}` }),
      h('p', { className: 'compose-hint' }, 'Paste an image with ⌘V, or drop one here. It goes as an attachment, not as text.'),
      h('div', { 'data-pasted-strip': 'message', className: 'pasted-strip' }),
      h('div', { className: 'agent-compose-actions' },
        h('button', { type: 'submit', className: 'btn primary', disabled: !text }, 'Send'),
        h('button', { type: 'button', className: 'btn' }, 'Cancel'))));
}

/** A problem the picture shows where the product shows a refused paste: a warning line in the strip under the field. */
function noteInStrip(text) {
  const strip = document.querySelector('[data-pasted-strip]');
  if (!strip) return;
  strip.setAttribute('data-note', text);
  drawStrips('story:send-dialog');
}

/** Add the annotated pane to a draft, as a paste does, then draw the strip under the field. */
async function attach(cardId) {
  const res = await fetch(PASTED);
  if (!res.ok) throw new Error(`the fixture answered ${res.status}`);
  const blob = await res.blob();
  // The fixture is a PNG whatever the static server answered, and the thumbnail draws only when the type says image.
  const problem = await pastedImages.add(cardId, 'message', new File([blob], 'left-pane.png', { type: 'image/png' }));
  if (problem) throw new Error(problem);
  drawStrips(cardId);
}

/** Draw a whole page, dark, into the story's root. */
function mountPage(tree) {
  document.documentElement.dataset.theme = 'dark';
  const root = document.getElementById('storybook-root') || document.body;
  root.replaceChildren();
  const box = document.createElement('div');
  box.className = 'mock-page';
  root.append(box);
  // A story that draws again starts from a clean draft, so a rewrite of the picture never doubles the attachment.
  pastedImages.clear('story:send-dialog');
  window.__OpenUI.createRoot(box).render(tree);
  return box;
}

const page = (queue) => h(React.Fragment, null, h(Bar), h('div', { className: 'layout', style: { '--queue-w': '290px' } }, queue, h(FocusCard)));
const fullscreen = { parameters: { layout: 'fullscreen' } };

// The header as the page draws it today, for the before-and-after of the pull request: a pin to move the group, and
// no way to write to that agent from here.
export const EntryToday = { ...fullscreen, render: () => mountPage(page(h(Queue, { open: true }))) };

// The request: the same header with the paper plane after the agent's name, and the dialog closed.
export const EntryWithSendClosed = { ...fullscreen, render: () => mountPage(page(h(Queue, { send: true, open: true, hot: true }))) };

// The dialog alone, empty, so the frame and the field can be judged without the page behind them.
export const EmptyComposer = { ...fullscreen, render: () => mountPage(h(SendDialog, null)) };

// The same dialog open over the page it came from: the header, and the composer for that agent.
export const OpenOverPage = { ...fullscreen, render: () => mountPage(h(React.Fragment, null, h(React.Fragment, null, h(Bar), h('div', { className: 'layout', style: { '--queue-w': '290px' } }, h(Queue, { send: true, open: true, hot: true }), h(FocusCard))), h(SendDialog, null))) };

// The composer for the phone he reads cards on. A modal centers on the window it opens in, so scripts/story-shot.ts
// draws this story at 390 by 844, and the block for 480 pixels and under in send-dialog.css holds the phone's facts:
// nearly the full screen goes to the dialog, the field keeps 16 pixel type so iOS never zooms into it, and the action
// bar stays at the dialog's bottom edge while the body scrolls, so Cancel never leaves reach.
export const PhoneComposer = {
  parameters: { layout: 'fullscreen' },
  render: () => mountPage(h(React.Fragment, null, h(React.Fragment, null, h(Bar), h('div', { className: 'layout', style: { '--queue-w': '290px' } }, h(Queue, { send: true, open: true }), h(FocusCard))), h(SendDialog, {
    attached: true,
    text: 'The pinned heading now carries the plane. Keep the field this tall on a phone, so a screenshot and a paragraph fit above the buttons.',
  }))),
};

// A message with the annotated pane pasted into it: the image is an attachment with a thumbnail and a remove button,
// and the text stays text.
export const PastedImageAndText = {
  ...fullscreen,
  render: () => mountPage(h(React.Fragment, null, h(React.Fragment, null, h(Bar), h('div', { className: 'layout', style: { '--queue-w': '290px' } }, h(Queue, { send: true, open: true }), h(FocusCard))), h(SendDialog, {
    attached: true,
    text: 'The left column buries the pinned agent under the agent list. The plane after the name opens this composer, and the pasted picture below shows where it should sit.\n\nKeep the field as large as this, so a plan or a screenshot fits without scrolling.',
  }))),
};
