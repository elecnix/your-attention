// Stories for a comment anchored to the text it is about: the icon over a selection, the form it opens there, the dashed
// underline under the words each remark quotes, and the list that holds a remark whose words the card no longer says. The selection story selects its phrase the way a person does, so
// the icon is drawn by the page's own code rather than placed by hand.
import { AnchorForm, AnchorList, Anchors, writeRemarks } from '../remarks.js';
import { ClosedCard, HtmlCard, LinkedText } from '../components.js';
import { h } from '../env.js';
import { mount } from './render.js';

export default { title: 'Remarks' };

const { React } = window.__OpenUI;
const TEXT = 'Ship the migration on Friday. Take a backup first, and keep a rollback that has been rehearsed. Read https://example.com/runbook before you start.';

/** The page's own card, drawn as the page draws it, with the words a remark is about. `select` selects that phrase once the
 * text and its font are drawn, which is what offers the icon; nothing selects it by hand. */
function StoryCard({ id, title = 'Ship the migration?', text = TEXT, select }) {
  const box = React.useRef(null);
  React.useEffect(() => {
    const el = box.current;
    if (!el || !select) return;
    let done = false;
    const run = () => {
      if (done || !el.isConnected) return;
      done = true;
      const root = el.querySelector('.card-text');
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = (node.textContent || '').indexOf(select);
        if (at < 0) continue;
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + select.length);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new Event('selectionchange'));
        return;
      }
    };
    requestAnimationFrame(() => document.fonts.ready.then(() => requestAnimationFrame(run)));
  }, [select]);
  const card = { id, title, agent: 'claude:demo', kind: 'ask', priority: 'now', version: 1 };
  return h('div', { ref: box },
    h('div', { className: 'meta' }, h('span', { className: 'prio now' }, 'Decide now')),
    h('h2', { className: 'card-title' }, title),
    h(LinkedText, { text, diagrams: false }),
    h(Anchors, { card, boxRef: box, enabled: true }));
}

const cardHead = (title = 'Ship the migration?') => [
  h('div', { className: 'meta', key: 'meta' }, h('span', { className: 'prio now' }, 'Decide now')),
  h('h2', { className: 'card-title', key: 'title' }, title),
];

export const SelectionOnTheCard = {
  render: () => {
    writeRemarks('story-remarks-selection', []);
    return mount(h(StoryCard, { id: 'story-remarks-selection', select: 'keep a rollback that has been rehearsed' }));
  },
};

// Two remarks the card waits with, each drawn as a dashed underline under its words, with no list under the text.
export const UnderlinedOnTheCard = {
  render: () => {
    writeRemarks('story-remarks-underlined', [
      { quote: 'Take a backup first', prefix: 'Ship the migration on Friday. ', suffix: ', and keep a rollback', text: 'Check that it restores.' },
      { quote: 'keep a rollback that has been rehearsed', prefix: 'Take a backup first, and ', suffix: '. Read https://', text: 'Who rehearses it, and when?' },
    ]);
    return mount(h(StoryCard, { id: 'story-remarks-underlined' }));
  },
};

// The form of the page with what the person typed, under the words it is about. Its place is measured from the text the
// way the page measures a selection, since a phone wraps the same words onto more lines than a laptop.
function FormCard() {
  const box = React.useRef(null);
  const [top, setTop] = React.useState(148);
  React.useLayoutEffect(() => {
    const el = box.current;
    const measure = () => {
      const text = el.querySelector('.card-text').getBoundingClientRect();
      setTop(Math.round(text.bottom - el.getBoundingClientRect().top + 14));
    };
    measure();
    document.fonts.ready.then(measure);
  }, []);
  const width = Math.min(360, window.innerWidth - 40);
  return h('div', { ref: box, style: { position: 'relative', minHeight: `${top + 190}px` } },
    cardHead(),
    h(LinkedText, { text: TEXT, diagrams: false }),
    h(AnchorForm, {
      quote: 'keep a rollback that has been rehearsed',
      draft: 'Not on Friday: the on-call is alone that night.',
      left: 8, top, width,
      onAdd: () => {}, onClose: () => {},
    }));
}
export const FormAtTheSelection = { render: () => mount(h(FormCard, null)) };

// Two remarks on a card, drawn under the text they quote. `away` says which of them names words the card no longer says.
const TWO_REMARKS = [
  { quote: 'Take a backup first', text: 'Check that the backup restores before you start.' },
  { quote: 'a rollback that has been rehearsed', text: 'Who rehearses it, and when?' },
];
const listOnCard = (text, props) => mount(h('div', null, cardHead(), h(LinkedText, { text, diagrams: false }), h(AnchorList, { list: TWO_REMARKS, ...props })));

// The agent revised the card, so the words the second remark quotes are gone from it, and the remark says so.
export const OnTheCardWithARevision = {
  render: () => listOnCard('Ship the migration in the next release. Take a backup first.', { away: [false, true], onRemove: () => {}, onEdit: () => {} }),
};

// One waiting remark is being changed: the form takes its place in the list, with its quote and its text, while the other
// remark keeps its own Edit and Remove.
export const EditingAWaitingRemark = {
  render: () => listOnCard(TEXT, {
    onRemove: () => {}, onEdit: () => {}, editing: 1,
    form: h(AnchorForm, {
      inline: true, quote: TWO_REMARKS[1].quote, draft: 'Who rehearses it, and by when?', action: 'Save comment',
      label: `Edit the comment on "${TWO_REMARKS[1].quote}"`, onAdd: () => {}, onClose: () => {},
    }),
  }),
};

// The answer went, so the card lists its remarks as sent: the same quotes under the same text, with nothing left to remove.
export const OnTheCardAfterSending = {
  render: () => listOnCard(TEXT, { head: 'Your 2 comments on the text, sent with the answer' }),
};

// The card its agent took back: it still lists the remarks it waited with, and a late answer sends them with the draft.
export const OnAClosedCard = {
  render: () => mount(h(ClosedCard, {
    closed: { kind: 'retracted', outcome: 'Picked another card.', at: Date.now() },
    card: { id: 'story-closed', title: 'Ship the migration?', agent: 'claude:demo', kind: 'ask', priority: 'now', version: 1 },
    open: true, onNext: () => {},
  }, h('div', null, cardHead(), h(LinkedText, { text: TEXT, diagrams: false }),
    h(AnchorList, { list: TWO_REMARKS, head: 'Your 2 comments on the text, waiting with the answer', onRemove: () => {} })))),
};

const HTML_REMARKS = [
  { quote: 'Start with three regions on Monday.', where: { field: 'html' }, text: 'Two is enough for the first week.' },
  { quote: 'Then add the other nine.', where: { field: 'html' }, text: 'After the on-call rotation is staffed.' },
];
const htmlStory = (id, sent) => h('div', null, ...cardHead('Which rollout?'), h(HtmlCard, {
  card: { id, title: 'Which rollout?', agent: 'claude:demo', kind: 'ask', priority: 'now', version: 1, html: '<h2>Rollout</h2><p>Start with three regions on Monday.</p><p>Then add the other nine.</p>' },
  allowed: true, onAnswer: async () => true, remarks: { enabled: true, ...(sent ? { sent } : {}) },
}));

/** Two remarks on words inside an HTML card's frame, waiting under it, with the page's button on the frame's edge. */
export const RemarksOnTheHtmlPage = {
  render: () => { writeRemarks('story-remarks-html', HTML_REMARKS); return mount(htmlStory('story-remarks-html')); },
};

/** The same two once the answer carried them. */
export const RemarksSentOnTheHtmlPage = {
  render: () => { writeRemarks('story-remarks-html-sent', []); return mount(htmlStory('story-remarks-html-sent', HTML_REMARKS)); },
};
