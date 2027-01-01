// The parts of the page, each one renderable alone, as the stories do.
import { BASE, CLOSED_LABEL, ICONS, Icon, J, PUSH_KEY, api, h, inboxKey, store, time } from './env.js';
import { addressWithKey, keyInHash } from './inbox-key.js';
import { disablePush, enablePush, isIos, pushSupport } from './push.js';
import { enroll as enrollCodeKey, forgetKek, kek, saveKek } from './otp-device.js';
import { cardAge } from './age.js';
import { extendLibrary } from './library-spec.js';
import { bodyFaults, fallbackSources } from './body-faults.js';
import { SESSION_LINK, codeBlock, renderInline, renderMarkdown } from './markdown.js';
import { highlightCode } from './highlight.js';
import { copyText, installCopy } from './copy.js';
import { installWrap } from './wrap.js';
import { Diff } from './diff-view.js';
import { groupCode, readSignIn } from './sign-in.js';
import { imageSize, naturalSize, zoomSize, zoomedSvg } from './zoom.js';
import { focusTaken, useFrameFocus } from './frame-focus.js';
import { ANSWER_STAYS, outwardWords, CEILINGS, DEFAULT_CEILING, FEEDBACK_WORD, clock, DISMISS, accessCandidates, accessValue, candidateDetail, candidateGroups, candidateKey, revocableGrants, answerValues, APPROVAL_CHARS, approvalEdit, approvalPlace, sealedNowhere, secretFieldsOf, approvalResult, approvalValues, cardSource, changeSteps, describe, formValues, guidanceDiff, optionId, optionValue, ownCardId, parseSource, pushbackKey, questionRecommendations, recommendedOptions, wordDiff } from './answers.js';

import { agentName, pickerName, cardOrigin, presenceOf, splitPath, triageState, waitingAnswer } from './queue.js';
import { canStart, startLine } from './start-line.js';
import { agentGroups, agentList, harnessName, searchAgents, visibleAgents, workspaceNotice, withPresence } from './agents.js';
import { linkOutcome } from './details.js';
import { ZOOM_IMAGE_EVENT, drawStrips, onPastedChange, pastedImages } from './paste-images.js';
import { skipAria, skipTip } from './shortcuts.js';
import { newNonce, selectionScript } from './frame-selection.js';
import { HtmlRemarks } from './html-remarks.js';
import { settleMs } from './remarks.js';
import { frameFont, frameFontStyle, loadFrameFont } from './frame-font.js';

export { agentName, answerValues, approvalValues, cardSource, describe, formValues, parseSource, presenceOf, recommendedOptions, secretFieldsOf, triageState, waitingAnswer };

const { React, Renderer, openuiChatLibrary } = window.__OpenUI;
// The longest note a forward carries, which the inbox refuses past this and the dialog's text box caps.
export const MAX_FORWARD_NOTE = 2000;
// Code on every card copies with a click, on the page and in each story.
installCopy();
// A code block that overflows gets its Wrap lines button in the same places.
installWrap();

// Skip for now for the cards the page draws itself, in an HTML card's footer and a guidance proposal. The key it answers
// shows as the page's own tooltip while the pointer rests on the button or the keyboard focuses it. The tooltip stays out
// of the button's name, which is the label alone, and it takes no room, so the button measures as it does without a key.
export function SkipButton({ onClick }) {
  return h('button', { type: 'button', className: 'btn', 'aria-keyshortcuts': skipAria(), 'data-tip': skipTip(), onClick }, 'Skip for now');
}

// CheckWithText(label, check, [content]): a check box, and a label that shows the content when clicked, such as text the
// person can edit before the agent uses it. Hovering the label previews the text. The label never ticks the box.
function CheckWithText({ props, renderNode }) {
  const [open, setOpen] = React.useState(false);
  const [tip, setTip] = React.useState('');
  const box = React.useRef(null);
  const preview = () => setTip([...(box.current ? box.current.querySelectorAll('textarea, input') : [])].map((el) => el.value).filter(Boolean).join('\n\n'));
  React.useEffect(preview, []);
  return h('div', { className: 'check-with-text' },
    h('div', { className: 'row' }, renderNode(props.check),
      h('button', { type: 'button', className: 'reveal', 'aria-expanded': open, title: tip, onMouseEnter: preview, onFocus: preview, onClick: () => setOpen((o) => !o) }, props.label)),
    // The content stays rendered while hidden, so its fields keep their values and send them with the answer.
    h('div', { ref: box, className: 'revealed', hidden: !open, onInput: preview }, renderNode(props.content)));
}
// Mermaid(source): a diagram, drawn with the mermaid build the inbox serves. Your own inbox checked the source with
// this version when the card was posted, so it draws. Diagrams draw one at a time, since mermaid keeps one in progress.
export const MERMAID_VERSION = '12.4.0';
let mermaidLoad = null;
let drawing = Promise.resolve();
let drawn = 0;
// The bundle is built for the syntax of 2022, and a few of its diagram parsers call Object.groupBy, which Safari 17.4,
// Chrome 117 and Firefox 119 added. A browser short of either shows the diagram's source and reports nothing, so a drawing
// the page cannot attempt never sends the person's card back to its agent.
const rendererRuns = () => typeof Object.groupBy === 'function';
/** A renderer the page cannot use: the diagram shows its source, and the page tells the inbox nothing about it. */
function unloaded(script) {
  script?.remove();
  return Object.assign(new Error('the diagram renderer did not load'), { unloaded: true });
}
function loadMermaid() {
  mermaidLoad ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = `${BASE}vendor/mermaid.min.js?v=${MERMAID_VERSION}`;
    // A classic script that fails to parse still fires load, and leaves window.mermaid undefined.
    s.onload = () => (window.mermaid ? resolve(window.mermaid) : reject(unloaded(s)));
    s.onerror = () => reject(unloaded(s));
    document.head.append(s);
  }).catch((e) => { mermaidLoad = null; throw e; });
  return mermaidLoad;
}
export const isDark = () => document.documentElement.dataset.theme === 'dark' || (document.documentElement.dataset.theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
// The base theme takes the page's colors, so a diagram reads in the light theme and in the dark one.
function diagramTheme() {
  const root = getComputedStyle(document.documentElement);
  const t = (name) => root.getPropertyValue(name).trim();
  const dark = isDark();
  return { theme: 'base', darkMode: dark, fontFamily: t('--font-text'), themeVariables: {
    darkMode: dark, fontFamily: t('--font-text'), background: t('--panel'), textColor: t('--ink'), titleColor: t('--ink'), lineColor: t('--muted'),
    primaryColor: t('--info-bg'), primaryTextColor: t('--ink'), primaryBorderColor: t('--info'),
    secondaryColor: t('--ok-bg'), secondaryTextColor: t('--ink'), secondaryBorderColor: t('--ok'),
    tertiaryColor: t('--bg'), tertiaryTextColor: t('--ink'), tertiaryBorderColor: t('--line'),
    clusterBkg: t('--bg'), clusterBorder: t('--line'), edgeLabelBackground: t('--panel'),
    noteBkgColor: t('--warn-bg'), noteTextColor: t('--ink'), noteBorderColor: t('--warn'),
    actorBkg: t('--info-bg'), actorBorder: t('--info'), actorTextColor: t('--ink'), actorLineColor: t('--muted'), signalColor: t('--ink'), signalTextColor: t('--ink'),
  } };
}
function drawDiagram(source) {
  const run = drawing.then(async () => {
    const mermaid = await loadMermaid();
    // mermaid sizes each box to its label, so the font for the label's characters comes first.
    await document.fonts.load('200 16px "IBM Plex Sans"', source).catch(() => {});
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', layout: 'dagre', look: 'classic', suppressErrorRendering: true, ...diagramTheme() });
    return (await mermaid.render(`diagram-${++drawn}`, source)).svg;
  });
  drawing = run.catch(() => {});
  return run;
}
function useDark() {
  const [dark, setDark] = React.useState(isDark);
  React.useEffect(() => {
    const q = matchMedia('(prefers-color-scheme: dark)');
    const on = () => setDark(isDark());
    q.addEventListener('change', on);
    // A page that sets data-theme on the root switches the theme too.
    const attr = new MutationObserver(on);
    attr.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => { q.removeEventListener('change', on); attr.disconnect(); };
  }, []);
  return dark;
}

// A page that cannot draw a diagram, or all of a body, tells the inbox, and the inbox sends the card back to its agent with
// the errors. The hosted inbox takes both unchecked, so an agent whose client skipped the check hears of it this way.
export const DrawFaults = React.createContext(null);
const reporters = new Map();
/** The reporter for one version of a card, or null for a card the inbox would not send back. */
export function drawFaultsOf(card) {
  if (!card || card.kind === 'system' || card.closed) return null;
  const key = `${card.id}:${card.version}`;
  if (!reporters.has(key)) {
    const diagrams = new Map();
    let body = null;
    let timer = null;
    // Faults that show up together go in one report, so the agent reads them in one message.
    // Each fault goes out once: `sent` remembers it, and a flush sends only what came since the last one.
    const sent = new Set();
    const flush = () => {
      timer = null;
      const report = { version: card.version, renderer: MERMAID_VERSION, diagrams: [...diagrams].map(([source, error]) => ({ source, error })), ...(body ? { body } : {}) };
      diagrams.clear();
      body = null;
      api(`${BASE}v1/cards/${encodeURIComponent(card.id)}/draw-fault`, report).catch(() => {});
    };
    const later = () => { timer ??= setTimeout(flush, 300); };
    // A page open for days shows many card versions, so it forgets the oldest reporters.
    if (reporters.size >= 200) reporters.delete(reporters.keys().next().value);
    reporters.set(key, {
      diagram(source, error) { if (!sent.has(`d:${source}`)) { sent.add(`d:${source}`); diagrams.set(source, error); later(); } },
      body(faults) { if (!sent.has('body')) { sent.add('body'); body = faults; later(); } },
    });
  }
  return reporters.get(key);
}

export function Diagram({ source }) {
  const dark = useDark();
  const faults = React.useContext(DrawFaults);
  const [drawn, setDrawn] = React.useState({ svg: '', failed: '' });
  React.useEffect(() => {
    let live = true;
    drawDiagram(source).then((svg) => live && setDrawn({ svg, failed: '' }), (e) => {
      if (!live) return;
      const failed = String(e?.message || e);
      setDrawn({ svg: '', failed });
      // A renderer that did not load says nothing about the diagram, and neither does one the browser cannot run.
      if (!e?.unloaded && rendererRuns()) faults?.diagram(source, failed);
    });
    return () => { live = false; };
  }, [source, dark]);
  // Should drawing fail all the same, such as when the renderer does not load, the person reads the source.
  if (drawn.failed) return codeBlock(h, source, undefined, { className: 'diagram-source', title: `The diagram did not draw: ${drawn.failed}` });
  // mermaid's strict security level sanitizes the SVG it returns.
  if (!drawn.svg) return h('figure', { className: 'diagram' });
  return h('figure', { className: 'diagram' },
    h(ZoomableDiagram, { svg: drawn.svg }));
}

// A drawn diagram is a button that opens it full screen, in the overlay an image opens in too.
function ZoomableDiagram({ svg }) {
  const [open, setOpen] = React.useState(false);
  const button = React.useRef(null);
  const zoomed = React.useMemo(() => zoomedSvg(svg), [svg]);
  const size = (_el, room) => {
    const natural = naturalSize(zoomed);
    return natural ? zoomSize(natural, room) : room;
  };
  return h(React.Fragment, null,
    h('button', { ref: button, type: 'button', className: 'diagram-open', 'aria-label': 'Open the diagram full screen', title: 'Open the diagram full screen',
      onClick: (e) => { e.stopPropagation(); setOpen(true); }, dangerouslySetInnerHTML: { __html: svg } }),
    open ? h(ZoomOverlay, { kind: 'diagram', size, returnFocus: button, onClosed: () => setOpen(false), holder: { dangerouslySetInnerHTML: { __html: zoomed } } }) : null);
}

// The size a picture opens at: shrunk to fit the screen, and its own size when it fits. Until it loads, its size is unknown.
const imageFit = (el, room) => {
  const img = el.querySelector('img');
  return img ? imageSize({ width: img.naturalWidth, height: img.naturalHeight }, room) : null;
};
/** An image of a card, full screen. */
const ZoomedImage = ({ src, alt, returnFocus, onClosed }) => h(ZoomOverlay, { kind: 'image', size: imageFit, returnFocus, onClosed }, h('img', { src, alt }));

// An image drawn outside React, such as a draft's thumbnail under a field, opens full screen through the event it sends.
// The page mounts one host, which opens the overlay an attachment opens in.
export function ImageZoomHost() {
  const [zoom, setZoom] = React.useState(null);
  React.useEffect(() => {
    const open = (e) => setZoom(e.detail);
    window.addEventListener(ZOOM_IMAGE_EVENT, open);
    return () => window.removeEventListener(ZOOM_IMAGE_EVENT, open);
  }, []);
  return zoom ? h(ZoomedImage, { src: zoom.src, alt: zoom.alt, returnFocus: { current: zoom.from }, onClosed: () => setZoom(null) }) : null;
}

// The full-screen view a diagram or an image opens in. The overlay shows it on the page background, at the size `size`
// answers for the room the screen has. A click or a tap anywhere, Escape or the back button closes it, and the page is
// where the person left it, with focus back on what opened it.
function ZoomOverlay({ kind, size, returnFocus, onClosed, holder: holderProps = null, children = null }) {
  const dialog = React.useRef(null);
  const holder = React.useRef(null);
  const close = React.useRef(null);
  const endRef = React.useRef(() => {});
  React.useEffect(() => {
    const el = dialog.current;
    const y = window.scrollY;
    let done = false;
    // The back button closes the overlay, so opening it adds a step to the browser's history with the same address.
    history.pushState({ ...(history.state || {}), zoom: true }, '', location.href);
    el.showModal();
    close.current?.focus({ preventScroll: true });
    const fit = () => {
      const style = getComputedStyle(el);
      const room = { width: el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight), height: el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom) };
      const box = size(holder.current, room);
      holder.current.style.width = box ? `${box.width}px` : '';
      holder.current.style.height = box ? `${box.height}px` : '';
    };
    fit();
    // A picture tells its size once it loads. A load does not bubble, so the holder hears it while it travels down.
    holder.current.addEventListener('load', fit, true);
    const end = (fromHistory) => {
      if (done) return;
      done = true;
      window.removeEventListener('popstate', popped);
      window.removeEventListener('resize', fit);
      if (el.open) el.close();
      if (!fromHistory) history.back();
      window.scrollTo(window.scrollX, y);
      returnFocus?.current?.focus({ preventScroll: true });
      onClosed();
    };
    const popped = () => end(true);
    endRef.current = () => end(false);
    window.addEventListener('popstate', popped);
    window.addEventListener('resize', fit);
    return () => end(false);
  }, []);
  // A click inside a card's option must not pick the option, and Escape belongs to the overlay alone, not to the page's
  // shortcut that ends focus mode or clears the pane.
  const shut = (e) => { e.stopPropagation(); e.preventDefault(); endRef.current(); };
  return h('dialog', { ref: dialog, className: `zoom ${kind}-zoom`, 'aria-label': `The ${kind}, full screen`, onClick: shut,
    onKeyDown: (e) => { if (e.key === 'Escape') shut(e); }, onCancel: (e) => e.preventDefault() },
  h('button', { ref: close, type: 'button', className: 'icon-btn zoom-close', 'aria-label': `Close the full-screen ${kind}`, title: `Close the full-screen ${kind}` }, h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, h('path', { d: 'M18 6 6 18' }), h('path', { d: 'm6 6 12 12' }))),
  h('div', { ref: holder, className: `zoomed ${kind}-zoomed`, ...holderProps }, children));
}

// A field label reads Markdown, as card text does, so a label can link to the pull request it asks about.
const PlainFormControl = openuiChatLibrary.components.FormControl.component;
// What the page asks the person beside the card's own fields, such as its approvals, drawn just before the comment
// field. `cardSource` names that field's statement fcComment, or yaFcComment under a body with forms of its own.
const BeforeComment = React.createContext(null);
const COMMENT_STATEMENTS = ['fcComment', 'yaFcComment'];
/** Whether the form a card draws has that comment field: a blocked card's may have none. */
export const hasCommentField = (card) => new RegExp(`^(${COMMENT_STATEMENTS.join('|')}) = `, 'm').test(cardSource(card));
function MarkdownFormControl(args) {
  const before = React.useContext(BeforeComment);
  const control = PlainFormControl({ ...args, props: { ...args.props, label: h(React.Fragment, null, renderInline(h, args.props.label)) } });
  // The comment control keeps its place in the tree whether or not something stands before it, so a notice that appears
  // while the person types does not remount the field and take its focus.
  return COMMENT_STATEMENTS.includes(args.statementId) ? h(React.Fragment, null, before, control) : control;
}
// The option a card recommends shows a Recommended tag, and the card's recommendation, below its description.
// CardView gives the recommended option values by field name: the `choice` field the page builds from the options, with
// the recommendation, and each question's field, with the tag alone.
const Recommended = React.createContext(null);
const RECOMMENDED = { type: 'recommended-option' };
function RecommendedNote({ note }) {
  // A link in the recommendation opens without picking the option around it.
  return h('div', { className: 'rec-in-option', onClick: (e) => { if (e.target.closest('a')) e.stopPropagation(); } },
    h('strong', { className: 'rec-tag' }, 'Recommended'), note || null);
}
const PlainOptionCards = openuiChatLibrary.components.OptionCards.component;
function RecommendingOptionCards(args) {
  const rec = React.useContext(Recommended)?.[args.props.name];
  if (!rec) return PlainOptionCards(args);
  // OpenUI draws an option's top content through renderNode, so the note goes there and the stylesheet moves it below the text.
  const items = (args.props.items || []).map((it) => (rec.values.includes(it?.props?.value) ? { ...it, props: { ...it.props, topContent: RECOMMENDED } } : it));
  const renderNode = (n) => (n === RECOMMENDED ? h(RecommendedNote, { note: rec.note }) : args.renderNode(n));
  return PlainOptionCards({ ...args, props: { ...args.props, items }, renderNode });
}
// A table cell reads inline Markdown, as a field label does, so a row can link to the pull request it lists.
// OpenUI draws an object cell through renderNode, so each text cell goes there as a marker the page draws itself.
const MD_CELL = 'markdown-cell';
const PlainTable = openuiChatLibrary.components.Table.component;
function MarkdownTable(args) {
  const columns = (args.props.columns || []).map((c) => (c && c.props && Array.isArray(c.props.data)
    ? { ...c, props: { ...c.props, data: c.props.data.map((d) => (typeof d === 'string' ? { type: MD_CELL, text: d } : d)) } }
    : c));
  const renderNode = (n) => (n && n.type === MD_CELL ? h(React.Fragment, null, renderInline(h, n.text)) : args.renderNode(n));
  return PlainTable({ ...args, props: { ...args.props, columns }, renderNode });
}
// A body's prose draws the Markdown the card's text draws: card links, diagrams and file chips. The page provides the
// renderer, since it holds the cards a link opens and the files this card may show; without one, OpenUI's own Markdown
// draws, as a story that shows a card body alone does.
export const CardProse = React.createContext(null);
const PlainTextContent = openuiChatLibrary.components.TextContent.component;
// The text tokens of OpenUI's TextContent, by the size it takes. A size it does not know draws at the default one.
// A Map, not an object literal: a card body picks these keys, and an object would answer `constructor` or `toString`
// with a function that then lands in the CSS or the class list. The inbox's own body check refuses a size or a variant
// outside these names, and a stored body that fails the check draws its source; the Map keeps a body an older inbox
// stored from reaching a function here.
const TEXT_SIZE = new Map([
  ['small', '--openui-text-body-sm'],
  ['large', '--openui-text-body-lg'],
  ['small-heavy', '--openui-text-body-sm-heavy'],
  ['large-heavy', '--openui-text-body-lg-heavy'],
]);
function ProseTextContent(args) {
  const prose = React.useContext(CardProse);
  if (!prose) return h(PlainTextContent, args);
  const drawn = prose(String(args.props?.text ?? ''));
  const token = TEXT_SIZE.get(String(args.props?.size ?? ''));
  // A size the statement asks for stays the size it asked for, by the same token OpenUI's own TextContent sets.
  return token ? h('div', { style: { font: `var(${token})` } }, drawn) : drawn;
}
// A body's MarkDownRenderer draws through the renderer the card's text uses. OpenUI's own copy hands react-markdown no
// remark plugin, so GitHub's table syntax never reaches a table parser and a table arrives as one line of pipes.
// The variant names the container that copy draws, and it stays.
const PlainMarkDownRenderer = openuiChatLibrary.components.MarkDownRenderer.component;
const MARKDOWN_VARIANT = new Map([
  ['card', 'openui-markdown-renderer-card'],
  ['sunk', 'openui-markdown-renderer-card-sunk'],
]);
function ProseMarkDownRenderer(args) {
  const prose = React.useContext(CardProse);
  const drawn = prose ? prose(String(args.props?.textMarkdown ?? '')) : null;
  if (!drawn) return h(PlainMarkDownRenderer, args);
  const variant = MARKDOWN_VARIANT.get(String(args.props?.variant ?? ''));
  return h('div', { className: ['openui-markdown-renderer', variant].filter(Boolean).join(' ') }, drawn);
}
// An icon button's name is its accessible label in OpenUI, and the page shows it as its own tooltip too. Every card's row
// of buttons ends with Dismiss, whose name says what it does to the agent.
const PlainIconButton = openuiChatLibrary.components.IconButton.component;
const TitledIconButton = (args) => {
  const host = React.useRef(null);
  React.useEffect(() => { host.current?.querySelector('button')?.setAttribute('data-tip', String(args.props.name ?? '')); });
  return h('span', { ref: host, className: 'ib-titled' }, h(PlainIconButton, args));
};
// Whether the card on screen holds a filled field that only the asking session can use, so Forward and Hand over leave
// the answers behind. The page says so on the button while the pointer rests on it or the keyboard focuses it.
const AnswerStays = React.createContext(null);
const OUTWARD = new Set(['Forward', 'Hand over']);
function sayIfTheAnswerStays(e, stays) {
  const button = e.target.closest('button');
  if (!button) return;
  if (stays?.()) button.setAttribute('data-tip', ANSWER_STAYS);
  else button.removeAttribute('data-tip');
}
/** Forward and Hand over for the cards the page draws itself, such as an HTML card's footer. */
function OutwardButton({ label, onClick, stays }) {
  const say = (e) => sayIfTheAnswerStays(e, stays);
  return h('button', { type: 'button', className: 'btn', onPointerEnter: say, onFocus: say, onClick }, label);
}
// OpenUI's Button takes no prop for a key or a tooltip, so the page wraps the one labelled Skip for now: it writes both on
// the button itself, and the label stays the button's name. The wrapper draws no box, so the button sits in its row as it
// did before it had a tooltip.
const PlainButton = openuiChatLibrary.components.Button.component;
const ButtonWithSkipKey = (args) => {
  const skip = String(args.props?.label ?? '') === 'Skip for now';
  const host = React.useRef(null);
  React.useEffect(() => {
    const button = skip && host.current ? host.current.querySelector('button') : null;
    if (!button) return;
    button.setAttribute('aria-keyshortcuts', skipAria());
    button.setAttribute('data-tip', skipTip());
  });
  const stays = React.useContext(AnswerStays);
  const label = String(args.props?.label ?? '');
  if (OUTWARD.has(label)) {
    const say = (e) => sayIfTheAnswerStays(e, stays);
    return h('span', { className: 'outward-box', onPointerOver: say, onFocus: say }, h(PlainButton, args));
  }
  return skip ? h('span', { ref: host, className: 'skip-tip-box' }, h(PlainButton, args)) : h(PlainButton, args);
};

// A picture in a body: Image(alt, src, width?). A `src` that names a picture among the card's attachments draws that
// attachment where the Image sits, at its own size and never wider than the column, and opens full screen as a gallery
// picture does. Any other `src` draws as OpenUI draws it. The card's files come from CardView, and an attachment drawn
// here leaves the gallery, which asks this store which names a body already shows.
const CardFiles = React.createContext(null);
const PlainImage = openuiChatLibrary.components.Image.component;
const drawnImages = new Map();
const drawnListeners = new Set();
const drawnKey = (card) => [...(drawnImages.get(card)?.keys() ?? [])].sort().join('\n');
// An attachment is identified by its id, or by its address when it has none: a legacy card may hold two pictures under
// one name, and only the file the body drew leaves the gallery.
const fileKey = (f) => f.id || f.url || f.name;
function markDrawn(card, name) {
  const names = drawnImages.get(card) ?? new Map();
  names.set(name, (names.get(name) ?? 0) + 1);
  drawnImages.set(card, names);
  drawnListeners.forEach((f) => f());
  return () => {
    const left = (names.get(name) ?? 1) - 1;
    if (left > 0) names.set(name, left); else names.delete(name);
    if (!names.size) drawnImages.delete(card);
    drawnListeners.forEach((f) => f());
  };
}
const subscribeDrawn = (f) => { drawnListeners.add(f); return () => drawnListeners.delete(f); };
/** The names of the attachments of a card that an Image of its body draws now. */
function useDrawnImages(card) {
  const key = React.useSyncExternalStore(subscribeDrawn, () => (card ? drawnKey(card) : ''));
  const [, bump] = React.useReducer((n) => n + 1, 0);
  // The body marks its pictures in a layout effect that runs before this one, while the subscription React makes is
  // passive, so without this the gallery would draw a picture the body drew for the frame before the subscription.
  React.useLayoutEffect(() => { if ((card ? drawnKey(card) : '') !== key) bump(); });
  return React.useMemo(() => new Set(key ? key.split('\n') : []), [key]);
}
function BodyImage(args) {
  const card = React.useContext(CardFiles);
  const { alt, src, width } = args.props;
  const file = card && typeof src === 'string' ? card.files.find((f) => f.name === src && isImage(f.type)) : undefined;
  if (file) return h(AttachedImage, { card: card.id, file, alt: String(alt ?? ''), width });
  // A name that is no attachment and no address would draw a broken picture: show its description instead.
  return typeof src === 'string' && src && !/^(https?:|data:|blob:|\/\/)/i.test(src) ? h('p', { className: 'muted body-image-missing' }, String(alt ?? '')) : h(PlainImage, args);
}
// A picture is drawn as a plain image, as OpenUI draws an address, so the click that opens the viewer is CardBody's own and
// a picture inside a control, such as an option card's, keeps that control's click.
function AttachedImage({ card, file, alt, width }) {
  // Before the first paint, so the gallery never shows the picture the body draws.
  React.useLayoutEffect(() => markDrawn(card, fileKey(file)), [card, file.id, file.url, file.name]);
  const px = Number(width) > 0 ? Math.round(Number(width)) : undefined;
  const title = alt || file.name;
  return h('span', { className: 'body-image' },
    h('img', { src: fileUrl(file), alt: title, title, ...(px ? { style: { width: `${px}px` } } : {}) }));
}

const library = extendLibrary(openuiChatLibrary, {
  Image: BodyImage,
  CheckWithText,
  Mermaid: ({ props }) => h(Diagram, { source: String(props.source ?? '') }),
  FileDiff: ({ props }) => h(Diff, Object.fromEntries(['file', 'before', 'after', 'patch'].map((k) => [k, String(props[k] ?? '')]))),
  SecretInput,
  SecretAccess,
  PrivilegedAction,
  OneTimeCode,
  OtpEnroll,
  FormControl: MarkdownFormControl,
  OptionCards: RecommendingOptionCards,
  Table: MarkdownTable,
  TextContent: ProseTextContent,
  MarkDownRenderer: ProseMarkDownRenderer,
  IconButton: TitledIconButton,
  Button: ButtonWithSkipKey,
});
/** The page's component list, as the inbox reads it from src/adapters/openui-library.ts. */
export const librarySchema = () => library.toJSONSchema();
// The same list with components that draw nothing. A hidden Renderer reads a body with it, for its parse result alone.
let parseOnly = null;
const parseOnlyLibrary = () => (parseOnly ??= library.extend({ components: { override: Object.values(library.components).map((c) => ({ ...c, component: () => null })) } }));

/** Reads a body with the OpenUI parser, as the inbox does, and draws nothing. */
function BodyCheck({ body, onParsed }) {
  return h('div', { hidden: true, 'data-body-check': '' }, h(Renderer, { response: body, library: parseOnlyLibrary(), onParseResult: (p) => p && p.meta && onParsed(p) }));
}

/** Draws what `draw` returns. What it computes then runs inside the boundary above it, which App's own render is not. */
export const Drawn = ({ draw }) => draw();

/** Keeps a card the page cannot draw from taking the queue, the bar and every other card with it. The line that stands in
 * its place still dismisses it, and `line` replaces the whole stand-in where the card is only part of another's pane.
 * Opening another card, or a new version of this one, draws again. Nothing goes to the card's agent: the fault may be the
 * page's own, and a report would take a live question from the person. */
export class CardBoundary extends React.Component {
  state = { at: null, failed: false };
  static getDerivedStateFromProps({ card }, state) {
    const at = `${card.id}:${card.version}`;
    return state.at === at ? null : { at, failed: false };
  }
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    const { card, line, onDismiss, children } = this.props;
    if (!this.state.failed) return children;
    if (line) return h('div', { className: 'note warn' }, line);
    return h('div', { className: 'focus-card', 'data-card': card.id },
      h('h2', { className: 'card-title' }, typeof card.title === 'string' ? card.title : ''),
      h('div', { className: 'note warn', role: 'alert' }, 'The page couldn\'t draw this card.'),
      !card.closed && h('button', { type: 'button', className: 'btn', onClick: onDismiss }, 'Dismiss'));
  }
}

// One rendered card. Its initial state is read once, so later renders keep what you typed.
// A body may not draw whole: one stored before your own inbox checked bodies, for which the inbox sends `bodyFallback`,
// or one the hosted inbox took unchecked. For that one the page finds the faults itself, draws the same fallback, and
// reports the faults, so the card goes back to its agent.
export function CardView({ draftKey, card, onAction, recommendationText, beforeComment = null, answerStays }) {
  const faultsTo = React.useContext(DrawFaults);
  const [own, setOwn] = React.useState(null);
  const body = card.body;
  const checks = !card.bodyFallback && body !== undefined;
  const mine = checks && own && own.body === body ? own : null;
  React.useEffect(() => { if (mine && mine.faults.length) faultsTo?.body(mine.faults); }, [mine && mine.faults]);
  // The partial fallback draws only when it reads whole itself. Otherwise the source alone does.
  const fallback = card.bodyFallback ? card.bodyFallback.body : mine && mine.use ? mine[mine.use] : undefined;
  const checker = !checks ? null
    : !mine ? h(BodyCheck, { key: 'body', body, onParsed: (p) => {
      const faults = bodyFaults(body, p);
      const sources = faults.length ? fallbackSources(body, p) : {};
      setOwn({ body, faults, ...sources, use: faults.length && sources.partial === undefined ? 'whole' : null });
    } })
    : mine.faults.length && !mine.use
      ? h(BodyCheck, { key: 'partial', body: mine.partial, onParsed: (p) => setOwn({ ...mine, use: bodyFaults(mine.partial, p).length ? 'whole' : 'partial' }) })
      : null;
  // `recommendationText` draws a recommendation as the page does, for the option it recommends.
  const { ids, text } = recommendedOptions(card);
  const values = (card.options || []).filter((o) => ids.includes(optionId(o))).map(optionValue);
  const rec = Object.fromEntries(Object.entries(questionRecommendations(card)).map(([name, labels]) => [name, { values: labels, note: null }]));
  if (values.length) rec.choice = { values, note: text && recommendationText ? recommendationText(text) : null };
  // A one-time code field shows who asks and which inbox holds the key, which the inbox sets and the agent cannot.
  const otp = { holder: card.otpHolder || '', asker: agentName(card.agent, [card]), host: card.origin?.host || '', version: card.version };
  const files = React.useMemo(() => ({ id: card.id, files: card.attachments || [] }), [card.id, card.attachments]);
  return h(AnswerStays.Provider, { value: answerStays }, h(BeforeComment.Provider, { value: beforeComment }, checker, h(CardFiles.Provider, { value: files }, h(SecretScope.Provider, { value: card.id }, h(SealedNowhere.Provider, { value: sealedNowhere(card) }, h(OtpScope.Provider, { value: otp }, h(Recommended.Provider, { value: rec },
    h(CardBody, { draftKey, response: cardSource(fallback !== undefined ? { ...card, body: fallback } : card), broken: fallback !== undefined, onAction }))))))));
}

function CardBody({ draftKey, response, broken, onAction }) {
  // A revision moves the draft key to the new version. The person's form at an earlier version is still theirs, so a
  // page that opens the card after the revision, or after a reload, starts from the newest one.
  const [initialState] = React.useState(() => store.get(draftKey) || earlierDraft(draftKey) || undefined);
  const actionRef = React.useRef(onAction);
  actionRef.current = onAction;
  // A button sends only its own form's state. A card can hold several forms, so the answer takes all of them.
  const stateRef = React.useRef(initialState);
  const handlers = React.useMemo(() => ({
    onStateUpdate: (s) => { stateRef.current = s; store.set(draftKey, s); draftsChanged(); },
    onAction: (ev) => actionRef.current({ ...ev, formState: stateRef.current || ev.formState }),
  }), [draftKey]);
  // A click on a picture the body draws opens it full screen, as an attachment opens: an Image, an ImageBlock, an
  // ImageGallery, whose own viewer it replaces, and a picture in MarkDownRenderer. A picture inside a link or a control,
  // such as an option card's, keeps that control's click.
  const [zoom, setZoom] = React.useState(null);
  const zoomImage = (e) => {
    const img = e.target instanceof Element ? e.target.closest('img') : null;
    const src = img && (img.currentSrc || img.getAttribute('src'));
    // An image already open full screen sits in its own dialog, which a click closes.
    if (!src || img.closest('dialog, a[href], button, label, [role="radio"], [role="checkbox"], [role="option"]')) return;
    e.preventDefault();
    e.stopPropagation();
    setZoom({ src, alt: img.alt, from: { current: img } });
  };
  // One Renderer in one place draws both, so a swap keeps what the person typed, as a revision does.
  return h(React.Fragment, null,
    broken && h('div', { className: 'note warn' }, 'Part of this card did not draw, because its body has an error. The source from that error on is at the end of the card.'),
    h('div', { className: broken ? 'body-source' : 'card-body', onClickCapture: zoomImage }, h(Renderer, { response, library, initialState, ...handlers })),
    zoom ? h(ZoomedImage, { src: zoom.src, alt: zoom.alt, returnFocus: zoom.from, onClosed: () => setZoom(null) }) : null);
}

// A body drawn on its own, as the person would see it on a card: a template filled in, or a widget placed. It takes no
// answer, since a preview is a saved part and not a card. A body that does not read whole says so, with its fault.
// Its prose draws as a card's does, without the cards this preview has no way to look up.
const previewProse = (text) => h(LinkedText, { byId: {}, open: () => {}, text, headings: 0 });
export function BodyPreview({ body }) {
  const [own, setOwn] = React.useState(null);
  const mine = own && own.body === body ? own : null;
  return h(React.Fragment, null,
    !mine && h(BodyCheck, { key: 'check', body, onParsed: (p) => setOwn({ body, faults: bodyFaults(body, p) }) }),
    mine && mine.faults.length > 0 && h('div', { className: 'note warn body-preview-fault' }, 'Part of this body does not draw. Its first fault reads: ', mine.faults[0]),
    h(CardProse.Provider, { value: previewProse },
      h('div', { className: 'card-body body-preview' }, h(Renderer, { response: body, library, onAction: () => {} }))));
}

// A card the agent closed while you looked at it, or one you dismissed: it collapses to its outcome, and opens again on
// demand. A dismissal also shows the draft the person had on screen, which no agent reads. A card its agent took back
// shows the answer the person had typed and not sent, with a button that sends it anyway and one that discards it.
// `open` keeps it open, for a card the person opened from a link to read it.
export function ClosedCard({ closed, card, children, onNext, animate, open = false, onSendLate, onDiscardLate }) {
  const ref = React.useRef(null);
  const [collapsed, setCollapsed] = React.useState(false);
  const [height, setHeight] = React.useState(null);
  // The box follows the body's height, which grows after the first draw: a revision, a form that draws late, a narrower
  // window. A height measured once would clip the bottom of the card, the Send answer row first.
  React.useLayoutEffect(() => {
    const el = ref.current;
    setHeight(el.offsetHeight);
    const watch = typeof ResizeObserver === 'function' ? new ResizeObserver(() => setHeight(el.offsetHeight)) : null;
    if (watch) watch.observe(el);
    let t;
    if (!open) {
      if (!animate) setCollapsed(true);
      else t = setTimeout(() => setCollapsed(true), 900);
    }
    return () => { clearTimeout(t); if (watch) watch.disconnect(); };
  }, []);
  const draft = closed.draft;
  const draftText = draft && card ? describe(card, { values: draft.values, comment: draft.comment }) : '';
  return h('div', null,
    h('div', { className: 'closed-line', style: { marginBottom: collapsed ? 0 : 10 } },
      h('span', { className: 'tag' }, CLOSED_LABEL[closed.kind] || 'Closed'),
      h('span', { className: 'o' }, closed.outcome),
      h('button', { className: 'btn', onClick: () => setCollapsed((c) => !c) }, collapsed ? 'Show card' : 'Hide card'),
      h('button', { className: 'btn', onClick: onNext }, 'Next card')),
    draft && closed.kind === 'dismissed' && h('div', { className: 'dismiss-draft' },
      h('div', { className: 'dismiss-draft-head' }, `Your unsent draft, at ${time(draft.at)}`),
      h('div', { className: 'dismiss-draft-body' }, draftText && draftText !== 'Empty answer' ? draftText : 'Nothing typed yet.')),
    closed.kind !== 'dismissed' && card && onSendLate && h(LateDraft, { card, kind: closed.kind, onSend: onSendLate, onDiscard: onDiscardLate }),
    h('div', { className: 'collapse', style: { maxHeight: collapsed ? 0 : (height ?? 4000), opacity: collapsed ? 0 : 1 } },
      h('div', { ref, className: 'collapse-body' }, children)));
}

// The drafts this device keeps for each card: the form at each version, as `draft:<id>:<version>`, and an HTML card's
// comment, as `draft:<id>:comment`. A view of a draft redraws when the person types or a draft goes.
const draftWatchers = new Set();
const draftsChanged = () => { for (const f of draftWatchers) f(); };
function useDrafts() {
  const [, redraw] = React.useState(0);
  React.useEffect(() => { const f = () => redraw((n) => n + 1); draftWatchers.add(f); return () => { draftWatchers.delete(f); }; }, []);
}
/** The newest form draft of the card that `draftKey` names, from a version before that key's. */
function earlierDraft(draftKey) {
  // A view that keeps no draft, or keeps it under another name, has no earlier version to read.
  const m = /^draft:(.+):(\d+)$/.exec(draftKey || '');
  if (!m) return null;
  const id = m[1];
  const version = Number(m[2]);
  const versions = draftKeys(id).map((k) => Number(k.slice(`draft:${id}:`.length))).filter((v) => Number.isInteger(v) && v < version);
  return versions.length ? store.get(`draft:${id}:${Math.max(...versions)}`) : null;
}

const draftKeys = (id) => {
  try { return Object.keys(localStorage).filter((k) => k.startsWith(`draft:${id}:`)); } catch { return []; }
};

/** What the person typed on a card and has not sent: the values and the comment, read from the newest form draft this
 * device keeps for the card, and the HTML card's comment draft when the form has none. */
export function unsentDraft(card) {
  const versions = draftKeys(card.id).map((k) => Number(k.slice(`draft:${card.id}:`.length))).filter((v) => Number.isInteger(v) && v <= card.version);
  const form = versions.length ? store.get(`draft:${card.id}:${Math.max(...versions)}`) : null;
  const { values, comment } = form ? formValues(form) : { values: {}, comment: '' };
  const answer = { values: answerValues(card, values), comment: comment || String(store.get(`draft:${card.id}:comment`) || '').trim() };
  const text = describe(card, answer);
  return text && text !== 'Empty answer' ? { ...answer, text } : null;
}

/// The comment the person typed in a card's answer box and has not sent: what a hand-over sends with the card, so what
// goes is what they see. The box on screen decides which draft to read. A card that brings its own HTML draws that page's
// comment box, whose draft survives every revision, and the version draft from an earlier drawn body is a box nobody sees.
export function unsentComment(card) {
  if (card.html !== undefined) return String(store.get(`draft:${card.id}:comment`) || '').trim();
  const versions = draftKeys(card.id).map((k) => Number(k.slice(`draft:${card.id}:`.length))).filter((v) => Number.isInteger(v) && v <= card.version);
  const form = versions.length ? store.get(`draft:${card.id}:${Math.max(...versions)}`) : null;
  const { comment } = form ? formValues(form) : { comment: '' };
  return String(comment || '').trim();
}

/** Forget every draft this device keeps for a card, once it is sent or discarded. */
export function forgetDrafts(id) {
  for (const k of draftKeys(id)) store.del(k);
  draftsChanged();
}

/** Forget only the comment a hand-over carried, in the box it came from, which is the one `unsentComment` read. A card
 * revised between a drawn body and its own HTML keeps drafts for both boxes, and the one not on screen keeps its words. The
 * version draft also keeps the fields the person picked: only the comment went with the card. */
export function forgetComment(card) {
  if (card.html !== undefined) {
    store.del(`draft:${card.id}:comment`);
  } else {
    const versions = draftKeys(card.id).map((k) => Number(k.slice(`draft:${card.id}:`.length))).filter((v) => Number.isInteger(v) && v <= card.version);
    if (versions.length) {
      const key = `draft:${card.id}:${Math.max(...versions)}`;
      const form = store.get(key);
      if (form && typeof form === 'object') store.set(key, blankComments(form));
    }
  }
  draftsChanged();
}

/** A form state with every comment field emptied, and everything the person picked left as it was. */
function blankComments(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(blankComments);
  return Object.fromEntries(Object.entries(node).map(([k, v]) => {
    if (k === 'comment' && v && typeof v === 'object' && 'value' in v) return [k, { ...v, value: '' }];
    return [k, blankComments(v)];
  }));
}

const LATE_HEAD = {
  expired: 'This card expired before you sent it.',
  returned: 'Triage sent this card back before you sent it.',
};

/** The answer the person typed on a card its agent took back. Nothing typed goes silently: it stays here until the person
 * sends it to the agent anyway, as a late answer, or discards it. */
function LateDraft({ card, kind, onSend, onDiscard }) {
  useDrafts();
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState(null);
  const draft = unsentDraft(card);
  if (!draft) return null;
  const send = async () => {
    setBusy(true);
    setError(null);
    const why = await onSend(draft).catch((e) => String(e.message || e));
    setBusy(false);
    if (why) setError(why);
  };
  return h('div', { className: 'dismiss-draft late-draft' },
    h('div', { className: 'dismiss-draft-head' }, 'Your unsent answer'),
    h('div', { className: 'late-draft-why' }, `${LATE_HEAD[kind] || 'The agent took this card back before you sent it.'} You can still send it: the agent gets it marked as a late answer, with its own outcome quoted.`),
    h('div', { className: 'dismiss-draft-body' }, draft.text),
    error && h('div', { className: 'note warn', role: 'alert' }, `Not sent: ${error}`),
    h('div', { className: 'late-draft-actions' },
      h('button', { className: 'btn primary', disabled: busy, onClick: send }, busy ? 'Sending…' : 'Send to the agent anyway'),
      h('button', { className: 'btn', disabled: busy, onClick: onDiscard }, 'Discard')));
}

// The icon button that dismisses the card on screen, for the rows the page draws itself: an HTML card's footer and a
// guidance proposal.
export function DismissButton({ onClick }) {
  return h('button', { type: 'button', className: 'icon-btn dismiss', 'data-tip': DISMISS, 'aria-label': DISMISS, onClick },
    h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS.dismissed.map((d) => h('path', { key: d, d }))));
}

// SecretInput(name, publicKey): a secret field, which the secret widget places. The typed value stays in this tab's
// memory, out of the form state and so out of every saved draft, until Send answer seals it with the agent's public key.
// The inbox then stores only ciphertext.
const SecretScope = React.createContext('');
// Why a value sealed on the card on screen would open in no session, as `sealedNowhere` says, or null when the session
// that asked still receives the answer. Its secret fields say why in place of their input, and the inbox refuses one a
// stale tab sends anyway.
const SealedNowhere = React.createContext(null);
const typedSecrets = new Map(); // card id -> Map(field name -> {publicKey, value})
const sealFailures = new Map(); // card id -> Map(field name -> why it could not be sealed)
const secretWatchers = new Set();
const secretsChanged = () => { for (const f of secretWatchers) f(); };
function SecretInput({ props }) {
  const card = React.useContext(SecretScope);
  const nowhere = React.useContext(SealedNowhere);
  const name = String(props.name ?? '');
  const publicKey = String(props.publicKey ?? '');
  const [value, setValue] = React.useState(() => typedSecrets.get(card)?.get(name)?.value ?? '');
  const [, redraw] = React.useState(0);
  React.useEffect(() => { const f = () => redraw((n) => n + 1); secretWatchers.add(f); return () => { secretWatchers.delete(f); }; }, []);
  const failure = sealFailures.get(card)?.get(name);
  // A revision of the card brings a new key: a value typed before it seals with the new one.
  React.useEffect(() => { const typed = typedSecrets.get(card)?.get(name); if (typed) typed.publicKey = publicKey; }, [card, name, publicKey]);
  // A value typed before the card became one with no session to receive it goes nowhere, so the field forgets it and
  // Send answer seals nothing for it.
  React.useEffect(() => { if (nowhere) rememberTyped(card, name, undefined); }, [nowhere, card, name]);
  if (nowhere) return h('div', { className: 'note' }, nowhere);
  if (!window.isSecureContext || !crypto.subtle) {
    return h('div', { className: 'note warn' }, 'This page is not a secure context, so the browser withholds crypto.subtle and nothing here could seal a secret. Open the inbox at a localhost address on the machine that runs it, or over HTTPS.');
  }
  const change = (next) => { setValue(next); rememberTyped(card, name, next && { publicKey, value: next }); };
  return h('span', { className: 'secret' },
    h('span', { className: 'secret-field' },
      h('svg', { className: 'key-icon', viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }, ICONS.key.map((d) => h('path', { key: d, d }))),
      h('input', { type: 'password', name, 'aria-label': name, autoComplete: 'off', spellCheck: false, value, onChange: (e) => change(e.target.value) })),
    failure && h('div', { className: 'note warn', role: 'alert' }, `${name} could not be sealed, so nothing was sent: ${failure}. Ask the agent to post the card again.`),
    h('span', { className: 'hint' }, 'Your browser encrypts the value for this session only. The inbox stores the ciphertext, and the commands of that session get the value as a variable the model never sees.'));
}

// SecretAccess(name, publicKey, candidates): a request for access to one secret, which the secret_access widget places.
// The person grants one candidate for as long as the ceiling they pick, declines, or types a value instead. The choice
// stays in this tab's memory with the typed secrets, and Send answer turns it into the field's value. An untouched
// field sends nothing, which the inbox reads as declined.
function SecretAccess({ props }) {
  const card = React.useContext(SecretScope);
  const nowhere = React.useContext(SealedNowhere);
  const name = String(props.name ?? '');
  const publicKey = String(props.publicKey ?? '');
  const candidates = React.useMemo(() => accessCandidates(String(props.candidates ?? '')), [props.candidates]);
  const [, redraw] = React.useState(0);
  React.useEffect(() => { const f = () => redraw((n) => n + 1); secretWatchers.add(f); return () => { secretWatchers.delete(f); }; }, []);
  const entry = typedSecrets.get(card)?.get(name);
  const choice = entry?.access ?? {};
  // A revision of the card brings a new key and may change the candidates: the choice follows them.
  React.useEffect(() => { if (entry) { entry.publicKey = publicKey; entry.candidates = candidates; } }, [entry, publicKey, candidates]);
  const failure = sealFailures.get(card)?.get(name);
  const canSeal = !!(window.isSecureContext && crypto.subtle);
  // A choice or a value from before the card became one with no session to receive it goes nowhere either, so the field
  // forgets it.
  React.useEffect(() => { if (nowhere) rememberTyped(card, name, undefined); }, [nowhere, card, name]);
  const change = (next) => {
    if (sealFailures.get(card)?.delete(name)) secretsChanged();
    const fields = typedSecrets.get(card) ?? new Map();
    fields.set(name, { publicKey, candidates, access: { ceiling: DEFAULT_CEILING, ...choice, ...next } });
    typedSecrets.set(card, fields);
    secretsChanged();
  };
  const group = `access:${card}:${name}`;
  const option = (value, text, detail, disabled = false) => h('label', { key: value, className: `access-option${disabled ? ' unavailable' : ''}${choice.pick === value ? ' picked' : ''}` },
    h('input', { type: 'radio', name: group, value, checked: choice.pick === value, disabled, onChange: () => change({ pick: value }) }),
    h('span', { className: 'access-text' }, h('span', { className: 'access-label' }, text), detail && h('span', { className: 'access-detail' }, detail)));
  // No session would receive a value, so no value goes anywhere: the field keeps the one answer that sends none, and says
  // why the rest are gone. The inbox answers the same sentence to a value a stale tab sends anyway.
  if (nowhere) return h('fieldset', { className: 'secret secret-access' },
    h('legend', null, `Who may read ${name}`),
    h('div', { className: 'note' }, nowhere),
    option('decline', `Decline: the agent gets no access to ${name}`));
  // A pick that a revision made unavailable keeps its radio checked but disabled, shows no ceiling, and sends nothing.
  const picked = candidates.find((c) => c.ready && candidateKey(c) === choice.pick);
  const until = Date.now() + (choice.ceiling ?? DEFAULT_CEILING);
  return h('fieldset', { className: 'secret secret-access' },
    h('legend', null, `Who may read ${name}`),
    candidates.length === 0 && h('div', { className: 'note' }, `No source on the inbox's computers holds ${name}. Type its value, or decline.`),
    candidateGroups(candidates).map((g) => h('div', { key: g.instance, role: 'group', 'aria-label': `${name} on ${g.instance}`, className: 'access-group' },
      h('div', { className: 'access-instance' }, `On ${g.instance}`),
      g.candidates.map((c) => option(candidateKey(c), c.label, c.ready ? candidateDetail(c) : `${candidateDetail(c)} · unavailable: ${c.reason || `its source is ${c.status}`}`, !c.ready)))),
    h('div', { role: 'group', 'aria-label': `Other answers for ${name}`, className: 'access-group' },
      option('decline', `Decline: the agent gets no access to ${name}`),
      option('type', `Type a value for ${name} instead`, canSeal ? '' : 'This page is not a secure context, so the browser withholds crypto.subtle and no value could be sealed here.', !canSeal)),
    picked && h('div', { className: 'access-grant' },
      h('label', { className: 'access-ceiling' }, `${name} access ends at most after `,
        h('select', { value: String(choice.ceiling ?? DEFAULT_CEILING), onChange: (e) => change({ ceiling: Number(e.target.value) }) },
          CEILINGS.map((c) => h('option', { key: c.ms, value: String(c.ms) }, c.label)))),
      h('span', { className: 'hint' }, `That is ${clock(until)} if you send now. Use never moves the end later.`)),
    choice.pick === 'type' && canSeal && h('span', { className: 'secret-field' },
      h('svg', { className: 'key-icon', viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }, ICONS.key.map((d) => h('path', { key: d, d }))),
      h('input', { type: 'password', name, 'aria-label': `Value of ${name}`, autoComplete: 'off', spellCheck: false, value: choice.value ?? '', onChange: (e) => change({ value: e.target.value }) })),
    choice.pick === 'type' && h('span', { className: 'hint' }, 'Your browser encrypts the value for this session only. The inbox stores the ciphertext.'),
    failure && h('div', { className: 'note warn', role: 'alert' }, `${name} could not be sealed, so nothing was sent: ${failure}. Ask the agent to post the card again.`));
}

/** Keep what the person typed in a card's sealed field until Send answer seals it, or forget it when `entry` is empty.
 * A change clears the field's last sealing failure. */
function rememberTyped(card, name, entry) {
  if (sealFailures.get(card)?.delete(name)) secretsChanged();
  const fields = typedSecrets.get(card) ?? new Map();
  if (entry) fields.set(name, entry);
  else fields.delete(name);
  typedSecrets.set(card, fields);
}

/** How each machine the broker serves takes a privileged action, "password" or "approval", as the inbox last said. */
const machineSudo = new Map();

/** Remember how machines take a privileged action without asking the inbox, as a story does for its stand-in inbox. */
export function rememberMachines(machines) {
  for (const m of machines) machineSudo.set(m.name, m.sudo === 'approval' ? 'approval' : 'password');
}

/** Ask the inbox how its machines take a privileged action, and remember the answer. It throws with the reason when
 * the inbox doesn't say. */
async function readMachineSudo() {
  const res = await fetch(`${BASE}v1/privileged/key`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !Array.isArray(body.machines)) throw new Error(body.error || `the inbox answered ${res.status}`);
  for (const m of body.machines) if (typeof m?.name === 'string') machineSudo.set(m.name, m.sudo === 'approval' ? 'approval' : 'password');
}

// PrivilegedAction(name, command, machine, changes): a command that needs the person's password or approval, which the
// privileged_action widget places. The page shows the command exactly as the card holds it, and Send answer seals the
// password, with that command, to the inbox's broker: never to the agent, which holds no key that opens it. A machine
// whose sudo needs no password for the command shows an approval box instead, and the page seals the command alone.
// Until the inbox says which of the two a machine takes, the field asks for neither, so no password goes to a machine
// that takes an approval. The broker runs that one command, on that one machine, and refuses when it differs from the
// card's.
function PrivilegedAction({ props }) {
  const card = React.useContext(SecretScope);
  const name = String(props.name ?? '');
  const command = String(props.command ?? '');
  const machine = String(props.machine ?? '');
  const changes = String(props.changes ?? '');
  const [value, setValue] = React.useState(() => typedSecrets.get(card)?.get(name)?.value ?? '');
  const [readError, setReadError] = React.useState('');
  const [, redraw] = React.useState(0);
  React.useEffect(() => { const f = () => redraw((n) => n + 1); secretWatchers.add(f); return () => { secretWatchers.delete(f); }; }, []);
  React.useEffect(() => {
    let live = true;
    readMachineSudo().then(() => { if (live) { setReadError(''); redraw((n) => n + 1); } }, (e) => { if (live) setReadError(String(e.message || e)); });
    return () => { live = false; };
  }, [machine]);
  const mode = machineSudo.get(machine);
  const approval = mode === 'approval';
  // A revision of the card may change the command: a password typed before it seals with the command shown now.
  React.useEffect(() => { const typed = typedSecrets.get(card)?.get(name); if (typed) typed.privileged = { ...typed.privileged, command, machine }; }, [card, name, command, machine]);
  const failure = sealFailures.get(card)?.get(name);
  const canSeal = !!(window.isSecureContext && crypto.subtle);
  const change = (next) => { setValue(next); rememberTyped(card, name, next && { privileged: { command, machine, ...(approval ? { approve: true } : {}) }, value: next }); };
  const control = !canSeal
    ? h('div', { className: 'note warn' }, `This page is not a secure context, so the browser withholds crypto.subtle and ${approval ? 'an approval' : 'a password'} could not be sealed here. Open the inbox at a localhost address on the machine that runs it, or over HTTPS.`)
    : mode === undefined
      ? h('div', { className: readError ? 'note warn' : 'hint', role: readError ? 'alert' : 'status' }, readError
        ? `The inbox didn't say whether ${machine} takes a password or an approval, so this field asks for neither: ${readError}. Reload the page to try again.`
        : `Reading whether ${machine} takes a password or an approval…`)
      : approval
        ? h('label', { className: 'privileged-approve' },
          h('input', { type: 'checkbox', name, checked: value === 'approve', onChange: (e) => change(e.target.checked ? 'approve' : '') }),
          ` Run this command on ${machine}`)
        : h('span', { className: 'secret-field' },
          h('svg', { className: 'key-icon', viewBox: '0 0 24 24', 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' }, ICONS.key.map((d) => h('path', { key: d, d }))),
          h('input', { type: 'password', name, 'aria-label': `Password to run ${name} on ${machine}`, autoComplete: 'off', spellCheck: false, value, onChange: (e) => change(e.target.value) }));
  const hint = approval
    ? `${machine} runs this command through sudo without a password, so it needs your approval only. Send answer runs it once there, and the agent gets only what it prints. Leave the box clear to send your answer without running it.`
    : `Send answer runs this command once on ${machine}, with your password on its input. Your browser seals the password for the inbox, never for the agent, and the agent gets only what the command prints. Leave the password empty to send your answer without running it.`;
  return h('fieldset', { className: 'secret privileged' },
    h('legend', null, `Run on ${machine}`),
    h('pre', { className: 'privileged-command', 'aria-label': `The command ${name} runs` }, h('code', null, command)),
    h('div', { className: 'privileged-changes' }, h('strong', null, 'What it changes: '), changes),
    control,
    failure && h('div', { className: 'note warn', role: 'alert' }, `Not sent: ${failure}`),
    mode !== undefined && h('span', { className: 'hint' }, hint));
}

// OneTimeCode(name, key, purpose, publicKey): a request for one code from a key the person enrolled, which the otp widget
// places. The person approves or declines, and never reads a code: the inbox mints a ticket on approval, and the agent's
// session redeems it for a code sealed to its own key. The choice stays in this tab's memory with the typed secrets, and
// an untouched field sends nothing, which mints nothing.
const OtpScope = React.createContext({ holder: '', asker: '', host: '', version: 0 });
function OneTimeCode({ props }) {
  const card = React.useContext(SecretScope);
  const { holder, asker, host, version } = React.useContext(OtpScope);
  const name = String(props.name ?? '');
  const key = String(props.key ?? '');
  const purpose = String(props.purpose ?? '');
  const [, redraw] = React.useState(0);
  React.useEffect(() => { const f = () => redraw((n) => n + 1); secretWatchers.add(f); return () => { secretWatchers.delete(f); }; }, []);
  // A choice holds for the card version it was made on, as sealSecrets sends it: a revision clears the field, so the
  // person sees what Send answer sends and never approves text they did not read.
  const current = (entry) => !!entry && entry.version === version && entry.key === key && entry.purpose === purpose;
  React.useEffect(() => {
    const entry = typedSecrets.get(card)?.get(name);
    if (entry?.otp && !current(entry)) { typedSecrets.get(card).delete(name); secretsChanged(); }
  }, [card, name, key, purpose, version]);
  const entry = typedSecrets.get(card)?.get(name);
  const pick = current(entry) ? entry.otp : undefined;
  const choose = (value) => {
    const fields = typedSecrets.get(card) ?? new Map();
    fields.set(name, { otp: value, key, purpose, version });
    typedSecrets.set(card, fields);
    secretsChanged();
  };
  const group = `otp:${card}:${name}`;
  const option = (value, text, detail) => h('label', { key: value, className: `access-option${pick === value ? ' picked' : ''}` },
    h('input', { type: 'radio', name: group, value, checked: pick === value, onChange: () => choose(value) }),
    h('span', { className: 'access-text' }, h('span', { className: 'access-label' }, text), h('span', { className: 'access-detail' }, detail)));
  return h('fieldset', { className: 'secret secret-access otp' },
    h('legend', null, `One-time code from the key ${key}`),
    h('dl', { className: 'otp-facts' },
      h('dt', null, 'For'), h('dd', { className: 'otp-purpose' }, purpose),
      h('dt', null, 'Asked by'), h('dd', null, host ? `${asker} on ${host}` : asker),
      h('dt', null, 'Key kept by'), h('dd', null, holder || 'this inbox')),
    h('div', { role: 'group', 'aria-label': `Approve or decline the code from ${key}`, className: 'access-group' },
      option('approve', `Approve one code from ${key}`, 'The agent gets a ticket that gives it one fresh code within 10 minutes. You never see the code.'),
      option('decline', 'Decline', 'The agent gets no ticket and no code.')),
    h('span', { className: 'hint' }, 'Approving is what releases the code: the inbox mints it from the opening secret when the session redeems the ticket, so a publish always passes through you. The code goes to the asking session only, sealed to its key, and the inbox records when it issued a code, never which one.'));
}

// OtpEnroll(name, key, allow, purpose): the enrolment of a one-time code key, which the otp_enroll widget places. The
// key is read here, in the page, and Send answer checks it against the code the person's authenticator shows and seals
// it to this browser's device key, so the key never crosses to the inbox and the agent's answer names it alone. The
// typed key stays in this tab's memory, out of the form state and so out of every saved draft. The enrolment runs in
// sealSecrets, with the answer, so one press either enrols the key and answers, or answers nothing and says why.
const typedEnrols = new Map(); // card id -> Map(field name -> {key, allow, purpose, text, code, version})
// How this inbox keeps its keys, read once for every enrol field on the page: `device` seals here, and `file` keeps
// each key in a file only its user reads, which a page cannot write.
let keyStoreRead = null;
function keyStore() {
  keyStoreRead ??= fetch(`${BASE}v1/otp/keys`).then(async (res) => {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `the inbox answered ${res.status}`);
    return { mode: String(body.mode ?? ''), holder: String(body.holder ?? '') };
  }).catch((e) => { keyStoreRead = null; throw e; });
  return keyStoreRead;
}
/** Keep the enrolment typed on a card until Send answer enrols it, or forget it when `entry` is empty. */
function rememberEnrol(card, name, entry) {
  if (sealFailures.get(card)?.delete(name)) secretsChanged();
  const fields = typedEnrols.get(card) ?? new Map();
  if (entry) fields.set(name, entry);
  else fields.delete(name);
  typedEnrols.set(card, fields);
}
const sessionsOf = (text) => String(text ?? '').split(/[\s,]+/).filter(Boolean);
function OtpEnroll({ props }) {
  const card = React.useContext(SecretScope);
  const closed = React.useContext(SealedClosed);
  const { version } = React.useContext(OtpScope);
  const name = String(props.name ?? '');
  const label = String(props.key ?? '');
  const purpose = String(props.purpose ?? '');
  const held = () => typedEnrols.get(card)?.get(name);
  const [text, setText] = React.useState(() => held()?.text ?? '');
  const [code, setCode] = React.useState(() => held()?.code ?? '');
  const [allow, setAllow] = React.useState(() => (held()?.allow ?? sessionsOf(props.allow)).join(' '));
  const [store, setStore] = React.useState(null);
  const [holds, setHolds] = React.useState(null);
  const [error, setError] = React.useState('');
  const [, redraw] = React.useState(0);
  React.useEffect(() => { const f = () => redraw((n) => n + 1); secretWatchers.add(f); return () => { secretWatchers.delete(f); }; }, []);
  React.useEffect(() => {
    let live = true;
    keyStore().then((s) => { if (live) setStore(s); }, (e) => { if (live) setError(String(e.message || e)); });
    kek().then((k) => { if (live) setHolds(k ?? null); }, () => {});
    return () => { live = false; };
  }, []);
  // A revision of the card may change the label or the purpose, which the person read before typing the key: the field
  // starts again rather than enrol words they did not read.
  React.useEffect(() => {
    const entry = held();
    if (entry && (entry.key !== label || entry.purpose !== purpose)) { setText(''); setCode(''); rememberEnrol(card, name, undefined); }
  }, [card, name, label, purpose]);
  const failure = sealFailures.get(card)?.get(name);
  const remember = (next) => {
    const sessions = sessionsOf(next.allow);
    const entry = { key: label, purpose, allow: sessions, text: next.text, code: next.code, version };
    rememberEnrol(card, name, entry.text || entry.code ? entry : undefined);
  };
  if (closed) return h('div', { className: 'note' }, CLOSED_SECRET);
  if (!window.isSecureContext || !crypto.subtle) return h('div', { className: 'note warn' }, 'This page is not a secure context, so the browser withholds crypto.subtle and a one-time code key could not be sealed here. Open the inbox at a localhost address on the machine that runs it, or over HTTPS.');
  if (error) return h('div', { className: 'note warn', role: 'alert' }, `The inbox didn't say how it keeps its one-time code keys, so this field asks for nothing: ${error}. Reload the page to try again.`);
  if (!store) return h('div', { className: 'hint', role: 'status' }, 'Reading how this inbox keeps its keys…');
  // A key an inbox of your own keeps sits in a file only that inbox's user writes, so a page enrols none: the card
  // says so rather than asking for a key it cannot store.
  if (store.mode !== 'sealed') {
    return h('fieldset', { className: 'secret otp-enrol' },
      h('legend', null, `Enrol the key ${label}`),
      h('div', { className: 'note' }, `${store.holder[0]?.toUpperCase()}${store.holder.slice(1)}. This page cannot write that file, so enroll the key from the command line: `, h('code', null, `your-attention otp enroll ${label}`)));
  }
  // The key is sealed under the opening secret this browser must hold to seal another one.
  if (!holds) {
    return h('fieldset', { className: 'secret otp-enrol' },
      h('legend', null, `Enrol the key ${label}`),
      h('div', { className: 'note' }, 'This browser holds no opening secret yet. Paste the one `your-attention otp kek` prints into the one-time codes panel, then enroll here.'));
  }
  return h('fieldset', { className: 'secret otp-enrol' },
    h('legend', null, `Enrol the key ${label}`),
    h('dl', { className: 'otp-facts' },
      h('dt', null, 'For'), h('dd', { className: 'otp-purpose' }, purpose),
      h('dt', null, 'Key kept by'), h('dd', null, store.holder)),
    h('div', { className: 'pin-row' },
      h('label', null, 'Sessions that may ask ', h('input', { value: allow, onChange: (e) => { setAllow(e.target.value); remember({ text, code, allow: e.target.value }); }, placeholder: 'release-session', autoComplete: 'off', 'aria-label': `Sessions that may ask for a code from ${label}` }))),
    h('label', null, 'The key, hidden ', h('textarea', { value: text, onChange: (e) => { setText(e.target.value); remember({ text: e.target.value, code, allow }); }, rows: 2, spellCheck: false, autoComplete: 'off', 'aria-label': `The key ${label} to enrol`, style: { width: '100%' } })),
    h('label', null, 'The code your authenticator shows now ', h('input', { value: code, onChange: (e) => { setCode(e.target.value); remember({ text, code: e.target.value, allow }); }, inputMode: 'numeric', autoComplete: 'one-time-code', 'aria-label': `The code your authenticator shows for ${label}`, style: { width: '8em' } })),
    failure && h('div', { className: 'note warn', role: 'alert' }, `Nothing was enrolled, and nothing was sent: ${failure}.`),
    h('span', { className: 'hint' }, 'Send answer checks that code against the key and seals the key with the opening secret this browser keeps. The inbox then holds the key encrypted and cannot open it, and approving a code card releases exactly one code. Anything that reads this browser\'s storage, or a file copy of the secret on a paired machine, reads the secret too. The agent hears which key went, and never sees the key.'));
}

/** The Revoke button of each granted field on an answered card, until its ceiling passes. The inbox records the
 * revocation, and the agent stream tells the session, which ends the grant before its next command. */
export function GrantRevoke({ card, answer }) {
  const [, redraw] = React.useState(0);
  const [errors, setErrors] = React.useState({});
  const [busy, setBusy] = React.useState({});
  const grants = revocableGrants(answer, Date.now());
  // The button goes when the first ceiling passes.
  const next = Math.min(...grants.map((g) => g.value.until));
  React.useEffect(() => {
    if (!Number.isFinite(next)) return undefined;
    const t = setTimeout(() => redraw((n) => n + 1), Math.min(2 ** 31 - 1, Math.max(0, next - Date.now()) + 50));
    return () => clearTimeout(t);
  }, [next]);
  if (!grants.length) return null;
  const revoke = async (field) => {
    setBusy((b) => ({ ...b, [field]: true }));
    setErrors((e) => ({ ...e, [field]: null }));
    let why = null;
    try {
      const res = await api(`${BASE}v1/cards/${card.id}/revoke`, { field });
      if (!res.ok) why = (await res.json().catch(() => ({}))).error || `the inbox answered ${res.status}`;
    } catch (e) { why = String(e.message || e); }
    setBusy((b) => ({ ...b, [field]: false }));
    setErrors((e) => ({ ...e, [field]: why }));
  };
  return h('div', { className: 'grants' }, grants.map(({ field, value }) => h('div', { key: field, className: 'grant-row' },
    h('span', null, `${field}: granted ${value.grant} from ${value.source} on ${value.instance} until ${clock(value.until)}${value.case ? `, case ${value.case}` : ''}`),
    h('button', { type: 'button', className: 'btn', disabled: !!busy[field], onClick: () => revoke(field) }, `Revoke ${field}`),
    errors[field] && h('div', { className: 'note warn', role: 'alert' }, `${field} is not revoked: ${errors[field]}`))));
}

/** When a secret's deadline falls, as the person reads it: the hour alone on the day it ends, the day and the hour
 * of this machine's zone after that. The hover of the row gives the whole moment. */
const deadline = (t) => {
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
};

/** What one held secret says after its name: when it arrived, the card it came from, its deadline, and the source that
 * released it. `cards` holds the state's summaries, so a record from another card of the agent names that card's title,
 * and one whose card the state leaves out falls back to the card's id. */
function holdingFacts(record, cards, now) {
  const origin = (cards || []).find((c) => c.id === record.card);
  const source = record.source ? `, from ${record.source.name} on ${record.source.instance}` : '';
  return `received ${cardAge(now - record.receivedAt)}, from "${origin ? origin.title : record.card}", until ${deadline(record.expiresAt)}${source}`;
}

/** The secrets one agent holds, at the end of the card the person is reading. `secrets` is the card reply's list, which
 * holds the live records alone. A card that waits for an answer draws a checkbox per row, checked while the person
 * keeps the secret: unchecking one marks it to be revoked with that answer, and `onMark(id, on)` keeps the marks. A card
 * already answered passes `onForget` instead, which draws the same list read-only with a Forget button per row; that call
 * ends the record there and then and answers with a reason or null. A card whose agent holds nothing draws nothing. */
export function SecretHoldings({ secrets, cards, marks = [], onMark, onForget }) {
  const [busy, setBusy] = React.useState({});
  const [errors, setErrors] = React.useState({});
  if (!Array.isArray(secrets) || !secrets.length) return null;
  const now = Date.now();
  const forget = async (id) => {
    setBusy((b) => ({ ...b, [id]: true }));
    setErrors((e) => ({ ...e, [id]: null }));
    let why = null;
    try { why = await onForget(id); } catch (e) { why = String(e.message || e); }
    setBusy((b) => ({ ...b, [id]: false }));
    setErrors((e) => ({ ...e, [id]: why || null }));
  };
  return h('fieldset', { className: 'secret-holdings' },
    h('legend', null, 'Secrets this agent holds'),
    secrets.map((s) => (onForget
      ? h('div', { key: s.id, className: 'holding-row' },
        h('span', { className: 'holding-text' },
          h('span', { className: 'holding-name' }, s.name),
          h('span', { className: 'holding-facts', title: new Date(s.expiresAt).toLocaleString() }, holdingFacts(s, cards, now))),
        h('button', { type: 'button', className: 'btn', disabled: !!busy[s.id], onClick: () => forget(s.id) }, `Forget ${s.name}`))
      : h('label', { key: s.id, className: 'holding-row' },
        h('input', { type: 'checkbox', checked: !marks.includes(s.id), 'aria-label': `Keep ${s.name}: uncheck to take it back with your answer`, onChange: (e) => onMark(s.id, e.target.checked) }),
        h('span', { className: 'holding-text' },
          h('span', { className: 'holding-name' }, s.name),
          h('span', { className: 'holding-facts', title: new Date(s.expiresAt).toLocaleString() }, holdingFacts(s, cards, now)))))),
    !onForget && h('p', { className: 'holding-why' }, 'An unchecked secret is taken back when you send your answer, not before. A checked one stays with this agent until its deadline.'),
    Object.entries(errors).filter(([, why]) => why).map(([id, why]) => h('div', { key: id, className: 'note warn', role: 'alert' }, `Not forgotten: ${why}`)));
}

/** The secrets typed on a card, each sealed with the public key its field shows, by field name. `names` lists the
 * card's secret fields now: a value typed in a field that a revision dropped or renamed is forgotten, never sent. It
 * throws when a value cannot be sealed, and that field says why. */
export async function sealSecrets(card, names, version) {
  const typed = typedSecrets.get(card) ?? new Map();
  for (const name of [...typed.keys()]) if (!names.includes(name)) typed.delete(name);
  // An enrolment counts for the card version it was typed on, as a one-time code choice does: a revision may change the
  // label or the purpose, and the field clears itself, so nothing enrols words the person did not read.
  const enrols = new Map();
  for (const [name, f] of [...(typedEnrols.get(card) ?? new Map())]) {
    if (version !== undefined && f.version !== version) { typedEnrols.get(card).delete(name); continue; }
    if (!String(f.text ?? '').trim()) { typedEnrols.get(card).delete(name); continue; }
    enrols.set(name, f);
  }
  // A one-time code choice counts for the card version it was made on. A revision may change the key or the purpose even
  // where the page could not draw the field to clear it, so a choice from another version is dropped, never sent.
  for (const [name, f] of [...typed]) if (f.otp && version !== undefined && f.version !== version) typed.delete(name);
  if (!typed.size && !enrols.size) return {};
  const failed = new Map();
  const out = {};
  // A grant or a decline needs no sealing. The ceiling counts from the moment Send answer is pressed.
  const now = Date.now();
  const toSeal = new Map();
  const privileged = new Map();
  for (const [name, f] of typed) {
    // A one-time code is a decision, not a value: the inbox mints the ticket, and nothing here is sealed.
    if (f.otp) { out[name] = f.otp; continue; }
    if (f.privileged) { privileged.set(name, JSON.stringify(f.privileged.approve ? { command: f.privileged.command, machine: f.privileged.machine, password: '', approve: true } : { command: f.privileged.command, machine: f.privileged.machine, password: f.value })); continue; }
    if (!f.access) { toSeal.set(name, f.value); continue; }
    if (f.access.pick === 'type') { if (f.access.value) toSeal.set(name, f.access.value); continue; }
    const v = accessValue(f.access, f.candidates, now);
    if (v) out[name] = v;
  }
  let seal;
  if (toSeal.size || privileged.size) {
    try { ({ seal } = await import(`${BASE}sealed.js`)); } catch (e) { for (const name of [...toSeal.keys(), ...privileged.keys()]) failed.set(name, String(e.message || e)); }
  }
  if (seal) {
    for (const [name, value] of toSeal) {
      try { out[name] = await seal(JSON.parse(typed.get(name).publicKey), value); } catch (e) { failed.set(name, String(e.message || e)); }
    }
    // A password seals to the broker's key, which the inbox answers to the owner alone, and never to a key on the card.
    if (privileged.size) {
      let key;
      try { key = await brokerKey(); } catch (e) { for (const name of privileged.keys()) failed.set(name, String(e.message || e)); }
      if (key) {
        for (const [name, value] of privileged) {
          try { out[name] = await seal(key, value); } catch (e) { failed.set(name, String(e.message || e)); }
        }
      }
    }
  }
  // An enrolment is a page action, not a sealed value: the page checks the code against the key, seals the key to this
  // browser's device key, and the answer names the key it enrolled. The key never reaches the inbox or the answer.
  for (const [name, f] of enrols) {
    try { out[name] = (await enrollCodeKey(BASE, f.key, f.text, f.code, f.allow)).label; }
    catch (e) { failed.set(name, String(e.message || e)); }
  }
  sealFailures.set(card, failed);
  secretsChanged();
  if (failed.size) throw new Error(`could not seal or enrol ${[...failed.keys()].join(', ')}`);
  return out;
}

/** Show on each privileged action field of a card why the inbox ran nothing, such as a command that differs from the
 * card's. The typed password stays in the field, so the person can send again. */
export function refusePrivileged(card, names, why) {
  const failed = sealFailures.get(card) ?? new Map();
  for (const name of names) if (typedSecrets.get(card)?.has(name)) failed.set(name, why);
  sealFailures.set(card, failed);
  secretsChanged();
}

/** Whether the person filled a field on this card that is sealed to the asking session, or that acts for it. Only a field
 * the card still asks for counts, since a revision may drop one, and a secret_access field once it would send
 * something. An enrolment counts for the card version it was typed on, as sealSecrets sends it. */
export const holdsSealedField = (card) => {
  const names = secretFieldsOf(card);
  const sends = ([name, f]) => names.includes(name) && (!f.access || (f.access.pick === 'type' ? !!f.access.value : accessValue(f.access, f.candidates, Date.now()) !== undefined));
  return [...(typedSecrets.get(card.id) ?? [])].some(sends) || [...(typedEnrols.get(card.id)?.values() ?? [])].some((f) => f.version === card.version && !!String(f.text ?? '').trim());
};

/** The broker's public key, read fresh for each answer: the inbox makes a new one when it restarts. */
async function brokerKey() {
  const res = await fetch(`${BASE}v1/privileged/key`);
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.publicKey) throw new Error(body.error || `the inbox answered ${res.status} for its broker key`);
  return body.publicKey;
}

/** Drop what was typed in a card's secret fields, once the answer went or the card was dismissed. */
export function forgetSecrets(card) {
  typedSecrets.delete(card);
  typedEnrols.delete(card);
  sealFailures.delete(card);
  secretsChanged();
}

/** A pin control, dimmed while the value it names is not pinned and bright once it is. The tooltip names that value, so the
 * person reads what a click pins or unpins. */
function PinButton({ on, tip, onClick }) {
  return h('button', { type: 'button', className: `tag-pin${on ? ' on' : ''}`, 'data-tip': tip, 'aria-label': tip, 'aria-pressed': on, onClick: (e) => { e.stopPropagation(); onClick(); } },
    h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS.pin.map((d) => h('path', { key: d, d }))));
}

/** The pin right after a tag value's label: dimmed while the value is not pinned, bright once it is. */
export function TagPin({ tag: [key, value], on, onToggle }) {
  const tip = on ? `Unpin ${key}: ${value}` : `Pin ${key}: ${value} to the top`;
  return h(PinButton, { on, tip, onClick: () => onToggle([key, value]) });
}

/** The pin on the agent that posted the card, or on a pinned agent's heading: dimmed while that agent is not pinned,
 * bright once it is. */
export function AgentPin({ agent, name, on, onToggle }) {
  const tip = on ? `Unpin ${name}` : `Pin ${name}`;
  return h(PinButton, { on, tip, onClick: () => onToggle({ agent }) });
}

/** The up and down arrows a pinned group's heading shows while it is hovered or focused: a click moves the pin one
 * place, and its group and cards travel with it. The first pin has no way up and the last none down, so that arrow
 * stays out of the heading and out of the tab order rather than sitting there dead. */
export function PinMove({ title, up, down, onMove }) {
  const arrow = (dir, on) => h('button', { key: dir, type: 'button', className: `pin-move-btn pm-${dir}${on ? '' : ' pin-move-off'}`,
    title: `Move ${title} ${dir}`, 'aria-label': `Move ${title} ${dir}`, onClick: (e) => { e.stopPropagation(); onMove(dir === 'up' ? -1 : 1); } },
    h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS[dir === 'up' ? 'arrow-up' : 'arrow-down'].map((d) => h('path', { key: d, d }))));
  return h('span', { className: 'pin-move' }, arrow('up', up), arrow('down', down));
}

/** Send one agent a card, as the Agents section and the agent chip of a card both do. The inbox keeps it until a
 * session of that agent takes it, so an agent that is offline gets it when it connects (DP19, DP24). */
async function sendAgentCard(agent, text, images = []) {
  const res = await api(`${BASE}v1/send`, { agent, text, ...(images.length ? { images } : {}) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `the inbox answered ${res.status}`);
  return body;
}

/** What the person reads after a send: whether a connection took the card now, or the card waits for the session. */
function sentNotice(name, sent) {
  return sent.deliveredAt
    ? `Sent to ${name}: the card is on its stream now.`
    : `Waiting for ${name}: it is offline, so the card arrives when its session connects.`;
}

/** A message to one agent, opened from that agent's chip on a card. The heading names the agent, so a person who scrolled
 * cannot send to another one. Escape and Cancel close it without sending, a modal dialog keeps Tab inside it and gives
 * focus back to the chip, and a send the inbox refuses stays open with what the person wrote. */
export function AgentMessageDialog({ agent, name, onClose, onSent }) {
  const ref = React.useRef(null);
  const field = React.useRef(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  // The draft of this composer belongs to the agent, so a dialog closed by Escape and opened again still holds what the
  // person pasted and typed. The typed part lives in the page's store, and the images live until the card goes.
  const draftId = `send:${agent}`;
  const draftKey = `send-draft:${agent}`;
  const [text, setText] = React.useState(() => store.get(draftKey) || '');
  const [, redraw] = React.useReducer((n) => n + 1, 0);
  React.useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
    field.current?.focus();
    drawStrips(draftId);
    return onPastedChange(redraw);
  }, []);
  const type = (value) => {
    setText(value);
    if (value.trim()) store.set(draftKey, value); else store.del(draftKey);
  };
  const draft = text.trim();
  const pasted = pastedImages.list(draftId);
  // A modal dialog keeps Tab inside it in most browsers, but Chromium hands the last Tab to the page behind the backdrop.
  // The form holds the only two controls of the dialog, so cycling them here keeps focus where the person is looking.
  const cycle = (e) => {
    if (e.key !== 'Tab') return;
    const controls = [...ref.current.querySelectorAll('button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href]')];
    if (!controls.length) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  async function send(e) {
    e.preventDefault();
    if ((!draft && !pasted.length) || busy) return;
    setBusy(true);
    setError('');
    try {
      const sent = await sendAgentCard(agent, draft, pastedImages.payload(draftId).map(({ src, name: file }) => ({ src, name: file })));
      pastedImages.clear(draftId);
      store.del(draftKey);
      // Closing hands focus back to the chip before the note lands under it.
      ref.current?.close();
      onSent(sentNotice(name, sent));
    } catch (err) {
      // The draft stays: a field that empties on a refused send loses what the person wrote, and a send that goes
      // nowhere must say so where the person is looking.
      setError(`The card did not go: ${String((err && err.message) || err)}`);
      setBusy(false);
    }
  }
  return h(BarDialog, { dialogRef: ref, className: 'dialog-frame send-dialog', titleId: 'send-title', title: `Send a card to ${name}`, onClose, data: { 'data-agent': agent } },
    h('p', { className: 'muted' }, `Your message goes to ${name}, and arrives as a card on that agent's stream.`),
    h('form', { className: 'agent-compose', onSubmit: send, onKeyDown: cycle },
      h('textarea', { ref: field, rows: 9, 'aria-label': 'Message', value: text, placeholder: `Message to ${name}`,
        onChange: (e) => type(e.target.value),
        // Command+Enter or Control+Enter sends, as it does on a card.
        onKeyDown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(e); } }),
      h('p', { className: 'compose-hint muted' }, 'Paste an image with \u2318V, or drop one here. It goes as an attachment, not as text.'),
      h('div', { 'data-pasted-strip': 'message', 'data-draft': draftId, className: 'pasted-strip' }),
      error && h('p', { className: 'note warn', role: 'alert' }, error),
      h('div', { className: 'agent-compose-actions' },
        h('button', { type: 'submit', className: 'btn primary', disabled: busy || (!draft && !pasted.length) }, busy ? 'Sending\u2026' : 'Send'),
        h('button', { type: 'button', className: 'btn', onClick: () => { ref.current?.close(); onClose(); } }, 'Cancel'))));
}

/** One icon of the card's action group: its name is its tooltip and its label, as the focus toggle's is. */
function ActionIcon({ name, icon, onClick, className = '', popup = false }) {
  return h('button', { type: 'button', className: `icon-btn ${className}`, 'aria-label': name, 'data-tip': name, ...(popup ? { 'aria-haspopup': 'dialog' } : {}), onClick },
    h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS[icon].map((d) => h('path', { key: d, d }))));
}

/** The name of the file Download HTML saves: the title in lowercase, its words joined by dashes, at most 60 characters,
 * then `.html`. A title with no letter or digit has no words, so the file takes the card's id. */
export function htmlFileName(card) {
  const slug = String(card.title || '').toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join('-').slice(0, 60).replace(/-+$/, '');
  return `${slug || `card-${card.id}`}.html`;
}

/** Saves the card's HTML as a file built here, with no request. The file starts with the frame's policy, so the browser
 * blocks the card's network requests when the file opens from the disk, and holds none of the frame's helpers. */
function downloadHtml(card) {
  const url = URL.createObjectURL(new Blob([FRAME_POLICY + card.html], { type: 'text/html' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: htmlFileName(card) });
  document.body.append(a);
  a.click();
  a.remove();
  // Safari and Firefox can cancel a download whose URL is revoked before they start reading it, so the URL stays for a minute.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** A folder on the quiet line. A long one shortens its middle and keeps its last two parts, which name the checkout. The
 * whole path is its tooltip, and a tap shows it whole, since a phone has no hover. */
function FolderPath({ path }) {
  const [whole, setWhole] = React.useState(false);
  const [head, tail] = splitPath(path);
  return h('button', { type: 'button', className: `cwd${whole ? ' whole' : ''}`, title: path, 'aria-expanded': whole, onClick: () => setWhole(!whole) },
    head && h('span', { className: 'cwd-head' }, head), h('span', { className: 'cwd-tail' }, tail));
}

/**
 * The open card's header, in three rows. The first holds the card's state, `lead`, then its age and one group of icons:
 * Download HTML, on a card with `html`, Open session, when `onOpenSession` is given, and `focusToggle` last. The second row
 * says who sent the card: the Agent chip, the `from` the agent wrote, and one quiet line with the harness, the machine,
 * the folder and the place in herdr. The third holds the card's own tags, and a card with none has no third row.
 */
export function CardHeader({ card, state, lead, status, focusToggle, onOpenSession, tags }) {
  const agent = card.proposedBy || card.agent;
  // The card's own origin names its agent too, so a cleared card, which the state no longer lists, keeps that name.
  // `agentName` skips a card that moved, whose origin names the agent that posted it.
  const chip = agentName(agent, state.cards.some((c) => c.id === card.id) ? state.cards : [card, ...state.cards], state.presence);
  const who = cardOrigin(card, state.presence, chip);
  // Each part is an item of its own that wraps whole, and its separator dot leads it, so the dot of an item that starts a
  // line falls outside the line's box and never shows.
  const quiet = [
    ...who.where.map((part) => h('span', { key: `where-${part}`, className: 'item' }, part)),
    who.cwd && h('span', { key: 'cwd', className: 'item item-cwd' }, h(FolderPath, { path: who.cwd })),
    who.herdr && h('span', { key: 'herdr', className: 'item herdr-place' }, `herdr: ${who.herdr}`),
  ].filter(Boolean);
  // The card's own tags, without the agent, which leads the second row.
  const ownTags = Object.values(tags.tags || {}).some((v) => String(v).trim()) && h(CardTags, { ...tags, agent: undefined });
  return h(React.Fragment, null,
    h('div', { className: 'card-head' },
      // The priority leads the first row and the icons close it. The status, the presence pill and the age sit between
      // them, and on a phone they take the next line, so what the person reads first is how urgent the card is.
      h('div', { className: 'head-row meta' },
        h('div', { className: 'head-lead' }, lead),
        h('div', { className: 'head-state' }, status, h(CardAge, { card })),
        h('div', { className: 'card-actions', role: 'group', 'aria-label': 'Card actions' },
            card.html && h(ActionIcon, { name: 'Download HTML', icon: 'download', className: 'download-html', onClick: () => downloadHtml(card) }),
            onOpenSession && h(ActionIcon, { name: 'Open session', icon: 'terminal', className: 'open-session', onClick: onOpenSession }),
          focusToggle)),
      h('div', { className: 'head-row head-who' },
        h('div', { className: 'who-line' },
          h(AgentMessageChip, { agent, name: chip, pinned: tags.agentPinned, onTogglePin: tags.onToggle }),
          who.from && h('span', { className: 'from' }, `From ${who.from}`)),
        quiet.length > 0 && h('div', { className: 'origin' }, h('div', { className: 'origin-items' }, quiet))),
      ownTags && h('div', { className: 'head-row head-tags' }, ownTags)));
}

/** The agents either action can name, as the Agents section lists them: a connection now first, then the ones seen, or
 * heard from on a card, most recently. Each row names the harness and the machine the session reported, so the person
 * picks a session rather than an id.
 *
 * **Forward** sends a copy with the note the person writes, and the card stays with its own agent. **Hand over** moves the
 * card itself, and the agent that had it hears that it moved. `answer`, when the person filled something in, goes with
 * either one: to the card's own agent and the copy after a forward, and to the agent picked alone after a hand-over.
 * `stays` says the form holds a field only the asking session can use, so no answer goes. */
export function ForwardDialog({ card, state, onClose, onForwarded, mode = 'forward', note: typed = '', longer = false, whole = true, answer = null, stays = false }) {
  const ref = React.useRef(null);
  const noteRef = React.useRef(null);
  const [to, setTo] = React.useState('');
  const [query, setQuery] = React.useState('');
  // A hand-over starts from the comment the person typed in the answer box, so the note they send is what they wrote, and
  // one they empty sends nothing and leaves their comment in the box.
  const [note, setNote] = React.useState(typed);
  // The note starts from the first MAX_FORWARD_NOTE characters of a longer comment, so the line under the field speaks for
  // that text alone: any other note the person writes is their own words, whole.
  const shortened = longer && note === typed;
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const handOver = mode === 'hand-over';
  const holder = agentName(card.agent, state.cards, state.presence);
  React.useEffect(() => {
    if (ref.current && !ref.current.open) ref.current.showModal();
    // The dialog opens with the cursor in the note, so the person writes what they want to say without hunting for the
    // field. Tab leaves it for the search, so the picker keeps working from the keyboard.
    noteRef.current?.focus();
  }, []);
  // The agent that has the card is no destination, and neither is the inbox's own system agent. While the search is
  // empty the list is the agents a card reaches now, and a name typed finds one that is offline: a card sent there waits
  // for the session, as a card the person sent an offline agent does.
  const agents = agentList(state).filter((a) => a.id !== card.agent);
  const matches = visibleAgents(agents, query, to || null);
  const picked = agents.find((a) => a.id === to);
  async function send(e) {
    e.preventDefault();
    if (!picked || busy) return;
    setBusy(true);
    setError('');
    // Nothing but whitespace is no note: it goes as it always did, and the inbox stores no empty comment for it.
    const text = note.trim();
    try {
      const res = await api(`${BASE}v1/cards/${encodeURIComponent(card.id)}/${handOver ? 'hand-over' : 'forward'}`, { to: picked.id, ...(text ? { note: text } : {}), ...(answer ? { answer } : {}) });
      if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) || {}).error || `the inbox answered ${res.status}`);
      // A hand-over answers with the card as the inbox stored it, which the page reads to take the card out of the queue.
      const reply = handOver ? await res.json().catch(() => null) : null;
      ref.current?.close();
      // A hand-over says whether its note carried the typed comment, which is the only case that clears the answer box.
      // A hand-over says whether it sent the typed comment whole, which is the only case that clears the answer box: a
      // comment cut to fit the note keeps every word in the box, so nothing the person wrote disappears.
      onForwarded(picked.name, !!text, reply, !!text && whole && text === typed);
    } catch (err) {
      // A refusal says why in the dialog, and nothing changes: the card stays where it is.
      setError(`The card did not ${handOver ? 'move' : 'go'}: ${String((err && err.message) || err)}`);
      setBusy(false);
    }
  }
  return h(BarDialog, { dialogRef: ref, className: 'dialog-frame forward-dialog', titleId: 'forward-title', title: handOver ? 'Hand over this card' : 'Forward this card', onClose },
    h('p', { className: 'muted' }, outwardWords({ handOver, answer, stays, holder, picked: picked?.name, nowhere: card.deliver === 'none' })),
    h('label', { className: 'forward-note-label' }, 'Note for the receiving agent (optional)',
      h('textarea', {
        ref: noteRef, className: 'forward-note-field', rows: 3, maxLength: MAX_FORWARD_NOTE, value: note,
        placeholder: handOver ? 'What do you want to say with this card?' : 'What do you want to say with the copy?',
        onChange: (e) => setNote(e.target.value),
        // Command+Enter or Control+Enter sends, as it sends elsewhere on the page.
        onKeyDown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(e); },
      })),
    // The line is true exactly while the note on screen is the shortened text the dialog started with: it goes when the
    // person empties or edits the note, and comes back if they type the whole comment again.
    shortened && h('p', { className: 'note forward-shortened', role: 'status' }, `Only the first ${MAX_FORWARD_NOTE} characters go with the card. The rest stays in your answer box.`),
    agents.length > 0 && h('input', {
      type: 'search', className: 'forward-search', value: query, autoComplete: 'off', spellCheck: false,
      'aria-label': 'Search the agents', placeholder: 'Name, id, directory, pane',
      onChange: (e) => setQuery(e.target.value),
    }),
    !agents.length && h('p', { className: 'muted' }, 'No other agent has connected to this inbox or posted a card here.'),
    matches.length > 0 && h('ul', { className: 'forward-agents' }, agentGroups(matches).map((group) => h('li', { key: group.key, className: 'forward-workspace' },
      h('div', { className: 'forward-workspace-name' }, group.label),
      h('ul', { className: 'forward-agents-group' }, group.agents.map((a) => h('li', { key: a.id, className: a.online ? 'forward-agent' : 'forward-agent offline' },
        h('label', null,
          h('input', { type: 'radio', name: handOver ? 'hand-over-agent' : 'forward-agent', value: a.id, checked: to === a.id, onChange: () => setTo(a.id) }),
          h('span', { className: 'forward-name' }, a.name),
          h('span', { className: 'forward-facts' }, [harnessName(a.harness), a.host].filter(Boolean).join(' · ')),
          h('span', { className: `forward-state ${a.status}`, title: a.label }, a.online ? 'Connected now' : a.label)))))))),
    agents.length > 0 && !matches.length && h('p', { className: 'muted' }, query.trim()
      ? 'No agent matches this search.'
      : 'No agent is connected now. Type a name to find one that is offline.'),
    error && h('p', { className: 'note warn', role: 'alert' }, error),
    h('div', { className: 'qr-actions' },
      h('button', { type: 'button', className: 'btn primary', disabled: !picked || busy, onClick: send }, busy ? (handOver ? 'Handing over…' : 'Forwarding…') : (handOver ? 'Hand over' : 'Forward')),
      h('button', { type: 'button', className: 'btn', onClick: () => { ref.current?.close(); onClose(); } }, 'Cancel')));
}

/** The paper plane at the end of a pinned agent's name: a click opens the composer for that agent, so the person writes
 * to the session that just answered without finding one of its cards first. */
export function AgentSendIcon({ agent, name, onOpen }) {
  return h('button', {
    type: 'button', className: 'send-open', 'data-tip': `Send ${name} a card`, 'aria-label': `Send ${name} a card`,
    'aria-haspopup': 'dialog', onClick: () => onOpen({ agent, name }),
  }, h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS.delivered.map((d) => h('path', { key: d, d }))));
}

/** The agent chip of a card: the name reads as it always did, and a click opens a message dialog for that agent. The
 * line under the chips repeats what the section's row says about a send, so the person reads it on the card. */
export function AgentMessageChip({ agent, name, pinned, onTogglePin }) {
  const [open, setOpen] = React.useState(false);
  const [sent, setSent] = React.useState('');
  return h(React.Fragment, null,
    h('span', { className: 'tag agent' },
      h('button', { type: 'button', className: 'tag-label agent-message', title: `Send ${name} a card`, 'aria-haspopup': 'dialog',
        onClick: () => setOpen(true) }, `Agent: ${name}`),
      h(AgentPin, { agent, name, on: pinned, onToggle: onTogglePin })),
    open && h(AgentMessageDialog, { agent, name, onClose: () => setOpen(false), onSent: (notice) => { setSent(notice); setOpen(false); } }),
    sent && h('p', { className: 'note ok agent-sent', role: 'status' }, sent));
}

/** The card's tags as chips, `topic: billing`, each with its pin, then the agent that posted it, whose name opens the
 * message dialog, with a pin of its own. */
export function CardTags({ tags, isPinned, onToggle, maxChars = 64, agent, name, agentPinned }) {
  // A tag shows cut to the inbox's limit, the length it stores, so the tag a person reads here is the one the queue groups.
  // `slice` counts the units the inbox's own tag text counts.
  const cut = (text) => String(text).slice(0, maxChars);
  const entries = Object.entries(tags || {}).map(([k, v]) => [cut(k.trim()), cut(String(v).trim())]).filter(([, v]) => v);
  if (!entries.length && !agent) return null;
  return h('div', { className: 'tags' },
    entries.map((tag) => h('span', { key: tag[0], className: 'tag' },
      h('span', { className: 'tag-label' }, `${tag[0]}: ${tag[1]}`), h(TagPin, { tag, on: isPinned(tag), onToggle }))),
    agent && h(AgentMessageChip, { agent, name, pinned: agentPinned, onTogglePin: onToggle }));
}

// How long ago the agent sent the card, roughly. It moves on at each turn of the clock's minute.
export function CardAge({ card }) {
  // The tick only re-renders: each render reads the clock, so a card opened between ticks shows its own age.
  const [, setTick] = React.useState(0);
  React.useEffect(() => {
    let timer;
    const tick = () => { setTick((n) => n + 1); timer = setTimeout(tick, 60_000 - (Date.now() % 60_000)); };
    timer = setTimeout(tick, 60_000 - (Date.now() % 60_000));
    return () => clearTimeout(timer);
  }, []);
  const sent = `Sent ${new Date(card.createdAt).toLocaleString()}`;
  const tip = card.updatedAt > card.createdAt + 60_000 ? `${sent}, revised ${new Date(card.updatedAt).toLocaleString()}` : sent;
  return h('span', { className: 'age', title: tip }, cardAge(Date.now() - card.createdAt));
}

/** Ask the inbox to open a session in herdr, and answer the sentence that says why it did not, or ''. */
export async function openSession(path, body) {
  const res = await api(`${BASE}${path}`, body).catch(() => null);
  return !res ? 'The inbox did not answer.' : res.ok ? '' : ((await res.json().catch(() => ({}))).error || `Error ${res.status}`);
}

// A session link opens another agent's session in herdr through the inbox, which runs herdr on this computer, or asks
// the spawner of the card's machine. The link says whether it worked, since the session opens in the terminal and the
// page does not change. `onError` takes the sentence instead, for the card to show as text the person can copy.
export async function openSessionLink(href, el, card, onError) {
  const error = await openSession('v1/focus', { href, card });
  onError?.(error);
  if (!el) return;
  el.dataset.opened = error ? '' : 'Opened in herdr';
  el.dataset.failed = !error ? '' : onError ? 'Could not open' : `Could not open: ${error}`;
  el.title = error ? `Could not open: ${error}` : 'Opened in herdr';
}

/** Open a card's file in a new tab. A new tab sends no unlock header, so it opens the file at the address of a folder
 * ticket that this page asks for, where an HTML file's images and stylesheets load too. The tab opens at the click,
 * since a popup blocker stops one that opens after a fetch. */
export function openCardFile(card, path) {
  const tab = window.open('', '_blank');
  if (!tab) return;
  tab.opener = null;
  api(`${BASE}v1/cards/${encodeURIComponent(card)}/file-ticket`, { path })
    .then((r) => r.json().then((d) => {
      if (!r.ok) throw new Error(d.error || `the inbox answered ${r.status}`);
      tab.location.href = new URL(`${BASE}v1/files/${encodeURIComponent(d.ticket)}/${encodeURIComponent(d.name)}`, location.href).href;
    }))
    .catch((e) => { tab.document.title = 'File not opened'; tab.document.body.textContent = `The file did not open: ${e.message}`; });
}

const FILE_KINDS = [[/\.html?$/i, 'file-code'], [/\.(png|jpe?g|gif|webp|svg)$/i, 'file-image'], [/\.(pdf|txt|log|md|markdown|csv|json)$/i, 'file-text']];
const chipIcon = (name) => h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS[name].map((d) => h('path', { key: d, d })));

// A file a card names, as a chip: an icon for its type and its name. Hovering shows the whole path, a click opens the
// file in a new tab, and the Copy path button copies the path, for a terminal or an editor.
export function FileChip({ card, path }) {
  const [copied, setCopied] = React.useState('');
  React.useEffect(() => {
    if (!copied) return undefined;
    const t = setTimeout(() => setCopied(''), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  const name = path.split('/').filter(Boolean).pop() || path;
  const kind = (FILE_KINDS.find(([re]) => re.test(name)) || [null, 'file'])[1];
  return h('span', { className: 'file-chip' },
    h('a', { className: 'file-link', title: path, href: `${BASE}v1/cards/${encodeURIComponent(card)}/file?path=${encodeURIComponent(path)}`,
      onClick: (e) => { e.preventDefault(); openCardFile(card, path); } }, chipIcon(kind), h('span', { className: 'file-chip-name' }, name)),
    h('button', { type: 'button', className: 'file-copy', title: copied || 'Copy path', 'aria-label': copied || 'Copy path', 'data-copied': copied || undefined,
      onClick: () => { void copyText(path).then((ok) => setCopied(ok ? 'Copied' : 'Copy failed')); } }, chipIcon(copied === 'Copied' ? 'read' : 'copy')));
}

// Card text with [[card-id]] links. A link shows the linked card title, and its text on hover.
// Card text is Markdown, and [[card-id]] links to another card by its title.
// A ```mermaid block draws as a diagram, except on a system card, which quotes an agent's words as they are.
// With a card id in `files`, a file: link is a chip that opens the file in a new tab, which your own inbox serves for that card only.
// Without one, as on the hosted inbox or for a card from another machine, the link shows its path as code.
// A link to a card the state leaves out shows what `lookup(id)` finds: a cleared card's title, which opens that card, or
// the id as plain text.
// Each link to a card that ended carries a marker with how it ended, answered or taken back, from `outcomeOf(id)` for a
// card on show and from the lookup for one the state leaves out. Its hover names the outcome and when.
const OUTCOME_ICON = { answered: 'link-answered', 'taken-back': 'link-taken-back', dismissed: 'dismissed', expired: 'link-expired', returned: 'link-taken-back', cleared: 'cleared', forwarded: 'forward' };
const outcomeMarker = (o) => o && h('span', { className: 'link-outcome', 'data-outcome': o.key }, chipIcon(OUTCOME_ICON[o.key] || 'circle'), o.word);

export function LinkedText({ text, byId, open, diagrams = true, files, lookup = () => undefined, outcomeOf = () => undefined, headings = 2 }) {
  const hover = (...lines) => lines.filter(Boolean).join('\n\n').slice(0, 600);
  // A card the state leaves out: a cleared one keeps its muted look and adds its outcome; an unknown id shows as text.
  const leftOutHover = (other, o) => {
    const cleared = other.archivedAt ? [`Cleared on ${new Date(other.archivedAt).toLocaleDateString()}`, o && o.title].filter(Boolean).join('\n') : o && o.title;
    return hover(cleared, other.preview) || other.title;
  };
  const leftOut = (id, key) => {
    const other = lookup(id);
    if (!other) return h('span', { key, className: 'unknown-link', title: other === null ? 'The inbox does not store this card' : '' }, id);
    const o = linkOutcome(other.outcome);
    return h('a', { key, className: 'cleared-link', title: leftOutHover(other, o), onClick: () => open(id) }, other.title, outcomeMarker(o));
  };
  const cardLink = (id, key) => {
    const target = byId[id];
    if (!target) return leftOut(id, key);
    const o = linkOutcome(outcomeOf(id));
    // The state sends the start of each card's text as its preview.
    const preview = [target.title, target.preview ?? target.text].filter(Boolean).join('\n\n').slice(0, 400);
    return h('a', { key, className: 'card-link', title: hover(o && o.title, preview), onClick: () => open(target.id) }, target.title, outcomeMarker(o));
  };
  const diagram = diagrams ? (source, key) => h(Diagram, { key, source }) : undefined;
  const diff = diagrams ? (patch, key) => h(Diff, { key, patch }) : undefined;
  const fileLink = files ? (path, _label, key) => h(FileChip, { key, card: files, path }) : undefined;
  // A link to this inbox's own card address opens the card in place. A new tab would carry the cookie but not the
  // unlock, so a PIN-locked inbox would ask for the PIN there, and the person meant the card, not a tab.
  const link = (href, label, key) => {
    const id = ownCardId(href, location.href);
    if (!id) return undefined;
    const target = byId[id];
    // A card the state leaves out keeps its link and click, with the cleared look and the outcome from the lookup.
    const other = !target && lookup(id);
    const o = linkOutcome(target ? outcomeOf(id) : other && other.outcome);
    const preview = target && [target.title, target.preview ?? target.text].filter(Boolean).join('\n\n').slice(0, 400);
    const title = other ? leftOutHover(other, o) : hover(o && o.title, preview) || undefined;
    return h('a', { key, href, className: other && other.archivedAt ? 'cleared-link' : 'card-link', title, onClick: (e) => { e.preventDefault(); open(id); } }, label, outcomeMarker(o));
  };
  // A picture in prose draws only when its address is this inbox's own: a body must not make the page fetch something
  // the reader never chose, and an address from elsewhere stays text under the same rule a link follows.
  const cardFiles = React.useContext(CardFiles);
  const image = (src, alt, key) => {
    // A name that an attachment of this card carries draws that attachment through the widget's own element, which
    // marks it drawn so the gallery below does not show the same picture twice.
    const file = cardFiles?.files?.find((f) => f.name === src && isImage(f.type));
    if (file) return h(AttachedImage, { key, card: cardFiles.id, file, alt });
    // A bare name is no address at all, as BodyImage treats it: the text stands and the page fetches nothing.
    if (!/^(https?:|data:|blob:|\/\/|\/)/i.test(src)) return undefined;
    let url;
    try { url = new URL(src, location.href); } catch { return undefined; }
    if (url.origin !== location.origin) return undefined;
    return h('img', { key, src: url.href, alt });
  };
  return h('div', { className: 'card-text markdown' }, renderMarkdown(h, text, { cardLink, breaks: true, diagram, diff, fileLink, link, image, headingShift: headings }));
}

export const isImage = (t) => /^image\/(png|jpeg|gif|webp)$/.test(t);
// An agent's URL is used only when it is https: a javascript: link must never reach an href. A data: image comes from a
// story alone, since an attachment a card posts with one is stored as bytes, under an id.
export const fileUrl = (f) => (f.id ? `${BASE}v1/attachments/${encodeURIComponent(f.id)}` : /^(https:|data:image\/)/i.test(String(f.url || '')) ? f.url : 'about:blank');
export const sizeText = (n) => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

// One attached file, rendered by its type: Markdown, CSV and JSON in place, PDF in a frame, anything else behind its name.
// `folded` starts a PDF closed, behind a button that opens and closes it.
export function FileView({ file, folded = false }) {
  const [text, setText] = React.useState(null);
  const [open, setOpen] = React.useState(false);
  const textual = /^(text\/(markdown|plain|csv)|application\/json)$/.test(file.type);
  React.useEffect(() => {
    if (!textual) return;
    fetch(fileUrl(file)).then((r) => r.text()).then(setText, () => setText(''));
  }, [file.id, file.url]);
  // The name opens the file in a tab. The inbox shows a type the browser renders, sandboxed, and downloads the rest.
  const download = h('a', { className: 'file-name', href: fileUrl(file), target: '_blank', rel: 'noopener' }, file.name);
  let body = null;
  // Only the inbox's own copy of a PDF goes in a frame: the inbox serves it as application/pdf with nosniff,
  // so the browser can only show it as a PDF. A sandboxed frame cannot run the PDF viewer. A PDF elsewhere stays a link.
  const pdf = file.type === 'application/pdf' && !!file.id;
  const toggle = pdf && folded && h('button', { type: 'button', className: 'link file-toggle', 'aria-label': `${open ? 'Close the PDF' : 'Show the PDF here'}: ${file.name}`, onClick: (e) => { setOpen(!open); e.currentTarget.focus(); } }, open ? 'Close the PDF' : 'Show the PDF here');
  if (pdf) body = folded && !open ? null : h('iframe', { className: 'pdf', src: fileUrl(file), title: file.name });
  else if (textual && text != null) {
    if (file.type === 'text/markdown') body = h('div', { className: 'markdown' }, renderMarkdown(h, text));
    else if (file.type === 'text/csv') {
      const rows = text.trim().split(/\r?\n/).map((l) => l.split(','));
      body = h('table', { className: 'csv' }, h('tbody', null, rows.slice(0, 200).map((r, i) => h('tr', { key: i }, r.map((c, j) => h(i ? 'td' : 'th', { key: j }, c))))));
    } else if (file.type === 'application/json') {
      let pretty = text;
      try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch {}
      body = h('pre', null, h('code', null, highlightCode(h, pretty, 'json') ?? pretty));
    } else body = h('pre', null, text);
  }
  return h('div', { className: 'file' }, h('div', { className: 'file-head' }, download, h('span', { className: 'file-size' }, [file.type, sizeText(file.size)].filter(Boolean).join(' · ')), toggle), body);
}

// Beside an HTML card a PDF starts closed, because the card can't send an answer of its own while another frame shows.
export function Attachments({ files, card, foldPdfs = false }) {
  const drawn = useDrawnImages(card);
  // A picture an Image in the card's body draws shows there, and not a second time here.
  const images = files.filter((f) => isImage(f.type) && !drawn.has(fileKey(f)));
  const others = files.filter((f) => !isImage(f.type));
  return h('div', { className: 'attachments' },
    images.length > 0 && h('div', { className: 'gallery' }, images.map((f, i) => h(ImageFigure, { key: i, file: f }))),
    others.map((f, i) => h(FileView, { key: f.id || f.url || i, file: f, folded: foldPdfs })));
}

// A caption is the description an agent wrote, which is `alt`, whatever its shape. With no description, the caption is
// the file name alone, and only when that reads as prose, because a file name says nothing about the picture.
// The image's alt already reads to a screen reader, so the caption is hidden from it rather than read twice.
const captionOf = (f) => {
  const alt = String(f.alt || '').trim();
  if (alt) return alt;
  const name = String(f.name || '').trim();
  return name && !isFileName(name) ? name : '';
};
// A file name has no spaces, or it ends in an extension. Anything else is a sentence a person wrote about the picture.
const isFileName = (text) => !/\s/.test(text) || /\.\w{1,5}$/.test(text);

// One image of a card: its thumbnail, which opens it full screen as a diagram opens, its tooltip and alt, and the caption
// a person reads.
function ImageFigure({ file }) {
  const [open, setOpen] = React.useState(false);
  const button = React.useRef(null);
  const title = file.alt || file.name;
  const caption = captionOf(file);
  return h('figure', null,
    h('button', { ref: button, type: 'button', className: 'image-open', title, 'aria-label': `Open ${title} full screen`, onClick: (e) => { e.stopPropagation(); setOpen(true); } },
      h('img', { src: fileUrl(file), alt: title, loading: 'lazy' })),
    caption ? h('figcaption', { 'aria-hidden': 'true' }, caption) : null,
    open ? h(ZoomedImage, { src: fileUrl(file), alt: title, returnFocus: button, onClosed: () => setOpen(false) }) : null);
}

// A card that brings its own HTML runs in a frame with scripts but no access to the inbox.
// The frame answers by posting a message: yourAttention.answer(values, comment), from a click or key press in the card.
// The frame may not load or send anything over the network: the card shows only what it brings.
export const FRAME_POLICY = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:">`;
// Links open in a new tab: a page loaded inside the frame would run sandboxed, and most sites refuse to be framed.
export const FRAME_LINKS = '<base target="_blank">';
// The frame also reports its content height, so the page sizes it to fit and the card has one scroll: the page's.
// It measures the root element, not the scroll height, which is never less than the frame: a short card would grow on each report.
export const FRAME_BRIDGE = '<script>window.yourAttention={answer:function(v,c){parent.postMessage({yourAttention:"answer",values:v||{},comment:c||""},"*")}};'
  + '(function(){var last=0;function send(){var h=Math.ceil(document.documentElement.getBoundingClientRect().height);if(h!==last){last=h;parent.postMessage({yourAttention:"height",height:h},"*")}}'
  + 'new ResizeObserver(send).observe(document.documentElement);addEventListener("load",send)})();'
  // A session link opens in herdr through the page, not in a new tab.
  + 'addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[href]");if(!a||a.href.indexOf("https://herdr.invalid/v1/")!==0)return;'
  + 'e.preventDefault();parent.postMessage({yourAttention:"session",href:a.href},"*")},true);'
  // The page's Send answer asks the frame for its form: every named field, a radio's picked value, each checked box.
  + '(function(){function fields(){var v={};'
  + 'document.querySelectorAll("input[name],select[name],textarea[name]").forEach(function(el){var n=el.name,t=el.type;'
  + 'if(t==="radio"){if(el.checked)v[n]=el.value}else if(t==="checkbox"){if(el.checked)(v[n]=v[n]||[]).push(el.value)}'
  + 'else if(t==="button"||t==="submit"||t==="reset"||t==="hidden"){}else if(el.multiple){v[n]=[].map.call(el.selectedOptions,function(o){return o.value})}'
  + 'else if(el.value!=="")v[n]=el.value});return v}'
  // The page puts the frame away while the person is in some of its fields, so the frame reports its form when the page
  // asks at the load, and after each change, click and key, since the card's own script may set a field then. The page
  // gives the last report to the frame it shows next.
  + 'function said(){parent.postMessage({yourAttention:"form",values:fields()},"*")}'
  + '["input","change","click","keyup"].forEach(function(t){addEventListener(t,function(){setTimeout(said)})});'
  + 'function fill(v){document.querySelectorAll("input[name],select[name],textarea[name]").forEach(function(el){var n=el.name,t=el.type,x=v[n];'
  + 'if(t==="radio"){el.checked=x===el.value}else if(t==="checkbox"){el.checked=Array.isArray(x)&&x.indexOf(el.value)>=0}'
  + 'else if(t==="button"||t==="submit"||t==="reset"||t==="hidden"||t==="file"){}'
  + 'else if(el.multiple){[].forEach.call(el.options,function(o){o.selected=Array.isArray(x)&&x.indexOf(o.value)>=0})}else el.value=x===undefined?"":x})}'
  + 'addEventListener("message",function(e){if(e.source!==parent||!e.data)return;'
  + 'if(e.data.yourAttention==="fill"){if(e.data.values)fill(e.data.values);said()}'
  + 'if(e.data.yourAttention==="enter"){var a=[].filter.call(document.querySelectorAll("a[href],button,input,select,textarea,[tabindex]"),'
  + 'function(x){return !x.disabled&&x.tabIndex>=0&&x.getClientRects().length});if(a.length)a[e.data.last?a.length-1:0].focus()}'
  + 'if(e.data.yourAttention==="collect")parent.postMessage({yourAttention:"collected",id:e.data.id,values:fields()},"*")})})();<\/script>';
/**
 * The app's text styles for an HTML card, placed after the agent's own CSS: its font, weight, spacing, text size and
 * colors, with the dim color for body text and the bright one for headings and bold words, and the code font for code. The agent keeps its layout, but every card reads the same as the rest of the inbox.
 */
function frameTheme() {
  const root = getComputedStyle(document.documentElement);
  const token = (name) => root.getPropertyValue(name).trim();
  const size = getComputedStyle(document.body).fontSize;
  // A custom property that holds color-mix() reads back unresolved, so the frame gets the computed color.
  const probe = document.createElement('span');
  probe.style.color = 'var(--body-text)';
  document.body.append(probe);
  const bodyText = getComputedStyle(probe).color;
  probe.remove();
  const dark = isDark();
  return `<style>:root{color-scheme:${dark ? 'dark' : 'light'}}`
    + `html,body{background:${token('--panel')} !important;color:${bodyText} !important;font-family:${token('--font-text')} !important;`
    + `font-size:${size} !important;line-height:1.5 !important;font-weight:200 !important;letter-spacing:0 !important}`
    + 'body *{font-family:inherit !important;font-weight:inherit !important;letter-spacing:inherit !important}'
    + 'body *:not(h1):not(h2):not(h3):not(h4):not(h5):not(h6){font-size:inherit !important}'
    + `h1,h2,h3,h4,h5,h6,b,strong,th{color:${token('--ink')} !important}`
    + `code,code *,pre,pre *,kbd,samp{font-family:${token('--font-code')} !important;letter-spacing:normal !important;`
    + 'font-variant-ligatures:none !important;font-feature-settings:"liga" 0,"calt" 0 !important}'
    + `a[href^="https://herdr.invalid/v1/"]{color:${token('--accent')} !important;cursor:pointer}</style>`;
}
/**
 * A frame acts for the person only after a click, a tap or a key press inside the card. A gesture inside a frame
 * activates the page as well, so the page reads `navigator.userActivation`, and the card's frame must hold the focus.
 * The page's own gestures activate it too, for five seconds in Chromium, Firefox and WebKit, and a frame may take the
 * focus without a gesture. So a message that comes within that time of the page's own last gesture, or of its load,
 * waits until that activation has run out, and acts only when the page is still active then, which only a later gesture
 * inside a frame explains.
 */
const ACTIVATION_MS = 5000 + 20;
// A navigation may activate the page just after its load event, as Playwright's does by some 50 ms, so a load counts as a
// gesture a quarter of a second after it.
const LOAD_MS = 250;
let pageGestureAt = -Infinity;
if (typeof window !== 'undefined') {
  const gesture = (later = 0) => { pageGestureAt = Math.max(pageGestureAt, performance.now() + later); };
  gesture(LOAD_MS);
  // The page counts the events that grant it a user activation, as Chromium measures them: a keydown of any key but Escape
  // and the modifiers, a mousedown of any button, a pointerdown of a mouse, and a pointerup of a touch or a pen. An event
  // that grants none would only make the card's own answer wait: a keyup, a click, a mouse's pointerup, a wheel, a touch's
  // pointerdown, and a touchend, which a swipe that scrolls sends after its pointercancel with no activation. A tap sends
  // its pointerup, which this counts.
  // A key that the measurement did not try counts, since a key that activates and is not counted would let the page's
  // activation pass for the card's. A script's own event is not the person's, so only a trusted event counts.
  const inert = new Set(['Escape', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);
  const activates = {
    keydown: (e) => !inert.has(e.key),
    mousedown: () => true,
    pointerdown: (e) => e.pointerType === 'mouse',
    pointerup: (e) => e.pointerType !== 'mouse',
  };
  for (const [type, counts] of Object.entries(activates)) {
    window.addEventListener(type, (e) => { if (e.isTrusted && counts(e)) gesture(); }, { capture: true, passive: true });
  }
  // The page's own load only. The browser leaves the window out of the path of an image's or a frame's load event, and the
  // test of the target says so here as well.
  for (const type of ['load', 'pageshow']) {
    window.addEventListener(type, (e) => { if (e.target === document || e.target === window) gesture(LOAD_MS); }, { capture: true, passive: true });
  }
}
/**
 * A card's own buttons answer only while no other frame, such as an open PDF, is on the page. A frame without a size does
 * not count.
 */
const FRAMES = ':is(iframe, frame, embed, object):not(.html-card)';
const shownFrames = new Set();
/**
 * When a frame last left the page, an HTML card's own included, or lost its size. Messages of a card wait for
 * `ACTIVATION_MS` after it.
 */
let frameLeftAt = -Infinity;
const watchers = new Set();
const hasSize = (el) => el.isConnected && el.offsetWidth > 0 && el.offsetHeight > 0;
/** The frames in an element, and in each open shadow root there, which `onRoot` gets. */
function framesIn(node, onRoot) {
  const found = [];
  for (const el of [node, ...node.querySelectorAll('*')]) {
    if (el instanceof Element && el.matches(FRAMES)) found.push(el);
    if (el.shadowRoot) { onRoot?.(el.shadowRoot); found.push(...framesIn(el.shadowRoot, onRoot)); }
  }
  return found;
}
/** Watches a shadow root for frames, once this runs in a browser. */
let watchRoot;
function lookAtFrames() {
  for (const el of framesIn(document, watchRoot)) if (hasSize(el)) shownFrames.add(el);
  for (const el of shownFrames) if (!hasSize(el)) { shownFrames.delete(el); frameLeftAt = performance.now(); }
  for (const tell of watchers) tell();
}
if (typeof window !== 'undefined' && typeof MutationObserver !== 'undefined') {
  const sizes = new ResizeObserver(lookAtFrames);
  const what = { childList: true, subtree: true };
  // Runs right after the change.
  const changes = new MutationObserver((all) => {
    const inside = (lists, onRoot) => lists.flatMap((nodes) => [...nodes]).filter((n) => n instanceof Element).flatMap((n) => framesIn(n, onRoot));
    const removed = inside(all.map((m) => m.removedNodes));
    const added = inside(all.map((m) => m.addedNodes), watchRoot);
    for (const el of removed) if (!el.isConnected) sizes.unobserve(el);
    for (const el of added) if (el.isConnected) sizes.observe(el);
    if (added.length || removed.length) lookAtFrames();
  });
  watchRoot = (root) => changes.observe(root, what);
  watchRoot(document);
  for (const el of framesIn(document, watchRoot)) sizes.observe(el);
}
/** What other frame the page shows now: `pdf`, `frame` for any other, or '' for none. */
const otherFrame = () => ([...shownFrames].some((el) => el.matches('iframe.pdf')) ? 'pdf' : shownFrames.size ? 'frame' : '');
const useOtherFrame = () => React.useSyncExternalStore(
  React.useCallback((tell) => { watchers.add(tell); return () => watchers.delete(tell); }, []),
  otherFrame,
);
/**
 * Why the page drops a message of this frame, or null when the message follows a gesture inside it: `not-active` when the
 * page holds no user activation, `no-focus` when the card's frame does not hold the focus, `page-activation` when the
 * page's own gesture may explain the activation, `other-frame` when another frame is on the page, or when the wait after
 * one ends in a refusal, and `taken-focus` when the card's script took the focus. While another frame is on the page, a
 * message is dropped at once. One that comes within `ACTIVATION_MS` of a gesture of the page, or of the moment a frame
 * left, waits once, for what remains of that time, and calls `onWait`. At the end of that wait it goes only if no such
 * gesture came meanwhile, no other frame came or went and the page is still active, so a wait never starts again. A
 * refusal at the end of a wait reads `refused-after-wait`, then its cause.
 */
export function frameGesture(frame, cardId, onWait) {
  if (!navigator.userActivation?.isActive) return Promise.resolve('not-active');
  if (document.activeElement !== frame) return Promise.resolve('no-focus');
  const taken = focusTaken(cardId);
  if (taken.held) return Promise.resolve('taken-focus');
  lookAtFrames();
  if (shownFrames.size) return Promise.resolve('other-frame');
  const page = pageGestureAt;
  const other = frameLeftAt;
  const why = () => (taken.at > Math.max(page, other) ? 'taken-focus' : other > page ? 'other-frame' : 'page-activation');
  const wait = Math.max(page, other, taken.at) + ACTIVATION_MS - performance.now();
  if (wait <= 0) return Promise.resolve(null);
  onWait?.();
  // A wait that ends in a refusal says so first, so the console tells a refused click from one the page never waited on.
  return new Promise((resolve) => setTimeout(() => {
    lookAtFrames();
    if (pageGestureAt > page) return resolve('refused-after-wait, page-activation');
    if (shownFrames.size || frameLeftAt > other) return resolve('refused-after-wait, other-frame');
    if (!navigator.userActivation?.isActive) return resolve(`refused-after-wait, ${why()}`);
    if (!frame.isConnected || focusTaken(cardId).held || focusTaken(cardId).at > taken.at) return resolve('refused-after-wait, taken-focus');
    resolve(null);
  }, wait));
}
/** The tallest frame the page makes, so a card cannot grow the page without bound. The frame's height also takes its 2px of border. */
const MAX_FRAME_HEIGHT = 20000;
/** Turn showing HTML cards on or off for the whole inbox. */
const setAllowHtml = (on) => fetch(BASE + 'v1/settings', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: J({ allowHtml: on }) });

// Sentences the inbox types into a herdr pane as the person's message. Each one is off until the person turns it on,
// and Send answer sends the ones that are on. The person may edit the sentence first, and then reads the agent's own under
// it. A sentence already sent for this version stays on, shows what was typed, and takes no change.
export function Approvals({ card, answer, picks, edits, onToggle, onEdit }) {
  const results = answer && answer.version === card.version ? answer.approvalResults || [] : [];
  return h('div', { className: 'approvals' }, card.approvals.map((a, i) => {
    const r = results[i];
    const locked = !!(r && (r.sentAt || r.sendingAt));
    const text = locked ? r.text ?? a.text : approvalEdit(card, i, edits);
    const empty = !text.trim();
    const on = locked || (!!picks[i] && !empty);
    const result = approvalResult(a, r);
    return h('div', { key: i, className: 'approval' },
      a.label && h('div', { className: 'approval-label' }, a.label),
      h('div', { className: 'approval-row' },
        locked ? codeBlock(h, text, 'text')
          : h('textarea', { key: 'text', className: 'approval-text', 'aria-label': `Sentence to type into pane ${a.pane}`, value: text, onChange: (e) => onEdit(i, a.pane, e.target.value) }),
        h('div', { className: 'approval-actions' },
          h('button', { type: 'button', className: `btn approval-toggle${on ? ' on' : ''}`, 'aria-pressed': on ? 'true' : 'false', disabled: locked || empty, onClick: () => onToggle(i, !on) }, on ? 'Approved' : 'Approve'),
          h('a', { className: 'session-link', href: `https://herdr.invalid/v1/pane/${a.pane}`, title: 'Open this pane in herdr' }, 'Open pane'))),
      empty && h('div', { className: 'approval-empty' }, 'An empty approval types nothing.'),
      !locked && text.length >= APPROVAL_CHARS * 0.9 && h('div', { className: `approval-count${text.length > APPROVAL_CHARS ? ' over' : ''}` }, `${text.length.toLocaleString('en')} of ${APPROVAL_CHARS.toLocaleString('en')} characters`),
      text !== a.text && h('div', { className: 'approval-asked' }, h('div', null, 'The agent asked for:'), codeBlock(h, a.text, 'asked')),
      h('div', { className: 'approval-place' }, approvalPlace(a)),
      result && h('div', { className: `approval-result${r.error ? ' failed' : ''}` }, result));
  }));
}

// A card with the agent's own HTML. It shows only when the owner allows HTML cards, or asks to see this one.
export function HtmlCard({ card, allowed, onAnswer, onSkip, onDismiss, onForward, onHandOver, onOpenError, answerStays, beforeComment = null, onBegin, remarks = {} }) {
  const ref = React.useRef(null);
  // The end of this card counts like the end of another frame. The page's window takes the focus that the card had.
  React.useLayoutEffect(() => () => {
    frameLeftAt = performance.now();
    if (ref.current && document.activeElement === ref.current && document.hasFocus()) queueMicrotask(() => window.focus());
  }, [card.id]);
  // Each copy of the card's HTML reports its selection with a nonce of its own, so a message the last copy sent is ignored.
  const nonce = React.useMemo(newNonce, [card.html]);
  // The comment draft belongs to the card, not its version, so a revision keeps what the person typed.
  const draftKey = `draft:${card.id}:comment`;
  const [comment, setComment] = React.useState(() => store.get(draftKey) || '');
  const commentRef = React.useRef(comment);
  commentRef.current = comment;
  const pending = React.useRef(new Map());
  const [once, setOnce] = React.useState(null);
  const [always, setAlways] = React.useState(allowed);
  const [height, setHeight] = React.useState(null);
  // The frame waits for its font, so the card never shows in another one first.
  const [font, setFont] = React.useState(frameFont);
  React.useEffect(() => { let live = true; if (!font) loadFrameFont().then((f) => live && setFont(f)); return () => { live = false; }; }, []);
  const fontStyle = React.useMemo(() => font && frameFontStyle(font, card.html), [font, card.html]);
  const [checking, setChecking] = React.useState(0);
  // Whether the page refused the last message of the card, and `pdf` or `frame` when another frame was on the page then.
  const [refused, setRefused] = React.useState(false);
  const other = useOtherFrame();
  // A line about another frame goes when that frame does.
  React.useEffect(() => setRefused((r) => (typeof r === 'string' && r !== other ? false : r)), [other]);
  // How many times the page took the focus back from the card since the person last moved on. Each time draws its line anew,
  // so a screen reader says it again.
  const [moved, setMoved] = React.useState(0);
  const place = React.useRef(null);
  const { halted, often, onApprove, away, returning, showAgain } = useFrameFocus({ frameRef: ref, card, drawn: fontStyle !== null && (always || once === card.id), lastGesture: () => Math.max(pageGestureAt, frameLeftAt), otherFrame: other, activationMs: ACTIVATION_MS, placeRef: place, onReturn: () => setRefused(true), onMoved: (back) => setMoved((n) => (back ? n + 1 : 0)) });
  // The form as the card last reported it, for a frame the page put away and for the one that follows it.
  const form = React.useRef(null);
  const formAtLoad = React.useRef(undefined);
  const beginRef = React.useRef(onBegin);
  beginRef.current = onBegin;
  // Whether the frame on the page has loaded and holds that form, so it can answer for it.
  const ready = React.useRef(false);
  // A revision that leaves the HTML alone loads no new frame, so the form stays the one on screen.
  // A new page sets the baseline again, so a field it fills by itself never counts as the person's.
  React.useLayoutEffect(() => { form.current = null; ready.current = false; formAtLoad.current = undefined; }, [card.id, card.html]);
  React.useLayoutEffect(() => { if (halted || away) ready.current = false; }, [halted, away]);
  React.useEffect(() => setAlways(allowed), [allowed]);
  React.useEffect(() => {
    let live = true;
    // An answer or a session link acts for the person, so it needs a gesture inside the card. Each message the page drops
    // gets one line in the console.
    const gestured = (kind) => {
      let waited = false;
      return frameGesture(ref.current, card.id, () => { if (!waited && live) { waited = true; setChecking((n) => n + 1); } }).then((why) => {
        if (waited && live) setChecking((n) => n - 1);
        if (why && live) console.warn(`your-attention: ignored ${kind} from the frame of card ${card.id} (${why}): no user activation inside the card`);
        // The person may have clicked the card's own button, so the page says how to answer instead.
        if (live) setRefused(why ? otherFrame() || true : false);
        return !why && live;
      });
    };
    const listen = (e) => {
      if (!ref.current || e.source !== ref.current.contentWindow || !e.data) return;
      if (e.data.yourAttention === 'height') { const px = Number(e.data.height); if (px > 0) setHeight(Math.min(px, MAX_FRAME_HEIGHT)); return; }
      const values = typeof e.data.values === 'object' && e.data.values ? e.data.values : {};
      if (e.data.yourAttention === 'form') {
        // The frame reports its fields once when it loads. A later report that differs means the person began to answer
        // in the card's own page, which the page cannot see from outside the frame.
        const said = JSON.stringify(values);
        if (formAtLoad.current === undefined) formAtLoad.current = said;
        else if (said !== formAtLoad.current) beginRef.current?.();
        form.current = values;
        return;
      }
      if (e.data.yourAttention === 'session') {
        const href = e.data.href;
        if (typeof href === 'string' && SESSION_LINK.test(href)) gestured('a session link').then((ok) => { if (ok) openSessionLink(href, ref.current, card.id, onOpenError); });
        return;
      }
      // A reply to the page's own collect, which a click on Send answer, Forward, Hand over or Dismiss started.
      if (e.data.yourAttention === 'collected') { pending.current.get(e.data.id)?.(values); return; }
      if (e.data.yourAttention !== 'answer') return;
      const comment = String(e.data.comment || '').trim();
      gestured('an answer').then((ok) => {
        if (!ok) return;
        // An answer from the card's own button carries the comment from the page's box too. The comment stays this device's
        // draft until the inbox takes the answer.
        onAnswer(values, [comment, commentRef.current.trim()].filter(Boolean).join('\n'), { fromFrame: true })
          .then((done) => { if (done) store.del(draftKey); }, () => {});
      });
    };
    window.addEventListener('message', listen);
    // A held message of this version is dropped, so its waiting line goes with it.
    return () => { live = false; setChecking(0); setRefused(false); setMoved(0); window.removeEventListener('message', listen); };
  }, [card.id, card.version]);
  const allow = (on) => { setAlways(on); setAllowHtml(on); };
  // Send answer takes what the frame's form holds, or what it last held when the page put the frame away or stopped it, or
  // nothing when the frame is hidden or does not reply.
  const collect = () => new Promise((resolve) => {
    const frame = ref.current && ref.current.contentWindow;
    if (!frame || !ready.current) return resolve(form.current || {});
    const id = Math.random().toString(36).slice(2);
    const done = (v) => { pending.current.delete(id); clearTimeout(timer); resolve(v); };
    const timer = setTimeout(() => done({}), 1500);
    pending.current.set(id, done);
    frame.postMessage({ yourAttention: 'collect', id }, '*');
  });
  const footer = h('div', { className: 'html-answer' },
    beforeComment,
    checking > 0 && h('p', { className: 'muted html-checking', role: 'status' }, 'Checking that this came from you, so an agent cannot answer as you. This takes a few seconds.'),
    refused && !checking && (refused === 'pdf' || other !== 'pdf') && h('p', { className: 'muted html-refused', role: 'status' }, refused === 'pdf' ? 'The card did not send anything, because a PDF is open. Close the PDF and press the button in the card again, or use Send answer below.'
      : refused === 'frame' ? 'The card did not send anything, because this page shows another frame, perhaps from a browser extension. Use Send answer below.'
      : 'The page could not confirm that this came from you. Press the button in the card again, or use Send answer below.'),
    other === 'pdf' && refused !== 'pdf' && !checking && h('p', { className: 'muted html-pdf-open', role: 'status' }, 'The card can\'t send an answer while a PDF is open. Close the PDF, or use Send answer below.'),
    moved > 0 && !halted && !away && h('p', { key: `moved-${moved}`, className: 'muted html-moved', role: 'status' }, 'The keyboard is back on the page, not in the card. Press Tab to go into the card, or use Send answer below.'),
    h('label', null, 'Comment', h('textarea', { rows: 3, value: comment, placeholder: 'Anything to add?', onChange: (e) => { setComment(e.target.value); store.set(draftKey, e.target.value); draftsChanged(); } })),
    h('div', { className: 'html-answer-actions' },
      h('button', { type: 'button', className: 'btn primary', onClick: async () => { setRefused(false); if (await onAnswer(await collect(), comment.trim())) store.del(draftKey); } }, 'Send answer'),
      h(SkipButton, { onClick: onSkip }),
      onForward && h('span', { className: 'outward-box' }, h(OutwardButton, { label: 'Forward', stays: answerStays, onClick: async () => onForward(await collect(), comment.trim()) })),
      onHandOver && h('span', { className: 'outward-box' }, h(OutwardButton, { label: 'Hand over', stays: answerStays, onClick: async () => onHandOver(await collect(), comment.trim()) })),
      onDismiss && h(DismissButton, { onClick: async () => onDismiss(await collect(), comment.trim()) })));
  if (!always && once !== card.id) {
    return h(React.Fragment, null, h('div', { className: 'note warn html-gate' },
      h('p', null, 'This card brings its own HTML and scripts. They run in a sandboxed frame that cannot reach the network or this page. A click in the card can open a page in a new tab, and the card chooses its address.'),
      h('div', { className: 'html-gate-actions' },
        h('button', { type: 'button', className: 'btn primary', onClick: () => setOnce(card.id) }, 'Show this card'),
        h('button', { type: 'button', className: 'btn', onClick: () => allow(true) }, 'Always show HTML cards'))), footer);
  }
  return h(React.Fragment, null,
    // The new tab leaves the sandbox, so the linked page works as it does anywhere. It opens without a reference back to this page.
    // Tab does not stop on this group. It takes the focus when the button that brings the page back goes away.
    h(HtmlRemarks, { key: 'remarks', card, frameRef: ref, nonce, shown: fontStyle !== null && !halted && !away, ...remarks }, h('div', { ref: place, className: 'html-page', role: 'group', 'aria-label': 'The card\'s page', tabIndex: -1 },
    halted && returning && h('div', { key: 'returning', className: 'note html-returning', role: 'alert' }, 'This card took the keyboard right after you showed it. The inbox hid it. Stay here, and it comes back in a few seconds. What you typed is still here.'),
    halted && !returning && h('div', { key: 'stopped', className: 'note warn html-stopped', role: 'alert' },
      often ? 'This card kept taking the keyboard, so the inbox hid it.' : 'The keyboard moved into this page without a click or the Tab key, so the inbox stopped it.',
      ' What you typed is still here. To use the page, show it again and press Tab.',
      onApprove && h('span', null, ' The focus went back to Approve, so check it before you send.'),
      h('button', { type: 'button', className: 'btn', onClick: () => { showAgain(); place.current.focus({ preventScroll: true }); } }, 'Show the page again')),
    away && !halted && h('div', { className: 'note html-away', style: height ? { height: `calc(${height}px + 2px)` } : undefined }, 'The card\'s page is away while you type here, and comes back when you leave this field.'),
    fontStyle !== null && !halted && !away && h('iframe', { ref, onLoad: (e) => { ready.current = true; e.target.contentWindow.postMessage({ yourAttention: 'fill', values: form.current }, '*'); }, className: 'html-card', style: height ? { height: `calc(${height}px + 2px)` } : undefined, sandbox: 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox', srcDoc: FRAME_POLICY + FRAME_LINKS + selectionScript(nonce, settleMs()) + FRAME_BRIDGE + fontStyle + card.html + frameTheme(), title: card.title }))),
    always
      ? h('button', { type: 'button', className: 'link html-off', onClick: () => { setOnce(null); allow(false); } }, 'Stop showing HTML cards')
      : h('button', { type: 'button', className: 'link html-off', onClick: () => allow(true) }, 'Always show HTML cards'),
    footer);
}

const marked = (words) => words.map(([w, changed], k) => (changed && w.trim() ? h('mark', { key: k }, w) : w));

// What changed since the version before, line by line.
// Every revision, newest first: for each one, the lines it removed and added in each field.

export function Changes({ card }) {
  const steps = changeSteps(card);
  if (!steps.length) return null;
  return h('div', { className: 'changes' },
    steps.length > 1 && h('p', { className: 'muted' }, `Edit by edit (${steps.length} edits)`),
    steps.map((s) => h('div', { key: s.version, className: 'step' },
      h('div', { className: 'step-head' }, `Version ${s.version}`),
      s.fields.map((f) => h('div', { key: f.label },
        h('div', { className: 'field' }, f.label),
        f.removed.map((l, i) => { const w = i < f.added.length && wordDiff(l, f.added[i]); return h('div', { key: `r${i}`, className: 'del' }, '− ', w ? marked(w.del) : l); }),
        f.added.map((l, i) => { const w = i < f.removed.length && wordDiff(f.removed[i], l); return h('div', { key: `a${i}`, className: 'add' }, '+ ', w ? marked(w.add) : l); }))))));
}

// Each time triage pushed back on the card, the reason it gave and what the agent said about it. The agent's feedback is how the person tunes the gate, so it sits beside the reason it answers.
export function TriagePushback({ card }) {
  const list = card.pushback || [];
  if (!list.length) return null;
  const answered = list.filter((p) => p.feedback).length;
  return h('div', { className: 'changes pushback' },
    h('p', { className: 'pushback-count' }, `Triage pushback (${list.length})${answered ? `, agent feedback on ${answered}` : ''}`),
    list.map((p) => h('div', { key: pushbackKey(p), className: 'step' },
      h('div', { className: 'step-head' }, `Version ${p.version}: ${p.by} ${p.kind === 'advice' ? 'passed it with advice' : 'sent it back'} at ${time(p.at)}`),
      h('div', { className: 'reason' }, p.reason),
      p.feedback
        ? h('div', { className: `feedback ${p.feedback.verdict}` },
          h('div', { className: 'field' }, `The agent ${FEEDBACK_WORD[p.feedback.verdict] || p.feedback.verdict} at ${time(p.feedback.at)}`),
          p.feedback.comment && h('div', { className: 'comment' }, p.feedback.comment),
          p.feedback.findings && p.feedback.findings.length > 0 && h('ul', { className: 'findings' },
            p.feedback.findings.map((f, i) => h('li', { key: i },
              h('span', { className: 'finding-name' }, f.index !== undefined ? `Finding ${f.index}` : `"${f.quote}"`),
              `: ${FEEDBACK_WORD[f.verdict] || f.verdict}`,
              f.comment ? `. ${f.comment}` : ''))))
        : h('div', { className: 'field' }, 'No feedback from the agent on this one.'))));
}

// Why approving a release card leaves a passage alone.
const PASSAGE_STATE = {
  missing: 'You changed the old passage, so approving leaves it. To take this change, add it by hand.',
  present: 'Your guidance already holds this, so approving leaves it.',
};

// The system card for new guidance: the proposal as a diff against the current guidance, the agents to send it to,
// all of them at first, and the comment, which goes with the answer to the agent that proposed the text.
export function BroadcastForm({ card, cards = [], presence = {}, guidance, onDone, onSkip, onDismiss }) {
  const b = card.broadcast;
  // The agents online now, from live presence, every one ticked until the person unticks it: an agent that comes
  // online while the card is open joins ticked, and one that leaves drops off the list.
  const online = Object.values(presence).filter((p) => p.online && p.agent !== 'system').map((p) => p.agent).sort();
  // The pane a session runs in, from what its connection reported, so one click on its row opens that session.
  const paneOf = (a) => (presence[a] && presence[a].origin && presence[a].origin.herdrPane) || '';
  const chip = (pane) => h('a', { className: 'session-link', href: `https://herdr.invalid/v1/pane/${pane}`, title: 'Open this pane in herdr' }, 'Open pane');
  // `flipped` holds the exceptions to `allOn`: the unticked agents while every agent starts ticked, and the ticked
  // ones once the person has unticked them all, so an agent that comes online after that joins unticked.
  const [allOn, setAllOn] = React.useState(true);
  const [flipped, setFlipped] = React.useState(() => new Set());
  const ticked = (a) => allOn !== flipped.has(a);
  // An agent the person made a choice about stays in the list after it goes offline, marked offline, so the choice stays
  // on screen and can be changed again. `chosen` keeps every such agent for as long as the card is open: ticking one back
  // must not drop its row, or the next render would leave it out of the answer while the person saw it ticked.
  const [chosen, setChosen] = React.useState(() => new Set());
  const choose = (agents) => setChosen((was) => new Set([...was, ...agents]));
  const listed = [...online, ...[...chosen].filter((a) => !online.includes(a)).sort()];
  const picked = listed.filter(ticked);
  // Every listed agent ticked is the answer of everyone the inbox knows, offline ones included, so it names none.
  const allTicked = picked.length === listed.length;
  // Ticking or unticking the last agent by hand sets the mode as the All agents box would, so a newcomer joins the same way.
  const toggle = (a) => {
    const n = new Set(flipped);
    n.has(a) ? n.delete(a) : n.add(a);
    choose([a]);
    const count = listed.filter((x) => allOn !== n.has(x)).length;
    if (count === 0 || count === listed.length) { setAllOn(count > 0); setFlipped(new Set()); } else setFlipped(n);
  };
  const allRef = React.useRef(null);
  React.useEffect(() => { if (allRef.current) allRef.current.indeterminate = picked.length > 0 && picked.length < listed.length; });
  // The comment draft belongs to the card, as on an HTML card.
  const draftKey = `draft:${card.id}:comment`;
  const [comment, setComment] = React.useState(() => store.get(draftKey) || '');
  const [whole, setWhole] = React.useState(false);
  // Unticked, the update waits and goes out with each agent's next message. Ticked, it wakes idle sessions now.
  const [wake, setWake] = React.useState(false);
  const [error, setError] = React.useState(null);
  const current = guidance || b.base || { text: '', version: 0 };
  // A proposal of edits arrives with its text derived from the guidance stored now, so only a whole new text can miss
  // what was added since it was proposed.
  const changed = !b.edits && !b.release && !!(b.base && guidance && b.base.version !== guidance.version);
  const rows = guidanceDiff(current.text, b.text ?? current.text, changed ? b.base.text : undefined);
  const same = rows.filter((r) => r.kind === 'same').length;
  const matches = same === rows.length;
  // A copy of an edit proposal derived from an older version than the state holds is fetched again at once, and its
  // diff would show lines that approving keeps. A stale proposal changes nothing. Neither one draws a diff.
  // A release card says, per passage, what approving would do, so a copy checked against an older version waits too.
  const behind = !!(guidance && (b.edits ? b.base && b.base.version !== guidance.version : b.release && b.against !== guidance.version));
  // A release card lists its passages, and never the guidance around them.
  const noDiff = !!b.stale || behind || !!b.release;
  // A failed answer keeps the comment and says why, so the person can send it again.
  async function send(choice) {
    setError(null);
    try {
      const res = await api(`${BASE}v1/cards/${card.id}/answer`, { values: allTicked ? { choice, wake } : { choice, agents: picked, wake }, comment: comment.trim() });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || res.status);
      store.del(draftKey);
      onDone();
    } catch (e) {
      setError(`The answer did not go: ${String(e.message || e)}`);
    }
  }
  const lines = [];
  for (let k = 0; k < rows.length; k++) {
    const r = rows[k];
    if (r.kind === 'same' && !whole) {
      if (matches) break;
      let n = k;
      while (n < rows.length && rows[n].kind === 'same') n++;
      lines.push(h('div', { key: k, className: 'same-run' }, `${n - k} unchanged line${n - k === 1 ? '' : 's'}`));
      k = n - 1;
      continue;
    }
    const sign = r.kind === 'del' ? '− ' : r.kind === 'add' ? '+ ' : '  ';
    lines.push(h('div', { key: k, className: r.kind === 'same' ? 'same' : r.kind, title: r.undone ? 'Added to the guidance after the agent proposed this text. Approving removes it.' : undefined },
      sign, r.words ? marked(r.words) : r.text, r.undone && h('span', { className: 'undone' }, ' (added after the proposal)')));
  }
  return h('div', { className: 'broadcast' },
    h('div', { className: 'field' }, `${b.release ? 'A release proposes' : b.from ? `${agentName(b.from, cards, presence)} proposes` : 'Proposed'} changes to card guidance version ${current.version}`),
    b.message && h('p', { className: 'broadcast-message' }, b.message),
    b.stale && h('div', { className: 'note warn' }, `This proposal no longer applies, because the guidance changed after the agent proposed it: ${b.stale}. Approving changes nothing, and the agent hears why.`),
    b.edits && !b.stale && h('div', { className: 'note' }, `The agent proposes ${b.edits.length === 1 ? 'one edit' : `${b.edits.length} edits`}. Approving applies ${b.edits.length === 1 ? 'it' : 'them'} to the guidance as it is then, so the rest of the text stays as it is.`),
    !b.edits && !b.release && h('div', { className: 'note' }, 'The agent proposes a whole new text: approving replaces every rule with it.'),
    b.release && b.release.map((c) => h('section', { key: c.version, className: 'release' },
      h('h4', null, `Version ${c.version}`),
      h('p', null, c.reason),
      c.edits.map((e, i) => h('div', { key: i, className: 'passage' },
        h('blockquote', { className: 'passage-old' }, e.old),
        h('div', { className: 'passage-new' }, e.new),
        !behind && e.state && h('div', { className: 'note warn' }, PASSAGE_STATE[e.state]))))),
    changed && h('div', { className: 'note warn' }, `The guidance changed after the agent proposed this text: the proposal starts from version ${b.base.version}, and the guidance is now version ${guidance.version}. Approving replaces version ${guidance.version}, so it removes the lines marked as added after the proposal.`),
    behind && !b.stale && h('div', { className: 'note warn' }, `The guidance changed to version ${guidance.version} since this copy of the card. ${b.release ? 'The passages are checked again' : 'The diff shows again'} once the card is read against it, and Approve and send waits until then.`),
    !noDiff && h('div', { className: 'guidance-diff' }, matches && !whole ? h('div', { className: 'same-run' }, 'The proposal matches the current guidance.') : lines),
    !noDiff && same > 0 && h('button', { type: 'button', className: 'link', onClick: () => setWhole((w) => !w) }, whole ? 'Hide the unchanged lines' : `Show the full text (${same} unchanged line${same === 1 ? '' : 's'})`),
    h('fieldset', { className: 'agents' },
      h('legend', null, `Send to ${online.length} online agent${online.length === 1 ? '' : 's'}`),
      listed.length > 1 && h('label', { className: 'all' },
        h('input', { type: 'checkbox', ref: allRef, checked: picked.length === listed.length, onChange: () => { choose(listed); setAllOn(picked.length < listed.length); setFlipped(new Set()); } }), 'All agents'),
      listed.map((a) => {
        const pane = paneOf(a);
        return h('div', { key: a, className: 'agent' },
          h('label', null, h('input', { type: 'checkbox', checked: ticked(a), onChange: () => toggle(a) }), pickerName(a, cards, presence) + (online.includes(a) ? '' : ' (offline)')),
          pane && chip(pane));
      }),
      h('span', { className: 'hint' }, "Offline agents aren't listed, unless you unticked one. An offline agent gets the update with its next message."),
      h('label', { className: 'wake' },
        h('input', { type: 'checkbox', checked: wake, onChange: (e) => setWake(e.target.checked) }), 'Wake idle sessions to send this now'),
      h('span', { className: 'hint' }, "Unticked, every agent gets the update with its next answer or card. Ticked, the agents you picked get it now, and the others with their next one.")),
    h('div', { className: 'html-answer' },
      h('label', null, 'Comment', h('textarea', { rows: 3, value: comment, placeholder: b.from && !b.release ? 'Anything to tell the agent that proposed it?' : 'Anything to add?', onChange: (e) => { setComment(e.target.value); store.set(draftKey, e.target.value); } })),
      h('div', { className: 'html-answer-actions' },
        // Approving waits until the diff of these edits shows, so the person never approves a change they did not see.
        h('button', { type: 'button', className: 'btn primary', disabled: behind && !b.stale, title: behind && !b.stale ? 'Wait for the diff against the current guidance' : undefined, onClick: () => send('approve') }, 'Approve and send'),
        h('button', { type: 'button', className: 'btn', onClick: () => send('reject') }, 'Reject'),
        h(SkipButton, { onClick: onSkip }),
        onDismiss && h(DismissButton, { onClick: () => onDismiss(comment.trim()) })),
      error && h('div', { className: 'note warn' }, error)));
}

// What each reason for a greyed-out switch means, in words for someone new to this.
const NOTIFY_HELP = {
  'needs an https address': 'Notifications on a phone or in a closed browser need a secure address that starts with https. Use the hosted inbox, or serve this inbox through an https relay.',
  'add this page to your Home Screen first': 'An iPhone sends notifications only to a page on its Home Screen. In Safari tap Share, then Add to Home Screen, open Your Attention from there, and turn this on.',
  'the browser blocks notifications': 'This browser blocks notifications for this page. Allow them in the browser\'s site settings, then reload.',
  'this browser cannot show notifications': 'This browser has no notifications that a page can use.',
};

// The Notify me switch. With a secure page and a browser that has push, the inbox sends each new card to this device even when
// the page is closed. Where push is impossible the switch stays, greyed out, with the reason beside it.
export function NotifyToggle({ collapsed = new Set() } = {}) {
  const [on, setOn] = React.useState(store.get('notify:on') === true);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const hasNotification = 'Notification' in window;
  const support = pushSupport({
    secure: window.isSecureContext === true,
    ios: isIos(navigator.userAgent, navigator.maxTouchPoints),
    standalone: (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true,
    hasPush: 'serviceWorker' in navigator && 'PushManager' in window,
    hasNotification,
    permission: hasNotification ? Notification.permission : 'default',
  });
  const push = support.ok && support.mode === 'push';
  const active = on && support.ok;
  // A switch that is already on stays usable where push is now impossible, so the person can turn the old notifications off.
  const locked = !support.ok && !on;
  const groups = [...collapsed].sort().join('\n');
  // A page that opens with the switch on makes sure the inbox still has this device, and tells it which groups this device
  // collapsed, so a card in a muted group raises no push. A device the inbox dropped, such as after its token was revoked, is saved again.
  React.useEffect(() => {
    // Only a device that already turned push on: a page from before push keeps its old notifications until the person flips the switch.
    if (!active || !push || store.get(PUSH_KEY) !== true) return;
    let stale = false;
    enablePush({ base: BASE, collapsed, api }).then(() => {
      // The person may have switched it off while this ran. The device the call just saved must then go again.
      if (store.get('notify:on') !== true) return disablePush({ base: BASE, api });
      store.set(PUSH_KEY, true);
      if (!stale) setError('');
    }, (e) => { if (!stale) setError(e.message); });
    return () => { stale = true; };
  }, [active, push, groups]);
  async function toggle() {
    setError('');
    if (on) {
      store.set('notify:on', false);
      store.set(PUSH_KEY, false);
      setOn(false);
      // Whatever the page can do now, a device it saved earlier must go: disablePush finds the browser's subscription itself.
      // The switch waits meanwhile, so turning it on again cannot start before this finishes.
      setBusy(true);
      try { await disablePush({ base: BASE, api }); } catch { /* the inbox or the browser did not answer */ } finally { setBusy(false); }
      return;
    }
    setBusy(true);
    try {
      if (push) {
        await enablePush({ base: BASE, collapsed, api });
        store.set(PUSH_KEY, true);
      } else {
        const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
        if (perm !== 'granted') throw new Error('the browser blocks notifications');
      }
      store.set('notify:on', true);
      setOn(true);
    } catch (e) {
      setError(e && e.message ? e.message : 'Notifications did not turn on.');
    } finally {
      setBusy(false);
    }
  }
  const why = support.ok ? error : support.reason;
  const tip = support.ok ? (push ? 'Get a notification for each new card, even when this page is closed' : 'Show a browser notification for new cards while this page is open') : NOTIFY_HELP[support.reason] || support.reason;
  return h('label', { className: `notify${locked ? ' off' : ''}`, title: tip },
    h('input', { type: 'checkbox', role: 'switch', checked: on, disabled: locked || busy, onChange: toggle, 'aria-describedby': why ? 'notify-why' : undefined }),
    'Notify me',
    why && h('span', { id: 'notify-why', className: 'notify-why' }, why));
}

// The usage counts of this inbox: GET /v1/telemetry, and PUT to change them. Null where the inbox sends none.
export function useTelemetry(signedIn) {
  const [t, setT] = React.useState(null);
  React.useEffect(() => {
    if (signedIn) fetch(`${BASE}v1/telemetry`).then((r) => (r.ok ? r.json() : null)).then(setT, () => setT(null));
  }, [signedIn]);
  // The switch moves at once. The inbox's answer then replaces the guess, and a failed change puts the old setting back.
  const change = (body) => {
    const before = t;
    setT((x) => x && { ...x, ...body, notice: false });
    return fetch(`${BASE}v1/telemetry`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, body: J(body) })
      .then((r) => (r.ok ? r.json() : null)).then((next) => setT(next || before), () => setT(before));
  };
  return [t, change];
}

/** What a usage report counts, which the notice and the settings pane both name. */
export const WHAT_COUNTS = 'how many cards were posted and answered, pairing requests, page opens, and how many agents, agent processes and tokens connected';

// Shown until the person picks. On your own inbox it offers the counts, which stay off unless they say yes.
// On the hosted service it says once that the counts are always on.
export function UsageNotice({ telemetry: t, onChange }) {
  if (!t || !t.notice) return null;
  const report = h('details', null, h('summary', null, 'The next report'), h('pre', null, J(t.next, null, 2)));
  if (t.alwaysOn) {
    return h('section', { className: 'usage-notice', 'aria-label': 'Usage counts' },
      h('p', null, `This hosted inbox always sends the operator of this service, once a day, ${WHAT_COUNTS}, with an id made from the invite code that created it. There is no off switch. It never sends card text, answers, agent names or addresses.`),
      report,
      h('div', { className: 'usage-actions' }, h('button', { type: 'button', className: 'btn', onClick: () => onChange({ notified: true }) }, 'OK')));
  }
  return h('section', { className: 'usage-notice', 'aria-label': 'Usage counts' },
    h('p', null, `Usage counts are off. If you turn them on, this inbox sends the Your Attention maintainers one anonymous report a day: ${WHAT_COUNTS}, with a random install id. It never sends card text, answers, agent names, paths, host names, addresses or anything else that says who you are.`),
    report,
    h('div', { className: 'usage-actions' },
      h('button', { type: 'button', className: 'btn', onClick: () => onChange({ enabled: true }) }, 'Turn usage counts on'),
      h('button', { type: 'button', className: 'btn', onClick: () => onChange({ notified: true }) }, 'Keep them off')));
}

// The setting, after the person has seen the notice. A hosted inbox shows that the counts are always on.
/** A clock time for the line under a card's presence pill, such as 14:02. */
const clockTime = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

// The line under a card's presence pill: what happens to the answer of a session with no connection, from the card's
// start request (docs/spawners.md). The card offers Start this session when a spawner serves the session's machine.
export function StartLine({ card, start, presence, answer }) {
  const [error, setError] = React.useState('');
  const [asking, setAsking] = React.useState(false);
  if (!start) return null;
  const answered = !!(answer && !answer.deliveredAt);
  const input = { ...start, presence, answered, delivered: !!(answer && answer.deliveredAt), time: clockTime };
  const line = startLine(input);
  const offer = canStart(input);
  if (!line && !offer) return null;
  const ask = async () => {
    setAsking(true);
    setError('');
    const r = await api(`${BASE}v1/cards/${encodeURIComponent(card.id)}/start`, {}).catch(() => null);
    setAsking(false);
    if (!r) setError('The inbox did not answer, so it did not take the request.');
    else if (!r.ok) setError(((await r.json().catch(() => ({}))).error) || 'The inbox did not take the request.');
  };
  return h('div', { className: `start-line ${line ? line.tone : 'wait'}`, role: line && line.tone === 'fail' ? 'alert' : undefined },
    line && h('span', null, line.text),
    offer && h('button', { type: 'button', className: 'btn', disabled: asking, onClick: ask }, asking ? 'Asking the spawner…' : 'Start this session'),
    error && h('span', { className: 'start-error' }, error));
}

/** A host name that means the computer the browser runs on. */
const OWN_COMPUTER = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)$/;

/** Whether an address is plain http that crosses a network, where whoever watches it reads what the browser sends. */
function plainHttpOnNetwork(address) {
  const { protocol, hostname } = new URL(address);
  return protocol === 'http:' && !OWN_COMPUTER.test(hostname) && !hostname.endsWith('.localhost');
}

// The inbox address as a QR code, to open the inbox on a phone. The code in the QR signs one phone in once, within five
// minutes. The same link shows under the QR, with a button that copies it, for a phone whose camera opens the wrong
// browser. A short code goes with it, to type where no link can be pasted, such as an iPhone Home Screen app.
export function PhoneLink() {
  const [open, setOpen] = React.useState(false);
  const [qr, setQr] = React.useState(null);
  const [copied, setCopied] = React.useState(null);
  const ref = React.useRef(null);
  // A phone cannot reach an address that names this computer itself, so your own inbox gives its network addresses.
  const local = OWN_COMPUTER.test(location.hostname);
  const [network, setNetwork] = React.useState([]);
  // A sealed inbox's address carries this browser's key after the #, so the phone opens it as well as signs in.
  const plainAddress = (local && network[0] ? network[0] : location.origin) + location.pathname;
  const address = addressWithKey(plainAddress, inboxKey.get());
  React.useEffect(() => {
    if (!open) return;
    if (ref.current && !ref.current.open) ref.current.showModal();
    let live = true;
    let renew;
    const draw = (qrcode, text) => {
      const code = qrcode(0, 'M');
      code.addData(text);
      code.make();
      const n = code.getModuleCount();
      let d = '';
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (code.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`;
      return { n, d };
    };
    // The QR code waits for the network address, so it never encodes this computer's own name.
    const where = local
      ? api(`${BASE}v1/addresses`).then((r) => (r.ok ? r.json() : {})).then((d) => d.addresses || [], () => [])
      : Promise.resolve([]);
    where.then((list) => { if (live) setNetwork(list); });
    const load = import(/* @vite-ignore */ new URL('vendor/qrcode.mjs', document.baseURI).href);
    // A refused code says why, such as five codes waiting already, and the dialog shows the plain address.
    const ask = () => api(`${BASE}v1/sign-in-codes`, {}).then((r) => (r.ok ? r.json() : bodyError(r)))
      .catch((e) => ({ refused: (e && e.message) || 'the inbox did not answer' }));
    // Ask for a fresh sign-in code, and another one shortly before it expires while the dialog stays open. The link
    // under the QR and the copy button follow each new code, and a copy of the old link no longer shows as copied.
    const refresh = () => Promise.all([where, ask()]).then(([list, answer]) => {
      if (!live) return;
      const signin = answer.refused ? null : answer;
      const target = (list[0] || location.origin) + location.pathname;
      const link = addressWithKey(signin ? `${target}#signin=${signin.code}` : target, inboxKey.get());
      setCopied(null);
      setQr((q) => ({ ...(q && !q.failed ? q : {}), link, short: signin && signin.short, signsIn: !!signin, refused: answer.refused, drawn: false }));
      load.then(({ default: qrcode }) => { if (live) setQr((q) => (q && q.link === link ? { ...q, ...draw(qrcode, link), drawn: true } : q)); },
        () => { if (live) setQr((q) => (q && q.link === link ? { ...q, failed: true } : q)); });
      if (signin) renew = setTimeout(refresh, Math.max(10_000, signin.expiresAt - Date.now() - 30_000));
    });
    refresh();
    return () => { live = false; clearTimeout(renew); };
  }, [open]);
  const close = () => { ref.current?.close(); setOpen(false); setCopied(null); setQr(null); };
  const copy = (what, text) => copyText(text).then((ok) => setCopied(ok ? what : null));
  const link = qr ? qr.link : address;
  const signsIn = !!(qr && qr.signsIn);
  return h(React.Fragment, null,
    h(BarIconButton, { className: 'phone', label: 'Open this inbox on your phone', onClick: () => setOpen(true) },
      h(BarIcon, null,
        h('rect', { x: 4, y: 1, width: 8, height: 14, rx: 1.75 }),
        h('path', { d: 'M7 12.5h2', strokeLinecap: 'round' }))),
    open && h(BarDialog, { dialogRef: ref, className: 'dialog-frame', titleId: 'qr-title', title: 'Open this inbox on your phone', onClose: close },
      h('p', null, 'Scan the code with the phone camera. The phone opens the inbox signed in.'),
      plainHttpOnNetwork(link) && h('p', { className: 'note warn http-warning' }, 'Over http://, anyone watching the network can reuse this device\'s access to the inbox. Use it only on a trusted network, or encrypt with the hosted inbox or an https relay.'),
      h('div', { className: 'qr' }, qr && qr.failed
        ? h('p', { className: 'qr-failed' }, 'The QR code did not load. Copy the link below instead.')
        : qr && qr.drawn
        ? h('svg', { viewBox: `-4 -4 ${qr.n + 8} ${qr.n + 8}`, role: 'img', 'aria-label': `QR code that opens ${plainAddress}`, shapeRendering: 'crispEdges' },
          h('rect', { x: -4, y: -4, width: qr.n + 8, height: qr.n + 8, fill: '#fff' }), h('path', { d: qr.d, fill: '#000' }))
        : h('span', { className: 'muted' }, 'Drawing the code…')),
      qr && qr.short && h('div', { className: 'signin-code-row' },
        h('span', { className: 'muted', id: 'signin-code-label' }, 'Or type this code on the phone\'s sign-in page:'),
        h('strong', { className: 'signin-code', 'aria-labelledby': 'signin-code-label' }, groupCode(qr.short))),
      // The short code signs a phone in, and holds no key: a phone that types it then asks for the full address.
      qr && qr.short && inboxKey.get() && h('p', { className: 'muted' }, 'The typed code signs the phone in without the key of this sealed inbox, so the phone then asks for the full address. The QR code and the link include the key.'),
      h('p', { className: 'qr-address', 'aria-label': signsIn ? 'The sign-in link' : 'The inbox address' }, link),
      local && network.length > 1 && h('p', { className: 'muted' }, 'Your phone must be on the same network. If its camera cannot open the name, try ', h('code', null, network[1] + location.pathname), '.'),
      local && !network.length && h('p', { className: 'note warn' }, 'This address names this computer, so a phone cannot open it. Open this page at the computer\'s network address instead, such as ', h('code', null, 'http://<name>.local:4815'), ', or use a cloud inbox.'),
      qr && h('p', { className: 'muted' }, signsIn
        ? 'The link signs one device in, once, within five minutes. The QR code and the typed code are the same sign-in. While this dialog stays open, a new link and code replace them before they expire, so copy the link again after a change. Anyone who uses them first gets in, so keep them to yourself.'
        : `This inbox gave no sign-in code (${qr.refused}), so the QR code and the copy button give the address only. On the phone, sign in with your owner link, or open this dialog again later.`),
      h('div', { className: 'qr-actions' },
        signsIn && h('button', { type: 'button', className: 'btn primary', onClick: () => copy('link', link) }, copied === 'link' ? 'Copied the sign-in link' : 'Copy the sign-in link'),
        h('button', { type: 'button', className: 'btn', onClick: () => copy('address', address) },
          signsIn ? (copied === 'address' ? 'Copied the address' : 'Copy the address only') : (copied === 'address' ? 'Copied the address' : 'Copy the address')),
        h('button', { type: 'button', className: 'btn', onClick: close, autoFocus: true }, 'Close'))));
}

/** The sign-in field of a signed-out page. A device with no address bar, such as an iPhone Home Screen app, signs in
 * here with the short code of the phone dialog, or with a pasted sign-in link. */
export function CodeSignIn({ onSignedIn }) {
  const [text, setText] = React.useState('');
  const [error, setError] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const submit = (e) => {
    e.preventDefault();
    const body = readSignIn(text);
    if (!body) { setError('Type the code from the phone button of a signed-in page, or paste the sign-in link.'); return; }
    setBusy(true);
    setError(null);
    fetch(`${BASE}v1/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: J(body) })
      .then((r) => {
        if (!r.ok) return bodyError(r);
        // A pasted link of a sealed inbox carries its key, which the page then takes as it takes one in its own address.
        const key = text.includes('#') ? keyInHash(text.slice(text.indexOf('#')).trim()) : null;
        if (key) history.replaceState(history.state, '', location.pathname + location.search + addressWithKey(location.hash, key));
        return onSignedIn();
      })
      .catch((err) => setError(err.message || 'The inbox did not answer.'))
      .finally(() => setBusy(false));
  };
  return h('form', { className: 'code-signin', onSubmit: submit },
    h('label', { htmlFor: 'signin-input' }, 'Sign-in code or link'),
    h('div', { className: 'code-signin-row' },
      h('input', { id: 'signin-input', value: text, onChange: (e) => setText(e.target.value), autoComplete: 'one-time-code', autoCapitalize: 'characters', autoCorrect: 'off', spellCheck: false, placeholder: 'ABCD-EFGH', 'aria-describedby': 'signin-help' }),
      h('button', { type: 'submit', className: 'btn primary', disabled: busy }, 'Sign in')),
    h('p', { id: 'signin-help', className: 'muted' }, 'On a page that is signed in, tap the phone button at the top. Type the code it shows, or paste its sign-in link. Each code works once, within five minutes.'),
    error && h('p', { className: 'note warn', role: 'alert' }, error));
}

/** The inbox's own words for a failed request, so a dialog says why it did not happen. */
const bodyError = (r) => r.json().then(
  (d) => Promise.reject(new Error(d.error || `The inbox answered ${r.status}.`)),
  () => Promise.reject(new Error(`The inbox answered ${r.status}.`)));

/** The frame the page's dialogs share: the backdrop click, the escape key and the heading. */
/** The ways out of a dialog: Escape, its Cancel button, and a click on the backdrop outside it. A click inside it never
 * closes it, whichever part of the box it lands on: a click between its words hits the dialog element itself rather than
 * one of its children, and that is still the box the person reads, not a backdrop they missed. */
export function BarDialog({ dialogRef, className, titleId, title, onClose, data, children }) {
  // The backdrop is what a click reaches outside the dialog's own box, so the box decides, not the element the click
  // landed on. A press that starts outside and ends inside, such as a selection dragged off a field, closes nothing.
  const outside = (e) => {
    // A click the keyboard makes, such as Enter on a button, reports no position at all: its detail is 0 and its
    // coordinates are 0,0, and that point is no backdrop.
    if (e.detail === 0 && e.clientX === 0 && e.clientY === 0) return false;
    const box = dialogRef.current && dialogRef.current.getBoundingClientRect();
    return !!box && (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom);
  };
  // Escape closes a modal dialog at once, but its `close` event comes later. An Enter pressed in between, on the button
  // that has the focus again, would find the dialog still open in the page's state and be lost. So Escape closes on
  // `cancel`, before the browser does. `close` stays for a close that sends no `cancel`. A `cancel` that bubbles up from
  // inside, such as from a file picker closed with no choice, is not the dialog's own.
  const cancel = (e) => {
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    e.currentTarget.close();
    onClose();
  };
  return h('dialog', { ref: dialogRef, className, onClose, onCancel: cancel, 'aria-labelledby': titleId, ...data,
    onMouseDown: (e) => { if (dialogRef.current) dialogRef.current.dataset.pressOutside = outside(e) ? '1' : ''; },
    onClick: (e) => {
      // The press that ends here is spent whatever comes of it, so no later click inherits it.
      const pressedOutside = dialogRef.current?.dataset.pressOutside === '1';
      if (dialogRef.current) dialogRef.current.dataset.pressOutside = '';
      if (pressedOutside && outside(e)) onClose();
    } },
    h('h2', { id: titleId }, title), children);
}

/** A top-bar button that shows an icon, named for a screen reader and on hover. */
export function BarIconButton({ className, label, onClick, children }) {
  return h('button', { type: 'button', className, onClick, 'aria-label': label, title: label }, children);
}

/** The 22-pixel icon of a top-bar button, drawn with the stroke every one of them shares. */
export function BarIcon({ children }) {
  return h('svg', { viewBox: '0 0 16 16', width: 22, height: 22, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5 }, children);
}

/** A browser, phone or paired machine that holds a key to this inbox, and a way to sign one out. */
export function DevicesLink() {
  const [open, setOpen] = React.useState(false);
  const [tokens, setTokens] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [confirming, setConfirming] = React.useState(null);
  const [busy, setBusy] = React.useState(null);
  const ref = React.useRef(null);
  const load = () => api(`${BASE}v1/tokens`)
    .then((r) => (r.ok ? r.json() : bodyError(r)))
    .then((list) => { setTokens(list); setError(null); }, (e) => setError(e.message || 'The list did not load.'));
  React.useEffect(() => {
    if (!open) return;
    if (ref.current && !ref.current.open) ref.current.showModal();
    load();
  }, [open]);
  const close = () => { ref.current?.close(); setOpen(false); setTokens(null); setError(null); setConfirming(null); };
  // A write that uses the cookie carries the header a cross-site form cannot set, as every page write does.
  const revoke = (id) => {
    setBusy(id);
    fetch(`${BASE}v1/tokens/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { 'x-your-attention': '1' } })
      .then((r) => (r.ok ? null : bodyError(r)))
      .then(() => { setConfirming(null); return load(); }, (e) => setError(e.message || 'That device did not sign out.'))
      .finally(() => setBusy(null));
  };
  const day = (t) => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  const role = (t) => (t.role === 'owner' ? 'signs in' : t.role === 'agent' ? 'posts cards' : t.role === 'spawner' ? 'starts sessions' : 'checks cards');
  return h(React.Fragment, null,
    h(BarIconButton, { className: 'devices-open', label: 'Devices signed in to this inbox', onClick: () => setOpen(true) },
      // A laptop beside a phone: the browsers and machines that hold a key to this inbox.
      h(BarIcon, null,
        h('rect', { x: 1.75, y: 3, width: 8.5, height: 6.5, rx: 1 }),
        h('path', { d: 'M.75 12.25h10.5', strokeLinecap: 'round' }),
        h('rect', { x: 12, y: 6.5, width: 3.25, height: 7, rx: .75 }))),
    open && h(BarDialog, { dialogRef: ref, className: 'dialog-frame devices-dialog', titleId: 'devices-title', title: 'Devices signed in to this inbox', onClose: close },
      h('p', null, 'Each browser, phone and machine holds its own key. Signing a device out ends that key, and the others keep working.'),
      error && h('p', { className: 'note warn', role: 'alert' }, error),
      !tokens && !error && h('p', { className: 'muted' }, 'Reading the list…'),
      tokens && !tokens.length && h('p', { className: 'muted' }, 'This inbox lists no device.'),
      tokens && tokens.length > 0 && h('ul', { className: 'devices' }, tokens.map((t) => h('li', { key: t.id, className: 'device' },
        h('div', { className: 'device-what' },
          h('span', { className: 'device-name' }, t.name),
          h('span', { className: 'device-facts' }, `${role(t)} · since ${day(t.createdAt)}${t.pinExempt ? ' · skips the PIN' : ''}`)),
        confirming === t.id
          ? h('div', { className: 'device-actions' },
            h('span', { className: 'note warn' }, 'It loses its key and signs in again with a link.'),
            h('button', { type: 'button', className: 'btn', onClick: () => setConfirming(null) }, 'Keep it'),
            h('button', { type: 'button', className: 'btn danger', onClick: () => revoke(t.id), disabled: busy === t.id, autoFocus: true }, busy === t.id ? 'Signing out…' : 'Sign it out'))
          : h('button', { type: 'button', className: 'btn', onClick: () => setConfirming(t.id) }, 'Sign out')))),
      h('div', { className: 'qr-actions' }, h('button', { type: 'button', className: 'btn primary', onClick: close, autoFocus: confirming === null }, 'Close'))));
}

/** The one-time code keys of a hosted inbox, and the opening secret that seals them. Every key is ciphertext under that
 * secret, which this browser may hold: it sends the secret for one mint, the inbox opens the key, computes one code and
 * drops both, so nothing rests in the inbox and a dump of its storage opens nothing. */
export function OneTimeCodesLink({ onKek = () => {}, startOpen = false, holds = undefined }) {
  const [open, setOpen] = React.useState(startOpen);
  const [list, setList] = React.useState(null);
  const [held, setHeld] = React.useState(holds ?? null);
  const [paste, setPaste] = React.useState('');
  const [error, setError] = React.useState(null);
  const [busy, setBusy] = React.useState(null);
  const [confirming, setConfirming] = React.useState(null);
  const [form, setForm] = React.useState({ label: '', key: '', code: '', allow: '' });
  const ref = React.useRef(null);
  const write = async (method, path, body) => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', 'x-your-attention': '1' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!res.ok) throw new Error(((await res.json().catch(() => ({}))).error) || 'The inbox refused that.');
    return res.json().catch(() => ({}));
  };
  const load = () => Promise.all([fetch(`${BASE}v1/otp/keys`), holds === undefined ? kek() : Promise.resolve(holds)])
    .then(async ([keys, mine]) => {
      setList(keys.ok ? await keys.json() : null);
      setHeld(mine ?? null);
      setError(null);
    }, (e) => setError(e.message || 'The list did not load.'));
  React.useEffect(() => {
    if (!open) return;
    if (ref.current && !ref.current.open) ref.current.showModal();
    load();
  }, [open]);
  const close = () => { ref.current?.close(); setOpen(false); setList(null); setHeld(null); setError(null); setConfirming(null); setPaste(''); };
  // The opening secret is the person's, made by `your-attention otp kek`: this browser keeps its copy, and the inbox
  // never has one.
  const keep = (e) => {
    e.preventDefault();
    setBusy('kek');
    setError(null);
    saveKek(paste)
      .then((value) => { setPaste(''); setHeld(value); onKek(); return load(); }, (err) => setError(err.message || 'This browser did not keep it.'))
      .finally(() => setBusy(null));
  };
  const forget = () => {
    setBusy('forget');
    forgetKek()
      .then(() => { setHeld(null); setConfirming(null); onKek(); }, (err) => setError(err.message || 'It stayed.'))
      .finally(() => setBusy(null));
  };
  const submit = (e) => {
    e.preventDefault();
    const allow = form.allow.split(/[\s,]+/).filter(Boolean);
    setBusy('enroll');
    setError(null);
    enrollCodeKey(BASE, form.label.trim(), form.key, form.code, allow)
      .then(() => { setForm({ label: '', key: '', code: '', allow: '' }); return load(); }, (e) => setError(e.message || 'The inbox refused the key.'))
      .finally(() => setBusy(null));
  };
  const removeKey = (label) => {
    setBusy(label);
    write('DELETE', `v1/otp/keys/${encodeURIComponent(label)}`)
      .then(() => load(), (e) => setError(e.message || 'The key stayed.'))
      .finally(() => { setBusy(null); setConfirming(null); });
  };
  const fact = (k) => [
    k.allow?.length ? `Sessions that may ask: ${k.allow.join(', ')}` : 'No session may ask for it yet',
    k.legacy ? 'sealed under the old Worker-secret scheme, which this inbox no longer opens: enroll it again' : '',
  ].filter(Boolean).join(' · ');
  return h(React.Fragment, null,
    h(BarIconButton, { className: 'codes-open', label: 'One-time codes for two-factor sign-in', onClick: () => setOpen(true) },
      // A stopwatch: each code holds for a short window, then the next one replaces it.
      h(BarIcon, null,
        h('circle', { cx: 8, cy: 9.25, r: 5.25 }),
        h('path', { d: 'M8 9.25V6.5 M6.25 1.75h3.5 M8 1.75V4 M12.25 4.75l1-1', strokeLinecap: 'round' }))),
    open && h(BarDialog, { dialogRef: ref, className: 'dialog-frame codes-dialog devices-dialog', titleId: 'codes-title', title: 'One-time codes', onClose: close },
      error && h('p', { className: 'note warn', role: 'alert' }, error),
      !list && !error && h('p', { className: 'muted' }, 'Reading the list…'),
      list && h('p', null, `${list.holder[0].toUpperCase()}${list.holder.slice(1)}.`),
      list && list.mode === 'file' && h('p', { className: 'muted' }, 'This inbox reads its keys in a file only its user reads. Enroll one from the command line: ', h('code', null, 'your-attention otp enroll <label> --allow <session id>')),
      list && list.mode === 'sealed' && h(React.Fragment, null,
        h('p', null, held
          ? 'This browser holds the opening secret, so it can supply it when a session redeems an approved card. The inbox keeps every key encrypted under it, opens one key for the one code an approval releases, and drops the secret and the key before it answers.'
          : 'Every key sits encrypted in this inbox, and a code needs the opening secret your clients hold. Paste this browser\'s copy to let an approved card release a code here.'),
        h('p', { className: 'muted' }, 'Anything that reads this browser\'s storage reads the secret, and a copy kept in a file on a paired machine is readable by any process running as you.'),
        !held && h('form', { className: 'usage-notice', 'aria-label': 'Paste the opening secret', onSubmit: keep },
          h('label', null, 'The opening secret ', h('input', { value: paste, onChange: (e) => setPaste(e.target.value), placeholder: '64 hex digits', autoComplete: 'off', spellCheck: false, style: { width: '100%' } })),
          h('p', { className: 'muted' }, 'Make one with ', h('code', null, 'your-attention otp kek'), ', which prints it once and keeps it in a file only you read.'),
          h('div', { className: 'usage-actions' }, h('button', { type: 'submit', className: 'btn primary', disabled: busy !== null }, busy === 'kek' ? 'Keeping it…' : 'Keep it in this browser'))),
        held && (confirming === 'forget'
          ? h('div', { className: 'usage-actions' },
            h('span', { className: 'note warn' }, 'A code then needs another client that holds it. No key is lost.'),
            h('button', { type: 'button', className: 'btn', onClick: () => setConfirming(null) }, 'Keep it'),
            h('button', { type: 'button', className: 'btn danger', onClick: forget, disabled: busy === 'forget', autoFocus: true }, 'Forget it'))
          : h('div', { className: 'usage-actions' }, h('button', { type: 'button', className: 'btn', onClick: () => setConfirming('forget') }, 'Forget it here'))),
        held && h('form', { className: 'usage-notice', 'aria-label': 'Enroll a one-time code key', onSubmit: submit },
          h('div', { className: 'pin-row' },
            h('label', null, 'Label ', h('input', { value: form.label, onChange: (e) => setForm({ ...form, label: e.target.value }), placeholder: 'npm', autoComplete: 'off' })),
            h('label', null, 'Sessions that may ask ', h('input', { value: form.allow, onChange: (e) => setForm({ ...form, allow: e.target.value }), placeholder: 'release-session', autoComplete: 'off' }))),
          h('label', null, 'Key, hidden ', h('textarea', { value: form.key, onChange: (e) => setForm({ ...form, key: e.target.value }), rows: 2, spellCheck: false, autoComplete: 'off', style: { width: '100%' } })),
          h('label', null, 'The code your authenticator shows now ', h('input', { value: form.code, onChange: (e) => setForm({ ...form, code: e.target.value }), inputMode: 'numeric', autoComplete: 'one-time-code', style: { width: '8em' } })),
          h('div', { className: 'usage-actions' }, h('button', { type: 'submit', className: 'btn primary', disabled: busy !== null }, busy === 'enroll' ? 'Sealing…' : `Enroll ${form.label.trim() || 'the key'}`))),
        list.keys.length > 0 && h('ul', { className: 'devices' }, list.keys.map((k) => h('li', { key: k.label, className: 'device' },
          h('div', { className: 'device-what' }, h('span', { className: 'device-name' }, k.label), h('span', { className: 'device-facts' }, fact(k))),
          confirming === `key:${k.label}`
            ? h('div', { className: 'device-actions' },
              h('span', { className: 'note warn' }, 'Its codes cannot be computed after this.'),
              h('button', { type: 'button', className: 'btn', onClick: () => setConfirming(null) }, 'Keep it'),
              h('button', { type: 'button', className: 'btn danger', onClick: () => removeKey(k.label), disabled: busy === k.label, autoFocus: true }, 'Remove it'))
            : h('button', { type: 'button', className: 'btn', onClick: () => setConfirming(`key:${k.label}`) }, 'Remove')))),
        list.keys.length === 0 && h('p', { className: 'muted' }, 'No key is enrolled. Copy one from the service that made it, and its current code proves it whole.')),
      h('div', { className: 'qr-actions' }, h('button', { type: 'button', className: 'btn primary', onClick: close, autoFocus: confirming === null }, 'Close'))));
}

/** What the section's heading says, so the person and a test find the same words. */
export const AGENTS_LABEL = 'Agents';

/** The pause after the last keystroke before the section asks the inbox, so a name typed letter by letter costs one
 * search rather than one per letter. */
const SEARCH_PAUSE_MS = 150;

/** What the section holds while its field is empty: no row found, and nothing cut. */
const EMPTY_FIND = { agents: [], more: false };

/** The whole inbox's presence rows for a search. GET /v1/agents answers the owner with the rows a session that left
 * days ago keeps, which the state leaves out. A failure is no row rather than an error, because the state's own rows
 * still answer the search. */
async function searchInboxAgents(query) {
  const res = await api(`${BASE}v1/agents?q=${encodeURIComponent(query.trim())}`).catch(() => null);
  if (!res || !res.ok) return EMPTY_FIND;
  const body = await res.json().catch(() => ({}));
  return { agents: Array.isArray(body.agents) ? body.agents : [], more: body.more === true };
}

/** Every agent the inbox knows, in a section of the queue: folded away by default, and while the search is empty a row
 * for each agent that presence reports online now. A search reads every agent the inbox knows, offline ones included,
 * so a session that left is still found by its name, id, directory or pane, and its row reads offline. A message is a
 * card addressed to that agent, which it receives on its stream: the section invents no other channel, and the agent
 * replies with a card of its own (DP24). Its search sits in the section's own header, beside the list it filters, and
 * each row carries what the list is for: send that agent a card, pin it to the top of the queue, and open its pane when
 * presence reported one. The column holds the list, so no dialog hides it. */
export function AllAgents({ state, pins = [], onTogglePin = () => {}, open: startOpen = false, onToggleOpen, find = searchInboxAgents }) {
  // The page keeps the fold in the groups this device collapsed, and passes it in with onToggleOpen. A story only opens
  // the section, since nothing clicks there, and the section keeps that fold itself.
  const [ownOpen, setOwnOpen] = React.useState(startOpen);
  const open = onToggleOpen ? startOpen : ownOpen;
  const toggle = onToggleOpen || (() => setOwnOpen((was) => !was));
  const [query, setQuery] = React.useState('');
  // The agent whose message field is open, at most one at a time, so the column keeps its height.
  const [writing, setWriting] = React.useState(null);
  // The rows the whole inbox has for this search, beyond the ones the state sends: a session that left days ago keeps
  // its row on the server, and GET /v1/state sends only the rows a client reads.
  const [found, setFound] = React.useState(EMPTY_FIND);
  React.useEffect(() => {
    const q = query.trim();
    if (!q) { setFound(EMPTY_FIND); return undefined; }
    let live = true;
    // One request per pause in typing, so a name typed letter by letter costs one search.
    const timer = setTimeout(() => {
      find(q).then((rows) => { if (live) setFound(rows); }, () => { if (live) setFound(EMPTY_FIND); });
    }, SEARCH_PAUSE_MS);
    return () => { live = false; clearTimeout(timer); };
  }, [query, find]);
  // The list comes from the state the page already reads, so presence that moves reaches it as the page redraws, and
  // the rows the search found join it.
  const agents = agentList({ ...state, presence: withPresence(state.presence, found.agents) });
  // Rows the state left out still name an agent the person may write to, so the field searches as long as the inbox has
  // any presence row, even an inbox where the state sends no agent at all.
  const someone = agents.length > 0 || (state.presenceHidden ?? 0) > 0;
  // The folded line counts the agents a card can go to now, which is the ones presence reports online.
  const online = agents.filter((a) => a.online);
  // The agent whose field is open keeps its row, so a draft stays when its session goes offline mid-write.
  const matches = visibleAgents(agents, query, writing);
  const pinnedAgent = (id) => pins.some((p) => !Array.isArray(p) && p.agent === id);
  // Two sessions can report one name, such as two release agents of one project, and only then does the id earn a place
  // in the row: it is what tells those two apart. The name keeps the id as its tooltip either way.
  const sameName = (a) => agents.filter((b) => b.name === a.name).length > 1;
  return h('section', { className: 'all-agents', 'aria-labelledby': 'all-agents-title' },
    // The section heads the column, above the groups of cards it holds, so its heading stands a level above theirs.
    h('h2', { className: 'fold-heading' },
      h('button', { type: 'button', className: 'fold', 'aria-expanded': open, onClick: toggle },
        h('span', { className: 'fold-tri', 'aria-hidden': 'true' }, '\u25b8'),
        h('span', { className: 'fold-name', id: 'all-agents-title' }, AGENTS_LABEL, !open && online.length > 0 && ` (${online.length})`))),
    open && h('div', { className: 'all-agents-body' },
      h('input', {
        type: 'search', className: 'agents-search', value: query, disabled: !someone, autoComplete: 'off', spellCheck: false,
        'aria-label': 'Search the agents', placeholder: 'Name, id, directory, pane',
        onChange: (e) => setQuery(e.target.value),
      }),
      someone && (matches.length
        ? h('ul', { className: 'agents-list', 'aria-label': AGENTS_LABEL }, agentGroups(matches).map((group) => h(WorkspaceGroup, {
          key: group.key, group, pinnedAgent, sameName, onTogglePin,
          writing, onWrite: (id) => setWriting((now) => (now === id ? null : id)), onClose: () => setWriting(null),
        })))
        : h('p', { className: 'note muted' }, query.trim()
          ? 'No agent matches this search.'
          : 'No agent is online now. The search finds one that is offline.')),
      // The inbox answers a search with the agents it saw most recently, so a broad word says the list is cut.
      found.more && h('p', { className: 'note muted agents-more' }, 'More agents match this search. Type more of the name to narrow it.'),
      !someone && h('p', { className: 'note muted' }, 'Nobody to send to: no agent has connected to this inbox yet.')));
}

/** One workspace of the list, with the agents that run in it indented under its heading. The heading sends one message
 * to every agent of the workspace that is online now, and its confirmation names each one, so a person who meant the
 * whole workspace reads whom the cards went to. An agent with no workspace sits in the group named for that, which is no
 * workspace to send a message to as a whole, and only offers its rows. */
function WorkspaceGroup({ group, pinnedAgent, sameName, onTogglePin, writing, onWrite, onClose }) {
  const [text, setText] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState(null);
  // The agents a card reaches now: a workspace whose rows are all offline, which a search shows, sends to none.
  const online = group.agents.filter((a) => a.online);
  // A group of agents that reported no workspace is no place to write to as a whole, so only a workspace offers that.
  const whole = group.workspace !== null && online.length > 0;
  const composeKey = `workspace:${group.key}`;
  const draft = text.trim();
  async function sendAll(e) {
    e.preventDefault();
    if (!draft || busy) return;
    const sent = draft;
    setBusy(true);
    setResult(null);
    const outcomes = [];
    // One card per agent, in the order of the list, so the line under the heading names them as the rows read.
    for (const agent of online) {
      try {
        const body = await sendAgentCard(agent.id, sent);
        outcomes.push({ name: agent.name, deliveredAt: body.deliveredAt });
      } catch (err) {
        outcomes.push({ name: agent.name, error: String((err && err.message) || err) });
      }
    }
    setText((current) => (current.trim() === sent ? '' : current));
    setResult({ ok: outcomes.every((o) => !o.error), message: workspaceNotice(group.label, outcomes) });
    setBusy(false);
  }
  const names = online.map((a) => a.name).join(', ');
  return h('li', { className: group.workspace === null ? 'agent-workspace unnamed' : 'agent-workspace', 'data-workspace': group.key },
    h('div', { className: 'workspace-line' },
      h('span', { className: 'workspace-name', title: group.workspace === null ? 'Its session reported no herdr workspace' : group.key }, group.label),
      // A workspace is a recipient of its own, so one message reaches every agent in it that is online now.
      whole && h(SendIconButton, {
        cls: 'workspace-send', expanded: writing === composeKey, onClick: () => onWrite(composeKey),
        label: online.length === 1 ? `Send ${online[0].name} a card` : `Send to all ${online.length} agents in ${group.label}`,
      })),
    whole && writing === composeKey && h('form', { className: 'agent-compose workspace-compose', onSubmit: sendAll },
      h('textarea', {
        rows: 2, 'aria-label': `Message to ${group.label}`, value: text, placeholder: `Message to ${names}`,
        onChange: (e) => setText(e.target.value),
        onKeyDown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) sendAll(e); },
      }),
      h('p', { className: 'workspace-recipients muted' }, `Goes to ${names}.`),
      h('div', { className: 'agent-compose-actions' },
        h('button', { type: 'submit', className: 'btn primary', disabled: busy || !draft }, busy ? 'Sending\u2026' : 'Send'),
        h('button', { type: 'button', className: 'btn', onClick: () => { onClose(); setResult(null); } }, 'Cancel'))),
    result && h('p', { className: result.ok ? 'note ok agent-result' : 'note warn agent-result', role: 'status' }, result.message),
    h('ul', { className: 'agents-group', 'aria-label': group.label }, group.agents.map((a) => h(AgentRow, {
      key: a.id, agent: a, pinned: pinnedAgent(a.id), showId: sameName(a), onTogglePin, writing: writing === a.id,
      onWrite: () => onWrite(a.id), onClose,
    }))));
}

/** The paper plane of an agent row or a workspace heading: a click opens the message field under it. */
function SendIconButton({ cls, label, expanded, onClick }) {
  return h('button', { type: 'button', className: `icon-btn ${cls}`, 'aria-label': label, 'data-tip': label, 'aria-expanded': expanded, onClick },
    h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS.delivered.map((d) => h('path', { key: d, d }))));
}

/** One agent of the list, on one line: a dot for what presence says, the name its session reports, and its icons. The
 * message field opens under the row, so the person writes beside the agent the card goes to. */
function AgentRow({ agent, pinned, showId, onTogglePin, writing, onWrite, onClose }) {
  const [text, setText] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState(null);
  const draft = text.trim();
  async function send(e) {
    e.preventDefault();
    if (!draft || busy) return;
    // What goes, kept apart from whatever the field shows when the reply comes back.
    const sent = draft;
    setBusy(true);
    setResult(null);
    try {
      const body = await sendAgentCard(agent.id, sent);
      // The field empties only while it still shows what went: a message the person typed during the send stays.
      setText((current) => (current.trim() === sent ? '' : current));
      // The inbox says whether a connection took the card, so the person knows if it waits for the session.
      setResult({ ok: true, message: sentNotice(agent.name, body) });
    } catch (err) {
      setResult({ ok: false, message: `The card did not go: ${String((err && err.message) || err)}` });
    } finally {
      setBusy(false);
    }
  }
  const paneTip = `Open ${agent.name}'s pane`;
  return h('li', { className: agent.online ? 'agent-row' : 'agent-row offline', 'data-agent': agent.id },
    // One line per agent: a dot for its connection, its name, and its icons, send first and the pin last. The id joins
    // the name only when two sessions report that name, since it is what tells them apart.
    h('div', { className: 'agent-line' },
      // The dot's tip keeps what the line under the name used to say: connected now, or when the inbox last saw it.
      h('span', { className: `agent-dot ${agent.status}`, 'data-tip': agent.label, role: 'img', 'aria-label': agent.label }),
      h('span', { className: 'agent-name', title: agent.id === agent.name ? undefined : agent.id }, agent.name),
      showId && h('code', { className: 'agent-id', title: agent.id }, agent.id),
      h('span', { className: 'agent-actions' },
        h(SendIconButton, { cls: 'agent-send', label: `Send ${agent.name} a card`, expanded: writing, onClick: onWrite }),
        agent.pane && h('a', { className: 'icon-btn agent-pane', href: `https://herdr.invalid/v1/pane/${agent.pane}`, 'aria-label': paneTip, 'data-tip': paneTip },
          h('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, ICONS['square-arrow-out-up-right'].map((d) => h('path', { key: d, d })))),
        h(AgentPin, { agent: agent.id, name: agent.name, on: pinned, onToggle: onTogglePin }))),
    writing && h('form', { className: 'agent-compose', onSubmit: send },
      h('textarea', {
        rows: 2, 'aria-label': 'Message', value: text, placeholder: `Message to ${agent.name}`,
        onChange: (e) => setText(e.target.value),
        // Command+Enter or Control+Enter sends, as it does on a card.
        onKeyDown: (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(e); },
      }),
      h('div', { className: 'agent-compose-actions' },
        h('button', { type: 'submit', className: 'btn primary', disabled: busy || !draft }, busy ? 'Sending\u2026' : 'Send'),
        h('button', { type: 'button', className: 'btn', onClick: () => { onClose(); setResult(null); } }, 'Cancel'))),
    result && h('p', { className: result.ok ? 'note ok agent-result' : 'note warn agent-result', role: 'status' }, result.message));
}
