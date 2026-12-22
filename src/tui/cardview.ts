// The card on screen, drawn as the page draws it: its meta line, where it comes from, the agent's replies, your
// answer, the title, the text as Markdown, the recommendation, the files, the body, what changed and what triage pushed
// back on, the answer form, and the receipt.
// A recommendation that names an option shows inside that option instead.
// Each interactive part is a Tab stop. Broadcast and HTML cards get forms in OpenUI Lang too, so one renderer draws
// every card.
import { FEEDBACK_WORD, accessValue, answerValues, cardSource, isFilled, changeSteps, describe, formValues, guidanceDiff, optionId, optionValue, questionRecommendations, recommendedOptions, sealedNowhere, offersForward, offersHandOver } from '../../web/answers.js';
import { cardAge } from '../../web/age.js';
import { startLine } from '../../web/start-line.js';
import { CLOSED_LABEL, STATE_LABEL, agentName, attribution, pickerName, presenceOf, reassignments, waitingAnswer, type InboxState, type Queue } from '../../web/queue.js';
import { bodyFields } from '../core/sealed.ts';
import type { CardSummary } from '../core/summary.ts';
import type { Answer, Attachment, Card, CardReplace, Presence, SecretInfo, StartView, ReleaseChange } from '../core/types.ts';
import { BodyRenderer, FormStore, parse, type Action, type BodyContext, type Widget } from './body.ts';
import { Doc, type Span } from './doc.ts';
import type { KeyEvent } from './input.ts';
import { codeBlock, linkTarget, markdown, table, type MdContext } from './md.ts';
import type { Style } from './screen.ts';
import { sanitize, textWidth } from './text.ts';
import type { Theme } from './theme.ts';
import type { PassingAnswer } from './pass.ts';

const J = JSON.stringify;

/** What the card view asks of the client around it. */
export interface CardViewHost {
  theme: Theme;
  /** The card's address on the page. */
  address(id: string): string;
  /** A button or link: the client decides what it does. */
  act(view: CardView, action: Action | { kind: 'open'; target: string } | { kind: 'api'; path: string }): void;
  /** The text of an attached file, once the client has fetched it, for the file types the page shows in place. */
  fileText(file: Attachment): string | undefined;
  now(): number;
}

/** Why approving a release card leaves a passage alone. */
const PASSAGE_STATE = {
  missing: 'You changed the old passage, so approving leaves it. To take this change, add it by hand.',
  present: 'Your guidance already holds this, so approving leaves it.',
};

/** OpenUI Lang for the cards the page draws with its own components: broadcast and HTML cards. */
export function terminalSource(c: Card, cards: CardSummary[], online: string[] = [], presence: Record<string, Presence> = {}): string {
  const buttons = (list: [string, string, string][]) => `b = Buttons([${list.map(([label, msg, variant]) => `Button(${J(label)}, @ToAssistant(${J(msg)}), ${J(variant)})`).join(', ')}], "row")`;
  if (c.broadcast && !c.closed) {
    // The agents online now, from live presence, as the page lists them.
    const agents = online;
    // The card view draws the proposal as a diff above this form.
    return [
      'root = Card([f])',
      `f = Form("broadcast", b, [${agents.length ? 'fa, ' : ''}fh, fw, fc])`,
      ...(agents.length ? [`fa = FormControl(${J(`Send to ${agents.filter((a) => presence[a]?.online).length} online agent${agents.filter((a) => presence[a]?.online).length === 1 ? '' : 's'}`)}, CheckBoxGroup("agents", [${agents.map((a) => `CheckBoxItem(${J(pickerName(a, cards, presence) + (presence[a]?.online ? '' : ' (offline)'))}, "", ${J(a)}, true)`).join(', ')}]))`] : []),
      `fh = TextContent(${J(`${agents.length ? '' : 'Send to 0 online agents. '}Offline agents aren't listed, unless you unticked one. An offline agent gets the update with its next message.`)})`,
      `fw = FormControl("Wake idle sessions to send this now", CheckBoxGroup("wake", [CheckBoxItem("Unticked, every agent gets the update with its next answer or card. Ticked, the agents you picked get it now, and the others with their next one.", "", "wake", false)]))`,
      `fc = FormControl("Comment", TextArea("comment", ${J(c.broadcast.from && !c.broadcast.release ? 'Anything to tell the agent that proposed it?' : 'Anything to add?')}, 3))`,
      buttons([['Approve and send', 'approve', 'primary'], ['Reject', 'reject', 'secondary'], ['Skip for now', 'skip', 'secondary']]),
    ].join('\n');
  }
  if (c.html !== undefined) {
    return [
      'root = Card([f])',
      'f = Form("html", b, [fc])',
      'fc = FormControl("Comment", TextArea("comment", "Anything to add?", 3))',
      buttons([['Send answer', 'send answer', 'primary'], ['Skip for now', 'skip', 'secondary'],
        ...(offersForward(c) ? [['Forward', 'forward', 'secondary'] as [string, string, string]] : []),
        ...(offersHandOver(c) ? [['Hand over', 'hand over', 'secondary'] as [string, string, string]] : [])]),
    ].join('\n');
  }
  return cardSource(c);
}

/**
 * The agents a guidance card lists: those online now, and each agent the person has unticked that has since gone offline,
 * so the choice stays on screen and can be changed again. `unticked` remembers them, since ticking one back must not drop
 * it from the list and from the answer.
 */
export function listedAgents(s: Pick<InboxState, 'presence'>, picked: Record<string, boolean> = {}, unticked: Set<string> = new Set()): string[] {
  const online = onlineAgents(s);
  for (const a of Object.keys(picked)) if (picked[a] === false) unticked.add(a);
  return [...online, ...[...unticked].filter((a) => !online.includes(a)).sort()];
}

/** The agents online now, as a guidance card lists them. */
export function onlineAgents(s: Pick<InboxState, 'presence'>): string[] {
  return Object.values(s.presence).filter((p) => p.online && p.agent !== 'system').map((p) => p.agent).sort();
}

const time = (t: number): string => new Date(t).toLocaleTimeString();
const sizeText = (n?: number): string => (n == null ? '' : n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const TEXT_FILE = /^(text\/(markdown|plain|csv)|application\/json)$/;

export class CardView {
  /** The whole card, from GET /v1/cards/<id>, with its answer and the card it follows. */
  card: Card;
  saved: Answer | undefined;
  earlier: { card: Card; answer?: Answer | undefined } | undefined;
  readonly host: CardViewHost;
  readonly store = new FormStore();
  /** The agents the person unticked on a guidance card, kept while the card is open. */
  readonly unticked = new Set<string>();
  readonly ui = new Map<string, unknown>();
  readonly errors = new Map<string, string>();
  /** The public key of each secret field on the card, by field name, as the last draw found them. */
  readonly secrets = new Map<string, string>();
  /** Every field this view ever drew as a secret. The store keeps what was typed there after a revision drops or
   * renames the field, and that plain text must never leave, sealed or not. */
  private readonly everSecret = new Set<string>();
  /** Each secret_access field on the card, by field name, as the last draw found them. */
  readonly access: BodyContext['access'] = new Map();
  /** The secrets this agent holds, as GET /v1/cards/<id> lists them: metadata only, and live records only. */
  holdings: SecretInfo[] = [];
  /** The live records a value sent on this card would replace, as GET /v1/cards/<id> lists them: the agent already
   * holds the same name from another card, so the person replaces one deliberately. */
  replaces: CardReplace[] = [];
  /** What the line under the presence pill reads: the card's start request and the spawner that serves its host. */
  start: StartView | undefined;
  focus: string | undefined;
  /** Where the focus goes at the first draw, when the card was entered before it had stops. */
  private pendingFocus: 'first' | 'last' | undefined;
  widgets = new Map<string, Widget>();
  doc: Doc = new Doc(40);
  /** A line the view shows above the form after an action, such as an error from the inbox. */
  notice: { text: string; style: 'warn' | 'ok' } | undefined;
  private renderer: BodyRenderer | undefined;

  constructor(card: Card, host: CardViewHost) {
    this.card = card;
    this.host = host;
  }

  /** The values and comment the page would send for what the person filled in. */
  answer(): { values: Record<string, unknown>; comment: string } {
    const { values, comment } = formValues(this.store.data);
    return { values: answerValues(this.card, values), comment };
  }

  /** The answer to send: each secret field sealed with its public key, and an empty one left out. */
  async sealedAnswer(): Promise<{ values: Record<string, unknown>; comment: string }> {
    const { values, comment } = this.answer();
    for (const name of this.everSecret) {
      const typed = values[name];
      delete values[name];
      // A secret_access field answers a grant or a decline, and seals only a value the person chose to type.
      const access = this.access.get(name);
      const choice = access?.choice();
      if (access && choice?.pick !== 'type') {
        const v = accessValue(choice, access.candidates, Date.now());
        if (v) values[name] = v;
        continue;
      }
      const key = this.secrets.get(name);
      if (key !== undefined && typeof typed === 'string' && typed) {
        const { seal } = await import('../../web/sealed.js');
        values[name] = await seal(JSON.parse(key) as JsonWebKey, typed);
      }
    }
    return { values, comment };
  }

  /** The answer a forward or a hand-over takes with it: null for an empty form, and null with `stays` when a field acts
   * for the asking session alone, as the page decides it. */
  passing(): { answer: PassingAnswer | null; stays: boolean } {
    const { values, comment } = this.answer();
    const approvals = (this.card.approvals ?? []).map((_, i) => `approval_${i}`);
    const acting = [...(this.card.privileged ?? []), ...(this.card.otp ?? []), ...approvals];
    // Only the fields on the card now count, since a revision may have dropped one the person filled in. A secret_access
    // field counts once it would send something: a grant, a decline, or a value typed under "Type a value".
    const filled = (name: string): boolean => {
      const access = this.access.get(name);
      const choice = access?.choice();
      return access && choice?.pick !== 'type' ? accessValue(choice, access.candidates, Date.now()) !== undefined : isFilled(values[name]);
    };
    const stays = [...this.secrets.keys()].some(filled) || acting.some((name) => isFilled(values[name]));
    if (stays) return { answer: null, stays };
    for (const name of this.everSecret) delete values[name];
    // The store keeps what was filled into a field a revision has since dropped. The inbox leaves that behind, so the
    // dialog counts only the fields the card has now.
    const placed = new Set([...bodyFields(terminalSource(this.card, [])).map((f) => f.name), ...approvals]);
    for (const name of Object.keys(values)) if (!placed.has(name)) delete values[name];
    return { answer: comment || isFilled(values) ? { values, comment, version: this.card.version } : null, stays };
  }

  /** What a dismissal records: the answer without the secret fields, which a dismissal never seals. */
  draft(): { values: Record<string, unknown>; comment: string } {
    const { values, comment } = this.answer();
    for (const name of this.everSecret) delete values[name];
    return { values, comment };
  }

  /** The Tab stops, in order. */
  stops(): string[] {
    return this.doc.stops.map((s) => s.id).filter((id) => this.widgets.has(id));
  }

  /** Move the focus to the next or previous stop. False at either end, so the client can move to the list. */
  move(dir: 1 | -1, wrap = false): boolean {
    const ids = this.stops();
    if (!ids.length) return false;
    const i = this.focus ? ids.indexOf(this.focus) : -1;
    const j = i < 0 ? (dir > 0 ? 0 : ids.length - 1) : i + dir;
    if (j < 0 || j >= ids.length) {
      if (!wrap) return false;
      this.focus = ids[(j + ids.length) % ids.length];
      return true;
    }
    this.focus = ids[j];
    return true;
  }

  /** The first field of the card's form, where the person starts to answer. */
  focusFirstField(): void {
    const ids = this.stops();
    // A card that has not drawn has no stops yet, so its first draw places the focus.
    if (!ids.length) { this.pendingFocus = 'first'; return; }
    this.focus = ids.find((id) => id.startsWith('field:')) ?? ids.find((id) => id.startsWith('button:')) ?? ids[0];
  }

  /** Focus the last stop, as Shift+Tab from the list does. */
  focusLastStop(): void {
    const ids = this.stops();
    if (!ids.length) { this.pendingFocus = 'last'; return; }
    this.focus = ids.at(-1);
  }

  focused(): Widget | undefined {
    return this.focus ? this.widgets.get(this.focus) : undefined;
  }

  key(ev: KeyEvent): boolean {
    return this.focused()?.key?.(ev) ?? false;
  }

  paste(text: string): boolean {
    const w = this.focused();
    if (!w?.paste) return false;
    w.paste(text);
    return true;
  }

  /** A click on a target the last drawing placed. */
  click(target: string, row: number, col: number): void {
    const [id, part] = target.split('#') as [string, string | undefined];
    // A field id has a slash and can hold #, so look for the longest widget id the target starts with.
    const widget = this.widgets.get(target) ?? [...this.widgets.values()].filter((w) => target.startsWith(`${w.id}#`)).sort((a, b) => b.id.length - a.id.length)[0] ?? this.widgets.get(id);
    if (widget) {
      this.focus = widget.id;
      widget.click?.(widget.id === target ? undefined : target.slice(widget.id.length + 1) || part, row, col);
      return;
    }
    if (/^(url|session|card):/.test(target)) {
      this.focus = target;
      this.host.act(this, { kind: 'open', target });
    }
  }

  /** Draw the card at a width. Builds the Tab stops and the click targets as it goes. */
  build(width: number, s: InboxState, q: Queue): Doc {
    const card = this.card;
    const theme = this.host.theme;
    const { s: st, g } = theme;
    const doc = new Doc(width);
    this.widgets = new Map();
    // A revision may drop or rename a secret field, so the draw finds the fields again.
    this.secrets.clear();
    this.access.clear();
    // Each link with the line its paragraph starts on, so Tab scrolls to the link.
    const links: { t: string; line: number }[] = [];
    const md: MdContext = {
      theme,
      cardTitle: (id) => q.byId[id]?.title,
      focused: this.focus,
      onLink: (t) => { if (!links.some((l) => l.t === t)) links.push({ t, line: doc.lines.length }); },
    };
    // A link is a Tab stop too, so the keyboard reaches every session link.
    const linkStops = () => {
      for (const { t, line } of links.splice(0)) {
        if (this.widgets.has(t)) continue;
        this.widgets.set(t, { id: t, key: (ev) => { if (ev.name === 'enter' || ev.name === 'space') { this.host.act(this, { kind: 'open', target: t }); return true; } return false; }, click: () => this.host.act(this, { kind: 'open', target: t }) });
        const at = Math.min(line, Math.max(0, doc.lines.length - 1));
        doc.stops.push({ id: t, top: at, bottom: at });
      }
    };
    const button = (id: string, label: string, run: () => void, style: Style = {}): Span => {
      this.widgets.set(id, { id, key: (ev) => { if ((ev.name === 'enter' || ev.name === 'space') && !ev.ctrl) { run(); return true; } return false; }, click: run });
      return { text: `[ ${label} ]`, style: { ...style, ...(this.focus === id ? { inverse: true } : {}) }, target: id };
    };
    const stopLine = (ids: string[], spans: Span[]) => {
      for (const id of ids) doc.begin(id);
      doc.para(spans);
      for (const id of ids) doc.end(id);
    };
    const toggle = (id: string, label: string): boolean => {
      const open = this.ui.get(id) === true;
      this.widgets.set(id, { id, key: (ev) => { if (ev.name === 'enter' || ev.name === 'space') { this.ui.set(id, !open); return true; } return false; }, click: () => this.ui.set(id, !open) });
      stopLine([id], [{ text: `${open ? g.open : g.shut} `, style: st.accent, target: id }, { text: label, style: { ...st.link, ...(this.focus === id ? { inverse: true } : {}) }, target: id }]);
      return open;
    };

    // The queue reads the card's summary, which has its state.
    const sum = q.byId[card.id];
    const state = sum ? q.st(sum) : card.closed ? 'closed' : 'open';
    const a = this.saved;
    const level = (s.levels ?? []).find((l) => l.id === (sum ? q.levelOf(sum) : card.priority));
    if (state === 'closed' && card.closed) {
      stopLine(['closed:next'], [
        { text: `[${CLOSED_LABEL[card.closed.kind] ?? 'Closed'}] `, style: st.warn },
        { text: `${sanitize(card.closed.outcome)} ` },
        button('closed:next', 'Next card', () => this.host.act(this, { kind: 'assistant', message: 'skip' })),
      ]);
      doc.gap();
    }

    // The meta line: the level with its symbol, the ask mark, the agent's status, a warning state, presence, and the age at the right.
    const meta: Span[] = [{ text: `${g.waiting} ${sanitize(level?.label ?? q.label(sum ? q.levelOf(sum) : card.priority))}`, style: theme.level(level?.color) }];
    // The card that answers the inbox's ask reads as asked for, in the dim color of the level's own label.
    if (card.asked) meta.push({ text: '  ' }, { text: 'asked for', style: st.dim });
    if (card.status) meta.push({ text: '  ' }, { text: `[${sanitize(card.status)}]`, style: st.dim });
    if (['in-triage', 'held'].includes(state)) meta.push({ text: '  ' }, { text: `Warning: ${STATE_LABEL[state]}`, style: st.warn });
    const pres = presenceOf(sum ?? card, s);
    // An orphaned card's one notice goes on its own line, since it says more than fits beside the level.
    if (pres && state !== 'orphaned') meta.push({ text: '  ' }, { text: `${pres[0] === 'on' ? g.read : pres[0] === 'busy' ? g.delivered : g.stored} ${sanitize(pres[1].split(':')[0] ?? '')}`, style: pres[0] === 'on' ? st.ok : st.dim });
    const age = cardAge(this.host.now() - card.createdAt);
    const metaW = meta.reduce((w, x) => w + textWidth(x.text), 0);
    if (metaW + 2 + textWidth(age) <= width) meta.push({ text: ' '.repeat(width - metaW - textWidth(age)) }, { text: age, style: st.dim });
    else meta.push({ text: `  ${age}`, style: st.dim });
    doc.para(meta);
    if (pres && state === 'orphaned') doc.para([{ text: sanitize(pres[1]), style: st.warn }]);
    // Under the pill, what happens to the answer of a session with no connection, as the page says it.
    const line = this.start && !card.archivedAt ? startLine({ ...this.start, presence: s.presence[card.agent], answered: !!(a && !a.deliveredAt), delivered: !!a?.deliveredAt, time: (t) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) }) : undefined;
    if (line) doc.para([{ text: sanitize(line.text), style: line.tone === 'fail' ? st.warn : line.tone === 'note' ? st.ok : st.dim }]);
    // A move the person handed over, with a note, shows the note under the line, as the page does.
    for (const r of reassignments(card, s.cards, s.presence)) {
      doc.para([{ text: sanitize(r.text), style: st.dim }]);
      if (r.note) doc.para([{ text: sanitize(r.note), style: st.dim }]);
    }

    const tr = card.triage;
    if (tr && tr.state === 'passed' && /did not answer|failed/.test(tr.reason ?? '')) doc.para([{ text: `Note: Triage did not check this card: ${sanitize(tr.reason ?? '')}`, style: st.dim }]);
    if (tr && (tr.state === 'held' || tr.state === 'returned')) {
      const spans: Span[] = [{ text: `Warning: ${sanitize(tr.by ?? 'An extension')} ${tr.state === 'held' ? 'held this card' : 'sent this card back'}: ${sanitize(tr.reason ?? 'no reason given')} `, style: st.warn }];
      if (tr.state === 'held') { spans.push(button('meta:release', 'Release', () => this.host.act(this, { kind: 'api', path: `/v1/cards/${encodeURIComponent(card.id)}/release` }))); stopLine(['meta:release'], spans); } else doc.para(spans);
    }
    const who = attribution(card, s.presence);
    if (who.from) doc.para([{ text: `From ${sanitize(who.from)}`, style: st.dim }]);
    const o = card.origin ?? {};
    // The Open session button lives on this line, so a card that can open its session draws it even when the From line
    // already named everything the line would say.
    if (who.where || who.herdr || (o.herdrPane && card.kind !== 'blocked')) {
      if (who.where) doc.para([{ text: sanitize(who.where), style: st.dim }]);
      const spans: Span[] = who.herdr ? [{ text: `herdr: ${sanitize(who.herdr)} `, style: st.dim }] : [];
      if (o.herdrPane && card.kind !== 'blocked') { spans.push(button('meta:open', 'Open session', () => this.host.act(this, { kind: 'api', path: `/v1/cards/${encodeURIComponent(card.id)}/open` }))); stopLine(['meta:open'], spans); } else if (spans.length) doc.para(spans);
    }
    const followed = card.followedBy ? q.byId[card.followedBy] : undefined;
    if (followed) { const t = `card:${followed.id}`; md.onLink?.(t); doc.para([{ text: 'Followed by ', style: st.dim }, { text: sanitize(followed.title), style: { ...st.link, ...(this.focus === t ? { inverse: true } : {}) }, target: t }]); linkStops(); }
    // Replies agents sent before linked follow-ups stay on the card. No new reply can appear.
    for (const r of card.replies.slice().reverse()) {
      doc.gap();
      doc.para([{ text: `Agent reply · ${time(r.at)}`, style: st.bold }]);
      markdown(doc, r.text, md);
      linkStops();
    }
    if (a) { doc.gap(); doc.para([{ text: 'Your answer: ', style: { ...st.ok, bold: true } }, { text: sanitize(describe(card, a)), style: st.ok }]); }
    if (this.notice) { doc.gap(); doc.para([{ text: sanitize(this.notice.text), style: this.notice.style === 'warn' ? st.error : st.ok }]); }

    doc.gap();
    doc.para([{ text: sanitize(card.title), style: { ...st.title, ...(theme.caps.color ? {} : { underline: true }) } }]);
    if (!card.broadcast && card.text) { doc.gap(); markdown(doc, card.text, md); linkStops(); }
    if (card.broadcast && !card.closed) this.guidance(doc, toggle, s);
    // A recommendation that names one of the options shows inside that option, as on the page.
    const recommends = recommendedOptions(card);
    if (card.recommendation && !recommends.inside) {
      doc.gap();
      const bar: Span[] = [{ text: `${g.quote} `, style: st.accent }];
      doc.para([{ text: 'Recommendation', style: { ...st.accent, bold: true } }], { first: bar, rest: bar });
      const rec = new Doc(width - 2);
      markdown(rec, card.recommendation, md);
      for (const l of rec.lines) doc.push({ spans: [...bar, ...l.spans] });
      linkStops();
    }
    if (card.attachments?.length) {
      doc.gap();
      for (const f of card.attachments) this.file(doc, f, md);
      linkStops();
    }
    // What the inbox knows about the card goes after its content, so nothing splits the text from the body.
    let inboxDrawn = false;
    const inboxParts = (): void => {
      if (inboxDrawn) return;
      inboxDrawn = true;
      this.changes(doc, toggle);
      this.pushback(doc, toggle);
      doc.gap();
    };

    doc.gap();
    if (card.html !== undefined) {
      const t = `url:${this.host.address(card.id)}`;
      md.onLink?.(t);
      doc.para([{ text: 'This card brings its own HTML and scripts, which the terminal does not run. Open it in the browser to see it: ', style: st.warn }, { text: this.host.address(card.id), style: { ...st.link, link: this.host.address(card.id), ...(this.focus === t ? { inverse: true } : {}) }, target: t }]);
      linkStops();
      doc.gap();
    }
    const ctx: BodyContext = {
      theme, md, store: this.store, ui: this.ui, errors: this.errors, focused: this.focus, widgets: this.widgets, secrets: this.secrets, access: this.access,
      address: this.host.address(card.id),
      otpHolder: card.otpHolder,
      nowhere: sealedNowhere(card) ?? undefined,
      beforeAnswer: inboxParts,
      onAction: (action) => this.host.act(this, action),
      recommended: {
        ...Object.fromEntries(Object.entries(questionRecommendations(card)).map(([name, values]) => [name, { values }])),
        choice: { values: (card.options ?? []).filter((o) => recommends.ids.includes(optionId(o))).map(optionValue), text: recommends.text },
      },
    };
    // A body stored before the inbox checked bodies may not draw whole: the inbox sends what the page draws in its place.
    if (card.bodyFallback) doc.para([{ text: 'Warning: part of this card did not draw, because its body has an error. The source from that error on is at the end of the card.', style: st.warn }]);
    // A name this card asks for that the agent already holds from another card: a value sent here replaces it, and the
    // person reads that before the field rather than learning it from the agent's next command. An answered card takes
    // no new value, so it says nothing about replacing one.
    for (const r of this.saved ? [] : this.replaces) {
      const from = s.cards.find((c) => c.id === r.secret.card)?.title ?? r.secret.card;
      doc.para([{ text: `The agent already holds ${sanitize(r.secret.name)} from "${sanitize(from)}" until ${time(r.secret.expiresAt)}: a value you send here replaces it.`, style: st.warn }]);
    }

    const result = parse(terminalSource(card.bodyFallback ? { ...card, body: card.bodyFallback.body } : card, s.cards, listedAgents(s, (this.store.get('broadcast', 'agents') ?? {}) as Record<string, boolean>, this.unticked), s.presence));
    if (!result) { inboxParts(); doc.para([{ text: 'Loading the form…', style: st.dim }]); }
    else {
      this.renderer = new BodyRenderer(doc, ctx);
      this.renderer.render(result);
      for (const name of this.secrets.keys()) this.everSecret.add(name);
      // A body that drew no parts of its own to put them between gets them after it.
      inboxParts();
      linkStops();
    }

    // What this agent holds, so the person sees it on the card they are already reading. The terminal lists it; the
    // page and `your-attention secret list` take one back.
    if (this.holdings.length) {
      doc.gap();
      doc.para([{ text: 'Secrets this agent holds', style: { ...st.dim, bold: true } }]);
      for (const held of this.holdings) {
        const from = held.card === card.id ? 'this card' : s.cards.find((c) => c.id === held.card)?.title ?? held.card;
        const source = held.source ? `, from ${sanitize(held.source.name)} on ${sanitize(held.source.instance)}` : '';
        doc.para([{ text: `${sanitize(held.name)}  received ${time(held.receivedAt)}, from "${sanitize(from)}", until ${time(held.expiresAt)}${source}`, style: st.dim }], { first: [{ text: '  • ', style: st.dim }] });
      }
    }

    if (a) {
      doc.gap();
      const spans: Span[] = [
        { text: `${g.stored} Stored at ${time(a.savedAt)}`, style: st.ok },
        { text: `  ${a.deliveredAt ? g.delivered : g.stored} ${a.deliveredAt ? `Delivered at ${time(a.deliveredAt)}` : a.held ? 'Held for the next session' : a.undelivered ? 'Not delivered yet' : 'Not delivered yet: its session is not connected'}`, style: a.deliveredAt ? st.ok : st.dim },
        { text: `  ${a.readAt ? g.read : g.stored} ${a.readAt ? `Read by the agent at ${time(a.readAt)}` : 'Not read by the agent yet'}`, style: a.readAt ? st.ok : st.dim },
      ];
      if (!a.readAt) {
        spans.push({ text: '  ' }, button('meta:force', a.forcedAt ? `Force-sent at ${time(a.forcedAt)}. Send again` : 'Force-send', () => this.host.act(this, { kind: 'api', path: `/v1/cards/${encodeURIComponent(card.id)}/force` })));
        stopLine(['meta:force'], spans);
      } else doc.para(spans);
      // The person sees why no agent heard of their answer, as the page says it.
      if (a.undelivered || a.held) doc.para([{ text: sanitize(waitingAnswer(a)), style: st.warn }]);
    }
    const backlinks = s.cards.filter((c) => c.id !== card.id && (c.links ?? []).includes(card.id));
    if (backlinks.length) {
      doc.gap();
      const spans: Span[] = [{ text: 'Linked from ', style: st.dim }];
      backlinks.forEach((c, i) => { const t = `card:${c.id}`; md.onLink?.(t); if (i) spans.push({ text: ', ' }); spans.push({ text: sanitize(c.title), style: { ...st.link, ...(this.focus === t ? { inverse: true } : {}) }, target: t }); });
      doc.para(spans);
      linkStops();
    }
    const prev = card.follows ? this.earlier?.card : undefined;
    if (prev) {
      doc.gap();
      if (toggle('meta:earlier', 'The card before this one, and your answer')) {
        const t = `card:${prev.id}`;
        md.onLink?.(t);
        doc.para([{ text: sanitize(prev.title), style: { ...st.link, bold: true, ...(this.focus === t ? { inverse: true } : {}) }, target: t }], { first: [{ text: '  ' }] });
        linkStops();
        if (prev.text) doc.para([{ text: sanitize(prev.text) }], { first: [{ text: '  ' }] });
        const before = this.earlier?.answer;
        doc.para([{ text: before ? sanitize(describe(prev, before)) : 'You did not answer it.', style: st.ok }], { first: [{ text: '  ' }] });
      }
    }
    // Keep the focus on a stop that still exists, such as after a revision dropped a field.
    if (this.focus && !this.widgets.has(this.focus)) this.focus = undefined;
    this.doc = doc;
    const pending = this.pendingFocus;
    this.pendingFocus = undefined;
    if (pending === 'first') this.focusFirstField();
    else if (pending === 'last') this.focusLastStop();
    return doc;
  }

  /** One attached file: its name, type and size, and in place the text of Markdown, CSV, JSON and plain files. */
  private file(doc: Doc, f: Attachment, md: MdContext): void {
    const { s: st, g } = this.host.theme;
    const image = /^image\//.test(f.type);
    const url = f.id ? `${this.host.address(this.card.id)}` : /^https:\/\//i.test(f.url ?? '') ? f.url! : '';
    const t = url ? linkTarget(url) : undefined;
    if (t) md.onLink?.(t);
    const label = image ? `[image] ${sanitize(f.alt || f.name)}` : `[file] ${sanitize(f.name)}`;
    doc.para([
      { text: label, style: { ...(t ? st.link : {}), ...(t && f.url ? { link: f.url } : {}), ...(this.focus === t ? { inverse: true } : {}) }, target: t },
      { text: `  ${[f.type, sizeText(f.size)].filter(Boolean).join(' · ')}`, style: st.dim },
    ]);
    if (!TEXT_FILE.test(f.type)) return;
    const text = this.host.fileText(f);
    if (text === undefined) { doc.para([{ text: `  Loading ${sanitize(f.name)}${g.ellipsis}`, style: st.dim }]); return; }
    const sub = new Doc(doc.width - 2);
    if (f.type === 'text/markdown') markdown(sub, text, md);
    else if (f.type === 'application/json') { let pretty = text; try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch { /* shown as it is */ } codeBlock(sub, pretty, [], this.host.theme); }
    else if (f.type === 'text/csv') {
      const rows = text.trim().split(/\r?\n/).slice(0, 200).map((l) => l.split(',').map((c) => [{ text: sanitize(c) }]));
      table(sub, rows, [], this.host.theme);
    } else codeBlock(sub, text, [], this.host.theme);
    for (const l of sub.lines) doc.push({ spans: [{ text: '  ' }, ...l.spans] });
  }

  /** A guidance proposal as a diff against the current guidance, as the page shows it: the unchanged lines collapse
   * behind a toggle, and a note says when the guidance changed after the agent proposed the text. */
  private guidance(doc: Doc, toggle: (id: string, label: string) => boolean, s: InboxState): void {
    const { s: st } = this.host.theme;
    const b = this.card.broadcast!;
    const current = s.guidance ?? b.base ?? { text: '', version: 0 };
    // A proposal of edits arrives with its text derived from the guidance stored now, as on the page.
    const changed = !b.edits && !b.release && !!(b.base && s.guidance && b.base.version !== s.guidance.version);
    const rows = guidanceDiff(current.text, b.text ?? current.text, changed ? b.base!.text : undefined);
    const same = rows.filter((r) => r.kind === 'same').length;
    doc.gap();
    doc.para([{ text: `${b.release ? 'A release proposes' : b.from ? `${sanitize(agentName(b.from, s.cards, s.presence))} proposes` : 'Proposed'} changes to card guidance version ${current.version}`, style: st.dim }]);
    if (b.message) { doc.gap(); doc.para([{ text: sanitize(b.message) }]); }
    if (b.stale) doc.para([{ text: `Warning: this proposal no longer applies, because the guidance changed after the agent proposed it: ${sanitize(b.stale)}. Approving changes nothing, and the agent hears why.`, style: st.warn }]);
    else if (b.edits) doc.para([{ text: `The agent proposes ${b.edits.length === 1 ? 'one edit' : `${b.edits.length} edits`}. Approving applies ${b.edits.length === 1 ? 'it' : 'them'} to the guidance as it is then, so the rest of the text stays as it is.`, style: st.dim }]);
    else if (!b.release) doc.para([{ text: 'The agent proposes a whole new text: approving replaces every rule with it.', style: st.dim }]);
    if (changed) doc.para([{ text: `Warning: the guidance changed after the agent proposed this text. The proposal starts from version ${b.base!.version}, and the guidance is now version ${s.guidance!.version}. Approving removes the lines marked as added after the proposal.`, style: st.warn }]);
    // An edit proposal derived from an older version than the state holds is fetched again at once, and a stale one
    // changes nothing, so neither draws a diff, as on the page.
    const behind = !!(s.guidance && (b.edits ? b.base && b.base.version !== s.guidance.version : b.release && b.against !== s.guidance.version));
    if (behind && !b.stale) doc.para([{ text: `Warning: the guidance changed to version ${s.guidance!.version} since this copy of the card. ${b.release ? 'The passages are checked again' : 'The diff shows again'} once the card is read against it, and Approve and send waits until then.`, style: st.warn }]);
    if (b.release) { this.release(doc, b.release, behind); return; }
    if (b.stale || behind) return;
    const whole = same > 0 && toggle('meta:guidance-full', `Show the full text (${same} unchanged line${same === 1 ? '' : 's'})`);
    if (same === rows.length && !whole) { doc.para([{ text: 'The proposal matches the current guidance.', style: st.dim }]); return; }
    for (let k = 0; k < rows.length; k++) {
      const r = rows[k]!;
      if (r.kind === 'same' && !whole) {
        let n = k;
        while (n < rows.length && rows[n]!.kind === 'same') n++;
        doc.para([{ text: `  ${n - k} unchanged line${n - k === 1 ? '' : 's'}`, style: st.dim }]);
        k = n - 1;
        continue;
      }
      const style = r.kind === 'del' ? st.warn : r.kind === 'add' ? st.ok : {};
      const sign = r.kind === 'del' ? '− ' : r.kind === 'add' ? '+ ' : '  ';
      const words: Span[] = r.words
        ? r.words.map(([w, marked]) => ({ text: sanitize(w), style: marked && w.trim() ? { ...style, bold: true, underline: true } : style }))
        : [{ text: sanitize(r.text), style }];
      doc.para([{ text: sign, style }, ...words, ...(r.undone ? [{ text: ' (added after the proposal)', style: st.dim }] : [])]);
    }
  }

  /** The changed passages of a release by version: the old text dim behind a bar, then the new text. */
  private release(doc: Doc, changes: ReleaseChange[], behind: boolean): void {
    const { s: st, g } = this.host.theme;
    const bar: Span[] = [{ text: `${g.quote} `, style: st.dim }];
    for (const c of changes) {
      doc.gap();
      doc.para([{ text: `Version ${c.version}`, style: st.bold }]);
      doc.para([{ text: sanitize(c.reason) }]);
      for (const e of c.edits) {
        doc.gap();
        for (const line of e.old.split('\n')) doc.para([{ text: sanitize(line), style: st.dim }], { first: bar, rest: bar });
        for (const line of e.new.split('\n')) doc.para([{ text: sanitize(line), style: st.ok }]);
        if (!behind && e.state) doc.para([{ text: PASSAGE_STATE[e.state], style: st.warn }]);
      }
    }
  }

  /** Each time triage pushed back on the card, the reason it gave and what the agent said about it, behind a toggle. */
  private pushback(doc: Doc, toggle: (id: string, label: string) => boolean): void {
    const { s: st } = this.host.theme;
    const list = this.card.pushback ?? [];
    if (!list.length) return;
    const answered = list.filter((p) => p.feedback).length;
    doc.gap();
    if (!toggle('meta:pushback', `Triage pushback (${list.length})${answered ? `, agent feedback on ${answered}` : ''}`)) return;
    const indent = { first: [{ text: '  ' }], rest: [{ text: '  ' }] };
    const deeper = { first: [{ text: '    ' }], rest: [{ text: '    ' }] };
    for (const p of list) {
      doc.para([{ text: `Version ${p.version}: ${sanitize(p.by)} ${p.kind === 'advice' ? 'passed it with advice' : 'sent it back'} at ${time(p.at)}`, style: st.bold }], indent);
      doc.para([{ text: sanitize(p.reason) }], indent);
      const f = p.feedback;
      if (!f) { doc.para([{ text: 'No feedback from the agent on this one.', style: st.dim }], deeper); continue; }
      doc.para([{ text: `The agent ${FEEDBACK_WORD[f.verdict]} at ${time(f.at)}`, style: st.dim }], deeper);
      if (f.comment) doc.para([{ text: sanitize(f.comment) }], deeper);
      for (const x of f.findings ?? []) doc.para([{ text: `${x.index !== undefined ? `Finding ${x.index}` : `"${sanitize(x.quote ?? '')}"`}: ${FEEDBACK_WORD[x.verdict]}${x.comment ? `. ${sanitize(x.comment)}` : ''}` }], deeper);
    }
  }

  /** What changed, edit by edit, behind a toggle as the page shows it. */
  private changes(doc: Doc, toggle: (id: string, label: string) => boolean): void {
    const { s: st } = this.host.theme;
    const steps = changeSteps(this.card);
    if (!steps.length) return;
    doc.gap();
    if (!toggle('meta:changes', steps.length === 1 ? 'What changed in the last edit' : `What changed, edit by edit (${steps.length} edits)`)) return;
    for (const step of steps) {
      doc.para([{ text: `Version ${step.version}`, style: st.bold }], { first: [{ text: '  ' }] });
      for (const f of step.fields) {
        doc.para([{ text: f.label, style: st.dim }], { first: [{ text: '  ' }] });
        for (const l of f.removed) doc.para([{ text: `− ${sanitize(l)}`, style: st.warn }], { first: [{ text: '    ' }] });
        for (const l of f.added) doc.para([{ text: `+ ${sanitize(l)}`, style: st.ok }], { first: [{ text: '    ' }] });
      }
    }
  }
}
