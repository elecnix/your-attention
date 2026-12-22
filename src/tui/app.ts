// `your-attention tui`: the inbox page, full screen in a terminal. It reads the inbox as the owner, follows it live,
// and answers cards with the values the page would send. web/app.js is the model for each behavior here: which card
// opens, and what Skip for now and Send answer do.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { agentList, harnessName } from '../../web/agents.js';
import { cardDetails } from '../../web/details.js';
import { after, agentName, buildQueue, type InboxState, type Queue } from '../../web/queue.js';
import { settingsWrites } from '../../web/settings-writes.js';
import type { CardSummary } from '../core/summary.ts';
import type { Attachment, Pin } from '../core/types.ts';
import { notOwnerAdvice } from '../client.ts';
import { homeDir, writePrivate } from '../node/home.ts';
import { ApiError, InboxApi, ownerConfig } from './api.ts';
import { loadParser, parserReady, type Action } from './body.ts';
import { CardView, listedAgents, type CardViewHost } from './cardview.ts';
import type { Hit } from './doc.ts';
import type { InputEvent, KeyEvent, MouseEvent } from './input.ts';
import { newPass, passKey, passText, type Pass } from './pass.ts';
import { encodeFrame, type Grid } from './screen.ts';
import { Terminal, type TerminalIo } from './terminal.ts';
import { detectCaps, makeTheme } from './theme.ts';
import { drawFrame, settleEnter, type Frame, type Model } from './view.ts';

export interface TuiOptions {
  env: NodeJS.ProcessEnv;
  io: TerminalIo;
  mono?: boolean;
  ascii?: boolean;
}

/** The buttons Ctrl+Enter and Ctrl+S press, in the order the page's cards offer them. */
const SEND_BUTTONS = ['button:Send answer', 'button:Press it in the session', 'button:Approve and send'];

export async function runTui(opts: TuiOptions): Promise<number> {
  const found = ownerConfig(opts.env);
  if (typeof found === 'string') { process.stderr.write(`${found}\n`); return 1; }
  const config = found;
  const trace = opts.env['YOUR_ATTENTION_TUI_TRACE'];
  const mark = (event: string, data: Record<string, unknown> = {}) => {
    if (trace) fs.appendFileSync(trace, `${JSON.stringify({ event, ms: Math.round(performance.now() * 10) / 10, ...data })}\n`);
  };
  const theme = makeTheme(detectCaps(opts.env, { mono: opts.mono, ascii: opts.ascii }));
  const api = new InboxApi(config);
  const term = new Terminal(opts.io, opts.env['YOUR_ATTENTION_TUI_SIZE']);
  const remote = !!opts.env['SSH_CONNECTION'];
  // The groups this device collapsed, kept in the home directory by inbox, as the page keeps them in its local storage.
  const prefsFile = path.join(homeDir(), 'tui.json');
  const collapsed = new Set<string>(readCollapsed(prefsFile, config.url));

  const m: Model = {
    theme, width: term.cols, height: term.rows, state: null, queue: null, current: null, view: null, zone: 'list',
    listScroll: 0, cardScroll: 0, groupBy: 'none', collapsed, fresh: new Set(), connected: false, connecting: true, blank: 'Loading the inbox…',
    help: false, cleared: false, now: Date.now(),
  };
  let focus: string | null = null;
  let pinned: string | null = null;
  /** The pins the inbox holds, oldest first: a tag pin as [key, value], an agent pin as {agent}. */
  let pins: Pin[] = [];
  let known: Set<string> | null = null;
  const views = new Map<string, CardView>();
  // GET /v1/state sends summaries. The card on screen, the one after it and the one it follows load whole, ahead of time.
  const details = cardDetails((id) => api.card(id), () => { pick(); schedule(); });
  const scrolls = new Map<string, number>();
  const files = new Map<string, string | null>();
  let frame: Frame | null = null;
  let last: Grid | null = null;
  let dirty = false;
  let firstPaint = false;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let pinTyped = '';
  let confirmAction: (() => void) | undefined;
  let reported: string | null | undefined;
  let frames = 0;
  let slowest = 0;
  let done: (code: number) => void = () => {};
  const finished = new Promise<number>((r) => { done = r; });

  const status = (text: string, kind: 'info' | 'ok' | 'warn' = 'info', ms = 4000) => {
    m.status = { text, kind };
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { m.status = undefined; schedule(); }, ms);
    schedule();
  };

  /** Collapse or open a group, and keep the choice on this device. Its cards then leave the queue order, so Skip
   * for now and the card after an answer pass over them, as on the page. */
  const toggleCollapse = (id: string) => {
    if (m.collapsed.has(id)) m.collapsed.delete(id); else m.collapsed.add(id);
    try { writeCollapsed(prefsFile, config.url, m.collapsed); } catch { /* the choice still holds for this run */ }
    if (m.state) m.queue = buildQueue(m.state, m.groupBy, pins, m.collapsed) as Queue;
    status(m.collapsed.has(id) ? 'Group collapsed.' : 'Group opened.');
    pick();
    schedule();
  };

  const address = (id: string) => `${config.url}/#card=${encodeURIComponent(id)}`;
  const open = (url: string) => {
    if (remote) { status(`Open this address: ${url}`, 'info', 10_000); return; }
    const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    execFile(opener, [url], (err) => status(err ? `Could not open ${url}: ${err.message}` : `Opened ${url}`, err ? 'warn' : 'info'));
  };

  const host: CardViewHost = {
    theme,
    address,
    now: () => Date.now(),
    fileText: (f: Attachment) => {
      if (!f.id) return undefined;
      const have = files.get(f.id);
      if (have !== undefined) return have ?? '';
      files.set(f.id, null);
      api.file(f.id).then((t) => { files.set(f.id!, t); schedule(); }, () => { files.set(f.id!, ''); schedule(); });
      return undefined;
    },
    act: (view, action) => { void act(view, action); },
  };

  /** What a button or link does, as the page's onAction decides it. */
  async function act(view: CardView, action: Action | { kind: 'open'; target: string } | { kind: 'api'; path: string }): Promise<void> {
    const c = view.card;
    if (action.kind === 'url') { open(action.url); return; }
    if (action.kind === 'api') {
      try { await api.post(action.path); status('Done.', 'ok'); } catch (e) { status(`The inbox refused: ${(e as Error).message}`, 'warn'); }
      return;
    }
    if (action.kind === 'open') {
      const [kind, ...rest] = action.target.split(':');
      const target = rest.join(':');
      if (kind === 'card') { go(target); return; }
      if (kind === 'url') { open(target); return; }
      if (kind === 'session') {
        try { await api.post('/v1/focus', { href: target, card: c.id }); status('Opened in herdr.', 'ok'); } catch (e) { status(`Could not open: ${(e as Error).message}`, 'warn'); }
      }
      return;
    }
    const msg = action.message;
    if (msg === 'skip' || msg === 'Skip for now') { skip(); return; }
    if (msg === 'dismiss') { await dismissCurrent(); return; }
    if (msg === 'forward' || msg === 'hand over') { openPass(view, msg === 'forward' ? 'forward' : 'hand-over'); return; }
    if (c.kind === 'blocked' && msg !== 'send answer') {
      try { await api.post(`/v1/cards/${encodeURIComponent(c.id)}/open`); status('Opened the session.', 'ok'); } catch (e) { status(`Could not open the session: ${(e as Error).message}`, 'warn'); }
      return;
    }
    let body: { values: Record<string, unknown>; comment: string; version?: number; key?: unknown };
    if (c.broadcast && !c.closed) {
      // An edit proposal read against an older guidance than the state's shows no diff yet, so approving waits for it.
      const b = c.broadcast;
      const read = b.release ? b.against : b.edits ? b.base?.version : undefined;
      if (msg === 'approve' && !b.stale && read !== undefined && m.state?.guidance && read !== m.state.guidance.version) {
        view.notice = { text: 'Approve and send waits until the diff against the current guidance shows.', style: 'warn' };
        schedule();
        return;
      }
      const picked = (view.store.get('broadcast', 'agents') ?? {}) as Record<string, boolean>;
      const comment = String(view.store.get('broadcast', 'comment') ?? '').trim();
      const wake = ((view.store.get('broadcast', 'wake') ?? {}) as Record<string, boolean>)['wake'] === true;
      const listed = m.state ? listedAgents(m.state, picked, view.unticked) : [];
      const ticked = listed.filter((a) => picked[a] ?? true);
      // Every listed agent ticked is the answer of everyone the inbox knows, offline ones included, so it names none.
      // An agent the person unticked stays listed, even after it goes offline, so it is never ticked here.
      body = { values: { choice: msg === 'approve' ? 'approve' : 'reject', ...(ticked.length === listed.length ? {} : { agents: ticked }), wake }, comment };
    } else {
      try {
        body = { ...(await view.sealedAnswer()), version: c.version };
        // Approving a pairing on a sealed inbox hands the session the inbox's key, sealed to it.
        Object.assign(body, await api.answerExtras(c.id, body.values));
      } catch (e) {
        view.notice = { text: `The secret could not be sealed: ${(e as Error).message}`, style: 'warn' };
        schedule();
        return;
      }
    }
    try {
      await api.post(`/v1/cards/${encodeURIComponent(c.id)}/answer`, body);
    } catch (e) {
      view.notice = { text: `The answer did not go: ${(e as Error).message}`, style: 'warn' };
      schedule();
      return;
    }
    view.notice = undefined;
    status(`Sent your answer to “${c.title}”.`, 'ok');
    answered(c.id);
    await refresh();
  }

  /** Forward or Hand over: the picker opens with what the person filled in, which goes with the card. */
  function openPass(view: CardView, mode: Pass['mode']): void {
    const s = m.state;
    if (!s) return;
    const c = view.card;
    const carried = view.passing();
    m.pass = newPass({
      mode, card: c, ...carried,
      holder: agentName(c.agent, s.cards, s.presence),
      // The agent that has the card is no destination. The ones connected now come first, as agentList orders them.
      agents: agentList(s).filter((a) => a.id !== c.agent).map((a) => ({ id: a.id, name: a.name, facts: [harnessName(a.harness), a.host].filter(Boolean).join(' · '), state: a.online ? 'Connected now' : a.label })),
      // A hand-over with no answer starts its note from the typed comment, as the page's dialog does.
      note: mode === 'hand-over' && !carried.answer ? view.answer().comment : '',
    });
    schedule();
  }

  async function sendPass(p: Pass): Promise<void> {
    const to = p.agents[p.picked];
    if (!to) return;
    p.busy = true;
    p.error = undefined;
    schedule();
    const note = p.note.trim();
    try {
      await api.post(`/v1/cards/${encodeURIComponent(p.card.id)}/${p.mode}`, { to: to.id, ...(note ? { note } : {}), ...(p.answer ? { answer: p.answer } : {}) });
    } catch (e) {
      // A refusal says why in the picker, and nothing changes. A picker the person closed meanwhile says it below.
      p.busy = false;
      p.error = (e as Error).message;
      if (m.pass !== p) status(`The inbox refused: ${p.error}`, 'warn');
      schedule();
      return;
    }
    if (m.pass === p) m.pass = undefined;
    status(p.mode === 'forward' ? `Sent a copy to ${to.name}${p.answer ? ', with your answers' : ''}.` : `Handed over to ${to.name}${p.answer ? ', with your answers' : ''}.`, 'ok');
    // An answered or moved card shows that for a moment. A copy without an answer changes nothing here, so the next
    // card opens at once.
    if (p.answer || p.mode === 'hand-over') answered(p.card.id);
    else if (m.current?.id === p.card.id) skip();
    await refresh();
  }

  // ---- which card is open ----
  const order = (): CardSummary[] => (m.queue ? m.queue.order : []);
  const go = (id: string | null) => {
    if (m.current) scrolls.set(m.current.id, m.cardScroll);
    focus = id;
    m.cleared = false;
    if (id) m.fresh.delete(id);
    m.cardScroll = id ? scrolls.get(id) ?? 0 : 0;
    m.revealList = true;
    pick();
    schedule();
  };
  const skip = () => { pinned = null; go(after(order(), m.current ? m.current.id : null)); };
  /** Dismiss the card on screen: it closes without the agent hearing anything, and the inbox keeps what was typed as a
   * draft only the person reads. The card leaves the queue for Sent, as a sent answer does. */
  async function dismissCurrent(): Promise<void> {
    const c = m.current;
    if (!c || c.closed) return;
    const view = m.view;
    const draft = view?.card.broadcast
        ? { values: {}, comment: String(view?.store.get('broadcast', 'comment') ?? '').trim() }
        : view ? view.draft() : { values: {}, comment: '' };
    try {
      await api.post(`/v1/cards/${encodeURIComponent(c.id)}/dismiss`, draft);
    } catch (e) {
      if (view) { view.notice = { text: `The card was not dismissed: ${(e as Error).message}`, style: 'warn' }; schedule(); }
      return;
    }
    status('Dismissed, and the agent was not told.', 'ok');
    answered(c.id);
    await refresh();
  }
  // An answer shows its receipt for a moment, then opens the card after the answered one, so a skipped card stays skipped.
  const answered = (id: string) => {
    const then = after(order(), id);
    setTimeout(() => {
      if ((m.current ? m.current.id : null) !== id) return;
      pinned = null;
      if (then && then !== id) go(then);
      else { focus = null; pick(); schedule(); }
    }, 700);
  };

  /** Choose the card on screen and its view, as the page does: the picked one, else the one already open, else the first waiting. */
  function pick(): void {
    const q = m.queue;
    if (!q || !m.state) { m.current = null; m.view = null; return; }
    const stillPinned = q.pending.find((c) => c.id === pinned);
    // A card in a collapsed group stays out of sight until the person picks it, so the queue opens a group's first card only.
    const inSight = (cards: CardSummary[]) => cards.find((c) => !q.hidden.has(c.id));
    const current = m.cleared ? null : (focus ? q.byId[focus] : undefined) ?? stillPinned ?? inSight(q.pending) ?? null;
    if (focus && !q.byId[focus]) focus = null;
    pinned = current ? current.id : null;
    if (current?.id !== m.current?.id) { m.reveal = true; m.revealList = true; if (m.zone === 'card' && !current) m.zone = 'list'; }
    m.current = current;
    if (m.entering) settle();
    if (!current) { m.view = null; reportFocus(null); return; }
    const nextId = after(order(), current.id);
    details.want([current, nextId ? q.byId[nextId] : undefined, current.follows ? q.byId[current.follows] : undefined]);
    reportFocus(current.id);
    const detail = details.get(current);
    if (!detail) { m.view = null; return; }
    const a = detail.answer;
    const key = `${current.id}:${a ? a.savedAt : 0}`;
    let view = views.get(key);
    if (!view) {
      view = new CardView(detail.card, host);
      views.set(key, view);
      for (const k of views.keys()) if (k.startsWith(`${current.id}:`) && k !== key) views.delete(k);
    }
    view.card = detail.card;
    view.saved = a;
    view.holdings = detail.secrets ?? [];
    view.replaces = detail.replaces ?? [];
    view.start = detail.start;
    const earlier = current.follows ? details.get(q.byId[current.follows]) : undefined;
    view.earlier = earlier ? { card: earlier.card, answer: earlier.answer } : undefined;
    m.view = view;
    if (m.entering) settle();
  }

  /** Act on a waiting Enter, once the card on screen has changed or loaded. */
  function settle(): void {
    const outcome = settleEnter(m.entering!, m.current?.id ?? null, !!m.view && m.view.card.id === m.current?.id);
    if (outcome === 'drop') m.entering = undefined;
    else if (outcome === 'enter') enterCard(m.entering!.last);
  }

  function reportFocus(id: string | null): void {
    if (reported === id) return;
    reported = id;
    api.report({ focus: id, active: true });
  }

  // ---- the inbox ----
  let refreshing: Promise<void> | null = null;
  let again = false;
  // Group by and the pins change here before the inbox stores them. The writes go one at a time, and a state applies its
  // settings only when its request started after the last write settled. web/settings-writes.js holds the rule, which
  // the page follows too.
  const writes = settingsWrites((patch) => api.call('PUT', '/v1/settings', patch));
  const saveSettings = (patch: Record<string, unknown>, failed: (e: Error) => void): void => {
    // Another device may have changed the settings while this write was in flight, so read them again.
    writes.save(patch).then(() => {}, failed).finally(() => { void refresh(); });
  };
  async function refresh(): Promise<void> {
    if (refreshing) { again = true; return refreshing; }
    refreshing = (async () => {
      do {
        again = false;
        try {
          const started = writes.started();
          const s = await api.state();
          setState(s, writes.settingsCurrent(started));
        } catch (e) {
          if (e instanceof ApiError && e.status === 423) { m.pin = m.pin ?? { typed: 0 }; m.blank = 'This inbox is locked.'; }
          else if (e instanceof ApiError && e.status === 401) m.blank = `The inbox at ${config.url} refused the token in ${config.source}.\nPair again, or start the inbox on this machine.`;
          else if (e instanceof ApiError && e.status === 403) m.blank = notOwnerAdvice(config.url);
          else if (!m.state) m.blank = `The inbox at ${config.url} does not answer. Trying again…`;
          m.connected = false;
          m.connecting = false;
          schedule();
        }
      } while (again);
    })();
    try { await refreshing; } finally { refreshing = null; }
  }

  /** Show a state from the inbox. `settingsCurrent` is false when the state may predate this client's own settings write. */
  function setState(s: InboxState, settingsCurrent: boolean): void {
    // The cards this state brings and the last one did not. The trace records them, so a reader can tell a screen that
    // lags from a state the client never received, which is what a test that waits on the screen has to decide.
    const arrived: string[] = [];
    if (known) {
      for (const c of s.cards) if (!known.has(c.id) && !c.closed) { m.fresh.add(c.id); arrived.push(c.id); }
    }
    known = new Set(s.cards.map((c) => c.id));
    m.state = s;
    // Group by and the pins are the inbox's settings, as on the page, so a change on any page reaches this one.
    if (s.settings && settingsCurrent) {
      if (typeof s.settings.groupBy === 'string') m.groupBy = s.settings.groupBy;
      pins = Array.isArray(s.settings.pins) ? s.settings.pins : [];
    }
    m.queue = buildQueue(s, m.groupBy, pins, m.collapsed) as Queue;
    mark('state', { cards: s.cards.length, arrived, groupBy: m.groupBy, settingsCurrent });
    m.blank = undefined;
    m.pin = undefined;
    pinTyped = '';
    m.connected = true;
    m.connecting = false;
    pick();
    schedule();
  }

  // ---- drawing ----
  function schedule(): void {
    if (dirty) return;
    dirty = true;
    setImmediate(render);
  }

  function render(): void {
    dirty = false;
    const t0 = performance.now();
    m.width = term.cols;
    m.height = term.rows;
    m.now = Date.now();
    frame = drawFrame(m);
    const out = encodeFrame(last, frame.grid, theme.caps);
    term.write(out);
    last = frame.grid;
    const ms = performance.now() - t0;
    frames++;
    slowest = Math.max(slowest, ms);
    if (!firstPaint && m.state) {
      firstPaint = true;
      mark('first-paint', { cards: m.state.cards.length, frameMs: Math.round(ms * 10) / 10, bytes: out.length, parser: parserReady() });
    }
    if (out) mark('frame', { frameMs: Math.round(ms * 10) / 10, bytes: out.length });
  }

  // ---- input ----
  // q, Ctrl+C and Escape restore the terminal at once, then give the Group by writes still in flight one moment to
  // reach the inbox: this client keeps them nowhere else, so a quit that outruns its last write loses the grouping.
  // The wait is bounded, so a quit never hangs on an inbox that stopped answering.
  let quitting = false;
  const quit = (code = 0): void => {
    if (quitting) return;
    quitting = true;
    stop();
    let ended = false;
    let timer: ReturnType<typeof setTimeout>;
    const end = (): void => { if (ended) return; ended = true; clearTimeout(timer); done(code); };
    timer = setTimeout(() => {
      process.stderr.write('your-attention tui quit before the inbox answered, so its last Group by may not be kept.\n');
      end();
    }, 1500);
    void writes.idle().then(end);
  };
  const groups = (): string[] => ['none', 'priority', 'agent', 'recency', ...(m.queue?.tagKeys ?? []).map((k) => `tag:${k}`)];
  /** The inbox keeps Group by, so the page and the terminal client group the same way. */
  const cycleGroup = () => {
    const g = groups();
    m.groupBy = g[(g.indexOf(m.groupBy) + 1) % g.length] ?? 'none';
    if (m.state) m.queue = buildQueue(m.state, m.groupBy, pins, m.collapsed) as Queue;
    status(`Group by ${m.groupBy === 'none' ? 'nothing' : m.groupBy === 'recency' ? 'last modified' : m.groupBy.replace(/^tag:/, '')}.`);
    saveSettings({ groupBy: m.groupBy }, (e) => status(`The inbox did not keep the grouping: ${e.message}`, 'warn'));
  };
  /** Pin the open card's value of the queue's grouping, or unpin it, as a heading's pin does on the page: a tag value
   * under a tag grouping, and the agent that posted the card under an agent grouping. */
  const togglePin = async (): Promise<void> => {
    const key = m.groupBy.startsWith('tag:') ? m.groupBy.slice(4) : null;
    const agent = m.groupBy === 'agent' ? String(m.current?.agent ?? '').trim() : '';
    const value = key && m.current ? String((m.current.tags ?? {})[key] ?? '').trim() : '';
    if (!m.current || (!key && !agent)) { status('Group by a tag or an agent first (g), then p pins the open card’s value.', 'warn'); return; }
    if (key && !value) { status(`This card has no ${key} tag.`, 'warn'); return; }
    const pin: Pin = key ? [key, value] : { agent };
    // Two pins are the same pin when they name the same tag and value, or the same agent.
    const same = (a: Pin, b: Pin) => (Array.isArray(a) && Array.isArray(b) ? a[0] === b[0] && a[1] === b[1] : !Array.isArray(a) && !Array.isArray(b) && a.agent === b.agent);
    const what = key ? `${key}: ${value}` : `agent ${agentName(agent, m.state?.cards ?? [], m.state?.presence ?? {})}`;
    // The inbox keeps one list of pins for every device, so the toggle applies to the freshest list it has, not to the
    // one this terminal read when it last connected: another device may have pinned something since. A read that fails
    // leaves nothing to base the write on, so nothing is written.
    let fresh: Pin[];
    try {
      const s = await api.state();
      fresh = Array.isArray(s.settings?.pins) ? s.settings.pins : [];
    } catch (e) {
      status(`The inbox did not answer, so nothing was pinned: ${(e as Error).message}`, 'warn');
      return;
    }
    const had = fresh.some((p) => same(p, pin));
    pins = had ? fresh.filter((p) => !same(p, pin)) : [...fresh, pin];
    if (m.state) m.queue = buildQueue(m.state, m.groupBy, pins, m.collapsed) as Queue;
    status(had ? `Unpinned ${what}.` : `Pinned ${what} to the top.`, 'ok');
    // The change travels as one pin in or out, so a pin another device adds at the same moment survives.
    saveSettings(had ? { pinRemove: [pin] } : { pinAdd: [pin] }, (e) => status(`The inbox did not keep the pin: ${e.message}`, 'warn'));
  };
  const clearDealt = () => {
    const n = m.queue?.dealt.length ?? 0;
    if (!n) { status('No answered or closed card to clear.'); return; }
    m.confirm = `Clear ${n} answered or closed card${n === 1 ? '' : 's'}? Search still finds them.`;
    confirmAction = () => { api.post('/v1/archive').then(() => { status(`Cleared ${n} card${n === 1 ? '' : 's'}.`, 'ok'); void refresh(); }, (e: Error) => status(`The inbox refused: ${e.message}`, 'warn')); };
    schedule();
  };
  const move = (dir: 1 | -1, by = 1) => {
    const ids = frame?.listCards ?? [];
    if (!ids.length) return;
    const i = m.current ? ids.indexOf(m.current.id) : -1;
    const j = i < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, i + dir * by));
    go(ids[j] ?? null);
    
  };
  const enterCard = (last = false) => {
    // A card whose fields have not loaded is entered once they arrive, unless the person moves to another card first.
    if (!m.view) { if (m.current) m.entering = { card: m.current.id, last }; return; }
    m.entering = undefined;
    m.zone = 'card';
    if (last) m.view.focusLastStop(); else if (!m.view.focus) m.view.focusFirstField();
    m.reveal = true;
  };
  const pressSend = () => {
    const v = m.view;
    if (!v) return;
    const id = SEND_BUTTONS.find((b) => v.widgets.has(b));
    if (!id) { status('This card has no Send answer button.'); return; }
    v.widgets.get(id)!.key?.({ type: 'key', name: 'enter', ctrl: false, alt: false, shift: false });
  };
  const pressSkip = () => {
    const w = m.view?.widgets.get('button:Skip for now');
    if (w) w.key?.({ type: 'key', name: 'enter', ctrl: false, alt: false, shift: false });
    else skip();
  };

  let lastActive = 0;
  function onInput(ev: InputEvent): void {
    if (ev.type === 'focus') { api.report({ visible: ev.on, active: true }); return; }
    if (Date.now() - lastActive > 20_000) { lastActive = Date.now(); api.report({ active: true }); }
    if (ev.type === 'key') onKey(ev);
    else if (ev.type === 'mouse') onMouse(ev);
    else if (ev.type === 'paste') {
      if (m.pin) { for (const ch of ev.text.replace(/\D/g, '')) pinKey(ch); }
      else if (m.pass) { if (!m.pass.busy) passText(m.pass, ev.text); }
      else if (m.zone === 'card' && m.view?.paste(ev.text)) m.reveal = true;
    }
    schedule();
  }

  function pinKey(ch: string): void {
    if (pinTyped.length < 12) pinTyped += ch;
    m.pin = { typed: pinTyped.length, message: m.pin?.message };
  }

  function onKey(ev: KeyEvent): void {
    if (ev.ctrl && ev.name === 'c') { quit(0); return; }
    if (m.pin) {
      if (/^\d$/.test(ev.name) && !ev.ctrl) pinKey(ev.name);
      else if (ev.name === 'backspace') { pinTyped = pinTyped.slice(0, -1); m.pin = { typed: pinTyped.length, message: m.pin.message }; }
      else if (ev.name === 'enter' && pinTyped.length >= 4) {
        const pin = pinTyped;
        pinTyped = '';
        m.pin = { typed: 0, message: 'Checking…' };
        api.unlockWith(pin).then(() => { m.pin = undefined; void refresh(); }, (e: unknown) => {
          const body = e instanceof ApiError ? e.body : {};
          const message = typeof body['triesLeft'] === 'number' ? `Wrong PIN. ${body['triesLeft']} tries left.`
            : typeof body['lockedUntil'] === 'number' ? `Too many tries. Try again at ${new Date(body['lockedUntil']).toLocaleTimeString()}.`
            : `The inbox refused: ${(e as Error).message}`;
          m.pin = { typed: 0, message };
          schedule();
        });
      } else if (ev.name === 'escape' || (ev.name === 'q' && !ev.ctrl)) quit(0);
      return;
    }
    if (m.confirm) {
      const yes = ev.name === 'y' || ev.name === 'Y' || ev.name === 'enter';
      const run = yes ? confirmAction : undefined;
      m.confirm = undefined;
      confirmAction = undefined;
      run?.();
      return;
    }
    if (m.pass) {
      const next = passKey(m.pass, ev);
      if (next === 'close') m.pass = undefined;
      else if (next === 'send') void sendPass(m.pass);
      return;
    }
    if (m.help) { m.help = false; return; }
    if (ev.ctrl && ev.name === 'z') { term.suspend(() => { last = null; schedule(); }); return; }
    const sendKey = (ev.name === 'enter' && (ev.ctrl || ev.alt)) || (ev.ctrl && ev.name === 's');
    if (sendKey) { pressSend(); m.reveal = true; return; }
    if (ev.ctrl && ev.name === 'n') { pressSkip(); return; }
    if (ev.ctrl && ev.name === 'l') { last = null; return; }
    if (m.zone === 'card' && m.view) {
      const v = m.view;
      const w = v.focused();
      if (ev.name === 'tab') {
        if (!v.move(ev.shift ? -1 : 1)) { m.zone = 'list'; v.focus = undefined; }
        m.reveal = true;
        return;
      }
      if (ev.name === 'pageup' || ev.name === 'pagedown') { m.cardScroll += (ev.name === 'pageup' ? -1 : 1) * Math.max(1, (frame?.cardHeight ?? 10) - 2); return; }
      if (w?.key?.(ev)) { m.reveal = true; return; }
      if (ev.name === 'escape') { m.zone = 'list'; return; }
      if (!w && (ev.name === 'enter' || ev.name === 'space')) { v.focusFirstField(); m.reveal = true; return; }
      if (w?.text) return;
      if (ev.name === 'up' || ev.name === 'down' || ev.name === 'k' || ev.name === 'j') {
        const dir = ev.name === 'up' || ev.name === 'k' ? -1 : 1;
        if (v.move(dir)) m.reveal = true;
        else m.cardScroll += dir;
        return;
      }
      if (ev.name === 'home') { m.cardScroll = 0; return; }
      if (ev.name === 'end') { m.cardScroll = frame?.cardLines ?? 0; return; }
    } else {
      if (ev.name === 'up' || ev.name === 'k') { move(-1); return; }
      if (ev.name === 'down' || ev.name === 'j') { move(1); return; }
      if (ev.name === 'pageup') { move(-1, 10); return; }
      if (ev.name === 'pagedown') { move(1, 10); return; }
      if (ev.name === 'home') { const ids = frame?.listCards ?? []; go(ids[0] ?? null); return; }
      if (ev.name === 'end') { const ids = frame?.listCards ?? []; go(ids.at(-1) ?? null);  return; }
      if (ev.name === 'enter' || ev.name === 'right' || ev.name === 'l' || ev.name === 'space' || (ev.name === 'tab' && !ev.shift)) { enterCard(); return; }
      if (ev.name === 'tab' && ev.shift) { enterCard(true); return; }
      if (ev.name === 'escape') { focus = null; pinned = null; m.cleared = true; pick(); return; }
    }
    if (ev.ctrl || ev.alt) return;
    if (ev.name === 'd') { void dismissCurrent(); return; }
    if (ev.name === 'q') { quit(0); return; }
    if (ev.name === '?') { m.help = true; return; }
    if (ev.name === 'g') { cycleGroup(); return; }
    if (ev.name === 'x') {
      const id = m.current ? m.queue?.groupOf[m.current.id] : undefined;
      if (id) toggleCollapse(id);
      else status('The open card is not in a group that collapses.');
      return;
    }
    if (ev.name === 'p') { void togglePin(); return; }
    if (ev.name === 'C') { clearDealt(); return; }
    if (ev.name === 'r') { void refresh(); status('Reloaded.'); return; }
    if (ev.name === 'o' && m.current) { open(address(m.current.id)); return; }
  }

  function hitAt(x: number, y: number): Hit | undefined {
    return frame?.hits.find((h) => h.y === y && x >= h.x0 && x < h.x1);
  }

  function onMouse(ev: MouseEvent): void {
    if (!frame) return;
    if (m.pass) {
      const row = ev.action === 'down' && ev.button === 0 ? hitAt(ev.x, ev.y) : undefined;
      if (row?.target.startsWith('pass:') && !m.pass.busy) { m.pass.picked = Number(row.target.slice(5)); m.pass.error = undefined; }
      return;
    }
    if (ev.action === 'wheel-up' || ev.action === 'wheel-down') {
      const d = ev.action === 'wheel-up' ? -3 : 3;
      if (frame.listBox.w && ev.x < frame.listBox.x + frame.listBox.w) m.listScroll += d;
      else m.cardScroll += d;
      return;
    }
    if (ev.action !== 'down' || ev.button !== 0) return;
    if (m.help) { m.help = false; return; }
    if (m.confirm || m.pin) return;
    const h = hitAt(ev.x, ev.y);
    if (!h) {
      if (frame.cardBox.w && ev.x >= frame.cardBox.x && ev.y > 0 && ev.y < m.height - 1 && m.view) m.zone = 'card';
      return;
    }
    if (h.target === 'bar:help') { m.help = true; return; }
    if (h.target === 'list:group') { cycleGroup(); return; }
    if (h.target.startsWith('list:collapse:')) { toggleCollapse(h.target.slice('list:collapse:'.length)); return; }
    if (h.target === 'list:clear') { clearDealt(); return; }
    if (h.target.startsWith('list:')) { m.zone = 'list'; go(h.target.slice(5)); return; }
    if (m.view) {
      m.zone = 'card';
      m.view.click(h.target, h.row, h.col + (ev.x - h.x0));
    }
  }

  // ---- start and stop ----
  let stopLive: () => void = () => {};
  // Under Group by last modified, a card crosses a boundary as the clock moves, so the minute tick rebuilds the queue
  // before it redraws. Under every other choice the tick only redraws.
  const tick = setInterval(() => {
    if (m.state && m.groupBy === 'recency') m.queue = buildQueue(m.state, m.groupBy, pins, m.collapsed) as Queue;
    schedule();
  }, 60_000);
  function stop(): void {
    clearInterval(tick);
    clearTimeout(statusTimer);
    stopLive();
    term.stop();
    mark('exit', { frames, slowestFrameMs: Math.round(slowest * 10) / 10 });
  }

  term.onInput = onInput;
  term.onResize = () => { last = null; m.revealList = true; m.reveal = true; schedule(); };
  term.start();
  mark('start', { pid: process.pid });
  schedule();
  void loadParser().then(() => { mark('parser-ready'); schedule(); }, (e: Error) => status(`The card forms did not load: ${e.message}`, 'warn', 60_000));
  await refresh();
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  stopLive = api.live((type) => {
    if (type === 'change' || type === 'presence') { clearTimeout(refreshTimer); refreshTimer = setTimeout(() => { void refresh(); }, 30); }
  }, (up, code) => {
    // A page socket closed with 4423 lost its unlock: the PIN goes in again.
    if (code === 4423) void refresh();
    if (up !== m.connected) { m.connected = up; schedule(); }
    if (!up && !m.state) void refresh();
  });
  return finished;
}

/** The ids of the groups this device collapsed for one inbox, from the file next to the pairing. */
export function readCollapsed(file: string, url: string): string[] {
  try {
    const prefs = JSON.parse(fs.readFileSync(file, 'utf8')) as { collapsed?: Record<string, unknown> };
    const list = prefs.collapsed?.[url];
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string' && x !== '') : [];
  } catch { return []; }
}

/** Keep the collapsed group ids for one inbox, and every other inbox's. */
export function writeCollapsed(file: string, url: string, ids: Iterable<string>): void {
  let prefs: { collapsed?: Record<string, string[]> } = {};
  try {
    const read = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof prefs;
    if (read && typeof read === 'object' && !Array.isArray(read)) prefs = read;
  } catch { /* a file cut short reads as none */ }
  prefs.collapsed = { ...(prefs.collapsed || {}), [url]: [...ids] };
  writePrivate(file, `${JSON.stringify(prefs, null, 2)}\n`);
}
